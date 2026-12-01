'use client'

import { giftPath, type GiftRoute } from '@moi/base/link'
import dynamic from 'next/dynamic'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Address } from 'viem'
import { BNB_CHAIN_ID } from '@/lib/bnbChain.ts'
import { bnbGiftLink, bnbGiftPath } from '@/lib/bnbLink.ts'
import type { BnbSentReadings } from '@/lib/bnbSentRead.ts'
import { requestDecline, signDecline } from '@/lib/claimRequest.ts'
import { declineRefusal } from '@/lib/claimWords.ts'
import { sharesText } from '@/lib/giftView.ts'
import { waitMined } from '@/lib/sendChain.ts'
import { linkFor } from '@/lib/sendPorts.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { dropSent, type SentGift } from '@/lib/sentGifts.ts'
import type { ChainReading, SentReading } from '@/lib/sentRead.ts'
import {
  BACK_LOST_TOUCH,
  BASE_SENT_WORDS,
  BNB_SENT_WORDS,
  BNB_TAKE_BACK_WORDS,
  bnbFactsLine,
  bnbSentChip,
  bnbSentStanding,
  giftLabel,
  sentChip,
  TAKE_BACK_WORDS,
  takeBackAsk,
  type SentChip,
} from '@/lib/sentWords.ts'
import { bnbRefundCall, bnbTakeBackWay, closeCall, declineCall, refundCall, takeBackWay, type WalletCall } from '@/lib/takeBack.ts'
import { vaultByAddress, VAULTS } from '@/lib/vaults.ts'
// By path, not "@/": the older tests that draw these rows stub only the "@/" modules they know.
import { useKeeperWorking } from '../../lib/keeperHealth.ts'
import { NOT_FROM_THIS_WALLET, VaultSentRow } from './VaultSentRow.tsx'

// The wallet part is a large download, and most visits to this page only read and copy.
const SentWallet = dynamic(() => import('./SentWallet.tsx').then((module) => module.SentWallet), {
  ssr: false,
  loading: () => (
    <p className="sent-said" role="status">
      Getting wallets ready.
    </p>
  ),
})

const DAY = { day: 'numeric', month: 'long', year: 'numeric' } as const
const UNCHECKED: SentChip = { text: 'Could not check', tone: 'over' }
const nothingToWatch = () => () => undefined

export { NOT_FROM_THIS_WALLET }
/** Said of a gift the first BNB Chain site made, once it has been opened or taken back: this site never edits those. */
export const OLD_SITE_ENDED = 'Made on the old Moi site. It has ended, so there is nothing left to do here.'

const dayText = (seconds: number | bigint) => new Intl.DateTimeFormat(undefined, DAY).format(new Date(Number(seconds) * 1000))

type Back =
  | Readonly<{ step: 'idle' }>
  | Readonly<{ step: 'asking' }>
  | Readonly<{ step: 'sending' }>
  | Readonly<{ step: 'wallet'; call: WalletCall; must: Address | null; why: string | null }>
  | Readonly<{ step: 'said'; text: string }>

/**
 * One gift this browser sent, as its chain's vault holds it now: what it is, where it stands, its link while it
 * can still be opened, and the way to take it back while that is still possible. BNB Chain's vault has its own
 * states and its own single door back, so its gifts get their own row, and a gift in a version 3 vault has the
 * row of VaultSentRow, on both chains.
 */
export function SentRow({ sent, chainRead, fromOldSite, onChanged }: { sent: SentGift; chainRead: ChainReading | undefined; fromOldSite: boolean; onChanged: () => void }) {
  if (sent.vault !== undefined && vaultByAddress(sent.chainId, sent.vault)?.generation === 'v3') {
    return <VaultSentRow sent={sent} readings={chainRead?.chain === 'v3' ? chainRead.readings : undefined} onChanged={onChanged} />
  }
  if (sent.chainId === BNB_CHAIN_ID) {
    return <BnbSentRow sent={sent} readings={chainRead?.chain === 'bnb' ? chainRead.readings : undefined} fromOldSite={fromOldSite} onChanged={onChanged} />
  }
  const readings = chainRead?.chain === 'base' ? chainRead.readings : undefined
  return <BaseSentRow sent={sent} reading={readings?.byId.get(sent.giftId)} chainNow={readings?.chainNow} vault={readings?.vault} onChanged={onChanged} />
}

function BaseSentRow({ sent, reading, chainNow, vault, onChanged }: { sent: SentGift; reading: SentReading | undefined; chainNow: bigint | undefined; vault: Address | undefined; onChanged: () => void }) {
  const [back, setBack] = useState<Back>({ step: 'idle' })
  const [copied, setCopied] = useState<'no' | 'yes' | 'by_hand'>('no')
  const timer = useRef<number | null>(null)
  const origin = useSyncExternalStore(
    nothingToWatch,
    () => window.location.origin,
    () => '',
  )
  const route = useMemo<GiftRoute | null>(() => {
    try {
      const made = { chainId: sent.chainId, giftId: BigInt(sent.giftId) } as GiftRoute
      giftPath(made)
      return made
    } catch {
      return null
    }
  }, [sent.chainId, sent.giftId])
  const keeperWorking = useKeeperWorking([sent.chainId])

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  const record = VAULTS.find((entry) => entry.chainId === sent.chainId)
  const chain = record?.chain ?? 'another chain'
  // A gift on a test network says so: nobody should take a practice gift for one that holds real stock.
  const where = record === undefined || record.live ? chain : `${record.chain}, ${record.network}`
  // A record is believed only when the vault's gift has the same sender: an id alone could be someone else's gift.
  const ours = reading !== undefined && reading.gift.sender.toLowerCase() === sent.sender.toLowerCase() ? reading : undefined
  const chip = ours === undefined || chainNow === undefined ? UNCHECKED : sentChip(ours.gift, chainNow)
  const notOurs = reading !== undefined && chainNow !== undefined && ours === undefined
  const way = ours === undefined || chainNow === undefined || vault === undefined || route === null ? null : takeBackWay(ours.gift, sent.claimKey !== null, chainNow)
  const link = sent.claimKey === null || route === null || origin === '' ? null : linkFor(origin, route, sent.claimKey)
  const open = ours !== undefined && chip.tone === 'waiting'
  const shares = ours === undefined || ours.sharesPerSlot === null || ours.decimals === null ? null : sharesText(ours.sharesPerSlot, ours.decimals)

  const copy = async () => {
    if (link === null) return
    try {
      await navigator.clipboard.writeText(link)
      setCopied('yes')
      if (timer.current !== null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied('no'), 2_000)
    } catch {
      // The browser would not copy, so the link is shown for the sender to copy by hand.
      setCopied('by_hand')
    }
  }

  const takeBack = async () => {
    if (way === null || vault === undefined || route === null) return
    if (way === 'close') return setBack({ step: 'wallet', call: closeCall(vault, route.giftId), must: sent.sender, why: null })
    if (way === 'refund') return setBack({ step: 'wallet', call: refundCall(vault, route.giftId), must: null, why: null })
    if (sent.claimKey === null) return
    setBack({ step: 'sending' })
    const answer = await requestDecline(sent.claimKey, route, vault)
    if (answer.kind === 'relayed') {
      await waitMined(sent.chainId, answer.hash)
      setBack({ step: 'idle' })
      onChanged()
      return
    }
    if (answer.kind === 'refused' && answer.code === 'gas_not_sponsored') {
      const signature = await signDecline(sent.claimKey, route, vault)
      setBack({ step: 'wallet', call: declineCall(vault, route.giftId, signature), must: null, why: 'Moi does not pay the network fee for a gift this small. Your own wallet can take it back.' })
      return
    }
    setBack({ step: 'said', text: answer.kind === 'refused' ? declineRefusal(answer.code).text : BACK_LOST_TOUCH.text })
  }

  return (
    <li className="sent-row" data-tone={chip.tone}>
      <span className="sent-ticker" aria-hidden="true">
        {sent.ticker === '' ? '?' : sent.ticker}
      </span>
      <div className="sent-main">
        <p className="sent-name">
          {giftLabel(sent)}
          <span className="sent-chip" data-tone={chip.tone}>
            {chip.text}
          </span>
        </p>
        <p className="sent-facts">
          {shares === null ? null : `${shares} shares${sent.people > 1 ? ' each' : ''} · `}
          {dollarsText(BigInt(sent.usdcIn))} {sent.people === 1 ? 'for one friend' : `between ${sent.people.toLocaleString('en-US')} people`} · sent {dayText(sent.madeAt)} on {where}
        </p>
        {open && ours !== undefined ? <p className="sent-facts">{BASE_SENT_WORDS.waits(dayText(ours.gift.expiry), keeperWorking)}</p> : null}
        {ours !== undefined && chip.tone === 'over' ? <p className="sent-facts">{BASE_SENT_WORDS.ranOut(keeperWorking)}</p> : null}
        {reading === undefined || chainNow === undefined ? <p className="sent-facts">The chain did not answer for this one. Look again in a minute.</p> : null}
        {notOurs ? <p className="sent-facts">{NOT_FROM_THIS_WALLET}</p> : null}

        <div className="sent-actions">
          {open && link !== null ? (
            <button type="button" className="sent-link" onClick={() => void copy()}>
              {copied === 'yes' ? 'Copied' : 'Copy the link'}
            </button>
          ) : null}
          {link === null ? null : (
            // The whole link, key included: a gift page without its key can only say the key is missing. A plain anchor,
            // because a full page load gives the gift page a fresh nonce under the enforced policy, where a move inside
            // the app would keep this page's report-only header (C35, V3-C98).
            <a className="sent-link" href={link}>
              See its page
            </a>
          )}
          {way !== null && back.step === 'idle' ? (
            <button type="button" className="sent-link" onClick={() => setBack({ step: 'asking' })}>
              {TAKE_BACK_WORDS[way].offer}
            </button>
          ) : null}
          {sent.final !== null || notOurs ? (
            <button type="button" className="sent-link" onClick={() => void dropSent(sent.chainId, sent.giftId, sent.vault)}>
              Remove from this list
            </button>
          ) : null}
        </div>

        {copied === 'by_hand' && link !== null ? (
          <p className="sent-byhand">
            This browser would not copy it. Select it here: <code>{link}</code>
          </p>
        ) : null}
        {open && sent.claimKey === null ? <p className="sent-facts">This browser no longer holds this gift&rsquo;s link.</p> : null}

        {way !== null && (back.step === 'asking' || back.step === 'sending') ? (
          <div className="sent-ask">
            <p>{takeBackAsk(way, keeperWorking)}</p>
            <button type="button" className="btn btn-small btn-dark" disabled={back.step === 'sending'} onClick={() => void takeBack()}>
              {back.step === 'sending' ? 'Taking it back' : TAKE_BACK_WORDS[way].yes}
            </button>
            <button type="button" className="sent-link" disabled={back.step === 'sending'} onClick={() => setBack({ step: 'idle' })}>
              Leave it
            </button>
          </div>
        ) : null}
        {way !== null && back.step === 'wallet' ? (
          <>
            {back.why === null ? null : <p className="sent-facts">{back.why}</p>}
            <SentWallet
              chainId={sent.chainId}
              chain={chain}
              call={back.call}
              must={back.must}
              coin={record?.feeCoin ?? "the chain's coin"}
              yes={TAKE_BACK_WORDS[way].yes}
              onDone={() => {
                setBack({ step: 'idle' })
                onChanged()
              }}
              onCancel={() => setBack({ step: 'idle' })}
            />
          </>
        ) : null}
        <div role="status">{back.step === 'said' ? <p className="sent-alert">{back.text}</p> : null}</div>
      </div>
    </li>
  )
}

type BnbBack = 'idle' | 'asking' | 'wallet'

// A link needs an https origin, or localhost in development; where it cannot be written there is no link to copy.
function bnbLinkOrNull(origin: string, giftId: bigint | null, claimKey: SentGift['claimKey']): string | null {
  if (giftId === null || claimKey === null || origin === '') return null
  try {
    return bnbGiftLink(origin, giftId, claimKey)
  } catch {
    return null
  }
}

/**
 * One BNB Chain gift: read from the BNB vault, with its own states. A gift that ran out is taken back with the
 * vault's one door, refund, which any wallet may send and which pays the sender.
 */
function BnbSentRow({ sent, readings, fromOldSite, onChanged }: { sent: SentGift; readings: BnbSentReadings | undefined; fromOldSite: boolean; onChanged: () => void }) {
  const [back, setBack] = useState<BnbBack>('idle')
  const [copied, setCopied] = useState<'no' | 'yes' | 'by_hand'>('no')
  const timer = useRef<number | null>(null)
  const origin = useSyncExternalStore(
    nothingToWatch,
    () => window.location.origin,
    () => '',
  )
  const giftId = useMemo(() => {
    try {
      const id = BigInt(sent.giftId)
      bnbGiftPath(id)
      return id
    } catch {
      return null
    }
  }, [sent.giftId])

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  const record = VAULTS.find((entry) => entry.chainId === BNB_CHAIN_ID)
  const chain = record?.chain ?? 'BNB Chain'
  const coin = record?.feeCoin ?? 'BNB'
  const gift = readings?.byId.get(sent.giftId)
  // A record is believed only when the vault's gift has the same sender: an id alone could be someone else's gift.
  const ours = gift !== undefined && gift.sender.toLowerCase() === sent.sender.toLowerCase() ? gift : undefined
  const chainNow = readings?.chainNow
  const checked = ours !== undefined && chainNow !== undefined ? { gift: ours, now: chainNow } : undefined
  const standing = checked === undefined ? null : bnbSentStanding(checked.gift, checked.now)
  const chip = checked === undefined ? UNCHECKED : bnbSentChip(checked.gift, checked.now)
  const way = checked === undefined || giftId === null ? null : bnbTakeBackWay(checked.gift, checked.now)
  const open = standing === 'waiting'
  const notOurs = gift !== undefined && chainNow !== undefined && ours === undefined
  const ended = standing === 'opened' || standing === 'back'
  const link = bnbLinkOrNull(origin, giftId, sent.claimKey)

  const copy = async () => {
    if (link === null) return
    try {
      await navigator.clipboard.writeText(link)
      setCopied('yes')
      if (timer.current !== null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied('no'), 2_000)
    } catch {
      // The browser would not copy, so the link is shown for the sender to copy by hand.
      setCopied('by_hand')
    }
  }

  return (
    <li className="sent-row" data-tone={chip.tone}>
      <span className="sent-ticker" aria-hidden="true">
        {sent.ticker === '' ? '?' : sent.ticker}
      </span>
      <div className="sent-main">
        <p className="sent-name">
          {giftLabel(sent)}
          <span className="sent-chip" data-tone={chip.tone}>
            {chip.text}
          </span>
        </p>
        <p className="sent-facts">{bnbFactsLine(sent.usdcIn, dayText(sent.madeAt), chain)}</p>
        {open && checked !== undefined ? <p className="sent-facts">{BNB_SENT_WORDS.waits(dayText(checked.gift.expiry))}</p> : null}
        {standing === 'ran_out' ? <p className="sent-facts">{BNB_SENT_WORDS.ranOut}</p> : null}
        {gift === undefined || chainNow === undefined ? <p className="sent-facts">The chain did not answer for this one. Look again in a minute.</p> : null}
        {notOurs ? <p className="sent-facts">{NOT_FROM_THIS_WALLET}</p> : null}
        {fromOldSite && ended ? <p className="sent-facts">{OLD_SITE_ENDED}</p> : null}

        <div className="sent-actions">
          {open && link !== null ? (
            <button type="button" className="sent-link" onClick={() => void copy()}>
              {copied === 'yes' ? 'Copied' : 'Copy the link'}
            </button>
          ) : null}
          {link === null ? null : (
            // The whole link, key included: a gift page without its key can only say the key is missing. A plain anchor,
            // because a full page load gives the gift page a fresh nonce under the enforced policy, where a move inside
            // the app would keep this page's report-only header (C35, V3-C98).
            <a className="sent-link" href={link}>
              See its page
            </a>
          )}
          {way !== null && back === 'idle' ? (
            <button type="button" className="sent-link" onClick={() => setBack('asking')}>
              {BNB_TAKE_BACK_WORDS.offer}
            </button>
          ) : null}
          {(sent.final !== null || notOurs) && !fromOldSite ? (
            <button type="button" className="sent-link" onClick={() => void dropSent(sent.chainId, sent.giftId, sent.vault)}>
              Remove from this list
            </button>
          ) : null}
        </div>

        {copied === 'by_hand' && link !== null ? (
          <p className="sent-byhand">
            This browser would not copy it. Select it here: <code>{link}</code>
          </p>
        ) : null}
        {open && sent.claimKey === null ? <p className="sent-facts">This browser no longer holds this gift&rsquo;s link.</p> : null}

        {way !== null && back === 'asking' ? (
          <div className="sent-ask">
            <p>{BNB_TAKE_BACK_WORDS.ask}</p>
            <button type="button" className="btn btn-small btn-dark" onClick={() => setBack('wallet')}>
              {BNB_TAKE_BACK_WORDS.yes}
            </button>
            <button type="button" className="sent-link" onClick={() => setBack('idle')}>
              Leave it
            </button>
          </div>
        ) : null}
        {way !== null && back === 'wallet' && readings !== undefined && giftId !== null ? (
          <SentWallet
            chainId={BNB_CHAIN_ID}
            chain={chain}
            call={bnbRefundCall(readings.vault, giftId)}
            must={null}
            coin={coin}
            yes={BNB_TAKE_BACK_WORDS.yes}
            onDone={() => {
              setBack('idle')
              onChanged()
            }}
            onCancel={() => setBack('idle')}
          />
        ) : null}
      </div>
    </li>
  )
}
