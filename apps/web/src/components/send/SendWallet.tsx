'use client'

import type { GiftRoute } from '@moi/base/link'
import type { WalletSigner } from '@moi/bnb/client/x402'
import { usePrivy } from '@privy-io/react-auth'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { formatUnits, getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { OwnWallet } from '@/components/wallet/OwnWallet.tsx'
import { usePayingWallet } from '@/components/wallet/usePayingWallet.ts'
import { AUTO_CHECK_PAUSE_MS, shouldAutoCheck } from '@/lib/autoCheck.ts'
import { bnbAfford, readBnbBalances, usdtForDollars } from '@/lib/bnbAfford.ts'
import { BNB_CHAIN_ID, bnbReader } from '@/lib/bnbChain.ts'
import { bnbBatchWallet } from '@/lib/bnbBatchWallet.ts'
import { bnbPorts, bnbStore, recoverBnbGift, runBnbSend, type BnbSendOutcome, type BnbStep, type BnbStop } from '@/lib/bnbSendRun.ts'
import {
  BNB_AFFORD_WORDS,
  BNB_BASE_ONLY_WORDS,
  BNB_CHAIN_NAME,
  BNB_CHECKING_WORDS,
  BNB_NO_BALANCES_WORDS,
  BNB_NO_PRICE_WORDS,
  BNB_UPGRADE_WORDS,
  BNB_WALLET_WORDS,
  applyBnbStep,
  bnbRowLabel,
  failBnbSheet,
  markBnbSent,
  newBnbSheet,
  type BnbSheet,
} from '@/lib/bnbSendWords.ts'
import { bnbSigner } from '@/lib/bnbSigner.ts'
import type { RefusalWords } from '@/lib/claimWords.ts'
import { sharesForUsdc } from '@/lib/giftFigures.ts'
import { chainTime, vaultFor } from '@/lib/giftRead.ts'
import { sharesText } from '@/lib/giftView.ts'
import { readShareCounts } from '@/lib/sendChain.ts'
import { bundleFault, type GiftIntent } from '@/lib/sendCheck.ts'
import { askOf, intentOf, livePorts, liveRecovery } from '@/lib/sendPorts.ts'
import { settleMaking } from '@/lib/sendRecovery.ts'
import { requestGift, type GiftAsk, type GiftBundle } from '@/lib/sendRequest.ts'
import { applyEvent, newSheet, runSend, type SendEvent, type SendJob, type SendOutcome, type SendStopped, type Sheet } from '@/lib/sendRun.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { MISMATCH, rowLabel, sendRefusal } from '@/lib/sendWords.ts'
import { dropMaking, listMaking, listSent, type MakingGift, type SentGift } from '@/lib/sentGifts.ts'
import { BASE_MAINNET, PASSKEY_WALLET, paymasterUrlFor } from '@/lib/sponsor.ts'
import type { BnbStock, StockChoice } from '@/lib/stockFeed.ts'
import { shortAddress, VAULTS } from '@/lib/vaults.ts'
import { walletFault } from '@/lib/walletFault.ts'
import { openWallet, type WalletPort } from '@/lib/walletPort.ts'
import { LinkCard } from './LinkCard.tsx'
import { BnbNewcomer, ComingSoon, Newcomer, useSponsor } from './Newcomer.tsx'
import { CheckedBnbGift, CheckedGift, STOCK_DECIMALS, StoppedBnbGift, StoppedGift, type ShareCounts } from './SendPanels.tsx'
import { SendSheet } from './SendSheet.tsx'
import { Unfinished, type BnbLine, type UnfinishedLine } from './Unfinished.tsx'

// A purchase has five minutes from its price check to land. With less than this many seconds left, the gift is
// priced again before the wallet is asked, so nobody signs for a purchase that is about to run out of time.
const FRESH_ROOM = 150n

const LOST_TOUCH: RefusalWords = { text: 'This page lost touch with Moi before it heard back. Nothing was spent. Try again.', again: true }
const NO_CLOCK: RefusalWords = { text: 'The chain did not answer, so the gift could not be timed. Nothing was spent. Try again in a minute.', again: true }
const CHECK_BROKE: RefusalWords = { text: 'Moi could not finish checking this gift. Nothing was spent.', again: true }
const NO_COUNT: RefusalWords = { text: 'The chain did not answer, so the shares in this gift could not be counted. Nothing was spent. Try again in a minute.', again: true }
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
  /** Why the page holds the check back when the amount itself is fine, such as a note too long or no wait left. */
  held?: string | undefined
  /** Everything the sender has chosen, as one string: a price check is good only for the form it was made for. */
  formKey: string
  onPhase: (phase: SendPhase) => void
  /** The exact share count one person gets, once the server has priced the gift, for the form named. */
  onExact: (exact: Readonly<{ formKey: string; shares: string }>) => void
}>

type Checked = Readonly<{
  formKey: string
  stock: StockChoice
  ask: GiftAsk
  intent: GiftIntent
  bundle: GiftBundle
  counts: ShareCounts
  /** True when the gift was priced again as it was being sent and came out smaller than the sender had seen. */
  moved: boolean
}>

/** A BNB Chain gift whose wallet was read and holds enough. The share count is today's price: the swap is quoted at send time. */
type BnbChecked = Readonly<{ formKey: string; stock: BnbStock; total: bigint; shares: string }>

/** What the progress list and the words around it need to name. */
type Naming = Readonly<{ chainId: number; chain: string; name: string; dollars: string }>

type Run =
  | Readonly<{ phase: 'idle' }>
  | (Naming & Readonly<{ phase: 'sending'; sheet: Sheet | null; claimKey: Hex }>)
  | (Naming & Readonly<{ phase: 'stopped'; sheet: Sheet | null; claimKey: Hex; stop: SendStopped }>)
  | Readonly<{ phase: 'linked'; route: GiftRoute; claimKey: Hex; kept: boolean; people: number; chain: string }>

const IDLE: Run = { phase: 'idle' }

type BnbNaming = Readonly<{ name: string; ticker: string; dollars: string }>

// A BNB Chain gift is a run of its own: the BNB core's steps, not Base's bundle, so it has its own state.
type BnbRun =
  | Readonly<{ phase: 'idle' }>
  | (BnbNaming & Readonly<{ phase: 'sending'; sheet: BnbSheet }>)
  | (BnbNaming & Readonly<{ phase: 'stopped'; sheet: BnbSheet; stop: BnbStop }>)
  | (BnbNaming & Readonly<{ phase: 'linked'; giftId: bigint; link: string; kept: boolean }>)

const IDLE_BNB: BnbRun = { phase: 'idle' }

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

// Asks the server to price a gift, holds its four calls against what the sender chose, and has the token count
// the shares. Anything short of all three is a refusal, with its words.
async function priced(ask: GiftAsk, intent: GiftIntent): Promise<Readonly<{ bundle: GiftBundle; counts: ShareCounts }> | RefusalWords> {
  const answer = await requestGift(ask)
  if (answer.kind === 'refused') return sendRefusal(answer.code)
  if (answer.kind === 'unreachable') return LOST_TOUCH
  const { bundle } = answer
  if (bundleFault(bundle, intent) !== undefined) return MISMATCH
  const counts = await readShareCounts(ask.chainId, ask.stock, [bundle.total, bundle.amountPerSlot, bundle.amountOut - bundle.total])
  const [gift, each, change] = counts ?? []
  if (gift === undefined || each === undefined || change === undefined) return NO_COUNT
  return { bundle, counts: { gift, each, change } }
}

// A gift the BNB core made, found again by its saved key, is on the sent list. Null when the browser would not keep it.
const sentRecord = (giftId: bigint): SentGift | null => listSent().find((entry) => entry.chainId === BNB_CHAIN_ID && entry.giftId === giftId.toString()) ?? null

async function recoverOnBnb(making: MakingGift): Promise<BnbLine> {
  const result = await recoverBnbGift(making, { reader: bnbReader(), origin: window.location.origin, store: bnbStore })
  return { kind: 'bnb', making, result, sent: result.kind === 'found' ? sentRecord(result.giftId) : null }
}

function Steps({ stock, total, people, note, waitSeconds, agreed, held, formKey, onPhase, onExact }: WalletProps) {
  const { ready } = usePrivy()
  const { wallet, ready: walletsReady, connect, drop, lastDropped } = usePayingWallet()
  const [checking, setChecking] = useState(false)
  const [refusal, setRefusal] = useState<RefusalWords | null>(null)
  // The form and wallet whose last check was refused. That refusal is shown once and not asked again for the same key.
  const [triedKey, setTriedKey] = useState<string | null>(null)
  const [checked, setChecked] = useState<Checked | null>(null)
  const [bnbChecked, setBnbChecked] = useState<BnbChecked | null>(null)
  const [run, setRunState] = useState<Run>(IDLE)
  const [bnbRun, setBnbRunState] = useState<BnbRun>(IDLE_BNB)
  const [lines, setLines] = useState<readonly UnfinishedLine[]>([])
  // Bumped to make the page ask the chain again about gifts whose making did not finish.
  const [looks, setLooks] = useState(0)

  const setRun = (next: Run) => {
    setRunState(next)
    onPhase(next.phase === 'stopped' ? 'sending' : next.phase)
  }

  const setBnbRun = (next: BnbRun) => {
    setBnbRunState(next)
    onPhase(next.phase === 'stopped' ? 'sending' : next.phase)
  }

  useEffect(() => {
    let alive = true
    const saved = listMaking()
    // Base settles the keys of its own chain. A BNB Chain key is found by the BNB core, which reads the vault its own way.
    const baseKeys = saved.filter((making) => making.chainId !== BNB_CHAIN_ID).map((making): Promise<UnfinishedLine> => settleMaking(making, liveRecovery))
    const bnbKeys = saved.filter((making) => making.chainId === BNB_CHAIN_ID).map((making): Promise<UnfinishedLine> => recoverOnBnb(making))
    void Promise.all([...baseKeys, ...bnbKeys]).then((settled) => {
      if (alive) setLines(settled)
    })
    return () => {
      alive = false
    }
  }, [looks])

  // Closing the tab while a wallet is signing cannot lose the gift, but it does leave it half made.
  const sending = run.phase === 'sending' || bnbRun.phase === 'sending'
  // A stopped or finished run owns the screen too, so nothing is checked behind it.
  const running = run.phase !== 'idle' || bnbRun.phase !== 'idle'
  useEffect(() => {
    if (!sending) return undefined
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [sending])

  // The wallet that pays is the sender's own, never one Moi made: the money in a gift never passes through Moi.
  const walletAddress = wallet === null ? null : getAddress(wallet.address)
  // What a check is for: the form as the sender has filled it, and the wallet that pays.
  const key = `${formKey}|${walletAddress}`
  // A check was priced for one sender. When the paying wallet changes, it and any refusal that came with it go.
  const [pricedFor, setPricedFor] = useState(walletAddress)
  if (pricedFor !== walletAddress) {
    setPricedFor(walletAddress)
    setChecked(null)
    setBnbChecked(null)
    setRefusal(null)
  }
  // Any change to the form or the wallet is a new gift to check, so the old refusal and the note that it was tried go.
  const [seenKey, setSeenKey] = useState(key)
  if (seenKey !== key) {
    setSeenKey(key)
    setRefusal(null)
    setTriedKey(null)
  }
  // A check that is still running reads this to find out whether the form moved on while it waited.
  const liveKey = useRef(key)
  useEffect(() => {
    liveKey.current = key
  })
  // The newcomer path is for Base's main network, and a wallet on it is either none yet or the passkey wallet.
  const onBase = stock?.chainId === BASE_MAINNET
  const onBnb = stock?.bnb === true
  const passkey = wallet !== null && wallet.walletClientType === PASSKEY_WALLET
  const sponsor = useSponsor(onBase && (wallet === null || passkey), walletAddress, run.phase === 'idle')

  const bnbPriced = stock?.bnb !== true || stock.priceUsd8 !== null
  // The Base passkey wallet is a Base account: it cannot send on BNB Chain, so it is told so before anything is checked.
  const baseOnly = onBnb && passkey
  const canCheck = stock !== undefined && total !== undefined && agreed && bnbPriced && !baseOnly
  const checkedKey = (onBnb ? bnbChecked : checked)?.formKey ?? null

  const current = checked !== null && checked.formKey === key ? checked : null
  const currentBnb = bnbChecked !== null && bnbChecked.formKey === key ? bnbChecked : null

  const onEvent = (event: SendEvent) => {
    setRunState((now) => (now.phase === 'sending' ? { ...now, sheet: applyEvent(now.sheet ?? newSheet('plain'), event) } : now))
  }

  const settle = (outcome: SendOutcome, naming: Naming, claimKey: Hex, howMany: number) => {
    setRunState((now) => {
      if (outcome.kind === 'sent') return { phase: 'linked', route: { chainId: naming.chainId, giftId: outcome.giftId } as GiftRoute, claimKey, kept: outcome.kept, people: howMany, chain: naming.chain }
      return { ...naming, phase: 'stopped', sheet: now.phase === 'sending' ? now.sheet : null, claimKey, stop: outcome }
    })
    onPhase(outcome.kind === 'sent' ? 'linked' : 'sending')
  }

  const back = () => {
    setChecked(null)
    setBnbChecked(null)
    setBnbRun(IDLE_BNB)
    setRun(IDLE)
    setLooks((count) => count + 1)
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

  // The sender's wallet, moved to BNB Chain, with each transaction it sends reported so the list can show it on its way.
  const bnbWallet = async (onSent: (hash: Hex) => void): Promise<WalletSigner | RefusalWords> => {
    if (wallet === null) return NO_WALLET
    let signer: WalletSigner
    try {
      signer = await bnbSigner(wallet)
    } catch (error) {
      return walletFault(error) === 'refused' ? WONT_SWITCH : NO_WALLET
    }
    return {
      ...signer,
      sendTransaction: async (tx) => {
        const hash = await signer.sendTransaction(tx)
        onSent(hash)
        return hash
      },
    }
  }

  const runCheck = async () => {
    if (stock === undefined || total === undefined || walletAddress === null) return
    // The sender can change the form or the wallet while this waits. Its answer is then for a gift that is no longer
    // on the page, so it is dropped, and the page checks the new one.
    const stale = () => liveKey.current !== key
    setChecking(true)
    setRefusal(null)
    setTriedKey(null)
    setChecked(null)
    setBnbChecked(null)
    const fail = (words: RefusalWords) => {
      if (!stale()) {
        setRefusal(words)
        setTriedKey(key)
      }
      setChecking(false)
    }
    if (stock.bnb === true) {
      // BNB Chain has no server price to read before the swap, so checking is reading the wallet: nothing is asked of it.
      if (stock.priceUsd8 === null) return fail({ text: BNB_NO_PRICE_WORDS, again: true })
      let answer: ReturnType<typeof bnbAfford>
      try {
        answer = bnbAfford(await readBnbBalances(bnbReader(), walletAddress), usdtForDollars(total))
      } catch {
        return fail({ text: BNB_NO_BALANCES_WORDS, again: true })
      }
      if (answer !== 'ok') return fail({ text: BNB_AFFORD_WORDS[answer], again: true })
      if (!stale()) setBnbChecked({ formKey: key, stock, total, shares: sharesForUsdc(total, stock.priceUsd8) })
      setChecking(false)
      return
    }
    const now = await chainTime(stock.chainId)
    if (now === undefined) return fail(NO_CLOCK)
    const vault = vaultFor(stock.chainId) ?? null
    const claimKey = freshKey()
    // A note can only be sealed against a real vault. Where the chain has none yet, the check runs without it.
    let sealed: Hex = '0x'
    if (vault !== null && note.trim() !== '') {
      const { publicNote, sealNote } = await import('@moi/base/note')
      const result = people === 1 ? await sealNote(note, claimKey, { chainId: stock.chainId, vault }) : publicNote(note)
      if (!result.ok) {
        return fail({ text: result.reason === 'too_long' ? 'The note is too long. Shorten it a little.' : 'The note has characters that cannot be stored. Remove any unusual symbols.', again: false })
      }
      sealed = result.note
    }
    const ask: GiftAsk = { chainId: stock.chainId, stock: getAddress(stock.token), usdcIn: total, buyer: walletAddress, people, claimKey, vault, expiry: now + BigInt(waitSeconds), note: sealed }
    if (vault === null) {
      // No vault on this chain yet: the server still runs every other check and then says so.
      const answer = await requestGift(ask)
      return fail(answer.kind === 'refused' ? sendRefusal(answer.code) : answer.kind === 'unreachable' ? LOST_TOUCH : MISMATCH)
    }
    const intent = await intentOf(ask, vault)
    const result = await priced(ask, intent)
    if ('text' in result) return fail(result)
    if (!stale()) {
      setChecked({ formKey: key, stock, ask, intent, bundle: result.bundle, counts: result.counts, moved: false })
      onExact({ formKey, shares: sharesText(result.counts.each, STOCK_DECIMALS) })
    }
    setChecking(false)
  }

  // A check that breaks unexpectedly must not leave the page saying it is still checking, with nothing to press.
  const check = async () => {
    try {
      await runCheck()
    } catch {
      setChecking(false)
      if (liveKey.current === key) {
        setRefusal(CHECK_BROKE)
        setTriedKey(key)
      }
    }
  }

  const checkAgain = () => {
    setTriedKey(null)
    void check()
  }

  // The check starts on its own once the form has sat still for a moment. It reads the latest form, so the timer
  // below restarts only when the key or the state around it changes, not on every render.
  const startCheck = useEffectEvent(() => {
    void check()
  })
  useEffect(() => {
    const walletReady = ready && walletsReady && walletAddress !== null
    if (!shouldAutoCheck({ canCheck, walletReady, busy: checking || running, key, checkedKey, triedKey })) return undefined
    const timer = setTimeout(() => startCheck(), AUTO_CHECK_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [ready, walletsReady, walletAddress, canCheck, checking, running, key, checkedKey, triedKey])

  if (!ready || !walletsReady) {
    return (
      <p className="send-status" role="status">
        Getting wallets ready.
      </p>
    )
  }

  const send = async (start: Checked) => {
    const naming: Naming = { chainId: start.ask.chainId, chain: start.stock.chain, name: start.stock.name, dollars: dollarsText(start.ask.usdcIn) }
    setRefusal(null)
    setRun({ ...naming, phase: 'sending', sheet: null, claimKey: start.ask.claimKey })
    let { bundle } = start
    const now = await chainTime(naming.chainId)
    if (now === undefined) {
      setRefusal(NO_CLOCK)
      setRun(IDLE)
      return
    }
    if (bundle.deadline - now < FRESH_ROOM) {
      const again = await priced(start.ask, start.intent)
      if ('text' in again) {
        setRefusal(again)
        setChecked(null)
        setRun(IDLE)
        return
      }
      const smaller = again.bundle.total < bundle.total
      setChecked({ ...start, bundle: again.bundle, counts: again.counts, moved: smaller })
      onExact({ formKey, shares: sharesText(again.counts.each, STOCK_DECIMALS) })
      // The sender agreed to the figures they saw. A smaller gift is theirs to agree to again.
      if (smaller) {
        setRun(IDLE)
        return
      }
      bundle = again.bundle
    }
    await drive({ ask: start.ask, intent: start.intent, bundle, ticker: start.stock.ticker, name: start.stock.name }, naming)
  }

  const sendBnb = async (start: BnbChecked) => {
    const naming: BnbNaming = { name: start.stock.name, ticker: start.stock.ticker, dollars: dollarsText(start.total) }
    setRefusal(null)
    setBnbRun({ ...naming, phase: 'sending', sheet: newBnbSheet() })
    const watched = await bnbWallet((hash) => setBnbRunState((now) => (now.phase === 'sending' ? { ...now, sheet: markBnbSent(now.sheet, hash) } : now)))
    if ('text' in watched) {
      setRefusal(watched)
      setBnbRun(IDLE_BNB)
      return
    }
    // An extension wallet is tried as a batch first. The Base passkey wallet never reaches a BNB Chain send, and a
    // Privy-made wallet is not the sender's own, so neither is offered the batch.
    const batch = wallet !== null && wallet.walletClientType !== 'privy' && wallet.walletClientType !== PASSKEY_WALLET ? () => bnbBatchWallet(wallet) : undefined
    const hear = (step: BnbStep) => setBnbRunState((now) => (now.phase === 'sending' ? { ...now, sheet: applyBnbStep(now.sheet, step) } : now))
    const outcome = await runBnbSend(
      { stock: getAddress(start.stock.token), ticker: start.stock.ticker, name: start.stock.name, dollars: start.total, note, days: waitSeconds / 86_400 },
      bnbPorts(watched, window.location.origin, batch),
      hear,
    )
    settleBnb(outcome, naming)
  }

  const settleBnb = (outcome: BnbSendOutcome, naming: BnbNaming) => {
    if (outcome.kind === 'short') {
      // The wallet changed between the check and the send. Nothing was asked of it.
      setRefusal({ text: BNB_AFFORD_WORDS[outcome.answer], again: true })
      setBnbChecked(null)
      setBnbRun(IDLE_BNB)
      return
    }
    if (outcome.kind === 'stopped') {
      setBnbRunState((now) => ({ ...naming, phase: 'stopped', sheet: failBnbSheet(now.phase === 'sending' ? now.sheet : newBnbSheet()), stop: outcome.stop }))
      onPhase('sending')
      return
    }
    setBnbRun({ ...naming, phase: 'linked', giftId: outcome.giftId, link: outcome.link, kept: outcome.kept })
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
  const unfinished = (
    <Unfinished
      lines={lines.filter((line) => !('making' in line) || run.phase === 'idle' || line.making.claimKey !== run.claimKey)}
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

  if (bnbRun.phase === 'linked') {
    const { giftId, link, name } = bnbRun
    return (
      <div className="send-wallet">
        <LinkCard target={{ kind: 'bnb', giftId, link, name }} kept={bnbRun.kept} people={1} chain={BNB_CHAIN_NAME} onAgain={back} />
      </div>
    )
  }

  if (bnbRun.phase === 'sending' || bnbRun.phase === 'stopped') {
    const naming = bnbRun
    return (
      <div className="send-wallet">
        {naming.phase === 'sending' && naming.sheet.rows.some((row) => row.id === 'together' && row.state !== 'waiting') ? <p className="send-said">{BNB_UPGRADE_WORDS}</p> : null}
        <SendSheet
          rows={naming.sheet.rows}
          label={(row) => bnbRowLabel(row, naming)}
          chain={BNB_CHAIN_NAME}
          explorerTx={record(BNB_CHAIN_ID)?.explorerTx}
          ask={(row) => (row.id === 'together' ? 'batch' : row.allow)}
        />
        {naming.phase === 'stopped' ? (
          <StoppedBnbGift stop={naming.stop} onBack={back} />
        ) : (
          <p className="send-said">Keep this tab open. If it closes now, the gift&rsquo;s key is still saved in this browser and this page picks the gift up again.</p>
        )}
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

  return (
    <div className="send-wallet">
      {unfinished}
      <p className="send-said">
        Paying from <span className="send-from">{shortAddress(wallet.address)}</span>.{' '}
        <button type="button" className="send-link" disabled={checking || sending} onClick={() => connect({ walletChainType: 'ethereum-only' })}>
          Use another wallet
        </button>{' '}
        <span aria-hidden="true">·</span>{' '}
        <button type="button" className="send-link" disabled={checking || sending} onClick={() => drop()}>
          Disconnect
        </button>
      </p>
      {baseOnly ? <p className="send-said">{BNB_BASE_ONLY_WORDS}</p> : null}
      {onBase && passkey && walletAddress !== null ? <Newcomer key="newcomer" address={walletAddress} total={total} sponsor={sponsor} /> : null}
      <div role="status">
        {!canCheck && !baseOnly ? (
          <p className="send-said">
            {stock === undefined ? 'Pick a stock first.' : total === undefined ? (held ?? 'Set the amount first.') : !agreed ? 'Tick the declaration first.' : BNB_NO_PRICE_WORDS}
          </p>
        ) : checking ? (
          <p className="send-said">{onBnb ? BNB_CHECKING_WORDS : 'Moi is pricing the gift and trying the purchase out. Nothing is spent by checking.'}</p>
        ) : null}
        {refusal === null ? null : (
          <p className="send-alert">
            {refusal.text}
            {refusal.again ? (
              <>
                {' '}
                <button type="button" className="send-link" onClick={checkAgain}>
                  Check again
                </button>
              </>
            ) : null}
          </p>
        )}
      </div>
      {currentBnb === null || !canCheck || !onBnb ? null : (
        <CheckedBnbGift name={currentBnb.stock.name} total={currentBnb.total} shares={currentBnb.shares} busy={checking} onSend={() => void sendBnb(currentBnb)} />
      )}
      {current === null || !canCheck || onBnb ? null : (
        <CheckedGift
          name={current.stock.name}
          usdcIn={current.ask.usdcIn}
          people={current.bundle.slots}
          counts={current.counts}
          moved={current.moved}
          busy={checking}
          onSend={() => void send(current)}
        />
      )}
    </div>
  )
}

/**
 * The last part of the send page: connect the wallet that pays, have Moi's server price and check the gift,
 * then make it and hand over its link. On BNB Chain the check reads the wallet and the gift is made by the BNB
 * core's own steps. Privy is used only to connect the sender's own wallet, and is loaded only here.
 */
export function SendWallet(props: WalletProps) {
  return (
    <OwnWallet>
      <Steps {...props} />
    </OwnWallet>
  )
}
