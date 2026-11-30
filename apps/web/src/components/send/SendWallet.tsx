'use client'

import type { GiftRoute } from '@moi/base/link'
import { usePrivy } from '@privy-io/react-auth'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { formatUnits, getAddress, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { OwnWallet } from '@/components/wallet/OwnWallet.tsx'
import { usePayingWallet } from '@/components/wallet/usePayingWallet.ts'
import { AUTO_CHECK_PAUSE_MS, shouldAutoCheck } from '@/lib/autoCheck.ts'
import { usdtForDollars } from '@/lib/bnbAfford.ts'
import { bnbBuyPorts, bnbBuyWallet, runBnbBuy, type BnbBuyOutcome, type BnbBuyWallet } from '@/lib/bnbBuyRun.ts'
import { bnbBuyWords } from '@/lib/bnbBuyWords.ts'
import { BNB_CHAIN_ID, bnbReader } from '@/lib/bnbChain.ts'
import { recoverBnbGift, bnbStore } from '@/lib/bnbSendRun.ts'
import {
  BNB_AFFORD_WORDS,
  BNB_BASE_ONLY_WORDS,
  BNB_CHECKING_WORDS,
  BNB_NO_BALANCES_WORDS,
  BNB_NO_PRICE_WORDS,
  BNB_WALLET_WORDS,
  bnbBuyRowLabel,
} from '@/lib/bnbSendWords.ts'
import { liveBuyPorts, type BuyPorts } from '@/lib/buyPorts.ts'
import { runBaseBuy, type BaseBuyOutcome, type BuyRow } from '@/lib/buyRun.ts'
import { FALLBACK_WORDS } from '@/lib/buyWords.ts'
import type { RefusalWords } from '@/lib/claimWords.ts'
import { chainTime, vaultFor } from '@/lib/giftRead.ts'
import { askOf, intentOf, livePorts, liveRecovery } from '@/lib/sendPorts.ts'
import { settleMaking } from '@/lib/sendRecovery.ts'
import { applyEvent, newSheet, runSend, type SendEvent, type SendJob, type SendOutcome, type SendStopped, type Sheet } from '@/lib/sendRun.ts'
import {
  PRICE_MOVED,
  applyBnbBuyEvent,
  applyBuyRow,
  baseBuySheet,
  buyStopText,
  guardBaseQuote,
  guardBnbQuote,
  isSmartWallet,
  liveVaultRecovery,
  readHold,
  recoverNow,
  settleVaultMaking,
  walletHolds,
  type BnbSheetRow,
  type BuyLinked,
  type BuySheetRow,
  type GiftPrice,
  type Holds,
} from '@/lib/sendBuy.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import {
  BASE_CHECKING_WORDS,
  BASE_NOT_OPEN_WORDS,
  BASE_NO_BALANCE_WORDS,
  BASE_SHORT_WORDS,
  NOTE_TOO_LONG,
  NOTE_UNSTORABLE,
  buyRowLabel,
  rowLabel,
} from '@/lib/sendWords.ts'
import { dropMaking, listMaking, listSent, type MakingGift, type SentGift } from '@/lib/sentGifts.ts'
import { BASE_MAINNET, PASSKEY_WALLET, paymasterUrlFor } from '@/lib/sponsor.ts'
import type { StockChoice } from '@/lib/stockFeed.ts'
import { currentVaultOn, shortAddress, VAULTS } from '@/lib/vaults.ts'
import { walletFault } from '@/lib/walletFault.ts'
import { openWallet, type WalletPort } from '@/lib/walletPort.ts'
import { LinkCard } from './LinkCard.tsx'
import { BnbNewcomer, ComingSoon, Newcomer, useSponsor } from './Newcomer.tsx'
import { CheckedBuy, STOCK_DECIMALS, StoppedBuy, StoppedGift } from './SendPanels.tsx'
import { SendSheet } from './SendSheet.tsx'
import { Unfinished, type BnbLine, type UnfinishedLine } from './Unfinished.tsx'

const NO_CLOCK: RefusalWords = { text: 'The chain did not answer, so the gift could not be timed. Nothing was spent. Try again in a minute.', again: true }
const WONT_SWITCH: RefusalWords = { text: 'Your wallet did not switch to the chain this stock is on. Nothing was spent. Switch it there and try again.', again: true }
const NO_WALLET: RefusalWords = { text: 'Your wallet could not be reached. Nothing was spent. Open your wallet, or connect it again, and try again.', again: true }

/** Where the last part of the page is: waiting for the sender, making a gift, or holding a finished one. */
export type SendPhase = 'idle' | 'sending' | 'linked'

type WalletProps = Readonly<{
  stock: StockChoice | undefined
  /** The gift's total in dollars, in millionths (USDC units on Base, and USDT at one dollar each on BNB Chain), or undefined while the form is not right yet. */
  total: bigint | undefined
  people: number
  note: string
  waitSeconds: number
  agreed: boolean
  /** Why the page holds the gift back when the amount itself is fine, such as a note too long or no wait left. */
  held?: string | undefined
  /** The stock, amount and head count as one string: what a price is good for. */
  priceKey: string
  /** Moi's price for the form as it stands, or null while it is being asked. */
  price: GiftPrice | null
  /** True while the page is asking Moi for a price. */
  pricing: boolean
  /** True when the price moved while the page was open and the gift was priced again. */
  moved: boolean
  /** Throws the price away so the page asks again. `moved` says the ask follows a purchase that was turned down for a price move. */
  onPriceAgain: (moved: boolean) => void
  onPhase: (phase: SendPhase) => void
  /** The exact share count one person's gift holds, once it is made and read back from the vault. */
  onExact: (shares: string) => void
}>

/** What the progress list and the words around a run need to name. */
type Naming = Readonly<{ chainId: number; chain: string; name: string; dollars: string }>

// The way a gift bought before the new vaults is finished stays as it was: its own run, its own list and its own words.
type Run =
  | Readonly<{ phase: 'idle' }>
  | (Naming & Readonly<{ phase: 'sending'; sheet: Sheet | null; claimKey: Hex }>)
  | (Naming & Readonly<{ phase: 'stopped'; sheet: Sheet | null; claimKey: Hex; stop: SendStopped }>)
  | Readonly<{ phase: 'linked'; route: GiftRoute; claimKey: Hex; kept: boolean; people: number; chain: string }>

const IDLE: Run = { phase: 'idle' }

/** What the progress list and the words around a new-vault run need to name. */
export type BuyNaming = Readonly<{ chainId: 8453 | 56; chain: string; name: string; dollars: string; total: bigint; people: number }>

type BuyLines = Readonly<{ chain: 'base'; rows: readonly BuySheetRow[] }> | Readonly<{ chain: 'bnb'; rows: readonly BnbSheetRow[] }>

/** A made gift as the page holds it once linked. */
export type Linked = Omit<BuyLinked, 'kind'>

/** A gift bought into the new vaults, as the page shows it. `claimKey` is null on BNB Chain until the run has made the key. */
export type Buy =
  | Readonly<{ phase: 'idle' }>
  | (BuyNaming & Readonly<{ phase: 'sending'; lines: BuyLines | null; claimKey: Hex | null }>)
  | (BuyNaming & Readonly<{ phase: 'stopped'; lines: BuyLines | null; claimKey: Hex | null; words: string }>)
  | (Linked & Readonly<{ phase: 'linked' }>)

export const IDLE_BUY: Buy = { phase: 'idle' }

/** The page once a run stopped: the run's naming and key, its progress list as it stood, and the stop's words. */
export function stoppedBuy(now: Buy, naming: BuyNaming, claimKey: Hex | null, words: string): Buy {
  return { ...naming, phase: 'stopped', lines: now.phase === 'sending' ? now.lines : null, claimKey, words }
}

/**
 * Whether a gift recoverNow found for `claimKey` on `chainId` may take the page over, judged by the page as it is
 * when the answer comes: only while that same run is the one stopped on screen, on the same chain with the same
 * key. After a Back, another send or another stop, the answer is about a gift the page no longer shows.
 */
export function foundIsShown(now: Buy, chainId: BuyNaming['chainId'], claimKey: Hex): boolean {
  return now.phase === 'stopped' && now.chainId === chainId && now.claimKey === claimKey
}

/** What the paying wallet was read to hold, kept with the wallet and gift it was read for. */
export type HoldsRead = Readonly<{ key: string; answer: Holds }>

/** What the wallet holds for the gift now on the page, or null when that gift has not been read; Send shows only on 'enough'. */
export function holdsFor(holds: HoldsRead | null, holdKey: string): Holds | null {
  return holds !== null && holds.key === holdKey ? holds.answer : null
}

/** What the page changes when a send finds the wallet short. */
export type ShortPage = Readonly<{
  setRefusal: (words: RefusalWords) => void
  setHolds: (holds: null) => void
  setBuy: (buy: Buy) => void
  priceAgain: () => void
}>

/**
 * A BNB send that found the wallet short between the balance read and the send: nothing was asked of the wallet. The
 * page says so, and forgets what the wallet was read to hold, as Check again does, so the Send panel waits for a
 * fresh read instead of showing beside the shortfall words.
 */
export function settleShort(answer: Extract<BnbBuyOutcome, Readonly<{ kind: 'short' }>>['answer'], page: ShortPage): void {
  page.setRefusal({ text: BNB_AFFORD_WORDS[answer], again: true })
  page.setHolds(null)
  page.setBuy(IDLE_BUY)
  page.priceAgain()
}

/** What a late look reaches: the page as it is when the answer comes, and the way a found gift is shown. */
export type LatePage = Readonly<{ now: () => Buy; show: (linked: Linked) => void }>

/**
 * Looks for the gift at once after its run stopped at not_read_back, with recoverNow unless a test hands
 * `recover`. A found gift is shown only when foundIsShown says so for the page as it is when the answer comes.
 */
export async function lookAfterStop(chainId: BuyNaming['chainId'], claimKey: Hex, page: LatePage, recover: typeof recoverNow = recoverNow): Promise<void> {
  const found = await recover(chainId, claimKey)
  if (found === null || !foundIsShown(page.now(), chainId, claimKey)) return
  const { kind: _kind, ...linked } = found
  page.show(linked)
}

// The key a gift is sealed with. It is made here, in the browser, and its private half never leaves it.
function freshKey(): Hex {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    const key: Hex = `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
    try {
      privateKeyToAccount(key)
      return key
    } catch {
      // One draw in 2^128 is not a usable key: draw again.
    }
  }
}

// A gift the BNB core made, found again by its saved key, is on the sent list. Null when the browser would not keep it.
const sentRecord = (giftId: bigint): SentGift | null => listSent().find((entry) => entry.chainId === BNB_CHAIN_ID && entry.giftId === giftId.toString()) ?? null

async function recoverOnBnb(making: MakingGift): Promise<BnbLine> {
  const result = await recoverBnbGift(making, { reader: bnbReader(), origin: window.location.origin, store: bnbStore })
  return { kind: 'bnb', making, result, sent: result.kind === 'found' ? sentRecord(result.giftId) : null }
}

// Each saved key is settled by the vault it names. A key with no vault is a gift of the first vaults, and those keep
// their own recovery, which never sees a record of the new vaults.
function settleSaved(making: MakingGift): Promise<UnfinishedLine> {
  if (making.vault !== undefined && (making.chainId === 8453 || making.chainId === 56)) return settleVaultMaking(making, liveVaultRecovery(making.chainId))
  if (making.chainId === BNB_CHAIN_ID) return recoverOnBnb(making)
  return settleMaking(making, liveRecovery)
}

function Steps({ stock, total, people, note, waitSeconds, agreed, held, priceKey, price, pricing, moved, onPriceAgain, onPhase, onExact }: WalletProps) {
  const { ready } = usePrivy()
  const { wallet, ready: walletsReady, connect, drop, lastDropped } = usePayingWallet()
  const [refusal, setRefusal] = useState<RefusalWords | null>(null)
  // What the paying wallet holds for the gift on the page, kept with the wallet and gift it was read for.
  const [holds, setHolds] = useState<HoldsRead | null>(null)
  const [reading, setReading] = useState(false)
  const [run, setRun] = useState<Run>(IDLE)
  const [buy, setBuy] = useState<Buy>(IDLE_BUY)
  const [lines, setLines] = useState<readonly UnfinishedLine[]>([])
  // Bumped to make the page ask the chain again about gifts whose making did not finish.
  const [looks, setLooks] = useState(0)

  // An answer that comes back after the sender moved on reads the page as it is now, not as it was when it was asked.
  const buyNow = useRef<Buy>(buy)
  useEffect(() => {
    buyNow.current = buy
  })

  const phase: SendPhase = run.phase === 'linked' || buy.phase === 'linked' ? 'linked' : run.phase !== 'idle' || buy.phase !== 'idle' ? 'sending' : 'idle'
  useEffect(() => {
    onPhase(phase)
  }, [phase, onPhase])

  useEffect(() => {
    let alive = true
    void Promise.all(listMaking().map(settleSaved)).then((settled) => {
      if (alive) setLines(settled)
    })
    return () => {
      alive = false
    }
  }, [looks])

  // Closing the tab while a wallet is signing cannot lose the gift, but it does leave it half made.
  const sending = run.phase === 'sending' || buy.phase === 'sending'
  // A stopped or finished run owns the screen too, so nothing is read behind it.
  const running = run.phase !== 'idle' || buy.phase !== 'idle'
  useEffect(() => {
    if (!sending) return undefined
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [sending])

  // The wallet that pays is the sender's own, never one Moi made: the money in a gift never passes through Moi.
  const walletAddress = wallet === null ? null : getAddress(wallet.address)
  // Any change to the form or the wallet is a new gift, so the old refusal goes.
  const refusalKey = `${priceKey}|${walletAddress}`
  const [seenKey, setSeenKey] = useState(refusalKey)
  if (seenKey !== refusalKey) {
    setSeenKey(refusalKey)
    setRefusal(null)
  }
  // The newcomer path is for Base's main network, and a wallet on it is either none yet or the passkey wallet.
  const onBase = stock?.chainId === BASE_MAINNET
  const onBnb = stock?.bnb === true
  const passkey = wallet !== null && wallet.walletClientType === PASSKEY_WALLET
  const sponsor = useSponsor(onBase && (wallet === null || passkey), walletAddress, run.phase === 'idle' && buy.phase === 'idle')

  const bnbPriced = stock?.bnb !== true || stock.priceUsd8 !== null
  // The Base passkey wallet is a Base account: it cannot send on BNB Chain, so it is told so before anything is read.
  const baseOnly = onBnb && passkey
  const canCheck = stock !== undefined && total !== undefined && bnbPriced && !baseOnly

  const holdKey = `${walletAddress}|${stock?.id}|${total}`
  const liveHoldKey = useRef(holdKey)
  useEffect(() => {
    liveHoldKey.current = holdKey
  })
  const readHolds = useEffectEvent(async () => {
    if (walletAddress === null || stock === undefined || total === undefined) return
    const asked = holdKey
    setReading(true)
    const answer = await walletHolds(onBnb ? 56 : 8453, walletAddress, total)
    if (liveHoldKey.current === asked) setHolds({ key: asked, answer })
    setReading(false)
  })
  // The wallet is read once the form has sat still for a moment, as the price is. It reads the latest form, so the
  // timer restarts only when the wallet, the gift or the state around it changes, not on every render.
  useEffect(() => {
    const walletReady = ready && walletsReady && walletAddress !== null
    if (!shouldAutoCheck({ canCheck, walletReady, busy: reading || running, key: holdKey, checkedKey: holds?.key ?? null, triedKey: null })) return undefined
    const timer = setTimeout(() => void readHolds(), AUTO_CHECK_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [ready, walletsReady, walletAddress, canCheck, reading, running, holdKey, holds])

  const holdsNow = holdsFor(holds, holdKey)
  const priced = price?.kind === 'priced' ? price : null
  // Either answer still to come: the price from Moi, or what the wallet holds.
  const waiting = canCheck && (price === null || holdsNow === null)
  const holdsWords: RefusalWords | null =
    holdsNow === 'short'
      ? { text: onBnb ? BNB_AFFORD_WORDS.short_money : BASE_SHORT_WORDS, again: true }
      : holdsNow === 'unread'
        ? { text: onBnb ? BNB_NO_BALANCES_WORDS : BASE_NO_BALANCE_WORDS, again: true }
        : null

  const checkAgain = () => {
    setRefusal(null)
    setHolds(null)
    onPriceAgain(false)
  }

  const back = () => {
    setBuy(IDLE_BUY)
    setRun(IDLE)
    setHolds(null)
    onPriceAgain(false)
    setLooks((count) => count + 1)
  }

  // A purchase Moi turned down because the price moved bought nothing and kept no key. The page prices the gift again
  // and the sender agrees to the new figure.
  const priceMoved = () => {
    setBuy(IDLE_BUY)
    onPriceAgain(true)
  }

  const showLinked = (linked: Linked) => {
    setBuy({ ...linked, phase: 'linked' })
    if (linked.hold !== null) onExact(linked.hold.shares)
  }

  const learnHold = (linked: Linked) => {
    void readHold(linked.chainId, linked.vault, linked.giftId).then((hold) => {
      const now = buyNow.current
      if (hold === null || now.phase !== 'linked' || now.giftId !== linked.giftId || now.vault !== linked.vault) return
      setBuy({ ...now, hold })
      onExact(hold.shares)
    })
  }

  const finishSent = (linked: Linked) => {
    showLinked(linked)
    learnHold(linked)
  }

  const stopWith = (naming: BuyNaming, claimKey: Hex | null, words: string, lookNow: boolean) => {
    setBuy((now) => stoppedBuy(now, naming, claimKey, words))
    // A purchase that was sent but not yet readable may be on the chain by now, so the gift is looked for at once.
    if (!lookNow || claimKey === null) return
    void lookAfterStop(naming.chainId, claimKey, { now: () => buyNow.current, show: showLinked })
  }

  const settleBase = (outcome: BaseBuyOutcome, naming: BuyNaming, claimKey: Hex, vault: Address) => {
    if (outcome.kind === 'sent') {
      finishSent({ chainId: 8453, chain: naming.chain, vault, giftId: outcome.giftId, link: outcome.link, kept: outcome.kept, people: naming.people, hold: null })
      return
    }
    if (outcome.reason === 'server_refused' && outcome.code === PRICE_MOVED) return priceMoved()
    stopWith(naming, claimKey, buyStopText(outcome), outcome.reason === 'not_read_back')
  }

  const sendBase = async (start: StockChoice, shown: Extract<GiftPrice, { kind: 'priced' }>, amount: bigint) => {
    if (wallet === null) return
    setRefusal(null)
    const record = currentVaultOn(8453)
    if (record === null) {
      setRefusal({ text: BASE_NOT_OPEN_WORDS, again: false })
      return
    }
    const vault = record.address
    const claimKey = freshKey()
    const naming: BuyNaming = { chainId: 8453, chain: start.chain, name: start.name, dollars: dollarsText(amount), total: amount, people }
    setBuy({ ...naming, phase: 'sending', lines: null, claimKey })
    const fail = (words: RefusalWords) => {
      setRefusal(words)
      setBuy(IDLE_BUY)
    }
    try {
      const now = await chainTime(8453)
      if (now === undefined) return fail(NO_CLOCK)
      let sealed: Hex = '0x'
      if (note.trim() !== '') {
        const { publicNote, sealNote } = await import('@moi/base/note')
        const result = people === 1 ? await sealNote(note, claimKey, { chainId: 8453, vault }) : publicNote(note)
        if (!result.ok) return fail({ text: result.reason === 'too_long' ? NOTE_TOO_LONG : NOTE_UNSTORABLE, again: false })
        sealed = result.note
      }
      let ports: BuyPorts
      let smartWallet: boolean
      try {
        const probe = await openWallet(wallet, 8453)
        const capabilities = await probe.capabilities()
        const paymasterUrl = paymasterUrlFor({ chainId: 8453, walletClientType: wallet.walletClientType, sponsor, origin: window.location.origin })
        ports = await liveBuyPorts(wallet, { origin: window.location.origin, ...(paymasterUrl === undefined ? {} : { paymasterUrl }) })
        smartWallet = isSmartWallet(wallet.walletClientType, capabilities)
      } catch (error) {
        return fail(walletFault(error) === 'refused' ? WONT_SWITCH : NO_WALLET)
      }
      setBuy((current) => (current.phase === 'sending' ? { ...current, lines: { chain: 'base', rows: baseBuySheet() } } : current))
      const onRow = (row: BuyRow) =>
        setBuy((current) => (current.phase === 'sending' && current.lines?.chain === 'base' ? { ...current, lines: { chain: 'base', rows: applyBuyRow(current.lines.rows, row) } } : current))
      const outcome = await runBaseBuy(
        { claimKey, token: getAddress(start.token), slots: people, expiry: now + BigInt(waitSeconds), note: sealed, amountIn: amount, ticker: start.ticker, name: start.name, smartWallet },
        guardBaseQuote(ports, shown.perSlotAtLeast),
        onRow,
      )
      settleBase(outcome, naming, claimKey, vault)
    } catch {
      // Whatever broke, the key may already be saved, so the sender is pointed at the gifts and the wallet.
      stopWith(naming, claimKey, FALLBACK_WORDS, false)
    }
  }

  const sendBnb = async (start: StockChoice, shown: Extract<GiftPrice, { kind: 'priced' }>, amount: bigint) => {
    if (wallet === null) return
    setRefusal(null)
    const vault = currentVaultOn(56)?.address
    if (vault === undefined) {
      setRefusal(bnbBuyWords({ reason: 'no_vault', keySaved: false }))
      return
    }
    const naming: BuyNaming = { chainId: 56, chain: start.chain, name: start.name, dollars: dollarsText(amount), total: amount, people }
    setBuy({ ...naming, phase: 'sending', lines: null, claimKey: null })
    // The run makes the key, and a run that stops after paying needs it again to look for the gift.
    const made: { key: Hex | null } = { key: null }
    try {
      let signer: BnbBuyWallet
      try {
        signer = await bnbBuyWallet(wallet)
      } catch (error) {
        setRefusal(walletFault(error) === 'refused' ? WONT_SWITCH : NO_WALLET)
        setBuy(IDLE_BUY)
        return
      }
      const ports = guardBnbQuote(
        {
          ...bnbBuyPorts(signer, window.location.origin),
          newKey: () => {
            const key = generatePrivateKey()
            made.key = key
            setBuy((current) => (current.phase === 'sending' ? { ...current, claimKey: key } : current))
            return key
          },
        },
        shown.perSlotAtLeast,
      )
      const outcome = await runBnbBuy(
        { token: getAddress(start.token), ticker: start.ticker, name: start.name, dollars: amount, people, note, waitSeconds },
        ports,
        (event) =>
          setBuy((current) => {
            if (current.phase !== 'sending') return current
            const next = applyBnbBuyEvent(current.lines?.chain === 'bnb' ? current.lines.rows : null, event)
            return { ...current, lines: next === null ? null : { chain: 'bnb', rows: next } }
          }),
      )
      if (outcome.kind === 'short') {
        // The wallet changed between the read and the send.
        settleShort(outcome.answer, { setRefusal, setHolds, setBuy, priceAgain: () => onPriceAgain(false) })
        return
      }
      if (outcome.kind === 'stopped') {
        if (outcome.reason === 'server_refused' && outcome.code === PRICE_MOVED) return priceMoved()
        stopWith(naming, made.key, bnbBuyWords(outcome).text, outcome.reason === 'not_read_back')
        return
      }
      finishSent({ chainId: 56, chain: naming.chain, vault, giftId: outcome.giftId, link: outcome.link, kept: outcome.kept, people: naming.people, hold: null })
    } catch {
      stopWith(naming, made.key, FALLBACK_WORDS, false)
    }
  }

  // The old way of making a gift: a Base purchase whose stock is already in the sender's wallet, finished in steps.
  const onEvent = (event: SendEvent) => {
    setRun((now) => (now.phase === 'sending' ? { ...now, sheet: applyEvent(now.sheet ?? newSheet('plain'), event) } : now))
  }

  const settle = (outcome: SendOutcome, naming: Naming, claimKey: Hex, howMany: number) => {
    setRun((now) => {
      if (outcome.kind === 'sent') return { phase: 'linked', route: { chainId: naming.chainId, giftId: outcome.giftId } as GiftRoute, claimKey, kept: outcome.kept, people: howMany, chain: naming.chain }
      return { ...naming, phase: 'stopped', sheet: now.phase === 'sending' ? now.sheet : null, claimKey, stop: outcome }
    })
  }

  const drive = async (job: SendJob, naming: Naming) => {
    if (wallet === null) return
    let port: WalletPort
    try {
      const paymasterUrl = paymasterUrlFor({ chainId: naming.chainId, walletClientType: wallet.walletClientType, sponsor, origin: window.location.origin })
      port = await openWallet(wallet, naming.chainId, paymasterUrl === undefined ? undefined : { paymasterUrl })
    } catch (error) {
      setRefusal(walletFault(error) === 'refused' ? WONT_SWITCH : NO_WALLET)
      setRun(IDLE)
      return
    }
    settle(await runSend(livePorts(port, naming.chainId, job.intent), job, onEvent), naming, job.ask.claimKey, job.ask.people)
  }

  if (!ready || !walletsReady) {
    return (
      <p className="send-status" role="status">
        Getting wallets ready.
      </p>
    )
  }

  const finish = async (making: MakingGift) => {
    const vault = vaultFor(making.chainId)
    if (vault === undefined) return
    const naming: Naming = {
      chainId: making.chainId,
      chain: VAULTS.find((entry) => entry.chainId === making.chainId)?.chain ?? 'the chain',
      name: making.name,
      dollars: dollarsText(BigInt(making.usdcIn)),
    }
    setRefusal(null)
    setRun({ ...naming, phase: 'sending', sheet: null, claimKey: making.claimKey })
    const ask = askOf(making, vault)
    await drive({ ask, intent: await intentOf(ask, vault), ticker: making.ticker, name: making.name, resume: making }, naming)
  }

  const record = (chainId: number) => VAULTS.find((entry) => entry.chainId === chainId)
  const activeKeys = new Set<string>()
  if (run.phase !== 'idle') activeKeys.add(run.claimKey.toLowerCase())
  if ((buy.phase === 'sending' || buy.phase === 'stopped') && buy.claimKey !== null) activeKeys.add(buy.claimKey.toLowerCase())
  const unfinished = (
    <Unfinished
      lines={lines.filter((line) => !('making' in line) || !activeKeys.has(line.making.claimKey.toLowerCase()))}
      wallet={walletAddress}
      busy={sending}
      onFinish={(making) => void finish(making)}
      onForget={(making) => {
        dropMaking(making.claimKey)
        setLooks((count) => count + 1)
      }}
      onLook={() => setLooks((count) => count + 1)}
    />
  )

  if (buy.phase === 'linked') {
    const { chainId, vault, giftId, link, hold } = buy
    return (
      <div className="send-wallet">
        <LinkCard target={{ kind: 'vault', chainId, vault, giftId, link, hold }} kept={buy.kept} people={buy.people} chain={buy.chain} onAgain={back} />
      </div>
    )
  }

  if (buy.phase === 'sending' || buy.phase === 'stopped') {
    const naming = buy
    const sheet = naming.lines
    const explorerTx = currentVaultOn(naming.chainId)?.explorerTx
    return (
      <div className="send-wallet">
        {sheet === null ? (
          <p className="send-status" role="status">
            Getting the gift ready for your wallet.
          </p>
        ) : sheet.chain === 'base' ? (
          <SendSheet
            rows={sheet.rows}
            label={(row) => buyRowLabel(row.id, naming.name, naming.dollars)}
            chain={naming.chain}
            explorerTx={explorerTx}
            ask={(row) => (row.id === 'batch' ? 'batch' : row.id === 'allow' ? { amount: formatUnits(naming.total, 6), symbol: 'USDC' } : null)}
          />
        ) : (
          <SendSheet
            rows={sheet.rows}
            label={(row) => bnbBuyRowLabel(row.id, naming)}
            chain={naming.chain}
            explorerTx={explorerTx}
            ask={(row) => (row.id === 'allow_permit2' ? { amount: formatUnits(usdtForDollars(naming.total), 18), symbol: 'USDT' } : null)}
          />
        )}
        {naming.phase === 'stopped' ? <StoppedBuy words={naming.words} onBack={back} /> : <p className="send-said">Keep this tab open. If it closes now, the gift&rsquo;s key is still saved in this browser and this page picks the gift up again.</p>}
      </div>
    )
  }

  if (run.phase === 'linked') {
    return (
      <div className="send-wallet">
        <LinkCard target={{ kind: 'base', route: run.route, claimKey: run.claimKey }} kept={run.kept} people={run.people} chain={run.chain} onAgain={back} />
      </div>
    )
  }

  if (run.phase === 'sending' || run.phase === 'stopped') {
    // The wallet names the token by its symbol, which only the stock picked in the form carries. A gift picked up from
    // the unfinished list can be another stock, and then the gift's own name stands in for it.
    const stockSymbol = stock !== undefined && stock.name === run.name ? stock.symbol : run.name
    return (
      <div className="send-wallet">
        {run.sheet === null ? (
          <p className="send-status" role="status">
            Getting the gift ready for your wallet.
          </p>
        ) : (
          <SendSheet
            rows={run.sheet.rows}
            label={(row) => rowLabel(row.id, run.name, run.dollars)}
            chain={run.chain}
            explorerTx={record(run.chainId)?.explorerTx}
            ask={(row) =>
              row.id === 'together'
                ? 'batch'
                : row.ask === null
                  ? null
                  : { amount: formatUnits(row.ask, row.id === 'allow_usdc' ? 6 : STOCK_DECIMALS), symbol: row.id === 'allow_usdc' ? 'USDC' : stockSymbol }
            }
          />
        )}
        {run.phase === 'stopped' ? (
          <StoppedGift
            stop={run.stop}
            name={run.name}
            feeCoin={record(run.chainId)?.feeCoin ?? "the chain's coin"}
            onFinish={() => {
              const making = listMaking().find((entry) => entry.claimKey === run.claimKey)
              if (making !== undefined) void finish(making)
            }}
            onBack={back}
          />
        ) : (
          <p className="send-said">Keep this tab open. If it closes now, the gift&rsquo;s key is still saved in this browser and this page picks the gift up again.</p>
        )}
      </div>
    )
  }

  if (wallet === null) {
    return (
      <div className="send-wallet">
        {unfinished}
        {lastDropped === null ? null : (
          <p className="send-said">
            Moi stopped using {shortAddress(getAddress(lastDropped))}. Some wallet apps still list this site as connected; you can remove it there, under connected sites.
          </p>
        )}
        {onBase ? (
          <div className="send-newcomer-buttons">
            <button type="button" className="btn btn-dark" onClick={() => connect({ walletChainType: 'ethereum-only' })}>
              Use my wallet
            </button>
            <button type="button" className="btn btn-dark-line" onClick={() => connect({ walletList: [PASSKEY_WALLET], walletChainType: 'ethereum-only' })}>
              I&apos;m new: make me a wallet
            </button>
          </div>
        ) : (
          <>
            <button type="button" className="btn btn-dark" onClick={() => connect({ walletChainType: 'ethereum-only' })}>
              Connect a wallet
            </button>
            {onBnb ? (
              <p className="send-said">{BNB_WALLET_WORDS}</p>
            ) : (
              <p className="send-said">The wallet that pays. It needs USDC on the stock&rsquo;s chain, and a little of that chain&rsquo;s coin for the network fee.</p>
            )}
            <ComingSoon words="Pay by card, straight from this page." />
          </>
        )}
        {onBase ? <Newcomer key="newcomer" address={null} total={total} sponsor={sponsor} /> : null}
        {onBnb ? <BnbNewcomer key="bnb-newcomer" /> : null}
      </div>
    )
  }

  const alert = (words: RefusalWords) => (
    <p className="send-alert">
      {words.text}
      {words.again ? (
        <>
          {' '}
          <button type="button" className="send-link" onClick={checkAgain}>
            Check again
          </button>
        </>
      ) : null}
    </p>
  )

  return (
    <div className="send-wallet">
      {unfinished}
      <p className="send-said">
        Paying from <span className="send-from">{shortAddress(wallet.address)}</span>.{' '}
        <button type="button" className="send-link" disabled={sending} onClick={() => connect({ walletChainType: 'ethereum-only' })}>
          Use another wallet
        </button>{' '}
        <span aria-hidden="true">·</span>{' '}
        <button type="button" className="send-link" disabled={sending} onClick={() => drop()}>
          Disconnect
        </button>
      </p>
      {baseOnly ? <p className="send-said">{BNB_BASE_ONLY_WORDS}</p> : null}
      {onBase && passkey && walletAddress !== null ? <Newcomer key="newcomer" address={walletAddress} total={total} sponsor={sponsor} /> : null}
      <div role="status">
        {!canCheck && !baseOnly ? (
          <p className="send-said">{stock === undefined ? 'Pick a stock first.' : total === undefined ? (held ?? 'Set the amount first.') : BNB_NO_PRICE_WORDS}</p>
        ) : null}
        {canCheck && !agreed ? <p className="send-said">Tick the declaration first.</p> : null}
        {waiting ? <p className="send-said">{onBnb ? BNB_CHECKING_WORDS : BASE_CHECKING_WORDS}</p> : null}
        {holdsWords === null ? null : alert(holdsWords)}
        {refusal === null ? null : alert(refusal)}
      </div>
      {stock === undefined || total === undefined || priced === null || !canCheck || holdsNow !== 'enough' ? null : (
        <CheckedBuy
          name={stock.name}
          total={total}
          people={people}
          sharesAtLeast={priced.sharesAtLeast}
          bnb={onBnb}
          moved={moved}
          busy={pricing || reading}
          agreed={agreed}
          onSend={() => void (onBnb ? sendBnb : sendBase)(stock, priced, total)}
        />
      )}
    </div>
  )
}

/**
 * The last part of the send page: connect the wallet that pays, read what it holds against Moi's price, then make
 * the gift in the new vault and hand over its link. Privy is used only to connect the sender's own wallet, and is
 * loaded only here.
 */
export function SendWallet(props: WalletProps) {
  return (
    <OwnWallet>
      <Steps {...props} />
    </OwnWallet>
  )
}
