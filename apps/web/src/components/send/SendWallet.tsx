'use client'

import type { GiftRoute } from '@moi/base/link'
import { usePrivy } from '@privy-io/react-auth'
import { useEffect, useState } from 'react'
import { getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { OwnWallet } from '@/components/wallet/OwnWallet.tsx'
import { usePayingWallet } from '@/components/wallet/usePayingWallet.ts'
import type { RefusalWords } from '@/lib/claimWords.ts'
import { chainTime, vaultFor } from '@/lib/giftRead.ts'
import { sharesText } from '@/lib/giftView.ts'
import { readShareCounts } from '@/lib/sendChain.ts'
import { bundleFault, type GiftIntent } from '@/lib/sendCheck.ts'
import { askOf, intentOf, livePorts, liveRecovery } from '@/lib/sendPorts.ts'
import { settleMaking, type Settled } from '@/lib/sendRecovery.ts'
import { requestGift, type GiftAsk, type GiftBundle } from '@/lib/sendRequest.ts'
import { applyEvent, newSheet, runSend, type SendEvent, type SendJob, type SendOutcome, type SendStopped, type Sheet } from '@/lib/sendRun.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { MISMATCH, sendRefusal } from '@/lib/sendWords.ts'
import { dropMaking, listMaking, type MakingGift } from '@/lib/sentGifts.ts'
import { BASE_MAINNET, PASSKEY_WALLET, paymasterUrlFor } from '@/lib/sponsor.ts'
import type { StockChoice } from '@/lib/stockFeed.ts'
import { shortAddress, VAULTS } from '@/lib/vaults.ts'
import { walletFault } from '@/lib/walletFault.ts'
import { openWallet, type WalletPort } from '@/lib/walletPort.ts'
import { LinkCard } from './LinkCard.tsx'
import { ComingSoon, Newcomer, useSponsor } from './Newcomer.tsx'
import { CheckedGift, STOCK_DECIMALS, StoppedGift, type ShareCounts } from './SendPanels.tsx'
import { SendSheet } from './SendSheet.tsx'
import { Unfinished } from './Unfinished.tsx'

// A purchase has five minutes from its price check to land. With less than this many seconds left, the gift is
// priced again before the wallet is asked, so nobody signs for a purchase that is about to run out of time.
const FRESH_ROOM = 150n

const LOST_TOUCH: RefusalWords = { text: 'This page lost touch with Moi before it heard back. Nothing was spent. Try again.', again: true }
const NO_CLOCK: RefusalWords = { text: 'The chain did not answer, so the gift could not be timed. Nothing was spent. Try again in a minute.', again: true }
const NO_COUNT: RefusalWords = { text: 'The chain did not answer, so the shares in this gift could not be counted. Nothing was spent. Try again in a minute.', again: true }
const WONT_SWITCH: RefusalWords = { text: 'Your wallet did not switch to the chain this stock is on. Nothing was spent. Switch it there and try again.', again: true }
const NO_WALLET: RefusalWords = { text: 'Your wallet could not be reached. Nothing was spent. Open your wallet, or connect it again, and try again.', again: true }

/** Where the last part of the page is: waiting for the sender, making a gift, or holding a finished one. */
export type SendPhase = 'idle' | 'sending' | 'linked'

type WalletProps = Readonly<{
  stock: StockChoice | undefined
  /** The gift's total in USDC units, or undefined while the form is not right yet. */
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

/** What the progress list and the words around it need to name. */
type Naming = Readonly<{ chainId: number; chain: string; name: string; dollars: string }>

type Run =
  | Readonly<{ phase: 'idle' }>
  | (Naming & Readonly<{ phase: 'sending'; sheet: Sheet | null; claimKey: Hex }>)
  | (Naming & Readonly<{ phase: 'stopped'; sheet: Sheet | null; claimKey: Hex; stop: SendStopped }>)
  | Readonly<{ phase: 'linked'; route: GiftRoute; claimKey: Hex; kept: boolean; people: number; chain: string }>

const IDLE: Run = { phase: 'idle' }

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

function Steps({ stock, total, people, note, waitSeconds, agreed, held, formKey, onPhase, onExact }: WalletProps) {
  const { ready } = usePrivy()
  const { wallet, ready: walletsReady, connect, drop, lastDropped } = usePayingWallet()
  const [checking, setChecking] = useState(false)
  const [refusal, setRefusal] = useState<RefusalWords | null>(null)
  const [checked, setChecked] = useState<Checked | null>(null)
  const [run, setRunState] = useState<Run>(IDLE)
  const [lines, setLines] = useState<readonly Settled[]>([])
  // Bumped to make the page ask the chain again about gifts whose making did not finish.
  const [looks, setLooks] = useState(0)

  const setRun = (next: Run) => {
    setRunState(next)
    onPhase(next.phase === 'stopped' ? 'sending' : next.phase)
  }

  useEffect(() => {
    let alive = true
    void Promise.all(listMaking().map((making) => settleMaking(making, liveRecovery))).then((settled) => {
      if (alive) setLines(settled)
    })
    return () => {
      alive = false
    }
  }, [looks])

  // Closing the tab while a wallet is signing cannot lose the gift, but it does leave it half made.
  const sending = run.phase === 'sending'
  useEffect(() => {
    if (!sending) return undefined
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [sending])

  // The wallet that pays is the sender's own, never one Moi made: the money in a gift never passes through Moi.
  const walletAddress = wallet === null ? null : getAddress(wallet.address)
  // A check was priced for one sender. When the paying wallet changes, it and any refusal that came with it go.
  const [pricedFor, setPricedFor] = useState(walletAddress)
  if (pricedFor !== walletAddress) {
    setPricedFor(walletAddress)
    setChecked(null)
    setRefusal(null)
  }
  // The newcomer path is for Base's main network, and a wallet on it is either none yet or the passkey wallet.
  const onBase = stock?.chainId === BASE_MAINNET
  const passkey = wallet !== null && wallet.walletClientType === PASSKEY_WALLET
  const sponsor = useSponsor(onBase && (wallet === null || passkey), walletAddress, run.phase === 'idle')

  if (!ready || !walletsReady) {
    return (
      <p className="send-status" role="status">
        Getting wallets ready.
      </p>
    )
  }

  const current = checked !== null && checked.formKey === `${formKey}|${walletAddress}` ? checked : null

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

  const check = async () => {
    if (stock === undefined || total === undefined || walletAddress === null) return
    setChecking(true)
    setRefusal(null)
    setChecked(null)
    const fail = (words: RefusalWords) => {
      setRefusal(words)
      setChecking(false)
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
    setChecked({ formKey: `${formKey}|${walletAddress}`, stock, ask, intent, bundle: result.bundle, counts: result.counts, moved: false })
    onExact({ formKey, shares: sharesText(result.counts.each, STOCK_DECIMALS) })
    setChecking(false)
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
      busy={run.phase === 'sending'}
      onFinish={(making) => void finish(making)}
      onForget={(making) => {
        dropMaking(making.claimKey)
        setLooks((count) => count + 1)
      }}
      onLook={() => setLooks((count) => count + 1)}
    />
  )

  if (run.phase === 'linked') {
    return (
      <div className="send-wallet">
        <LinkCard route={run.route} claimKey={run.claimKey} kept={run.kept} people={run.people} chain={run.chain} onAgain={back} />
      </div>
    )
  }

  if (run.phase === 'sending' || run.phase === 'stopped') {
    return (
      <div className="send-wallet">
        {run.sheet === null ? (
          <p className="send-status" role="status">
            Getting the gift ready for your wallet.
          </p>
        ) : (
          <SendSheet sheet={run.sheet} name={run.name} dollars={run.dollars} chain={run.chain} explorerTx={record(run.chainId)?.explorerTx} />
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
            <p className="send-said">The wallet that pays. It needs USDC on the stock&rsquo;s chain, and a little of that chain&rsquo;s coin for the network fee.</p>
            <ComingSoon words="Pay by card, straight from this page." />
          </>
        )}
        {onBase ? <Newcomer key="newcomer" address={null} total={total} sponsor={sponsor} /> : null}
      </div>
    )
  }

  const canCheck = stock !== undefined && total !== undefined && agreed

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
      {onBase && passkey && walletAddress !== null ? <Newcomer key="newcomer" address={walletAddress} total={total} sponsor={sponsor} /> : null}
      {current === null ? (
        <button type="button" className="btn btn-dark" disabled={!canCheck || checking} onClick={() => void check()}>
          {checking ? 'Checking the gift' : total === undefined ? 'Check this gift' : `Check this ${dollarsText(total)} gift`}
        </button>
      ) : null}
      <div role="status">
        {checking ? (
          <p className="send-said">Moi is pricing the gift and trying the purchase out. Nothing is spent by checking.</p>
        ) : !canCheck ? (
          <p className="send-said">{stock === undefined ? 'Pick a stock first.' : total === undefined ? (held ?? 'Set the amount first.') : 'Tick the declaration first.'}</p>
        ) : null}
        {refusal === null ? null : <p className="send-alert">{refusal.text}</p>}
      </div>
      {current === null || !canCheck ? null : (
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
 * then make it and hand over its link. Privy is used only to connect the sender's own wallet, and is loaded
 * only here.
 */
export function SendWallet(props: WalletProps) {
  return (
    <OwnWallet>
      <Steps {...props} />
    </OwnWallet>
  )
}
