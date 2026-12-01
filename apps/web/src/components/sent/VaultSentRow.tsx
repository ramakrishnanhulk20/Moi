'use client'

import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import dynamic from 'next/dynamic'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { BaseError, decodeErrorResult, type Address, type Hex, type PublicClient } from 'viem'
import { bnbReader } from '@/lib/bnbChain.ts'
import { declineRefusal } from '@/lib/claimWords.ts'
import { sharesText } from '@/lib/giftView.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { dropSent, type FinalState, type SentGift } from '@/lib/sentGifts.ts'
import type { VaultSentReadings } from '@/lib/sentRead.ts'
import { BACK_LOST_TOUCH, giftLabel, keeperLine, VAULT_SENT_WORDS, VAULT_TAKE_BACK_WORDS, vaultBackRevertWords, vaultSentChip, vaultWayNote, whoPaysLine, type SentChip } from '@/lib/sentWords.ts'
import { closeCall, refundCall, slotSponsored, takeBackCall, VAULT_WAYS, vaultTakeBackWays, type VaultTakeBackWay, type WalletCall } from '@/lib/takeBack.ts'
import { vaultByAddress } from '@/lib/vaults.ts'
// Imported by path, not "@/": the sent page's older tests stub only the "@/" modules they know, and these five load
// with the real file wherever the row is drawn.
import { readerFor } from '../../lib/giftRead.ts'
import { vaultGiftLink } from '../../lib/giftLink.ts'
import { useKeeperWorking } from '../../lib/keeperHealth.ts'
import { requestVaultDecline } from '../../lib/vaultClaimRequest.ts'
import { confirmVaultDecline, confirmVaultTakeBack, giftIdInRange, v3VaultAddress, type VaultChainId, type VaultReader } from '../../lib/vaultGiftRead.ts'
import type { RevertNamer } from './SentWallet.tsx'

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
const NO_LINK = "This browser no longer holds this gift's link."
const nothingToWatch = () => () => undefined

/** Said of a row whose chain answered, and holds no gift with this number from the wallet that made it. */
export const NOT_FROM_THIS_WALLET = 'The chain shows no gift with this number from this wallet. If you sent it from another browser or wallet, look there.'

const dayText = (seconds: number | bigint) => new Intl.DateTimeFormat(undefined, DAY).format(new Date(Number(seconds) * 1000))

/** Where one version 3 gift is: its chain, its vault as the registry holds it, and its number. */
export type VaultPlace = Readonly<{ chainId: VaultChainId; vault: Address; giftId: bigint }>

/** The place a saved gift names, or null when it is not a gift in one of Moi's version 3 vaults. */
export function placeOf(sent: Pick<SentGift, 'chainId' | 'vault' | 'giftId'>): VaultPlace | null {
  const { chainId } = sent
  const vault = v3VaultAddress(chainId, sent.vault)
  if (vault === null || (chainId !== 8453 && chainId !== 56) || !/^[1-9][0-9]{0,77}$/.test(sent.giftId)) return null
  const giftId = BigInt(sent.giftId)
  return giftIdInRange(giftId) ? { chainId, vault, giftId } : null
}

type WalletWay = Exclude<VaultTakeBackWay, 'moi_decline'>

/**
 * The call a wallet sends for a way, and the one wallet the vault takes it from. takeBack and close are the sending
 * wallet's alone; refund is open to any wallet, so its `must` is null. Throws RangeError as the call builders do.
 */
export function walletBack(way: WalletWay, place: VaultPlace, sender: Address): Readonly<{ call: WalletCall; must: Address | null }> {
  const call = way === 'take_back' ? takeBackCall(place.chainId, place.vault, place.giftId) : way === 'close' ? closeCall(place.chainId, place.vault, place.giftId) : refundCall(place.chainId, place.vault, place.giftId)
  return { call, must: VAULT_WAYS[way].payer === 'sender' ? sender : null }
}

// How each way ends the gift, as the saved list names it.
const ENDS_AS: Readonly<Record<VaultTakeBackWay, FinalState>> = Object.freeze({ moi_decline: 'declined', take_back: 'taken_back', close: 'closed', refund: 'refunded' })

/** How Moi's paid hand-back ended: 'unseen' when Moi said it sent it and the page could not see it land. */
export type MoiBackResult = Readonly<{ kind: 'confirmed' }> | Readonly<{ kind: 'unseen' }> | Readonly<{ kind: 'not_sponsored' }> | Readonly<{ kind: 'refused'; text: string }>

/**
 * Asks Moi to hand a personal gift back to its sender and pay the fee, then waits for the vault's own GiftDeclined for
 * this gift and sender. 'not_sponsored' is Moi saying it does not cover a gift this small. 'refused' is every other
 * refusal, a hand-back mined and undone, and no answer from Moi at all. After any answer but 'confirmed' the row offers
 * the sender's own wallet. The request signs with the key itself, so the key never leaves the browser. Never throws. `reader` is Moi's
 * reader for the chain, handed in by tests.
 */
export async function runMoiHandBack(run: Readonly<{ place: VaultPlace; claimKey: Hex; sender: Address; onConfirming?: () => void; reader?: VaultReader }>): Promise<MoiBackResult> {
  const { place } = run
  const answer = await requestVaultDecline(run.claimKey, place.chainId, place.vault, place.giftId)
  if (answer.kind === 'refused') return answer.code === 'gas_not_sponsored' ? { kind: 'not_sponsored' } : { kind: 'refused', text: declineRefusal(answer.code).text }
  if (answer.kind === 'unreachable') return { kind: 'refused', text: BACK_LOST_TOUCH.text }
  run.onConfirming?.()
  const landed = await confirmVaultDecline(place.chainId, place.vault, answer.hash, { giftId: place.giftId, sender: run.sender }, run.reader)
  if (landed.kind === 'confirmed') return { kind: 'confirmed' }
  if (landed.kind === 'failed') return { kind: 'refused', text: declineRefusal('relay_failed:reverted').text }
  return { kind: 'unseen' }
}

/**
 * Whether a take-back the sender's wallet sent counts: only when the vault wrote the event that way ends in
 * (VAULT_WAYS), for this gift and this sender, in a receipt from Moi's reader. A transaction that merely did not
 * revert is 'unseen' until then. 'failed' is a transaction that was mined and undone. Never throws.
 */
export async function confirmWalletBack(run: Readonly<{ way: WalletWay; place: VaultPlace; sender: Address; hash: Hex; reader?: VaultReader }>): Promise<'confirmed' | 'unseen' | 'failed'> {
  const { event } = VAULT_WAYS[run.way]
  if (event === 'GiftDeclined') return 'unseen'
  const landed = await confirmVaultTakeBack(run.place.chainId, run.place.vault, run.hash, { giftId: run.place.giftId, sender: run.sender, event }, run.reader)
  return landed.kind === 'confirmed' ? 'confirmed' : landed.kind === 'failed' ? 'failed' : 'unseen'
}

/**
 * Names a version 3 vault's own error for a call it undid, by running the call again unsent at the block it failed
 * in and decoding the answer with that vault's ABI (Base's or BNB Chain's). Only the name leaves: the row has its own
 * words for each one. `reader` is for tests; the row always asks Moi's own reader for the chain.
 */
export function vaultRevertNamer(chainId: VaultChainId, reader?: Pick<PublicClient, 'call'>): RevertNamer {
  const abi = chainId === 56 ? bStockGiftVaultAbi : b20GiftVaultAbi
  return async (from, call, blockNumber) => {
    const client = reader ?? (chainId === 56 ? bnbReader() : readerFor(chainId))
    if (client === undefined) return undefined
    try {
      await client.call({ account: from, to: call.to, data: call.data, blockNumber })
      return undefined
    } catch (error) {
      if (!(error instanceof BaseError)) return undefined
      const inner = error.walk() as { data?: unknown }
      const data = typeof inner.data === 'object' && inner.data !== null ? (inner.data as { data?: unknown }).data : inner.data
      if (typeof data !== 'string' || !data.startsWith('0x')) return undefined
      try {
        return decodeErrorResult({ abi, data: data as Hex }).errorName
      } catch {
        return undefined
      }
    }
  }
}

/**
 * Takes a gift off this browser's sent list. The vault goes with it: gift 41 of one vault is not gift 41 of another, so
 * a version 3 gift's line must never remove the first vault's line with the same number.
 */
export function removeFromList(sent: Pick<SentGift, 'chainId' | 'giftId' | 'vault'>): boolean {
  return dropSent(sent.chainId, sent.giftId, sent.vault)
}

/** Where the take-back stands. 'ended' keeps the row quiet from the vault's event until the next read arrives. */
export type Back =
  | Readonly<{ step: 'idle' }>
  | Readonly<{ step: 'asking' }>
  | Readonly<{ step: 'sending' }>
  | Readonly<{ step: 'wallet'; call: WalletCall; must: Address | null }>
  | Readonly<{ step: 'confirming' }>
  | Readonly<{ step: 'said'; text: string; alert: boolean }>
  | Readonly<{ step: 'ended'; final: FinalState }>

// A link needs an https origin, or localhost in development; where it cannot be written there is no link to copy.
function linkOrNull(origin: string, place: VaultPlace | null, claimKey: Hex | null): string | null {
  if (place === null || claimKey === null || origin === '') return null
  try {
    return vaultGiftLink(origin, place.chainId, place.vault, place.giftId, claimKey)
  } catch {
    return null
  }
}

/**
 * One gift in a version 3 vault, on Base or BNB Chain: what it is, where it stands, its link while it can still be
 * opened, and the ways back while one exists. A personal gift goes back by Moi's paid hand-back when this browser holds
 * its key and Moi covers the fee, and by the sending wallet otherwise, or once Moi turns the hand-back down, does not
 * answer, or sends it without the page seeing it land; a drop is closed by the sending wallet; a gift that ran out is brought back by any wallet. Each way says
 * before the tap who pays, and counts only when the vault writes its own event. `begin` is where a test starts the
 * row; the page never sets it.
 */
export function VaultSentRow({ sent, readings, onChanged, begin }: { sent: SentGift; readings: VaultSentReadings | undefined; onChanged: () => void; begin?: Readonly<{ back?: Back; fellBack?: boolean }> }) {
  const [back, setBack] = useState<Back>(begin?.back ?? { step: 'idle' })
  // True once Moi did not hand the gift back, for any reason: the way after Moi's is then the one offered, because the
  // sending wallet's own way needs nothing from Moi.
  const [fellBack, setFellBack] = useState(begin?.fellBack ?? false)
  // Moi's words for why it did not, kept above the wallet's offer so the sender knows why a wallet now opens.
  const [refusal, setRefusal] = useState<string | null>(null)
  // True once Moi said it sent the hand-back and the page could not see it land. The sending wallet is still offered:
  // its call runs unsent first and stops on GiftNotOpen, so a hand-back that did land costs the sender nothing.
  const [unseen, setUnseen] = useState(false)
  const [copied, setCopied] = useState<'no' | 'yes' | 'by_hand'>('no')
  const timer = useRef<number | null>(null)
  const origin = useSyncExternalStore(
    nothingToWatch,
    () => window.location.origin,
    () => '',
  )
  const keeperWorking = useKeeperWorking([sent.chainId])

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  const place = placeOf(sent)
  const record = vaultByAddress(sent.chainId, sent.vault)
  const chain = record?.chain ?? 'another chain'
  const coin = record?.feeCoin ?? "the chain's coin"
  // A gift on a test network says so: nobody should take a practice gift for one that holds real stock.
  const where = record === null || record.live ? chain : `${record.chain}, ${record.network}`
  const snapshot = readings?.byId.get(sent.giftId)
  // A record is believed only when the vault's gift has the same sender: an id alone could be someone else's gift.
  const ours = snapshot !== undefined && snapshot.gift.sender.toLowerCase() === sent.sender.toLowerCase() ? snapshot : undefined
  const notOurs = snapshot !== undefined && ours === undefined
  const chip = ours === undefined ? UNCHECKED : vaultSentChip(ours)
  const open = ours !== undefined && chip.tone === 'waiting'
  const holdsKey = sent.claimKey !== null
  const isDrop = ours !== undefined && ours.gift.slots > 1
  const ways = ours === undefined || place === null ? [] : vaultTakeBackWays(ours.gift, { holdsKey, sponsored: slotSponsored(sent), chainNow: ours.chainNow, isDrop })
  const offered = (fellBack ? ways[1] : undefined) ?? ways[0] ?? null
  const note = fellBack ? (refusal === null && !unseen ? VAULT_SENT_WORDS.notSponsored : VAULT_SENT_WORDS.fellBack) : vaultWayNote(ways, { holdsKey, isDrop })
  const link = linkOrNull(origin, place, sent.claimKey)
  const shares = ours === undefined || ours.sharesPerSlot === null || ours.token.decimals === null ? null : sharesText(ours.sharesPerSlot, ours.token.decimals)
  const keeper = ours === undefined ? null : keeperLine(sent, ours.gift, ours.chainNow, dayText(ours.gift.expiry), isDrop, keeperWorking)
  const endedAs: FinalState | null = back.step === 'ended' ? back.final : (sent.final ?? (ours?.gift.state === 'TakenBack' ? 'taken_back' : null))
  const beforeSend = back.step === 'idle' || back.step === 'asking' || back.step === 'sending' || back.step === 'wallet'
  const showWay = offered !== null && beforeSend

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

  const handBack = async () => {
    if (place === null || sent.claimKey === null) return
    setBack({ step: 'sending' })
    const result = await runMoiHandBack({ place, claimKey: sent.claimKey, sender: sent.sender, onConfirming: () => setBack({ step: 'confirming' }) })
    if (result.kind === 'confirmed') {
      setBack({ step: 'ended', final: ENDS_AS.moi_decline })
      onChanged()
    } else if (result.kind === 'not_sponsored') {
      setFellBack(true)
      setBack({ step: 'idle' })
    } else if (result.kind === 'unseen') {
      setFellBack(true)
      setUnseen(true)
      setBack({ step: 'idle' })
      // Read again so a hand-back that has landed by now ends the row instead of offering the wallet.
      onChanged()
    } else {
      setFellBack(true)
      setRefusal(result.text)
      setBack({ step: 'idle' })
      // Read again so a gift that was opened or ended meanwhile offers no wallet call the vault would refuse.
      onChanged()
    }
  }

  const walletSent = async (way: WalletWay, hash: Hex) => {
    if (place === null) return
    setBack({ step: 'confirming' })
    const result = await confirmWalletBack({ way, place, sender: sent.sender, hash })
    if (result === 'confirmed') {
      setBack({ step: 'ended', final: ENDS_AS[way] })
      onChanged()
    } else if (result === 'failed') {
      setBack({ step: 'said', text: vaultBackRevertWords(undefined), alert: true })
    } else {
      setBack({ step: 'said', text: VAULT_SENT_WORDS.notConfirmed, alert: false })
    }
  }

  const yes = () => {
    if (offered === null || place === null) return
    if (offered === 'moi_decline') {
      void handBack()
      return
    }
    try {
      setBack({ step: 'wallet', ...walletBack(offered, place, sent.sender) })
    } catch {
      setBack({ step: 'said', text: vaultBackRevertWords(undefined), alert: true })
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
        <p className="sent-facts">
          {shares === null ? null : `${shares} shares${sent.people > 1 ? ' each' : ''} · `}
          {dollarsText(BigInt(sent.usdcIn))} {sent.people === 1 ? 'for one friend' : `between ${sent.people.toLocaleString('en-US')} people`} · sent {dayText(sent.madeAt)} on {where}
        </p>
        {open && ours !== undefined ? <p className="sent-facts">Waits until {dayText(ours.gift.expiry)}.</p> : null}
        {keeper === null ? null : <p className="sent-facts">{keeper}</p>}
        {endedAs === 'taken_back' ? <p className="sent-facts">{VAULT_SENT_WORDS.takenBack}</p> : null}
        {snapshot === undefined ? <p className="sent-facts">The chain did not answer for this one. Look again in a minute.</p> : null}
        {notOurs ? <p className="sent-facts">{NOT_FROM_THIS_WALLET}</p> : null}
        {refusal !== null && beforeSend ? (
          <p className="sent-alert" role="alert">
            {refusal}
          </p>
        ) : null}
        {unseen && open && beforeSend ? (
          <p className="sent-facts" role="status">
            {VAULT_SENT_WORDS.notConfirmed}
          </p>
        ) : null}
        {showWay && note !== null ? <p className="sent-facts">{note}</p> : null}
        {open && !holdsKey && note === null ? <p className="sent-facts">{NO_LINK}</p> : null}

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
          {offered !== null && back.step === 'idle' ? (
            <button type="button" className="sent-link" onClick={() => setBack({ step: 'asking' })}>
              {VAULT_TAKE_BACK_WORDS[offered].offer}
            </button>
          ) : null}
          {sent.final !== null || notOurs ? (
            <button type="button" className="sent-link" onClick={() => void removeFromList(sent)}>
              Remove from this list
            </button>
          ) : null}
        </div>
        {showWay ? <p className="sent-facts">{whoPaysLine(offered, coin)}</p> : null}

        {copied === 'by_hand' && link !== null ? (
          <p className="sent-byhand">
            This browser would not copy it. Select it here: <code>{link}</code>
          </p>
        ) : null}

        {offered !== null && (back.step === 'asking' || back.step === 'sending') ? (
          <div className="sent-ask">
            <p>{VAULT_TAKE_BACK_WORDS[offered].ask}</p>
            <button type="button" className="btn btn-small btn-dark" disabled={back.step === 'sending'} onClick={yes}>
              {back.step === 'sending' ? 'Taking it back' : VAULT_TAKE_BACK_WORDS[offered].yes}
            </button>
            <button type="button" className="sent-link" disabled={back.step === 'sending'} onClick={() => setBack({ step: 'idle' })}>
              Leave it
            </button>
          </div>
        ) : null}
        {offered !== null && offered !== 'moi_decline' && back.step === 'wallet' && place !== null ? (
          <SentWallet
            chainId={place.chainId}
            chain={chain}
            call={back.call}
            must={back.must}
            coin={coin}
            yes={VAULT_TAKE_BACK_WORDS[offered].yes}
            personal={offered === 'take_back'}
            revertNamer={vaultRevertNamer(place.chainId)}
            onDone={(hash) => void walletSent(offered, hash)}
            onCancel={() => setBack({ step: 'idle' })}
          />
        ) : null}
        <div role="status">
          {back.step === 'confirming' ? <p className="sent-facts">{VAULT_SENT_WORDS.confirming}</p> : null}
          {back.step === 'said' ? <p className={back.alert ? 'sent-alert' : 'sent-facts'}>{back.text}</p> : null}
        </div>
      </div>
    </li>
  )
}
