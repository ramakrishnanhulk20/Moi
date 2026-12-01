import { parseAddress } from '@moi/escrow/registry'
import { receiveWithAuthorizationTypedData, termsHash, type GiftTerms } from '@moi/escrow/typedData'
import { zeroAddress, type Address, type Hex, type Log } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import type { ReadBack, ReadBackExpect } from './buyChain.ts'
import { checkBaseOrder, type CheckedOrder, type OrderMismatch, type ReceiveTypedData } from './buyCheck.ts'
import { FALLBACK_ROOM_SECONDS, FLOOR_PERCENT, LANDS_BEFORE_START_SECONDS, hexBytes, payerProofLooksRight, signKeyProof } from './buyCommon.ts'
import type { BuyCall, BuyPorts } from './buyPorts.ts'
import { BAD_REPLY, NO_REPLY, type BasePrice, type BuyPath, type Refused } from './buyRequest.ts'
import { vaultGiftLink } from './giftLink.ts'
import type { BatchLanding, RowState } from './sendRun.ts'
import type { MakingGift } from './sentGifts.ts'
import { walletFault } from './walletFault.ts'

// The making of a Base gift in the version 3 vault, from "send" to its link. Three rules fix the order. The gift's
// key is saved before a wallet is asked for anything, so a closed tab never loses it. Moi's order is checked here
// before the wallet sees any of it. And the gift counts as made only once Moi's own reader has read the purchase back
// from its mined receipt or, when the wallet names no transaction, found the gift by its key in the vault's own
// record. The key is let go at once only when nothing could land; once a payment may have been sent,
// it waits until its deadline has passed and the chain says it was never used (buyRecovery.ts).

const CHAIN_ID = 8453

/**
 * The least ETH, in wei, a wallet must hold to be asked to pay its own fee: a 2,000,000 gas purchase and its approval
 * at 0.1 gwei. A batching wallet with less, and no sponsor, takes the signed path, where Moi pays.
 */
export const LEAST_GAS_WEI = 200_000_000_000_000n

/** The least time left on a deadline for a payment to be handed on: under this it may be mined after it and undone. */
export const SEND_LEAST_SECONDS = 30

/**
 * How the purchase reaches the vault. 'batch': the approval and the purchase in one atomic batch from the wallet,
 * through Moi's paymaster when it pays. 'signed': one USDC signature, sent by Moi's relayer. 'two': the approval and
 * the purchase as two transactions, for a wallet that can do neither of the others.
 */
export type BuyWay = 'batch' | 'signed' | 'two'

/** What decides the way. `deployed` matters only for a smart wallet: USDC cannot check an undeployed one's signature. */
export type WayFacts = Readonly<{ canBatch: boolean; sponsored: boolean; ethEnough: boolean; smartWallet: boolean; deployed: boolean }>

/**
 * The way a purchase is sent (map section 3, rulings 3, 5 and 6). A sponsored wallet batches through the paymaster.
 * A batching wallet batches when it can pay its fee, and otherwise is relayed so Moi pays. A wallet that cannot batch
 * is relayed. A smart wallet that is not yet deployed is never relayed: it batches when it can and sends two
 * transactions when it cannot.
 */
export function chooseWay(facts: WayFacts): BuyWay {
  const mayRelay = !facts.smartWallet || facts.deployed
  if (facts.sponsored) return 'batch'
  if (facts.canBatch) return facts.ethEnough || !mayRelay ? 'batch' : 'signed'
  return mayRelay ? 'signed' : 'two'
}

/** What the sender chose, and the key this page made for the gift. `note` is already sealed to that key. */
export type BaseBuyInput = Readonly<{
  claimKey: Hex
  token: Address
  slots: number
  /** Unix seconds after which the gift can be taken back. */
  expiry: bigint
  note: Hex
  /** USDC to spend, in its 6-decimal units. */
  amountIn: bigint
  ticker: string
  name: string
  /** True for a smart-contract wallet, such as the passkey wallet. */
  smartWallet: boolean
}>

/** One line of the progress list: the ownership signature, the price, then the lines of the way taken, then the read. */
export type BuyRowId = 'prove' | 'price' | 'batch' | 'sign' | 'relay' | 'allow' | 'buy' | 'read'

export type BuyRow = Readonly<{ row: BuyRowId; state: RowState; hash?: Hex }>

/**
 * Why a run stopped. Each has its own words in buyWords.ts. For 'server_refused', 'relay_refused' and the
 * mismatches, `code` says which refusal or which rule.
 */
export type BuyStopReason =
  | 'bad_input'
  | 'no_storage'
  | 'chain_silent'
  | 'proof_mismatch'
  | 'proof_refused'
  | 'proof_failed'
  | 'server_refused'
  | 'lost_touch'
  | 'order_mismatch'
  | 'batch_refused'
  | 'batch_failed'
  | 'no_batch'
  | 'no_fee'
  | 'wallet_failed'
  | 'signature_refused'
  | 'signature_failed'
  | 'deadline_passed'
  | 'relay_refused'
  | 'relay_lost'
  | 'approve_refused'
  | 'approve_failed'
  | 'buy_refused'
  | 'purchase_reverted'
  | 'unconfirmed'
  | 'not_read_back'

/** 'nothing': nothing can land, and the key was let go. 'in_flight': a payment may land; the key waits for its deadline. */
export type BuyHolding = 'nothing' | 'in_flight'

export type BuyStopped = Readonly<{ kind: 'stopped'; reason: BuyStopReason; holding: BuyHolding; code?: string }>

/** `kept` is false when the gift was made but the browser would not put it on the sent list: the link must be copied now. */
export type BaseBuyOutcome =
  | Readonly<{ kind: 'sent'; giftId: bigint; received: bigint; way: BuyWay; link: string | null; kept: boolean }>
  | BuyStopped

const HASH = /^0x[0-9a-fA-F]{64}$/

const same = (a: unknown, b: unknown): boolean => {
  const left = parseAddress(a)
  return left !== null && left === parseAddress(b)
}

const stop = (reason: BuyStopReason, holding: BuyHolding, code?: string): BuyStopped => ({ kind: 'stopped', reason, holding, ...(code === undefined ? {} : { code }) })

const nonEmpty = (signature: unknown): Hex => {
  const bytes = hexBytes(signature)
  if (bytes === '0x') throw new RangeError('An empty signature.')
  return bytes
}

/**
 * Makes one Base gift in the version 3 vault. In order: the link written once for this page's origin, a page that
 * cannot carry one stopping at 'bad_input' before anything is read, saved or asked of a wallet; chain time and the
 * vault's next gift id; the key saved with
 * landsBefore = now + LANDS_BEFORE_START_SECONDS, before any prompt; the way chosen (chooseWay); the payer-proof
 * challenge; chain time read again; the challenge checked (payerProofLooksRight); the proof signed (prompt 1); the
 * quote; the order checked against chain time read again (checkBaseOrder); the key saved again with landsBefore =
 * the order's deadline; the payment (prompt 2, and 3 for two transactions); a batch the wallet cannot send falls back
 * to the signed path on the same ServerOk while FALLBACK_ROOM_SECONDS remain; the purchase read back by Moi's own
 * reader, from its receipt or, for a batch whose logs name no single transaction, by the gift's key for up to
 * KEY_FIND_WAIT; the gift put on the sent list; its link. Every refusal and failure comes back as 'stopped'; nothing is
 * thrown. The key is handed to the store and the link only; the payment signature, the ServerOk and the session are
 * never stored.
 */
export async function runBaseBuy(input: BaseBuyInput, ports: BuyPorts, onRow: (row: BuyRow) => void): Promise<BaseBuyOutcome> {
  const { wallet, chain, server, store, vault } = ports
  const payer = wallet.address
  const row = (id: BuyRowId, state: RowState, hash?: Hex) => onRow({ row: id, state, ...(hash === undefined ? {} : { hash }) })

  // Written by the same function, with the same origin, vault and key, as the link the gift gets once it is made, so
  // a page that could never hand the sender a link stops before the sender pays for a gift nobody could open.
  try {
    vaultGiftLink(ports.origin, CHAIN_ID, vault, 1n, input.claimKey)
  } catch {
    return stop('bad_input', 'nothing')
  }

  const started = await chain.now()
  let firstId: bigint
  try {
    firstId = await chain.nextGiftId()
  } catch {
    return stop('chain_silent', 'nothing')
  }
  if (started === undefined) return stop('chain_silent', 'nothing')

  let terms: GiftTerms
  let keyProof: Hex
  try {
    terms = { token: input.token, slots: input.slots, opensAt: 0n, expiry: input.expiry, gateToken: zeroAddress, gateMin: 0n, claimKey: privateKeyToAddress(input.claimKey) }
    // Throws for a note the vault would refuse, so no prompt is ever shown for a gift that cannot be made.
    termsHash(terms, input.note)
    keyProof = await signKeyProof(input.claimKey, CHAIN_ID, vault, payer)
  } catch {
    return stop('bad_input', 'nothing')
  }

  const making: MakingGift = {
    chainId: CHAIN_ID,
    vault,
    sender: payer,
    claimKey: input.claimKey,
    firstId: firstId.toString(),
    stock: input.token,
    ticker: input.ticker,
    name: input.name,
    usdcIn: input.amountIn.toString(),
    people: input.slots,
    expiry: input.expiry.toString(),
    note: input.note,
    madeAt: Number(started),
    stage: 'started',
    stoppedAt: null,
    landsBefore: Number(started) + LANDS_BEFORE_START_SECONDS,
    batch: true,
  }
  if (!store.keep(making)) return stop('no_storage', 'nothing')

  // Set once the wallet has been shown a batch: its "no" is not always true, so from then on the key is kept.
  let batchAsked = false
  const letGo = (reason: BuyStopReason, code?: string): BuyStopped => {
    if (batchAsked) return stop(reason, 'in_flight', code)
    store.drop(input.claimKey)
    return stop(reason, 'nothing', code)
  }
  const waitOut = (reason: BuyStopReason, code?: string): BuyStopped => stop(reason, 'in_flight', code)

  const [canBatch, eth, deployed] = await Promise.all([
    wallet.canBatch().catch(() => false),
    chain.ethBalance(payer).catch(() => 0n),
    chain.hasCode(payer).catch(() => false),
  ])
  let way = chooseWay({ canBatch, sponsored: ports.paymasterUrl !== undefined, ethEnough: eth >= LEAST_GAS_WEI, smartWallet: input.smartWallet, deployed })
  const mayRelay = !input.smartWallet || deployed
  const path: BuyPath = way === 'signed' ? 'signed' : 'allowance'

  row('prove', 'working')
  const challenge = await server.challenge({ vault, payer })
  if (challenge.kind !== 'challenge') {
    row('prove', 'failed')
    return letGo(challenge.code === NO_REPLY ? 'lost_touch' : 'server_refused', challenge.code)
  }
  // Read after the challenge came back, so its expiry is judged against the chain's clock as it is now.
  const proofTime = await chain.now()
  if (proofTime === undefined) {
    row('prove', 'failed')
    return letGo('chain_silent')
  }
  const proof = payerProofLooksRight(challenge.typedData, { chainId: CHAIN_ID, vault, payer, nowSeconds: proofTime })
  if (typeof proof === 'string') {
    row('prove', 'failed')
    return letGo('proof_mismatch', proof)
  }
  row('prove', 'in_wallet')
  let proofSignature: Hex
  try {
    proofSignature = nonEmpty(await wallet.signTypedData(proof))
  } catch (error) {
    row('prove', 'failed')
    return letGo(walletFault(error) === 'refused' ? 'proof_refused' : 'proof_failed')
  }
  row('prove', 'done')

  row('price', 'working')
  const order = await server.quote({ vault, payer, terms, note: input.note, amountIn: input.amountIn, keyProof, path, payerProof: { nonce: proof.message.nonce, signature: proofSignature } })
  if (order.kind !== 'order') {
    row('price', 'failed')
    return letGo(order.code === NO_REPLY ? 'lost_touch' : 'server_refused', order.code)
  }
  const checkTime = await chain.now()
  if (checkTime === undefined) {
    row('price', 'failed')
    return letGo('chain_silent')
  }
  const checked: CheckedOrder | OrderMismatch = await checkBaseOrder(order, { vault, payer, terms, note: input.note, keyProof, amountIn: input.amountIn, path, nowSeconds: checkTime, approver: ports.approver })
  if (typeof checked === 'string') {
    row('price', 'failed')
    return letGo('order_mismatch', checked)
  }
  const { deadline, minStockOut } = checked.purchase
  const record: MakingGift = { ...making, landsBefore: Number(deadline) }
  if (!store.keep(record)) {
    row('price', 'failed')
    return letGo('no_storage')
  }
  row('price', 'done')

  const expect: ReadBackExpect = { payer, keyAddress: terms.claimKey, token: input.token, minStockOut, amountIn: input.amountIn }
  const linkOf = (giftId: bigint): string | null => {
    try {
      return vaultGiftLink(ports.origin, CHAIN_ID, vault, giftId, input.claimKey)
    } catch {
      return null
    }
  }

  const settle = (back: ReadBack): BaseBuyOutcome => {
    if (typeof back === 'string') {
      row('read', 'failed')
      return back === 'reverted' ? waitOut('purchase_reverted') : waitOut('not_read_back', back)
    }
    const kept = store.finish(record, back.giftId)
    row('read', 'done')
    return { kind: 'sent', giftId: back.giftId, received: back.received, way, link: linkOf(back.giftId), kept }
  }

  const finish = async (hash: Hex): Promise<BaseBuyOutcome> => {
    row('read', 'working')
    return settle(await chain.readBack(hash, expect))
  }

  // Some EIP-7702 and EIP-5792 wallets, OKX among them, answer a batch with no transaction hash. The gift is then
  // found by its key with eth_call alone, because Base's public node refuses eth_getLogs, and the read stays working,
  // never failed, while the chain catches up: a stop shown before the gift is found would be untrue.
  const byKey = async (): Promise<BaseBuyOutcome> => {
    row('read', 'working')
    const back = await chain.giftByKey(expect, firstId)
    if (back !== 'not_seen') return settle(back)
    row('read', 'failed')
    return waitOut('not_read_back', 'no_lead')
  }

  const relay = async (typedData: ReceiveTypedData): Promise<BaseBuyOutcome> => {
    row('sign', 'in_wallet')
    let payment: Hex
    try {
      payment = nonEmpty(await wallet.signTypedData(typedData))
    } catch (error) {
      row('sign', 'failed')
      return letGo(walletFault(error) === 'refused' ? 'signature_refused' : 'signature_failed')
    }
    row('sign', 'done')
    const sendTime = await chain.now()
    if (sendTime !== undefined && deadline - sendTime < BigInt(SEND_LEAST_SECONDS)) return letGo('deadline_passed')

    row('relay', 'working')
    const relayed = await server.relay({
      vault,
      terms,
      note: input.note,
      keyProof,
      buy: { payer, amountIn: input.amountIn, minStockOut, deadline },
      payment,
      serverOk: checked.serverOk,
    })
    if (relayed.kind === 'refused') {
      row('relay', 'failed')
      return waitOut(relayed.code === NO_REPLY ? 'relay_lost' : 'relay_refused', relayed.code)
    }
    if (relayed.kind === 'relayed_before' && (relayed.hash === undefined || relayed.status === 'reverted' || relayed.status === 'no_event')) {
      row('relay', 'failed')
      return waitOut('relay_refused', `relayed_before:${relayed.status}`)
    }
    const hash = relayed.hash as Hex
    row('relay', 'done', hash)
    return finish(hash)
  }

  // A wallet's logs are a lead only: the one transaction they point to is read back through Moi's own reader.
  const leadOf = (logs: readonly Log[]): Hex | null => {
    const fromVault = logs.filter((log) => same(log.address, vault))
    const hashes = new Set(fromVault.map((log) => log.transactionHash).filter((hash): hash is Hex => typeof hash === 'string' && HASH.test(hash)))
    return hashes.size === 1 ? ([...hashes][0] ?? null) : null
  }

  // Ruling 4: a batch the wallet could not send reuses this same ServerOk on the signed path while there is room.
  const fallBack = async (): Promise<BaseBuyOutcome> => {
    const now = await chain.now()
    if (!mayRelay || now === undefined || deadline - now < BigInt(FALLBACK_ROOM_SECONDS)) return waitOut('no_batch')
    way = 'signed'
    return relay(receiveWithAuthorizationTypedData(vault, checked.purchase))
  }

  const batch = async (calls: readonly BuyCall[]): Promise<BaseBuyOutcome> => {
    row('batch', 'in_wallet')
    batchAsked = true
    let landing: BatchLanding
    try {
      landing = await wallet.sendBatch(calls, () => row('batch', 'confirming'), ports.paymasterUrl)
    } catch (error) {
      row('batch', 'failed')
      const fault = walletFault(error)
      if (fault === 'no_batch') return fallBack()
      return waitOut(fault === 'refused' ? 'batch_refused' : fault === 'no_fee' ? 'no_fee' : 'wallet_failed')
    }
    if (landing.kind !== 'landed') {
      row('batch', 'failed')
      return waitOut(landing.kind === 'failed' ? 'batch_failed' : 'unconfirmed')
    }
    row('batch', 'done')
    const hash = leadOf(landing.logs)
    return hash === null ? byKey() : finish(hash)
  }

  const twoSteps = async (calls: readonly [BuyCall, BuyCall], gasLimit: bigint): Promise<BaseBuyOutcome> => {
    const [approve, buy] = calls
    row('allow', 'in_wallet')
    let approveHash: Hex
    try {
      approveHash = await wallet.sendOne({ to: approve.to, data: approve.data })
    } catch (error) {
      row('allow', 'failed')
      const fault = walletFault(error)
      return letGo(fault === 'refused' ? 'approve_refused' : fault === 'no_fee' ? 'no_fee' : 'approve_failed')
    }
    row('allow', 'confirming', approveHash)
    const approved = await chain.waitMined(approveHash)
    if (approved !== 'success') {
      row('allow', 'failed', approveHash)
      return letGo('approve_failed', approved)
    }
    row('allow', 'done', approveHash)
    const now = await chain.now()
    if (now === undefined) return letGo('chain_silent')
    if (deadline - now < BigInt(SEND_LEAST_SECONDS)) return letGo('deadline_passed')

    row('buy', 'in_wallet')
    let hash: Hex
    try {
      hash = await wallet.sendOne({ to: buy.to, data: buy.data, gas: gasLimit })
    } catch (error) {
      row('buy', 'failed')
      const fault = walletFault(error)
      return waitOut(fault === 'refused' ? 'buy_refused' : fault === 'no_fee' ? 'no_fee' : 'wallet_failed')
    }
    row('buy', 'confirming', hash)
    const mined = await chain.waitMined(hash)
    if (mined !== 'success') {
      row('buy', 'failed', hash)
      return mined === 'reverted' ? waitOut('purchase_reverted') : waitOut('unconfirmed')
    }
    row('buy', 'done', hash)
    return finish(hash)
  }

  if (checked.path === 'signed') return relay(checked.typedData)
  return way === 'two' ? twoSteps(checked.calls, checked.gasLimit) : batch(checked.calls)
}

export type PriceCheckInput = Readonly<{ token: Address; slots: number; amountIn: bigint }>

const BAD: Refused = Object.freeze({ kind: 'refused', code: BAD_REPLY })

/**
 * The automatic check while the sender types: the price Moi would quote, from buy-price only. Opens no wallet, signs
 * nothing and saves nothing. A price whose figures do not hold together (no stock, a minimum outside 99 to 100
 * percent of the quote, or a per-person figure that is not the minimum shared out) answers 'bad_reply'; slots that are
 * not a whole number from 1 answer 'bad_request'.
 */
export async function baseCheck(input: PriceCheckInput, ports: Pick<BuyPorts, 'vault' | 'server'>): Promise<BasePrice | Refused> {
  let price: BasePrice | Refused
  try {
    price = await ports.server.price({ vault: ports.vault, token: input.token, slots: input.slots, amountIn: input.amountIn })
  } catch {
    return { kind: 'refused', code: 'bad_request' }
  }
  if (price.kind !== 'price') return price
  const floor = (price.stockOut * FLOOR_PERCENT + 99n) / 100n
  const holds =
    price.stockOut > 0n &&
    price.minStockOut >= floor &&
    price.minStockOut <= price.stockOut &&
    price.sharesPerSlotAtLeast === price.minStockOut / BigInt(input.slots)
  return holds ? price : BAD
}
