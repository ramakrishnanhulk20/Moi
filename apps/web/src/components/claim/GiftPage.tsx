'use client'

import { parseClaimKeyFragment, type GiftLinkChainId, type GiftRoute } from '@moi/base/link'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { isAddressEqual, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import type { CertificateProps } from '@/components/gift/Certificate.tsx'
import { ClaimGift, type ClaimGiftStep } from '@/components/gift/GiftStage.tsx'
import { VMark } from '@/components/gift/VMark.tsx'
import { addressBarIsClean, claimKeyFragmentFor, forgetClaimKey, takeClaimKeyIn, watchClaimKeys } from '@/lib/claimKeyStore.ts'
import { requestDecline } from '@/lib/claimRequest.ts'
import { declineRefusal, type RefusalWords } from '@/lib/claimWords.ts'
import { readGiftSnapshot, type GiftReadResult, type GiftSnapshot } from '@/lib/giftRead.ts'
import { giftStanding, sharesText, tokenLabel, type GiftStanding } from '@/lib/giftView.ts'
import { VAULTS, shortAddress } from '@/lib/vaults.ts'
import type { ClaimProgress } from './ClaimPanel.tsx'
import { OpeningGift } from './OpeningGift.tsx'
import './claim.css'

// Sign-in is a large download, and it must not load while the link's key is still in the address bar. So it
// arrives on its own, only on a gift that can be opened, after the key has been taken in.
const ClaimPanel = dynamic(() => import('./ClaimPanel.tsx').then((module) => module.ClaimPanel), {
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

/** What the page knows about the key in the link: still finding out, none, one that fits the gift, or one that does not. */
type KeyState = 'unknown' | 'none' | 'fits' | 'wrong'

type OpenedNote = Readonly<{ kind: 'none' }> | Readonly<{ kind: 'text'; text: string; sealed: boolean }> | Readonly<{ kind: 'locked' }> | Readonly<{ kind: 'unreadable' }>

/** A claim the chain itself has confirmed for the person on this page. */
type Mine = Readonly<{ hash: Hex; wallet: Address }>

function whenText(seconds: bigint): string {
  return new Intl.DateTimeFormat(undefined, WHEN).format(new Date(Number(seconds) * 1000))
}

function certificateOf(snapshot: GiftSnapshot | undefined, chainId: number): CertificateProps {
  const chain = (VAULTS.find((entry) => entry.chainId === chainId)?.chain ?? 'A PUBLIC CHAIN').toUpperCase()
  if (snapshot === undefined) return { figure: { state: 'loading' }, holding: 'TOKENIZED SHARES', worth: null, heldOn: chain }
  const { sharesPerSlot, token } = snapshot
  const holding = `TOKENIZED SHARES OF ${tokenLabel(token.name, token.symbol).toUpperCase()}`
  if (sharesPerSlot === null || token.decimals === null) return { figure: { state: 'error' }, holding, worth: null, heldOn: chain }
  return { figure: { state: 'ready', text: sharesText(sharesPerSlot, token.decimals) }, holding, worth: null, heldOn: chain }
}

// The words for a gift nobody can open any more, or that is not there.
const CLOSED_WORDS: Record<Exclude<GiftStanding, 'ready' | 'not_open_yet'>, { title: string; text: string }> = {
  missing: { title: 'There is no gift here.', text: 'This link does not lead to a gift. Check that it was copied whole, or ask the sender for it again.' },
  full: { title: 'Every share in this drop has been opened.', text: 'This link was for a set number of people, and they have all opened it.' },
  expired: { title: 'This gift has run out.', text: 'Nobody opened it in time. The shares go back to the sender by themselves.' },
  claimed: { title: 'This gift has been opened.', text: 'Its shares have already gone to the person who opened it.' },
  declined: { title: 'This gift was handed back.', text: 'The person it was for chose not to take it, and the shares went back to the sender.' },
  closed: { title: 'This drop was closed.', text: 'The sender closed it, and the shares nobody had opened went back to them.' },
  refunded: { title: 'This gift went back to its sender.', text: 'Nobody opened it in time, so the shares returned to the wallet that sent them.' },
}

function Desk({ kicker, gift, children }: { kicker: string; gift: ReactNode; children: ReactNode }) {
  return (
    <section className="desk" aria-labelledby="gift-title">
      <div className="desk-copy">
        <p className="desk-kicker">
          <VMark width={14} />
          {kicker}
        </p>
        {children}
      </div>
      <div className="desk-gift">{gift}</div>
    </section>
  )
}

/** The way out for someone who does not want a gift: it goes straight back to its sender. One friend's gift only. */
function HandBack({ route, vault, claimKey, onSent }: { route: GiftRoute; vault: Address; claimKey: Hex; onSent: () => void }) {
  const [stage, setStage] = useState<'closed' | 'asking' | 'sending' | 'sent'>('closed')
  const [refusal, setRefusal] = useState<RefusalWords | null>(null)

  const send = async () => {
    setRefusal(null)
    setStage('sending')
    const answer = await requestDecline(claimKey, route, vault)
    if (answer.kind === 'relayed') {
      setStage('sent')
      onSent()
      return
    }
    setRefusal(
      answer.kind === 'refused'
        ? declineRefusal(answer.code)
        : { text: 'This page lost touch with Moi before it heard back. Reload the page to see where the gift stands.', again: false },
    )
    setStage('closed')
  }

  if (stage === 'sent') {
    return (
      <p className="claim-status" role="status">
        Done. The gift is on its way back to its sender.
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
 * A gift's own page. It reads the gift from the chain, checks that the key in the link is the gift's key, opens
 * the sender's note with it, says in plain words where the gift stands, and lets the person it is for open it
 * or hand it back.
 */
export function GiftPage({ chainId, giftId }: { chainId: GiftLinkChainId; giftId: string }) {
  const route = useMemo<GiftRoute>(() => ({ chainId, giftId: BigInt(giftId) }), [chainId, giftId])
  const fragment = useSyncExternalStore(
    watchClaimKeys,
    () => claimKeyFragmentFor(route),
    () => null,
  )
  const clean = useSyncExternalStore(watchClaimKeys, addressBarIsClean, () => false)
  const [read, setRead] = useState<GiftReadResult | null>(null)
  const [note, setNote] = useState<OpenedNote>({ kind: 'none' })
  const [progress, setProgress] = useState<ClaimProgress>('idle')
  const [mine, setMine] = useState<Mine | null>(null)
  // Bumped to make the page look at the chain again at once, after a claim or a hand-back.
  const [looks, setLooks] = useState(0)

  useEffect(() => {
    takeClaimKeyIn(route)
  }, [route])

  useEffect(() => {
    let live = true
    const look = () => {
      void readGiftSnapshot(route).then((result) => {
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
  }, [route, looks])

  const lookAgain = useCallback(() => setLooks((count) => count + 1), [])

  const snapshot = read?.kind === 'gift' ? read.snapshot : undefined
  const key = fragment === null || fragment === '' ? undefined : parseClaimKeyFragment(fragment)
  const claimKey = snapshot?.gift.claimKey
  const keyState: KeyState =
    fragment === null || snapshot === undefined ? 'unknown' : key === undefined ? 'none' : isAddressEqual(privateKeyToAddress(key), snapshot.gift.claimKey) ? 'fits' : 'wrong'
  const sealedNote = snapshot?.gift.sealedNote
  const vault = snapshot?.vault

  useEffect(() => {
    if (sealedNote === undefined || vault === undefined || claimKey === undefined) return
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
  }, [sealedNote, vault, claimKey, key, chainId])

  const onMine = useCallback(
    (hash: Hex, wallet: Address) => {
      setMine({ hash, wallet })
      setProgress('idle')
      // The gift is in their wallet, so the key has nothing left to open. It is erased from the tab.
      forgetClaimKey(route)
      lookAgain()
    },
    [route, lookAgain],
  )

  // While a claim is on its way the wait takes over the page, so it is brought into view: on a phone the button
  // that started it sits a screen below the top of the panel.
  const busy = progress !== 'idle' && mine === null
  useEffect(() => {
    if (!busy) return
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    document.getElementById('gift-title')?.closest('.desk')?.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' })
  }, [busy])

  const step: ClaimGiftStep = mine !== null ? 'open' : busy ? 'opening' : 'sealed'
  const gift = <ClaimGift step={step} certificate={certificateOf(snapshot, chainId)} />
  const record = VAULTS.find((entry) => entry.chainId === chainId)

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

  if (read.kind === 'no_vault') {
    return (
      <Desk kicker="A gift" gift={gift}>
        <h1 className="desk-title" id="gift-title">
          Moi is not on this chain yet.
        </h1>
        <p className="desk-text">This link names a chain where Moi has not opened. No gift can be waiting behind it.</p>
        <Link className="btn btn-line desk-action" href="/">
          Back to Moi
        </Link>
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

  const { gift: held, slotsLeft, sharesPerSlot, senderAllowed, token, chainNow } = read.snapshot
  const label = tokenLabel(token.name, token.symbol)
  const shares = sharesPerSlot !== null && token.decimals !== null ? sharesText(sharesPerSlot, token.decimals) : null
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
          {record === undefined ? null : (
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

  const standing = giftStanding(held, chainNow)

  if (standing !== 'ready' && standing !== 'not_open_yet') {
    const words = CLOSED_WORDS[standing]
    return (
      <Desk kicker={drop ? 'A drop' : 'A gift'} gift={gift}>
        <h1 className="desk-title" id="gift-title">
          {words.title}
        </h1>
        <p className="desk-text">{words.text}</p>
        <Link className="btn btn-line desk-action" href="/">
          Send a gift of your own
        </Link>
      </Desk>
    )
  }

  const canOpen = standing === 'ready' && keyState === 'fits' && key !== undefined && senderAllowed

  return (
    <Desk kicker={drop ? `A drop for ${held.slots.toLocaleString('en-US')} people` : 'A gift for you'} gift={gift}>
      {busy ? (
        <OpeningGift phase={progress === 'confirming' ? 'confirming' : 'sending'} />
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

      {keyState === 'none' ? (
        <p className="desk-alert" role="status">
          This link is missing its key, the part after the #. Open the gift from the whole link, exactly as it was sent.
        </p>
      ) : null}
      {keyState === 'wrong' ? (
        <p className="desk-alert" role="status">
          The key in this link does not open this gift. Open the link exactly as it was sent, with nothing changed.
        </p>
      ) : null}
      {senderAllowed ? null : (
        <p className="desk-alert" role="status">
          The stock token has blocked the sender since this gift was made, so it cannot be opened right now.
        </p>
      )}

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
          <dd>{record === undefined ? 'the chain' : `${record.chain} · ${record.network}`}</dd>
        </div>
      </dl>

      <p className="gift-terms">
        Until it is opened, these shares sit in Moi&rsquo;s vault on the chain, and the sender can take them back. If nobody
        opens the gift by {whenText(held.expiry)}, they return to the sender by themselves.
      </p>

      {canOpen && clean ? <ClaimPanel route={route} vault={read.snapshot.vault} claimKey={key} onProgress={setProgress} onMine={onMine} /> : null}
      {canOpen && !drop ? <HandBack route={route} vault={read.snapshot.vault} claimKey={key} onSent={lookAgain} /> : null}
      </div>
    </Desk>
  )
}
