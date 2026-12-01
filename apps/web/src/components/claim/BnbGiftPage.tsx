'use client'

import { ClaimFlowError, loadGift, type ClaimFlowErrorCode, type GiftView, type LoadedGift } from '@moi/bnb/client/claim'
import dynamic from 'next/dynamic'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { createPublicClient, http, type Address, type Hex } from 'viem'
import { bsc } from 'viem/chains'
import type { CertificateProps } from '@/components/gift/Certificate.tsx'
import { ClaimGift, type ClaimGiftStep } from '@/components/gift/GiftStage.tsx'
import { bnbGiftStanding, type BnbGiftStanding } from '@/lib/bnbGiftView.ts'
import { bnbAddressBarIsClean, bnbKeyFor, bnbKeyIsCutShort, forgetBnbKey, takeBnbKeyIn, watchBnbKeys } from '@/lib/bnbLinkKey.ts'
import { vaultFor } from '@/lib/giftRead.ts'
import { sharesText, tokenLabel } from '@/lib/giftView.ts'
import { VAULTS, shortAddress } from '@/lib/vaults.ts'
import type { BnbClaimProgress, BnbReader } from './BnbClaimPanel.tsx'
import { Desk } from './Desk.tsx'
import { OpeningGift } from './OpeningGift.tsx'
import './claim.css'

// Sign-in is a large download, and it must not load while the link's key is still in the address bar. So it
// arrives on its own, only on a gift that can be opened, after the key has been taken in.
const BnbClaimPanel = dynamic(() => import('./BnbClaimPanel.tsx').then((module) => module.BnbClaimPanel), {
  ssr: false,
  loading: () => (
    <p className="claim-status" role="status">
      Getting sign-in ready.
    </p>
  ),
})

const BNB_CHAIN_ID = 56
// One reader for the whole page: the chain's own clock and the claim's receipt both come through it.
const bnbReader = createPublicClient({ chain: bsc, transport: http('https://bsc-dataseed.bnbchain.org') }) as BnbReader
const BNB_RECORD = VAULTS.find((entry) => entry.chainId === BNB_CHAIN_ID)

// A gift can be claimed, closed or run out while its page is open, so the page looks again this often.
const LOOK_AGAIN_MS = 20_000
const WHEN = { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' } as const

// The answers from Moi's server that mean this link leads to no gift at all, as opposed to a read that failed.
const NO_GIFT_CODES: ReadonlySet<ClaimFlowErrorCode> = new Set(['not_found', 'link_invalid', 'link_damaged'])

/** What the last look at the gift found. */
type Read =
  | Readonly<{ kind: 'gift'; loaded: LoadedGift; chainNow: bigint }>
  | Readonly<{ kind: 'missing' }>
  | Readonly<{ kind: 'unreachable' }>

/** A claim the chain itself has confirmed for the person on this page. */
type Mine = Readonly<{ hash: Hex; wallet: Address }>

function whenText(seconds: bigint): string {
  return new Intl.DateTimeFormat(undefined, WHEN).format(new Date(Number(seconds) * 1000))
}

// A token can report more decimal places than the share count can show: the page leaves the figure out then.
function sharesOf(gift: GiftView | undefined): string | null {
  if (gift === undefined) return null
  try {
    return sharesText(gift.amountRaw, gift.decimals)
  } catch {
    return null
  }
}

function certificateOf(gift: GiftView | undefined, readFailed: boolean): CertificateProps {
  if (gift === undefined) return { figure: { state: readFailed ? 'error' : 'loading' }, holding: 'TOKENIZED SHARES', worth: null, heldOn: 'BNB CHAIN' }
  const holding = `TOKENIZED SHARES OF ${tokenLabel(gift.name, gift.symbol).toUpperCase()}`
  const shares = sharesOf(gift)
  return { figure: shares === null ? { state: 'error' } : { state: 'ready', text: shares }, holding, worth: null, heldOn: 'BNB CHAIN' }
}

// The two ways a link can come without a key: with no # at all, or with a # whose key is not whole or not a key.
const KEY_WORDS = {
  none: { title: 'This link is missing its key.', text: 'The part after the # is the key that opens the gift. Paste the whole link from the message it came in, right to the end.' },
  cut: { title: "This link's key is cut short.", text: 'The part after the # is not complete. Paste the whole link from the message it came in, right to the end.' },
} as const

// The words for a gift nobody can open right now, or that is not there.
const CLOSED_WORDS: Record<Exclude<BnbGiftStanding, 'ready'> | 'missing', { title: string; text: string }> = {
  missing: { title: 'There is no gift here.', text: 'This link does not lead to a gift. Check that it was copied whole, or ask the sender for it again.' },
  claimed: { title: 'This gift has been opened.', text: 'Its shares have already gone to the person who opened it.' },
  refunded: { title: 'This gift went back to its sender.', text: 'Nobody opened it in time, and the sender took the shares back.' },
  expired: { title: 'This gift has run out.', text: 'Nobody opened it in time. Its sender can take the shares back.' },
  paused: {
    title: 'This gift cannot be opened right now.',
    text: "The stock's issuer is not letting this gift be released at the moment. The link keeps working until the gift runs out, so try again later.",
  },
}

/**
 * A BNB Chain gift's own page: a link of the shape /g/bnb/<number>#<key>, or the first form /g/<number>#<key>
 * that gifts made before links named their chain still wait behind. It reads the gift through Moi's server,
 * checks that the key in the link is the gift's key, opens the sender's note with it, says in plain words where
 * the gift stands, and lets the person it is for open it. Moi pays the network fee.
 */
export function BnbGiftPage({ giftId }: { giftId: string }) {
  const id = useMemo(() => BigInt(giftId), [giftId])
  // '' means this tab holds no key for the gift; null means the page has not looked yet, as on the server.
  const held = useSyncExternalStore(
    watchBnbKeys,
    () => bnbKeyFor(id) ?? '',
    () => null,
  )
  const clean = useSyncExternalStore(watchBnbKeys, bnbAddressBarIsClean, () => false)
  // A # with something after it that is not a whole key, as against a link with no # at all.
  const cutShort = useSyncExternalStore(
    watchBnbKeys,
    () => bnbKeyIsCutShort(id),
    () => false,
  )
  const [read, setRead] = useState<Read | null>(null)
  const [progress, setProgress] = useState<BnbClaimProgress>('idle')
  const [mine, setMine] = useState<Mine | null>(null)
  const key = held === null || held === '' ? undefined : held

  useEffect(() => {
    takeBnbKeyIn(id)
  }, [id])

  useEffect(() => {
    if (key === undefined) return
    let live = true
    const look = () => {
      void (async (): Promise<Read> => {
        try {
          const deps = { fetch: window.fetch.bind(window), origin: window.location.origin }
          const [loaded, block] = await Promise.all([loadGift(deps, id, key), bnbReader.getBlock({ blockTag: 'latest' })])
          return { kind: 'gift', loaded, chainNow: block.timestamp }
        } catch (error) {
          return error instanceof ClaimFlowError && NO_GIFT_CODES.has(error.code) ? { kind: 'missing' } : { kind: 'unreachable' }
        }
      })().then((result) => {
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
  }, [id, key])

  const onMine = useCallback(
    (hash: Hex, wallet: Address) => {
      setMine({ hash, wallet })
      setProgress('idle')
      // The gift is in their wallet, so the key has nothing left to open. It is erased from the tab.
      forgetBnbKey(id)
    },
    [id],
  )

  // While a claim is on its way the wait takes over the page, so it is brought into view: on a phone the button
  // that started it sits a screen below the top of the panel.
  const busy = progress !== 'idle' && mine === null
  useEffect(() => {
    if (!busy) return
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    document.getElementById('gift-title')?.closest('.desk')?.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' })
  }, [busy])

  const loaded = read?.kind === 'gift' ? read.loaded : undefined
  const view = loaded !== undefined && loaded.keyMatches ? loaded.gift : undefined
  const readFailed = read?.kind === 'missing' || read?.kind === 'unreachable'
  const step: ClaimGiftStep = mine !== null ? 'open' : busy ? 'opening' : 'sealed'
  const gift = <ClaimGift step={step} certificate={certificateOf(view, readFailed)} />
  const shares = sharesOf(view)
  const label = view === undefined ? 'a stock token' : tokenLabel(view.name, view.symbol)

  const finding = (
    <Desk kicker="A gift" gift={gift}>
      <h1 className="desk-title" id="gift-title">
        Finding your gift.
      </h1>
      <p className="desk-text" role="status">
        Reading it from the chain. This takes a moment.
      </p>
    </Desk>
  )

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
          {BNB_RECORD === undefined ? null : (
            <div>
              <dt>The transfer</dt>
              <dd>
                <a className="claim-link" href={`${BNB_RECORD.explorerTx}${mine.hash}`} target="_blank" rel="noreferrer">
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

  if (held === null) return finding

  if (key === undefined) {
    const words = cutShort ? KEY_WORDS.cut : KEY_WORDS.none
    return (
      <Desk kicker="A gift" gift={gift}>
        <h1 className="desk-title" id="gift-title">
          {words.title}
        </h1>
        <p className="desk-alert" role="status">
          {words.text}
        </p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose: every page runs one script policy, and a full page load gives the next page a fresh nonce and its own header, report only on /send and /sent (C35, V3-C98). */}
        <a className="btn btn-gold desk-action" href="/open">
          Paste your link
        </a>
      </Desk>
    )
  }

  if (read === null) return finding

  if (read.kind === 'missing') {
    const words = CLOSED_WORDS.missing
    return (
      <Desk kicker="A gift" gift={gift}>
        <h1 className="desk-title" id="gift-title">
          {words.title}
        </h1>
        <p className="desk-text">{words.text}</p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose: every page runs one script policy, and a full page load gives the next page a fresh nonce and its own header, report only on /send and /sent (C35, V3-C98). */}
        <a className="btn btn-line desk-action" href="/send">
          Send a gift of your own
        </a>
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

  if (view === undefined) {
    return (
      <Desk kicker="A gift" gift={gift}>
        <h1 className="desk-title" id="gift-title">
          This link&apos;s key does not fit this gift.
        </h1>
        <p className="desk-alert" role="status">
          Part of the link may have been cut off or changed. Ask the sender to send it again, whole.
        </p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose: every page runs one script policy, and a full page load gives the next page a fresh nonce and its own header, report only on /send and /sent (C35, V3-C98). */}
        <a className="btn btn-gold desk-action" href="/open">
          Paste your link
        </a>
      </Desk>
    )
  }

  const standing = bnbGiftStanding(view, read.chainNow)

  if (standing !== 'ready') {
    const words = CLOSED_WORDS[standing]
    return (
      <Desk kicker="A gift" gift={gift}>
        <h1 className="desk-title" id="gift-title">
          {words.title}
        </h1>
        <p className="desk-text">{words.text}</p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose: every page runs one script policy, and a full page load gives the next page a fresh nonce and its own header, report only on /send and /sent (C35, V3-C98). */}
        <a className="btn btn-line desk-action" href="/send">
          Send a gift of your own
        </a>
      </Desk>
    )
  }

  const note = loaded?.note ?? null
  const vault = vaultFor(BNB_CHAIN_ID)

  return (
    <Desk kicker="A gift for you" gift={gift}>
      {busy ? (
        <OpeningGift phase="sending" />
      ) : (
        <h1 className="desk-title" id="gift-title">
          {shares === null ? null : <strong>{shares} </strong>}
          tokenized shares of {label}
        </h1>
      )}

      {/* Hidden, not removed, while a claim is on its way: the sign-in panel inside is the one sending it. */}
      <div className="desk-rest" hidden={busy}>
        {note === null || note === '' ? null : (
          <figure className="gift-note">
            <figcaption>A note from the sender, for you alone</figcaption>
            <blockquote>{note}</blockquote>
          </figure>
        )}

        <dl className="gift-facts">
          <div>
            <dt>Waits until</dt>
            <dd>{whenText(view.expiry)}</dd>
          </div>
          <div>
            <dt>Held on</dt>
            <dd>BNB Chain</dd>
          </div>
        </dl>

        <p className="gift-terms">
          Until it is opened, these shares sit in Moi&rsquo;s vault on the chain, and the sender can take them back once it runs out. If nobody opens the gift by{' '}
          {whenText(view.expiry)}, the sender can take them back.
        </p>

        {clean && vault !== undefined ? (
          <BnbClaimPanel giftId={id} vault={vault} claimKey={key} publicClient={bnbReader} onProgress={setProgress} onMine={onMine} />
        ) : null}
      </div>
    </Desk>
  )
}
