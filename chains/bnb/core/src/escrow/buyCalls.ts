import {
  BaseError,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  ExecutionRevertedError,
  isAddressEqual,
  isHex,
  keccak256,
  maxUint256,
  maxUint64,
  parseAbi,
  parseEventLogs,
  slice,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
  type StateOverride,
} from 'viem'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import { BNB_USDT, normaliseSignature, PERMIT2, permit2BuyTypedData, routeHash, termsHash, type GiftTerms, type Purchase } from '@moi/escrow/typedData'
import { CHAIN_ID } from '../chain.ts'
import { bStockGiftVaultAbi } from './abi.ts'
import { DEFAULT_GAS_CAPS, paddedGasLimit } from './relayer.ts'
import { MAX_ROUTE_BYTES, TRADE_SELECTOR } from './routeCheck.ts'

// The two ways a version 3 BNB purchase reaches the vault, built from one order so they can never disagree. The
// allowance batch is for a wallet that batches: the payer approves the vault for exactly amountIn and calls
// buyAndGift in one confirmation, paying its own gas. The Permit2 path is for a wallet that cannot: the payer signs
// one PermitWitnessTransferFrom and Moi's relayer sends buyAndGift through the private RPC (relayer.ts relayBuy).
// simulateBnbBuy runs the whole allowance batch against BNB Chain before it is handed over. BNB Chain has no Builder
// Code, so the calls end with their arguments. Nothing here signs or sends anything.

const BSC_USD = parseAddress(BNB_USDT) as Address
const PERMIT2_ADDRESS = parseAddress(PERMIT2) as Address
/**
 * The storage slot of BSC-USD's allowance mapping. Read back on BNB Chain on 30 November 2026 by a separate live
 * probe, not part of the tests: an eth_call with this slot overridden makes allowance(owner, spender) answer the
 * written value.
 */
export const BSC_USD_ALLOWANCE_SLOT = 2n
/** How many random Permit2 nonces are tried before giving up. One used nonce in 2^256 makes a second try a formality. */
export const PERMIT2_NONCE_ATTEMPTS = 4

const MAX_SLOTS = 500

export const permit2NonceAbi = parseAbi(['function nonceBitmap(address owner, uint256 wordPos) view returns (uint256)'])

/** One purchase as the approver's ServerOk covers it, with the exact router call data the vault will run. */
export type BnbBuyOrder = Readonly<{
  vault: Address
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  payer: Address
  amountIn: bigint
  minStockOut: bigint
  deadline: bigint
  routerCallData: Hex
  serverOk: Hex
}>

/** BStockGiftVault.Buy. */
export type BnbBuyArgument = Readonly<{ payer: Address; amountIn: bigint; minStockOut: bigint; deadline: bigint }>

/** buyAndGift(t, note, keyProof, b, routerCallData, payment, serverOk), in order. */
export type BnbBuyAndGiftArgs = readonly [GiftTerms, Hex, Hex, BnbBuyArgument, Hex, Hex, Hex]

export type BatchCall = Readonly<{ to: Address; data: Hex; value: 0n }>

/** The allowance path: two calls sent together from the payer, who must be the caller (PayerNotCaller). */
export type BnbAllowanceBatch = Readonly<{
  kind: 'allowance'
  vault: Address
  from: Address
  calls: readonly [BatchCall, BatchCall]
  args: BnbBuyAndGiftArgs
}>

/** The Permit2 path, before the payer signs: the message, and the nonce the payment will carry. */
export type BnbPermit2Purchase = Readonly<{
  kind: 'permit2'
  vault: Address
  payer: Address
  nonce: bigint
  typedData: ReturnType<typeof permit2BuyTypedData>
}>

type Checked = Readonly<{
  vault: Address
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  serverOk: Hex
  buy: BnbBuyArgument
  routerCallData: Hex
  purchase: Purchase
}>

const isUint64 = (value: unknown): value is bigint => typeof value === 'bigint' && value >= 0n && value <= maxUint64
const isUint256 = (value: unknown): value is bigint => typeof value === 'bigint' && value >= 0n && value <= maxUint256
const isAmount = (value: unknown): value is bigint => isUint256(value) && value > 0n

function party(value: unknown, what: string): Address {
  const parsed = parseAddress(value)
  if (parsed === null || parsed === zeroAddress) throw new TypeError(`The ${what} is not a usable address.`)
  return parsed
}

function callData(value: unknown): Hex {
  if (typeof value !== 'string' || !isHex(value, { strict: true }) || value.length % 2 !== 0) {
    throw new TypeError('The router call data is not whole bytes of hex.')
  }
  const bytes = (value.length - 2) / 2
  if (bytes < 4 || bytes > MAX_ROUTE_BYTES) throw new RangeError(`The router call data must be 4 to ${MAX_ROUTE_BYTES} bytes.`)
  const data = value.toLowerCase() as Hex
  if (slice(data, 0, 4) !== TRADE_SELECTOR) throw new TypeError('The router call data is not the trading contract function.')
  return data
}

// Every builder and simulateBnbBuy's own check run this one parse, so what is checked is what is encoded.
function checkOrder(order: BnbBuyOrder): Checked {
  if (typeof order !== 'object' || order === null) throw new TypeError('The purchase is missing.')
  const record = vaultByAddress(CHAIN_ID, order.vault)
  if (record === null || record.generation !== 'v3') throw new TypeError("The vault is not Moi's version 3 vault on BNB Chain.")
  const t = order.terms
  if (typeof t !== 'object' || t === null) throw new TypeError('The purchase needs its terms.')
  const gateToken = parseAddress(t.gateToken)
  if (gateToken === null) throw new TypeError('The gate token is not an address.')
  if (!Number.isInteger(t.slots) || t.slots < 1 || t.slots > MAX_SLOTS) throw new RangeError('slots must be 1 to 500.')
  if (!isUint64(t.opensAt) || !isUint64(t.expiry) || !isUint256(t.gateMin)) throw new RangeError('A gift term is out of its range.')
  const terms: GiftTerms = {
    token: party(t.token, 'token'),
    slots: t.slots,
    opensAt: t.opensAt,
    expiry: t.expiry,
    gateToken,
    gateMin: t.gateMin,
    claimKey: party(t.claimKey, 'claim key'),
  }
  // termsHash refuses a note that is not whole bytes or is longer than the vault's 512.
  const termsDigest = termsHash(terms, order.note)
  const keyProof = normaliseSignature(order.keyProof)
  if (keyProof === null) throw new TypeError('The key proof is not a 65-byte signature the vault accepts.')
  const serverOk = normaliseSignature(order.serverOk)
  if (serverOk === null) throw new TypeError('The ServerOk is not a 65-byte signature the vault accepts.')
  const payer = party(order.payer, 'payer')
  if (payer === record.address) throw new TypeError('The vault cannot pay for its own gift.')
  if (!isAmount(order.amountIn) || !isAmount(order.minStockOut)) throw new RangeError('amountIn and minStockOut must be positive.')
  if (!isUint64(order.deadline) || order.deadline === 0n) throw new RangeError('The deadline must be a positive uint64.')
  const routerCallData = callData(order.routerCallData)
  const buy: BnbBuyArgument = { payer, amountIn: order.amountIn, minStockOut: order.minStockOut, deadline: order.deadline }
  return {
    vault: record.address,
    terms,
    note: order.note.toLowerCase() as Hex,
    keyProof,
    serverOk,
    buy,
    routerCallData,
    purchase: { payer, terms: termsDigest, amountIn: buy.amountIn, minStockOut: buy.minStockOut, route: routeHash(routerCallData), deadline: buy.deadline },
  }
}

function argsOf(c: Checked): BnbBuyAndGiftArgs {
  return Object.freeze([c.terms, c.note, c.keyProof, c.buy, c.routerCallData, '0x', c.serverOk] as const)
}

function encodeBuy(args: BnbBuyAndGiftArgs): Hex {
  return encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: 'buyAndGift', args })
}

function approveCall(vault: Address, amountIn: bigint): BatchCall {
  return { to: BSC_USD, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [vault, amountIn] }), value: 0n }
}

/**
 * The allowance batch for `order`: BSC-USD.approve(vault, amountIn) for exactly the amount in, then
 * vault.buyAndGift(terms, note, keyProof, buy, routerCallData, empty payment, serverOk). Both go from the payer, as
 * one atomic batch; the empty payment makes the vault pull from its caller, which must be the payer. Throws TypeError
 * or RangeError for an order that does not parse: a vault other than Moi's version 3 vault on BNB Chain, a zero or
 * malformed payer, token or claim key, a payer that is the vault, a key proof or ServerOk that is not the strict
 * 65-byte form, an amount or minimum that is not positive, a deadline outside uint64, a note the vault would refuse,
 * or router call data that is not the trading contract's one function in 4 to 16,384 bytes.
 */
export function allowanceBatch(order: BnbBuyOrder): BnbAllowanceBatch {
  const c = checkOrder(order)
  const args = argsOf(c)
  return Object.freeze({
    kind: 'allowance',
    vault: c.vault,
    from: c.buy.payer,
    calls: Object.freeze([approveCall(c.vault, c.buy.amountIn), { to: c.vault, data: encodeBuy(args), value: 0n }] as const),
    args,
  })
}

/**
 * What the payer signs on the Permit2 path: Permit2's PermitWitnessTransferFrom for BSC-USD, exactly amountIn, the
 * vault as spender, the purchase deadline and the MoiBuy witness (permit2BuyTypedData), with `nonce` as the Permit2
 * nonce. The witness carries the terms hash, minStockOut, the route hash of exactly this router call data and the
 * deadline, so the signature pays for this purchase only. Throws as allowanceBatch does, and RangeError for a nonce
 * outside uint256.
 */
export function permit2Purchase(order: BnbBuyOrder, nonce: bigint): BnbPermit2Purchase {
  const c = checkOrder(order)
  if (!isUint256(nonce)) throw new RangeError('The Permit2 nonce must fit uint256.')
  return Object.freeze({ kind: 'permit2', vault: c.vault, payer: c.buy.payer, nonce, typedData: permit2BuyTypedData(c.vault, c.purchase, nonce) })
}

function randomNonce(): bigint {
  return BigInt(toHex(globalThis.crypto.getRandomValues(new Uint8Array(32))))
}

/**
 * A random Permit2 nonce that `payer` has not used, by Permit2's own nonceBitmap at the latest block: the nonce's
 * high 248 bits name the bitmap word and its low 8 bits the bit, and a set bit is a used nonce. Tries
 * PERMIT2_NONCE_ATTEMPTS random nonces and throws when every one is used, or when a read fails. `random` is for
 * tests. Not covered: a nonce the payer uses elsewhere between this read and the purchase, which only makes their
 * own signature fail.
 */
export async function unusedPermit2Nonce(
  client: Pick<PublicClient, 'readContract'>,
  payer: Address,
  random: () => bigint = randomNonce,
): Promise<bigint> {
  const owner = party(payer, 'payer')
  for (let attempt = 0; attempt < PERMIT2_NONCE_ATTEMPTS; attempt += 1) {
    const nonce = random()
    if (!isUint256(nonce)) throw new RangeError('A Permit2 nonce must fit uint256.')
    const bitmap = await client.readContract({ address: PERMIT2_ADDRESS, abi: permit2NonceAbi, functionName: 'nonceBitmap', args: [owner, nonce >> 8n] })
    if (((bitmap >> (nonce & 0xffn)) & 1n) === 0n) return nonce
  }
  throw new Error('Every Permit2 nonce tried was already used.')
}

/** The BSC-USD storage slot holding allowance(owner, spender). */
export function bscUsdAllowanceSlot(owner: Address, spender: Address): Hex {
  const ownerSlot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, BSC_USD_ALLOWANCE_SLOT]))
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [spender, ownerSlot]))
}

/** The reads simulateBnbBuy makes. Narrow so a test can stand in a client over a fake transport. */
export type BnbSimulationReader = Pick<PublicClient, 'getChainId' | 'getBlock' | 'estimateGas' | 'simulateBlocks'> &
  Readonly<{ chain?: Readonly<{ id: number }> | undefined }>

export type BnbBuyFailure = 'not_a_purchase' | 'wrong_chain' | 'reverted' | 'approve_reverted' | 'gas_short' | 'gas_over_cap' | 'no_stock' | 'upstream_error'

export type BnbBuySimulation =
  | Readonly<{
      ok: true
      /** The block the estimate was taken at and the simulated block was built on. */
      blockNumber: bigint
      gas: Readonly<{ estimate: bigint; limit: bigint; used: bigint; approveUsed: bigint }>
      giftId: bigint
      /** GiftBought's amountIn: the BSC-USD the purchase spent. */
      spent: bigint
      received: bigint
      remainder: bigint
      /** What the vault's own stock balance rose by: received less the remainder paid back to the payer. */
      stockToVault: bigint
    }>
  | Readonly<{
      ok: false
      failure: BnbBuyFailure
      /** Plain words, from a fixed list. Upstream text never rides here; it goes to `log`. */
      reason: string
      /** The custom error's name, a known revert text, or the 4-byte selector. Never free text from a contract. */
      revert?: string
      gas?: Readonly<{ estimate: bigint; limit: bigint; used?: bigint }>
    }>

export type BnbBuySimulationRequest = Readonly<{
  client: BnbSimulationReader
  batch: BnbAllowanceBatch
  /** The highest gas limit allowed for buyAndGift; the relayer's own purchase cap unless given. */
  cap?: bigint
  log?: (detail: string) => void
}>

// What each known refusal means for the sender, keyed by the vault's custom error name or by the exact revert text
// BSC-USD uses. The trading contract's own revert text never reaches here: the vault calls it without copying its
// answer and reverts TradeFailed. A name missing here still comes back, with the general sentence.
const PLAIN_WORDS: Readonly<Record<string, string>> = {
  BadServerOk: "Moi's approval does not match this purchase, or was not signed by the vault's approver.",
  ServerOkExpired: "Moi's approval for this purchase has run out of time.",
  ServerOkWindowTooLong: "Moi's approval runs further ahead than the vault allows.",
  PayerNotCaller: 'Only the paying wallet can send this purchase itself.',
  StockShort: 'The trade would deliver less stock than the minimum the sender accepted.',
  TradeFailed: "Binance's trade for this purchase would fail.",
  BadTradeCall: 'The trade is not the one call the vault runs.',
  UsdtNotRestored: "The vault's BSC-USD would not end where it began.",
  OtherTokenMoved: 'The trade would move another token the vault holds.',
  EnforcedPause: 'New gifts are paused on this vault.',
  TokenNotListed: 'The vault does not list this stock.',
  NotListed: 'The vault does not list this stock.',
  NotStockToken: 'The token is not a stock the vault accepts.',
  BadSender: 'The vault cannot pay for its own gift.',
  ClaimKeyAlreadyUsed: 'This gift link was already used for another gift.',
  BadKeyProof: 'The gift link did not sign for this sender.',
  ZeroAmount: 'The purchase would leave a slot with nothing in it.',
  ZeroMinimum: 'The purchase has no minimum stock out.',
  ZeroAddress: 'The purchase names a zero address.',
  ZeroClaimKey: 'The gift has no claim key.',
  AmountTooLarge: 'The purchase is larger than the vault can record.',
  BadSlotCount: 'The number of people is outside what the vault allows.',
  NoteTooLong: 'The note is longer than the vault allows.',
  ExpiryAfterServiceEnd: "The gift would expire after the vault's service end.",
  LifetimeTooLong: 'The gift would stay open longer than the vault allows.',
  ClaimWindowTooShort: 'The gift leaves too little time to open it.',
  OpensAtNotBeforeExpiry: 'The gift would open only after it expires.',
  BadGate: 'The holder rule on this gift is not one the vault accepts.',
  SenderNotAllowed: 'The stock token does not let this wallet send it.',
  SenderCannotReceive: 'The stock token would not let this wallet get stock back.',
  VaultCannotHoldAndSend: 'The stock token does not let the vault hold or send it right now.',
  PayoutMismatch: 'The stock token moved a different amount than asked.',
  SafeERC20FailedOperation: 'A token transfer the purchase needs was refused.',
  ReentrancyGuardReentrantCall: 'The purchase tried to call back into the vault.',
  RuleGasTooLow: "The gas limit leaves too little for the stock token's rule checks.",
  BalanceReadGasTooLow: 'The gas limit leaves too little to read a balance.',
  GateGasTooLow: 'The gas limit leaves too little for the holder check.',
  'BEP20: transfer amount exceeds balance': 'The payer does not hold enough BSC-USD.',
  'BEP20: transfer amount exceeds allowance': 'The payer has not allowed the vault this much BSC-USD.',
}
const GENERAL_WORDS = 'The purchase would fail on chain.'
const NO_REASON = 'no reason given'
const GAS_REVERTS: ReadonlySet<string> = new Set(['RuleGasTooLow', 'BalanceReadGasTooLow', 'GateGasTooLow'])

/**
 * The name of a refusal from its raw revert bytes: a custom error of the vault by name, an Error(string) only when its
 * text is in PLAIN_WORDS (any other text is from whichever contract reverted, and goes to the log), Panic with its
 * code, or the 4-byte selector of anything else.
 */
function revertOf(data: unknown): Readonly<{ name: string; text?: string }> {
  if (typeof data !== 'string' || !isHex(data, { strict: true }) || data.length < 10) return { name: NO_REASON }
  try {
    // viem adds Error(string) and Panic(uint256) to the ABI it decodes with, which its types do not name.
    const decoded = decodeErrorResult({ abi: bStockGiftVaultAbi, data: data as Hex }) as Readonly<{ errorName: string; args?: readonly unknown[] }>
    if (decoded.errorName === 'Error') {
      const text = String(decoded.args?.[0] ?? '')
      return Object.hasOwn(PLAIN_WORDS, text) ? { name: text } : { name: 'Error(string)', text }
    }
    if (decoded.errorName === 'Panic') return { name: `Panic(${String(decoded.args?.[0])})` }
    return { name: decoded.errorName }
  } catch {
    return { name: slice(data as Hex, 0, 4) }
  }
}

function wordsFor(name: string): string {
  return Object.hasOwn(PLAIN_WORDS, name) ? (PLAIN_WORDS[name] as string) : GENERAL_WORDS
}

function reasonOf(error: unknown): string {
  if (error instanceof BaseError) return error.shortMessage
  return error instanceof Error ? error.message : String(error)
}

// An estimate that reverts carries its revert bytes on some error in the cause chain; a network failure carries none.
function estimateRevert(error: unknown): Readonly<{ name: string; text?: string }> | null {
  if (!(error instanceof BaseError)) return null
  const withData = error.walk((cause) => {
    const data = (cause as { data?: unknown } | null)?.data
    return typeof data === 'string' && isHex(data) && data.length >= 10
  }) as { data?: Hex } | null
  if (withData?.data !== undefined) return revertOf(withData.data)
  if (error.walk((cause) => cause instanceof ExecutionRevertedError) !== null) return { name: NO_REASON }
  return null
}

type Plan = Readonly<{ vault: Address; payer: Address; token: Address; buy: BnbBuyArgument; approve: BatchCall; buyData: Hex }>

// The batch is checked like an input: its arguments go back through the builder's own parse and are encoded again,
// and every byte handed over must match what that produces.
function planOf(batch: BnbAllowanceBatch): Plan | null {
  if (batch?.kind !== 'allowance' || !Array.isArray(batch.args) || batch.args.length !== 7) return null
  const [terms, note, keyProof, buy, routerCallData, payment, serverOk] = batch.args
  let c: Checked
  try {
    c = checkOrder({ vault: batch.vault, terms, note, keyProof, routerCallData, serverOk, ...buy })
  } catch {
    return null
  }
  const [approve, buyCall] = batch.calls ?? []
  const expected = approveCall(c.vault, c.buy.amountIn)
  const buyData = encodeBuy(argsOf(c))
  const good =
    payment === '0x' &&
    batch.from === c.buy.payer &&
    approve?.to === expected.to &&
    approve.data === expected.data &&
    approve.value === 0n &&
    buyCall?.to === c.vault &&
    buyCall.value === 0n &&
    buyCall.data === buyData
  return good ? { vault: c.vault, payer: c.buy.payer, token: c.terms.token, buy: c.buy, approve: expected, buyData } : null
}

/**
 * Runs the whole allowance batch against BNB Chain without sending it and returns its gas, or why it would fail in
 * plain words. In order: the batch is checked against what allowanceBatch would build from its own arguments
 * ('not_a_purchase'); the client and the RPC must be BNB Chain ('wrong_chain'); buyAndGift's gas is estimated at the
 * latest block from the payer with the payer's allowance to the vault already in place, as the batch's first call
 * gives it ('reverted' with the refusal if the estimate reverts); the limit is the estimate plus 30 percent, rounded
 * up (relayer.ts paddedGasLimit), and at most `cap`, the relayer's purchase cap of 1,600,000 unless given
 * ('gas_over_cap', before any simulation); then one eth_simulateV1 block on top of that same block, one second after
 * it (a block 12 seconds ahead makes some venues' oracles look stale), runs the vault's stock balance read, the
 * approval, buyAndGift with exactly that limit, and the balance read again, all from the payer. A buyAndGift that ran
 * short of gas, by a vault gas floor error or by using at least 63/64 of its limit, is 'gas_short'; any other refusal
 * is 'reverted' (or 'approve_reverted') with its name in `revert`. `ok` is true only when the vault logged exactly one
 * GiftBought for the payer, spent no more than amountIn, received at least minStockOut, and its own stock balance
 * rose by received less the remainder ('no_stock' otherwise). A failed or malformed node answer is 'upstream_error'.
 * Nothing is sent. Not covered: a wallet's own batch contract, whose wrapper and gas are the wallet's; the payer's
 * balance, which the simulation reads as it is and the caller checks first.
 */
export async function simulateBnbBuy(request: BnbBuySimulationRequest): Promise<BnbBuySimulation> {
  const log = request.log ?? (() => undefined)
  const fail = (failure: BnbBuyFailure, reason: string, extra: Partial<{ revert: string; gas: { estimate: bigint; limit: bigint; used?: bigint } }> = {}): BnbBuySimulation =>
    Object.freeze({ ok: false, failure, reason, ...extra })
  const refusal = (failure: 'reverted' | 'approve_reverted' | 'gas_short', revert: Readonly<{ name: string; text?: string }>, gas?: { estimate: bigint; limit: bigint; used?: bigint }) => {
    if (revert.text !== undefined) log(`revert text: ${revert.text}`)
    return fail(failure, wordsFor(revert.name), { revert: revert.name, ...(gas === undefined ? {} : { gas }) })
  }

  const cap = request.cap ?? DEFAULT_GAS_CAPS.buyAndGift
  if (typeof cap !== 'bigint' || cap <= 0n) throw new RangeError('The gas cap must be a bigint above zero.')
  const plan = planOf(request.batch)
  if (plan === null) return fail('not_a_purchase', 'The calls are not a purchase this server builds.')
  const { client } = request
  if (client?.chain?.id !== CHAIN_ID) return fail('wrong_chain', 'The client is not on BNB Chain.')

  let head: Readonly<{ number: bigint; timestamp: bigint }>
  try {
    if ((await client.getChainId()) !== CHAIN_ID) return fail('wrong_chain', 'The RPC is not BNB Chain.')
    const block = await client.getBlock({ blockTag: 'latest' })
    if (typeof block.number !== 'bigint' || typeof block.timestamp !== 'bigint') return fail('upstream_error', 'BNB Chain gave no latest block.')
    head = { number: block.number, timestamp: block.timestamp }
  } catch (error) {
    log(`upstream: ${reasonOf(error)}`)
    return fail('upstream_error', 'BNB Chain could not be reached.')
  }

  const allowance: StateOverride = [
    { address: BSC_USD, stateDiff: [{ slot: bscUsdAllowanceSlot(plan.payer, plan.vault), value: toHex(plan.buy.amountIn, { size: 32 }) }] },
  ]
  let estimate: bigint
  try {
    estimate = await client.estimateGas({ account: plan.payer, to: plan.vault, data: plan.buyData, blockNumber: head.number, stateOverride: allowance })
  } catch (error) {
    const revert = estimateRevert(error)
    if (revert === null) {
      log(`upstream: ${reasonOf(error)}`)
      return fail('upstream_error', 'BNB Chain could not estimate the purchase.')
    }
    return refusal(GAS_REVERTS.has(revert.name) ? 'gas_short' : 'reverted', revert)
  }
  if (typeof estimate !== 'bigint' || estimate <= 0n) return fail('upstream_error', 'BNB Chain gave no gas estimate.')
  const limit = paddedGasLimit(estimate)
  if (limit > cap) return fail('gas_over_cap', 'The purchase needs more gas than Moi allows for one.', { gas: { estimate, limit } })

  const stockBalance = { account: plan.payer, to: plan.token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [plan.vault] }) }
  const calls = [stockBalance, { account: plan.payer, to: plan.approve.to, data: plan.approve.data }, { account: plan.payer, to: plan.vault, data: plan.buyData, gas: limit }, stockBalance]
  let results: ReadonlyArray<Readonly<{ status: string; data: Hex; gasUsed: bigint; logs?: readonly unknown[] | undefined }>>
  try {
    const [block] = await client.simulateBlocks({
      blockNumber: head.number,
      blocks: [{ blockOverrides: { number: head.number + 1n, time: head.timestamp + 1n }, calls }],
    })
    results = (block?.calls ?? []) as typeof results
  } catch (error) {
    log(`upstream: ${reasonOf(error)}`)
    return fail('upstream_error', 'BNB Chain could not simulate the purchase.')
  }
  if (results.length !== calls.length) return fail('upstream_error', 'BNB Chain answered the simulation with the wrong number of calls.')

  const [before, approved, bought, after] = results
  if (before?.status !== 'success' || after?.status !== 'success' || approved === undefined || bought === undefined) {
    return fail('upstream_error', "The vault's stock balance could not be read.")
  }
  if (approved.status !== 'success') return refusal('approve_reverted', revertOf(approved.data))
  const gas = { estimate, limit, used: bought.gasUsed }
  if (bought.status !== 'success') {
    const revert = revertOf(bought.data)
    // An inner call that runs out leaves the outer frame only the 1/64 it held back, so at least 63/64 is used.
    const ranOut = revert.name === NO_REASON && bought.gasUsed * 64n >= limit * 63n
    if (GAS_REVERTS.has(revert.name) || ranOut) {
      return fail('gas_short', ranOut ? 'The purchase ran out of gas at the estimate plus 30 percent.' : wordsFor(revert.name), { revert: revert.name, gas })
    }
    return refusal('reverted', revert, gas)
  }

  const logs = (bought.logs ?? []) as Parameters<typeof parseEventLogs>[0]['logs']
  const events = parseEventLogs({ abi: bStockGiftVaultAbi, eventName: 'GiftBought', logs }).filter(
    (event) => parseAddress(event.address) === plan.vault && isAddressEqual(event.args.payer, plan.payer),
  )
  const [event] = events
  if (events.length !== 1 || event === undefined) return fail('no_stock', 'The vault recorded no purchase for this payer.', { gas })
  let stockToVault: bigint
  try {
    stockToVault = BigInt(after.data) - BigInt(before.data)
  } catch {
    return fail('upstream_error', "The vault's stock balance could not be read.")
  }
  const { giftId, amountIn: spent, received, remainder } = event.args
  if (received < plan.buy.minStockOut || stockToVault <= 0n || stockToVault !== received - remainder || spent > plan.buy.amountIn) {
    log(`received ${received}, remainder ${remainder}, vault balance rose ${stockToVault}, spent ${spent}`)
    return fail('no_stock', 'The vault did not end up holding the stock the purchase reports.', { gas })
  }
  return Object.freeze({
    ok: true,
    blockNumber: head.number,
    gas: Object.freeze({ ...gas, approveUsed: approved.gasUsed }),
    giftId,
    spent,
    received,
    remainder,
    stockToVault,
  })
}
