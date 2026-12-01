'use client'

import { parseClaimKeyFragment } from '@moi/base/link'
import dynamic from 'next/dynamic'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { isAddressEqual, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import type { CertificateProps } from '@/components/gift/Certificate.tsx'
import { ClaimGift, type ClaimGiftStep } from '@/components/gift/GiftStage.tsx'
import { addressBarIsClean, claimKeyFragmentFor, forgetClaimKey, takeClaimKeyIn, watchClaimKeys, type KeyPlace } from '@/lib/claimKeyStore.ts'
import { claimRefusal, declineRefusal, type RefusalWords } from '@/lib/claimWords.ts'
import { sharesText, tokenLabel, vaultGiftStanding, type VaultGiftStanding } from '@/lib/giftView.ts'
import { requestVaultDecline } from '@/lib/vaultClaimRequest.ts'
import { confirmVaultDecline, readVaultGift, type VaultChainId, type VaultGiftRead, type VaultGiftSnapshot, type VaultReader } from '@/lib/vaultGiftRead.ts'
import { shortAddress, vaultByAddress } from '@/lib/vaults.ts'
// By path, not "@/": the older tests that draw this page stub only the "@/" modules they know.
import { useKeeperWorking } from '../../lib/keeperHealth.ts'
import { Desk } from './Desk.tsx'
import { EXPIRED_BY_HAND, GiftTerms } from './GiftTerms.tsx'
import { OpeningGift } from './OpeningGift.tsx'
import type { VaultClaimProgress } from './VaultClaimPanel.tsx'
import './claim.css'

// Sign-in is a large download, and it must not load while the link's key is still in the address bar. So it
// arrives on its own, only on a gift that can be opened, after the key has been taken in.
const VaultClaimPanel = dynamic(() => import('./VaultClaimPanel.tsx').then((module) => module.VaultClaimPanel), {
  ssr: false,
  loading: () => (
    <p className="claim-status" role="status">
      Getting sign-in ready.
    </p>
  ),
})

// A gift can be claimed, closed or run out while its page is open, so the page looks again this often.
const LOOK_AGAIN_MS = 20_000
const WHEN = { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' } as const

/**
 * What the page knows about the key in the link: still finding out, none at all, a # with something after it that is
 * not a whole key (cut short), one that fits the gift, or one that does not.
 */
type KeyState = 'unknown' | 'none' | 'cut' | 'fits' | 'wrong'

// What each key problem says. The way out under it is always the same: paste the whole link again.
const KEY_WORDS: Readonly<Record<'none' | 'cut' | 'wrong', string>> = {
  none: 'This link is missing its key, the part after the #. Open the gift from the whole link, exactly as it was sent.',
  cut: 'The part after the # is not complete. Paste the whole link from the message it came in, right to the end.',
  wrong: 'The key in this link does not open this gift. Open the link exactly as it was sent, with nothing changed.',
}

// Gifts whose link arrived with a # holding no whole key. The page wipes the address bar once it has looked, so this
// is what is left to tell a link with its key cut short from a link with no key at all. In memory only: a reload
// finds no # at all, and says the plainer thing.
const cutShortOn = new Set<string>()

function hashIsCutShort(): boolean {
  const after = window.location.hash.replace(/^#/, '')
  return after !== '' && parseClaimKeyFragment(after) === undefined
}

type OpenedNote = Readonly<{ kind: 'none' }> | Readonly<{ kind: 'text'; text: string; sealed: boolean }> | Readonly<{ kind: 'locked' }> | Readonly<{ kind: 'unreadable' }>

/** A claim the chain itself has confirmed for the person on this page. */
type Mine = Readonly<{ hash: Hex; wallet: Address }>

function whenText(seconds: bigint): string {
  return new Intl.DateTimeFormat(undefined, WHEN).format(new Date(Number(seconds) * 1000))
}

// A token can report more decimal places than the share count can show: the page leaves the figure out then.
function sharesOf(snapshot: VaultGiftSnapshot | undefined): string | null {
  if (snapshot === undefined || snapshot.sharesPerSlot === null || snapshot.token.decimals === null) return null
  try {
    return sharesText(snapshot.sharesPerSlot, snapshot.token.decimals)
  } catch {
    return null
  }
}

function certificateOf(snapshot: VaultGiftSnapshot | undefined, chain: string): CertificateProps {
  if (snapshot === undefined) return { figure: { state: 'loading' }, holding: 'TOKENIZED SHARES', worth: null, heldOn: chain }
  const { token } = snapshot
  const holding = `TOKENIZED SHARES OF ${tokenLabel(token.name, token.symbol).toUpperCase()}`
  const shares = sharesOf(snapshot)
  return { figure: shares === null ? { state: 'error' } : { state: 'ready', text: shares }, holding, worth: null, heldOn: chain }
}

type ClosedStanding = Exclude<VaultGiftStanding, 'ready' | 'not_open_yet'>

// The words for a gift nobody can open any more, or right now, or that is not there.
const CLOSED_WORDS: Readonly<Record<ClosedStanding, { title: string; text: string }>> = {
  missing: { title: 'There is no gift here.', text: 'This link does not lead to a gift. Check that it was copied whole, or ask the sender for it again.' },
  full: { title: 'Every share in this drop has been opened.', text: 'This link was for a set number of people, and they have all opened it.' },
  expired: { title: 'This gift has run out.', text: 'Nobody opened it in time. The shares go back to the sender by themselves.' },
  claimed: { title: 'This gift has been opened.', text: 'Its shares have already gone to the person who opened it.' },
  declined: { title: 'This gift was handed back.', text: 'The person it was for chose not to take it, and the shares went back to the sender.' },
  taken_back: { title: 'Taken back', text: 'The sender took this gift back before it was opened. There is nothing waiting here now.' },
  closed: { title: 'This drop was closed.', text: 'The sender closed it, and the shares nobody had opened went back to them.' },
  refunded: { title: 'This gift went back to its sender.', text: 'Nobody opened it in time, so the shares returned to the wallet that sent them.' },
  claims_stopped: { title: 'Opening is paused', text: claimRefusal('chain_refused:approver_stopped').text },
}

/**
 * The page of a gift that cannot be opened: its title and its reason, and the way to send one of your own. A gift that
 * ran out is said to go back by itself only while `keeperWorking`, its chain keeper having run clean in the last 48 hours.
 */
export function GiftClosed({ standing, drop, gift, keeperWorking }: { standing: ClosedStanding; drop: boolean; gift: ReactNode; keeperWorking: boolean }) {
  const words = CLOSED_WORDS[standing]
  return (
    <Desk kicker={drop ? 'A drop' : 'A gift'} gift={gift}>
      <h1 className="desk-title" id="gift-title">
        {words.title}
      </h1>
      <p className="desk-text">{standing === 'expired' && !keeperWorking ? EXPIRED_BY_HAND : words.text}</p>
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose: every page runs one script policy, and a full page load gives the next page a fresh nonce and its own header, report only on /send and /sent (C35, V3-C98). */}
      <a className="btn btn-line desk-action" href="/send">
        Send a gift of your own
      </a>
    </Desk>
  )
}

const HAND_BACK_LOST_TOUCH: RefusalWords = {
  text: 'This page lost touch with Moi before it heard back. Reload the page to see where the gift stands.',
  again: false,
}

/**
 * How a hand-back ended: 'handed_back' only when the vault's own GiftDeclined was seen for this gift going to its
 * sender, 'unseen' when Moi said it sent it and the page could not see it land, and 'refused' with the words to show.
 */
export type DeclineResult = Readonly<{ kind: 'handed_back' }> | Readonly<{ kind: 'unseen' }> | Readonly<{ kind: 'refused'; words: RefusalWords }>

/**
 * Asks Moi to hand one friend's gift back to `sender` and pay the fee, then waits for the vault's own word that it
 * went. No wallet is ever offered: a gift too small for Moi to pay on comes back as its words alone (gas_not_sponsored).
 * Never throws. `reader` is Moi's reader for the chain, handed in by tests.
 */
export async function runVaultDecline(run: Readonly<{ chainId: VaultChainId; vault: Address; giftId: bigint; claimKey: Hex; sender: Address; reader?: VaultReader }>): Promise<DeclineResult> {
  const answer = await requestVaultDecline(run.claimKey, run.chainId, run.vault, run.giftId)
  if (answer.kind === 'refused') return { kind: 'refused', words: declineRefusal(answer.code) }
  if (answer.kind === 'unreachable') return { kind: 'refused', words: HAND_BACK_LOST_TOUCH }
  const landed = await confirmVaultDecline(run.chainId, run.vault, answer.hash, { giftId: run.giftId, sender: run.sender }, run.reader)
  if (landed.kind === 'confirmed') return { kind: 'handed_back' }
  if (landed.kind === 'failed') return { kind: 'refused', words: declineRefusal('relay_failed:reverted') }
  return { kind: 'unseen' }
}

/** The way out for someone who does not want a gift: it goes straight back to its sender. One friend's gift only. */
function HandBack({ chainId, vault, giftId, claimKey, sender, onSent }: { chainId: VaultChainId; vault: Address; giftId: bigint; claimKey: Hex; sender: Address; onSent: () => void }) {
  const [stage, setStage] = useState<'closed' | 'asking' | 'sending' | 'sent' | 'unseen'>('closed')
  const [refusal, setRefusal] = useState<RefusalWords | null>(null)

  const send = async () => {
    setRefusal(null)
    setStage('sending')
    const result = await runVaultDecline({ chainId, vault, giftId, claimKey, sender })
    if (result.kind === 'handed_back') {
      setStage('sent')
      onSent()
      return
    }
    if (result.kind === 'unseen') {
      setStage('unseen')
      return
    }
    setRefusal(result.words)
    setStage('closed')
  }

  if (stage === 'sent') {
    return (
      <p className="claim-status" role="status">
        Handed back. The stock is with the sender again.
      </p>
    )
  }

  if (stage === 'unseen') {
    return (
      <p className="claim-status" role="status">
        Sent to the chain. It can take a minute to show here; reload to check.
      </p>
    )
  }

  return (
    <div className="claim-back">
      {stage === 'closed' ? (
        <button type="button" className="claim-link" onClick={() => setStage('asking')}>
          Do not want it? Hand it back
        </button>
      ) : (
        <div className="claim-ask">
          <p>Send this gift back to its sender? This cannot be undone.</p>
          <button type="button" className="btn btn-small btn-line" disabled={stage === 'sending'} onClick={() => void send()}>
            {stage === 'sending' ? 'Sending it back' : 'Yes, send it back'}
          </button>
          <button type="button" className="claim-link" disabled={stage === 'sending'} onClick={() => setStage('closed')}>
            Keep it
          </button>
        </div>
      )}
      <div role="status">{refusal === null ? null : <p className="desk-alert">{refusal.text}</p>}</div>
    </div>
  )
}

/**
 * The gift page for a gift in one of Moi's version 3 vaults, on Base or BNB Chain: a link of the shape
 * /g/<chain>/<vault>/<id>#<key>. It reads the gift from the chain, checks that the key in the link is the gift's key,
 * opens the sender's note with it, says in plain words where the gift stands, and lets the person it is for open it
 * or hand it back. Moi pays the network fee on both.
 */
export function VaultGiftPage({ chainId, vault, giftId }: { chainId: VaultChainId; vault: Address; giftId: string }) {
  const id = useMemo(() => BigInt(giftId), [giftId])
  const place = useMemo<KeyPlace>(() => ({ chainId, vault, giftId: id }), [chainId, vault, id])
  const fragment = useSyncExternalStore(
    watchClaimKeys,
    () => claimKeyFragmentFor(place),
    () => null,
  )
  const clean = useSyncExternalStore(watchClaimKeys, addressBarIsClean, () => false)
  const [read, setRead] = useState<VaultGiftRead | null>(null)
  const [note, setNote] = useState<OpenedNote>({ kind: 'none' })
  const [progress, setProgress] = useState<VaultClaimProgress>('idle')
  // The line the page shows while Moi sends a claim a second time.
  const [notice, setNotice] = useState<string | null>(null)
  const [mine, setMine] = useState<Mine | null>(null)
  // Bumped to make the page look at the chain again at once, after a claim or a hand-back.
  const [looks, setLooks] = useState(0)
  const here = `${chainId}:${vault}:${giftId}`
  const cutShort = useSyncExternalStore(
    watchClaimKeys,
    () => hashIsCutShort() || cutShortOn.has(here),
    () => false,
  )

  useEffect(() => {
    if (hashIsCutShort()) cutShortOn.add(here)
    takeClaimKeyIn(place)
  }, [place, here])

  useEffect(() => {
    let live = true
    const look = () => {
      void readVaultGift(chainId, vault, id).then((result) => {
        // A failed look never replaces a gift already on screen with an error.
        if (live) setRead((shown) => (result.kind === 'unreachable' && shown?.kind === 'gift' ? shown : result))
      })
    }
    look()
    const timer = window.setInterval(look, LOOK_AGAIN_MS)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [chainId, vault, id, looks])

  const lookAgain = useCallback(() => setLooks((count) => count + 1), [])
  const keeperWorking = useKeeperWorking([chainId])

  const snapshot = read?.kind === 'gift' ? read.snapshot : undefined
  const key = fragment === null || fragment === '' ? undefined : parseClaimKeyFragment(fragment)
  const claimKey = snapshot?.gift.claimKey
  const keyState: KeyState =
    fragment === null || snapshot === undefined ? 'unknown' : key === undefined ? (cutShort ? 'cut' : 'none') : isAddressEqual(privateKeyToAddress(key), snapshot.gift.claimKey) ? 'fits' : 'wrong'
  const sealedNote = snapshot?.gift.note

  useEffect(() => {
    if (sealedNote === undefined || claimKey === undefined) return
    let live = true
    void (async () => {
      const { openNote } = await import('@moi/base/note')
      const fits = key !== undefined && isAddressEqual(privateKeyToAddress(key), claimKey)
      try {
        const opened = await openNote(sealedNote, { chainId, vault }, fits ? key : undefined)
        if (live) setNote(opened.kind === 'text' || opened.kind === 'none' || opened.kind === 'locked' ? opened : { kind: 'unreadable' })
      } catch {
        if (live) setNote({ kind: 'unreadable' })
      }
    })()
    return () => {
      live = false
    }
  }, [sealedNote, claimKey, key, chainId, vault])

  const onMine = useCallback(
    (hash: Hex, wallet: Address) => {
      setMine({ hash, wallet })
      setProgress('idle')
      // The gift is in their wallet, so the key has nothing left to open. It is erased from the tab.
      forgetClaimKey(place)
      lookAgain()
    },
    [place, lookAgain],
  )

  // While a claim is on its way the wait takes over the page, so it is brought into view: on a phone the button
  // that started it sits a screen below the top of the panel.
  const busy = progress !== 'idle' && mine === null
  useEffect(() => {
    if (!busy) return
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    document.getElementById('gift-title')?.closest('.desk')?.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' })
  }, [busy])

  const record = vaultByAddress(chainId, vault)
  const step: ClaimGiftStep = mine !== null ? 'open' : busy ? 'opening' : 'sealed'
  const gift = <ClaimGift step={step} certificate={certificateOf(snapshot, (record?.chain ?? 'A PUBLIC CHAIN').toUpperCase())} />

  if (read === null) {
    return (
      <Desk kicker="A gift" gift={gift}>
        <h1 className="desk-title" id="gift-title">
          Finding your gift.
        </h1>
        <p className="desk-text" role="status">
          Reading it from the chain. This takes a moment.
        </p>
      </Desk>
    )
  }

  if (read.kind === 'unreachable') {
    return (
      <Desk kicker="A gift" gift={gift}>
        <h1 className="desk-title" id="gift-title">
          The chain is not answering.
        </h1>
        <p className="desk-text" role="status">
          Your gift is safe: this page only failed to read it. It tries again by itself every few seconds.
        </p>
      </Desk>
    )
  }

  if (read.kind === 'not_a_gift') return <GiftClosed standing="missing" drop={false} gift={gift} keeperWorking={keeperWorking} />

  const { gift: held, slotsLeft, approverStopped, token, chainNow } = read.snapshot
  const label = tokenLabel(token.name, token.symbol)
  const shares = sharesOf(read.snapshot)
  const drop = held.slots > 1

  if (mine !== null) {
    return (
      <Desk kicker="Your gift" gift={gift}>
        <h1 className="desk-title" id="gift-title">
          It&rsquo;s yours.
        </h1>
        <p className="desk-text" role="status">
          {shares === null ? 'The' : `${shares}`} tokenized shares of {label} are in your wallet now. The chain has confirmed it.
        </p>
        <dl className="gift-facts">
          <div>
            <dt>Your wallet</dt>
            <dd>{shortAddress(mine.wallet)}</dd>
          </div>
          {record === null ? null : (
            <div>
              <dt>The transfer</dt>
              <dd>
                <a className="claim-link" href={`${record.explorerTx}${mine.hash}`} target="_blank" rel="noreferrer">
                  See it on the chain
                </a>
              </dd>
            </div>
          )}
        </dl>
        <p className="gift-terms">The wallet is the one behind your sign-in. Use the same email or Google account with Moi to reach it again.</p>
      </Desk>
    )
  }

  const standing = vaultGiftStanding(held, chainNow, slotsLeft, approverStopped)

  if (standing !== 'ready' && standing !== 'not_open_yet') return <GiftClosed standing={standing} drop={drop} gift={gift} keeperWorking={keeperWorking} />

  const canOpen = standing === 'ready' && keyState === 'fits' && key !== undefined

  return (
    <Desk kicker={drop ? `A drop for ${held.slots.toLocaleString('en-US')} people` : 'A gift for you'} gift={gift}>
      {busy ? (
        <>
          <OpeningGift phase={progress === 'confirming' ? 'confirming' : 'sending'} />
          {notice === null ? null : (
            <p className="desk-text" role="status">
              {notice}
            </p>
          )}
        </>
      ) : (
        <h1 className="desk-title" id="gift-title">
          {shares === null ? null : <strong>{shares} </strong>}
          tokenized shares of {label}
        </h1>
      )}

      {/* Hidden, not removed, while a claim is on its way: the sign-in panel inside is the one sending it. */}
      <div className="desk-rest" hidden={busy}>
        {standing === 'not_open_yet' ? (
          <p className="desk-text">It is sealed until {whenText(held.opensAt)}. Come back then with the same link.</p>
        ) : drop ? (
          <p className="desk-text">
            {slotsLeft.toLocaleString('en-US')} of {held.slots.toLocaleString('en-US')} still waiting. Each person who opens the link gets this many.
          </p>
        ) : null}

        {keyState === 'none' || keyState === 'cut' || keyState === 'wrong' ? (
          <>
            <p className="desk-alert" role="status">
              {KEY_WORDS[keyState]}
            </p>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose: every page runs one script policy, and a full page load gives the next page a fresh nonce and its own header, report only on /send and /sent (C35, V3-C98). */}
            <a className="btn btn-gold desk-action" href="/open">
              Paste your link
            </a>
          </>
        ) : null}

        {note.kind === 'text' ? (
          <figure className="gift-note">
            <figcaption>{note.sealed ? 'A note from the sender, for you alone' : 'A note from the sender, public on the chain'}</figcaption>
            <blockquote>{note.text}</blockquote>
          </figure>
        ) : note.kind === 'locked' ? (
          <p className="gift-note-locked">There is a sealed note. It opens with the key in the full link.</p>
        ) : note.kind === 'unreadable' ? (
          <p className="gift-note-locked">There is a note, but it could not be read with this link.</p>
        ) : null}

        <dl className="gift-facts">
          <div>
            <dt>From</dt>
            <dd>{shortAddress(held.sender)}</dd>
          </div>
          <div>
            <dt>Waits until</dt>
            <dd>{whenText(held.expiry)}</dd>
          </div>
          <div>
            <dt>Held on</dt>
            <dd>{record === null ? 'the chain' : `${record.chain} · ${record.network}`}</dd>
          </div>
        </dl>

        <GiftTerms when={whenText(held.expiry)} keeperWorking={keeperWorking} />

        {canOpen && clean ? (
          <VaultClaimPanel chainId={chainId} vault={vault} giftId={id} claimKey={key} onProgress={setProgress} onNotice={setNotice} onMine={onMine} />
        ) : null}
        {canOpen && !drop ? <HandBack chainId={chainId} vault={vault} giftId={id} claimKey={key} sender={held.sender} onSent={lookAgain} /> : null}
      </div>
    </Desk>
  )
}
