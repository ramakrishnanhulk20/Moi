import {
  BaseError,
  concat,
  decodeErrorResult,
  encodeFunctionData,
  ExecutionRevertedError,
  isAddressEqual,
  isHex,
  maxUint256,
  maxUint64,
  parseEventLogs,
  size,
  slice,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type StateOverride,
} from 'viem'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import {
  normaliseSignature,
  receiveWithAuthorizationTypedData,
  termsHash,
  type GiftTerms,
  type Purchase,
} from '@moi/escrow/typedData'
import { erc20Abi } from '../abi/erc20.ts'
import { BASE_MAINNET_CHAIN_ID, BASE_USDC, type MainnetReader } from '../aero.ts'
import { DATA_SUFFIX, withBuilderCode } from '../builderCode.ts'
import type { makePublicClient } from '../chain.ts'
import { gasWithMargin, usdcAllowanceSlot } from '../quote.ts'
import { b20GiftVaultAbi } from './abi.ts'

// The two ways a v3 Base purchase reaches the vault (DECISIONS 27 Nov, item 4), built from one order so they can
// never disagree. The allowance batch is for a wallet that batches: the payer approves the vault and calls
// buyAndGift in one confirmation. The signed path is for a wallet that cannot: the payer signs one USDC
// authorization and Moi's relayer sends buyAndGift with it. simulateBuy proves either one against Base before it is
// handed over. Nothing here signs or sends anything.

/** Q9: a purchase's gas limit is 1.5 times the node's estimate, because the Aero fee hook needs its reserve in hand. */
export const BUY_GAS_MARGIN_PERCENT = 150n
/**
 * The highest purchase limit ever handed over. Measured use is about 637,000 gas by allowance and 670,000 relayed on
 * the first swap in a block, so 1.5 times a healthy estimate sits near 1,000,000; a limit past 2,000,000 means the
 * call changed shape and is refused rather than paid for. A Base block holds far more than this, so no cap on the
 * block's side applies.
 */
export const BUY_GAS_CAP = 2_000_000n

const WORD_BYTES = 32
const MAX_SLOTS = 500
// A smart wallet's ERC-1271 answer can be longer than 65 bytes; nothing real is longer than this.
const MAX_PAYMENT_BYTES = 8_192
const ROUTE = /^0x[0-9a-fA-F]{64}$/

/**
 * `data` followed by zero bytes and then DATA_SUFFIX, with just enough zeros that the whole is a whole number of
 * 32-byte words (Q11). A batching wallet ABI-encodes each call's data as a bytes value and pads the last one to a
 * word, and Base reads the Builder Code only from the end of the transaction's own data: with the call already
 * word-aligned, nothing follows the suffix and the transaction ends in the 8021 marker. The vault ignores the
 * trailing bytes (V3-C33). Throws TypeError for data that is not whole bytes of hex.
 */
export function withAlignedBuilderCode(data: Hex): Hex {
  if (typeof data !== 'string' || !isHex(data, { strict: true }) || data.length % 2 !== 0) {
    throw new TypeError('The call data must be whole bytes of hex.')
  }
  const zeros = (WORD_BYTES - ((size(data) + size(DATA_SUFFIX)) % WORD_BYTES)) % WORD_BYTES
  return concat([data, `0x${'00'.repeat(zeros)}`, DATA_SUFFIX])
}

/**
 * One purchase as the approver's ServerOk covers it. `route` is the quote's poolRoute, read from the vault; it is not
 * a buyAndGift argument, but the USDC nonce carries it. `serverOk` may be left out while the approver has not signed:
 * the shapes are then built but not ready, and simulateBuy refuses them.
 */
export type BuyOrder = Readonly<{
  vault: Address
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  payer: Address
  amountIn: bigint
  minStockOut: bigint
  route: Hex
  deadline: bigint
  serverOk?: Hex
}>

/** B20GiftVault.Buy. */
export type BuyArgument = Readonly<{ payer: Address; amountIn: bigint; minStockOut: bigint; deadline: bigint }>

/** buyAndGift(t, note, keyProof, b, payment, serverOk), in order. */
export type BuyAndGiftArgs = readonly [GiftTerms, Hex, Hex, BuyArgument, Hex, Hex]

export type BatchCall = Readonly<{ to: Address; data: Hex; value: 0n }>

/** The allowance path: two calls sent together from the payer, who must be the caller (PayerNotCaller). */
export type AllowanceBatch = Readonly<{
  kind: 'allowance'
  vault: Address
  from: Address
  calls: readonly [BatchCall, BatchCall]
  args: BuyAndGiftArgs
  ready: boolean
}>

/** The signed path, before the payer signs: what the payer signs, and the nonce the vault will rebuild. */
export type SignedPurchase = Readonly<{
  kind: 'signed'
  vault: Address
  payer: Address
  typedData: ReturnType<typeof receiveWithAuthorizationTypedData>
  nonce: Hex
}>

/** The signed path once the payer has signed: buyAndGift exactly as Moi's relayer sends it. */
export type RelayedBuy = Readonly<{
  kind: 'relayed'
  vault: Address
  from: Address
  to: Address
  data: Hex
  args: BuyAndGiftArgs
  ready: boolean
}>

type Checked = Readonly<{
  vault: Address
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  buy: BuyArgument
  serverOk: Hex
  ready: boolean
  purchase: Purchase
}>

function isAmount(value: unknown): value is bigint {
  return typeof value === 'bigint' && value > 0n && value <= maxUint256
}

function isUint64(value: unknown): value is bigint {
  return typeof value === 'bigint' && value >= 0n && value <= maxUint64
}

function party(value: unknown, what: string): Address {
  const parsed = parseAddress(value)
  if (parsed === null || parsed === zeroAddress) throw new TypeError(`The ${what} is not a usable address.`)
  return parsed
}

// Every builder and simulateBuy's own check run the same parse, so what is checked is what is encoded.
function checkParts(order: Omit<BuyOrder, 'route'>): Checked {
  const record = vaultByAddress(BASE_MAINNET_CHAIN_ID, order?.vault)
  if (record === null || record.generation !== 'v3') throw new TypeError('The vault is not Moi\'s version 3 vault on Base.')
  const t = order.terms
  const gateToken = parseAddress(t?.gateToken)
  if (gateToken === null) throw new TypeError('The gate token is not an address.')
  if (!Number.isInteger(t.slots) || t.slots < 1 || t.slots > MAX_SLOTS) throw new RangeError('slots must be 1 to 500.')
  if (!isUint64(t.opensAt) || !isUint64(t.expiry) || typeof t.gateMin !== 'bigint' || t.gateMin < 0n || t.gateMin > maxUint256) {
    throw new RangeError('A gift term is out of its range.')
  }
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
  const terms32 = termsHash(terms, order.note)
  const keyProof = normaliseSignature(order.keyProof)
  if (keyProof === null) throw new TypeError('The key proof is not a 65-byte signature the vault accepts.')
  const payer = party(order.payer, 'payer')
  if (!isAmount(order.amountIn) || !isAmount(order.minStockOut)) throw new RangeError('amountIn and minStockOut must be positive.')
  if (!isUint64(order.deadline) || order.deadline === 0n) throw new RangeError('The deadline must be a positive uint64.')
  let serverOk: Hex = '0x'
  if (order.serverOk !== undefined) {
    const normal = normaliseSignature(order.serverOk)
    if (normal === null) throw new TypeError('The serverOk is not a 65-byte signature the vault accepts.')
    serverOk = normal
  }
  const buy: BuyArgument = { payer, amountIn: order.amountIn, minStockOut: order.minStockOut, deadline: order.deadline }
  return {
    vault: record.address,
    terms,
    note: order.note.toLowerCase() as Hex,
    keyProof,
    buy,
    serverOk,
    ready: serverOk !== '0x',
    purchase: { payer, terms: terms32, amountIn: buy.amountIn, minStockOut: buy.minStockOut, route: '0x', deadline: buy.deadline },
  }
}

function checkOrder(order: BuyOrder): Checked & Readonly<{ route: Hex }> {
  const checked = checkParts(order)
  if (typeof order.route !== 'string' || !ROUTE.test(order.route)) throw new TypeError('The route must be 32 bytes of hex.')
  const route = order.route.toLowerCase() as Hex
  return { ...checked, route, purchase: { ...checked.purchase, route } }
}

function argsOf(c: Checked, payment: Hex): BuyAndGiftArgs {
  return Object.freeze([c.terms, c.note, c.keyProof, c.buy, payment, c.serverOk] as const)
}

function encodeBuy(args: BuyAndGiftArgs): Hex {
  return encodeFunctionData({ abi: b20GiftVaultAbi, functionName: 'buyAndGift', args })
}

function approveCall(vault: Address, amountIn: bigint): BatchCall {
  return { to: BASE_USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [vault, amountIn] }), value: 0n }
}

/**
 * The allowance batch for `order`: USDC.approve(vault, amountIn) for exactly the amount in, then
 * vault.buyAndGift(terms, note, keyProof, buy, empty payment, serverOk), whose data ends in the word-aligned Builder
 * Code (withAlignedBuilderCode). Both go from the payer, as one atomic batch. `ready` is false while serverOk is
 * missing. Throws TypeError or RangeError for an order that does not parse: a vault other than Moi's version 3 vault on
 * Base, a zero or malformed payer, token or claim key, a key proof or serverOk that is not the strict 65-byte form, an
 * amount or minimum that is not positive, a deadline outside uint64, a note the vault would refuse, or a bad route.
 */
export function allowanceBatch(order: BuyOrder): AllowanceBatch {
  const c = checkOrder(order)
  const args = argsOf(c, '0x')
  const buyCall: BatchCall = { to: c.vault, data: withAlignedBuilderCode(encodeBuy(args)), value: 0n }
  return Object.freeze({
    kind: 'allowance',
    vault: c.vault,
    from: c.buy.payer,
    calls: Object.freeze([approveCall(c.vault, c.buy.amountIn), buyCall] as const),
    args,
    ready: c.ready,
  })
}

/**
 * What the payer signs on the signed path: USDC's ReceiveWithAuthorization from the payer to the vault for exactly
 * amountIn, valid until the deadline, with the nonce B20GiftVault.buyNonce builds from the terms hash, amountIn,
 * minStockOut, the route and the deadline on chain 8453 (V3-C16). The nonce is derived, never taken in, so the
 * signature pays for this purchase in this pool only. Throws as allowanceBatch does.
 */
export function signedPurchase(order: BuyOrder): SignedPurchase {
  const c = checkOrder(order)
  const typedData = receiveWithAuthorizationTypedData(c.vault, c.purchase)
  return Object.freeze({ kind: 'signed', vault: c.vault, payer: c.buy.payer, typedData, nonce: typedData.message.nonce })
}

/**
 * buyAndGift exactly as Moi's relayer sends it once the payer has signed signedPurchase's typed data: the same
 * arguments as the allowance batch with `payment` as the payment, sent by `submitter`, its data ending in the plain
 * DATA_SUFFIX the relayer's wallet adds (relayer.ts). A single transaction has no padding after its data, so the
 * suffix needs no alignment. `payment` must be non-empty, because an empty payment is the allowance path, which only
 * the payer may send. Throws as allowanceBatch does, and TypeError for an empty, malformed or oversized payment or a
 * zero or malformed submitter.
 */
export function relayedBuy(order: BuyOrder, payment: Hex, submitter: Address): RelayedBuy {
  const c = checkOrder(order)
  const signature = paymentOf(payment)
  if (signature === null) throw new TypeError('The payment must be the payer\'s signature, as whole bytes of hex.')
  const from = party(submitter, 'submitter')
  const args = argsOf(c, signature)
  return Object.freeze({ kind: 'relayed', vault: c.vault, from, to: c.vault, data: withBuilderCode(encodeBuy(args)), args, ready: c.ready })
}

function paymentOf(payment: unknown): Hex | null {
  if (typeof payment !== 'string' || !isHex(payment, { strict: true }) || payment.length % 2 !== 0) return null
  const bytes = (payment.length - 2) / 2
  if (bytes === 0 || bytes > MAX_PAYMENT_BYTES) return null
  return payment.toLowerCase() as Hex
}

/** The reads simulateBuy makes. Narrow so a test can stand in a client over a fake transport. */
export type BuySimulationReader = Pick<MainnetReader, 'getChainId' | 'getBlockNumber' | 'estimateGas'> &
  Pick<ReturnType<typeof makePublicClient>, 'simulateBlocks'> &
  Readonly<{ chain?: Readonly<{ id: number }> | undefined }>

export type BuyFailure =
  | 'not_ready'
  | 'not_a_purchase'
  | 'wrong_chain'
  | 'reverted'
  | 'approve_reverted'
  | 'gas_short'
  | 'gas_over_cap'
  | 'no_stock'
  | 'upstream_error'

export type BuySimulation =
  | Readonly<{
      ok: true
      /** The block the estimate was taken at and the simulation ran on top of. */
      blockNumber: bigint
      gas: Readonly<{ estimate: bigint; limit: bigint; used: bigint; approveUsed?: bigint }>
      giftId: bigint
      /** GiftBought's amountIn: the USDC the purchase spent. */
      spent: bigint
      received: bigint
      remainder: bigint
      /** What the vault's own stock balance rose by: received less the remainder paid back to the payer. */
      stockToVault: bigint
    }>
  | Readonly<{
      ok: false
      failure: BuyFailure
      /** Plain words, from a fixed list. Upstream text never rides here; it goes to `log`. */
      reason: string
      /** The custom error's name, a known revert text, or the 4-byte selector. Never free text from a contract. */
      revert?: string
      gas?: Readonly<{ estimate: bigint; limit: bigint; used?: bigint }>
    }>

export type BuySimulationRequest = Readonly<{
  client: BuySimulationReader
  shape: AllowanceBatch | RelayedBuy
  /** Extra state for the simulation and the estimate alike, as a dry run with a throwaway payer needs. */
  stateOverride?: StateOverride
  log?: (detail: string) => void
}>

// What each known refusal means for the sender, keyed by custom error name or by the exact revert text USDC, Aero's
// router and the fee hook use. A name missing here still comes back, with the general sentence.
const PLAIN_WORDS: Readonly<Record<string, string>> = {
  BadServerOk: 'Moi\'s approval does not match this purchase, or was not signed by the vault\'s approver.',
  ServerOkExpired: 'Moi\'s approval for this purchase has run out of time.',
  ServerOkWindowTooLong: 'Moi\'s approval runs further ahead than the vault allows.',
  PayerNotCaller: 'Only the paying wallet can send this purchase itself.',
  TooLittleReceived: 'The pool would deliver less stock than the minimum the sender accepted.',
  'Too little received': 'The pool would deliver less stock than the minimum the sender accepted.',
  'Transaction too old': 'The purchase deadline has passed.',
  EnforcedPause: 'New gifts are paused on this vault.',
  TokenNotListed: 'The vault does not list this stock.',
  NotListed: 'The vault does not list this stock.',
  ClaimKeyAlreadyUsed: 'This gift link was already used for another gift.',
  BadKeyProof: 'The gift link did not sign for this sender.',
  ZeroAmount: 'The purchase would leave a slot with nothing in it.',
  ZeroMinStockOut: 'The purchase has no minimum stock out.',
  ZeroAddress: 'The purchase names a zero address.',
  ZeroClaimKey: 'The gift has no claim key.',
  BadSlotCount: 'The number of people is outside what the vault allows.',
  NoteTooLong: 'The note is longer than the vault allows.',
  ExpiryAfterServiceEnd: 'The gift would expire after the vault\'s service end.',
  LifetimeTooLong: 'The gift would stay open longer than the vault allows.',
  ClaimWindowTooShort: 'The gift leaves too little time to open it.',
  OpensAtNotBeforeExpiry: 'The gift would open only after it expires.',
  BadGate: 'The holder rule on this gift is not one the vault accepts.',
  SenderNotAllowed: 'The stock token does not let this wallet send it.',
  SenderCannotReceive: 'The stock token would not let this wallet get stock back.',
  VaultCannotHoldAndSend: 'The stock token does not let the vault hold or send it right now.',
  PayInBalanceMoved: 'The vault\'s USDC would not end where it began.',
  PayoutMismatch: 'The stock token moved a different amount than asked.',
  TransferFailed: 'The stock token refused a transfer.',
  ReentrancyGuardReentrantCall: 'The purchase tried to call back into the vault.',
  IG: 'The gas limit is below what Aero\'s fee hook needs.',
  RuleGasTooLow: 'The gas limit leaves too little for the stock token\'s rule checks.',
  BalanceReadGasTooLow: 'The gas limit leaves too little to read a balance.',
  GateGasTooLow: 'The gas limit leaves too little for the holder check.',
  'FiatTokenV2: invalid signature': 'The payer\'s USDC signature does not match this purchase.',
  'FiatTokenV2: authorization is used or canceled': 'The payer\'s USDC signature was already used.',
  'FiatTokenV2: authorization is expired': 'The payer\'s USDC signature has run out of time.',
  'FiatTokenV2: authorization is not yet valid': 'The payer\'s USDC signature is not valid yet.',
  'FiatTokenV2: caller must be the payee': 'USDC paid someone other than the vault.',
  'ERC20: transfer amount exceeds balance': 'The payer does not hold enough USDC.',
  'ERC20: transfer amount exceeds allowance': 'The payer has not allowed the vault this much USDC.',
  'Blacklistable: account is blacklisted': 'USDC has blocked this wallet.',
  'Pausable: paused': 'USDC transfers are paused.',
}
const GENERAL_WORDS = 'The purchase would fail on chain.'
const NO_REASON = 'no reason given'
const GAS_REVERTS: ReadonlySet<string> = new Set(['IG', 'RuleGasTooLow', 'BalanceReadGasTooLow', 'GateGasTooLow'])

/**
 * The name of a refusal from its raw revert bytes: a custom error of the vault by name, an Error(string) only when its
 * text is in PLAIN_WORDS (any other text is from whichever contract reverted, and goes to the log), Panic with its
 * code, or the 4-byte selector of anything else.
 */
function revertOf(data: unknown): Readonly<{ name: string; text?: string }> {
  if (typeof data !== 'string' || !isHex(data, { strict: true }) || data.length < 10) return { name: NO_REASON }
  try {
    // viem adds Error(string) and Panic(uint256) to the ABI it decodes with, which its types do not name.
    const decoded = decodeErrorResult({ abi: b20GiftVaultAbi, data: data as Hex }) as Readonly<{ errorName: string; args?: readonly unknown[] }>
    if (decoded.errorName === 'Error') {
      const text = String(decoded.args?.[0] ?? '')
      return text in PLAIN_WORDS ? { name: text } : { name: 'Error(string)', text }
    }
    if (decoded.errorName === 'Panic') return { name: `Panic(${String(decoded.args?.[0])})` }
    return { name: decoded.errorName }
  } catch {
    return { name: slice(data as Hex, 0, 4) }
  }
}

function wordsFor(name: string): string {
  return PLAIN_WORDS[name] ?? GENERAL_WORDS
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

type AccountOverride = { address: Address; balance?: bigint; nonce?: number; code?: Hex; stateDiff: Array<{ slot: Hex; value: Hex }> }

// The node takes one override per account, so slot writes to one account are merged into one entry. Two writes of one
// slot that disagree, two different balances, nonces or codes, and any whole-state replacement are refused: a
// replacement would wipe the very slots the purchase reads.
function mergeOverrides(...lists: ReadonlyArray<StateOverride | undefined>): StateOverride {
  const byAccount = new Map<string, AccountOverride>()
  for (const entry of lists.flatMap((list) => list ?? [])) {
    if (entry.state !== undefined) throw new TypeError(`A whole-state override of ${entry.address} is not accepted.`)
    const key = entry.address.toLowerCase()
    const seen: AccountOverride = byAccount.get(key) ?? { address: entry.address, stateDiff: [] }
    for (const field of ['balance', 'nonce', 'code'] as const) {
      if (entry[field] !== undefined && seen[field] !== undefined && entry[field] !== seen[field]) {
        throw new TypeError(`Two state overrides set the ${field} of ${entry.address}.`)
      }
    }
    const next: AccountOverride = {
      ...seen,
      ...(entry.balance === undefined ? {} : { balance: entry.balance }),
      ...(entry.nonce === undefined ? {} : { nonce: entry.nonce }),
      ...(entry.code === undefined ? {} : { code: entry.code }),
      stateDiff: [...seen.stateDiff],
    }
    for (const write of entry.stateDiff ?? []) {
      const same = next.stateDiff.find((w) => w.slot.toLowerCase() === write.slot.toLowerCase())
      if (same === undefined) next.stateDiff.push(write)
      else if (BigInt(same.value) !== BigInt(write.value)) throw new TypeError(`Two state overrides write slot ${write.slot}.`)
    }
    byAccount.set(key, next)
  }
  return [...byAccount.values()].map(({ stateDiff, ...rest }) => (stateDiff.length === 0 ? rest : { ...rest, stateDiff }))
}

type Plan = Readonly<{ vault: Address; from: Address; token: Address; buy: BuyArgument; buyData: Hex; approve?: BatchCall }>

// Validates the shape like an input: its arguments go back through the builders' own parse and are encoded again,
// and every byte handed over must match what that produces.
function planOf(shape: AllowanceBatch | RelayedBuy): Plan | BuyFailure {
  if (shape?.kind !== 'allowance' && shape?.kind !== 'relayed') return 'not_a_purchase'
  const args = shape.args
  if (!Array.isArray(args) || args.length !== 6) return 'not_a_purchase'
  const [terms, note, keyProof, buy, payment, serverOk] = args
  let c: Checked
  try {
    c = checkParts({ vault: shape.vault, terms, note, keyProof, ...buy, ...(serverOk === '0x' ? {} : { serverOk }) })
  } catch {
    return 'not_a_purchase'
  }
  if (!c.ready || shape.ready !== true) return 'not_ready'
  if (shape.kind === 'allowance') {
    const rebuilt = argsOf(c, '0x')
    const [approve, buyCall] = shape.calls ?? []
    const expected = approveCall(c.vault, c.buy.amountIn)
    const good =
      payment === '0x' &&
      approve?.to === expected.to &&
      approve.data === expected.data &&
      approve.value === 0n &&
      buyCall?.to === c.vault &&
      buyCall.value === 0n &&
      buyCall.data === withAlignedBuilderCode(encodeBuy(rebuilt)) &&
      shape.from === c.buy.payer
    return good ? { vault: c.vault, from: c.buy.payer, token: c.terms.token, buy: c.buy, buyData: buyCall.data, approve } : 'not_a_purchase'
  }
  const signature = paymentOf(payment)
  const from = parseAddress(shape.from)
  if (signature === null || from === null || from === zeroAddress) return 'not_a_purchase'
  const data = withBuilderCode(encodeBuy(argsOf(c, signature)))
  if (shape.to !== c.vault || shape.data !== data) return 'not_a_purchase'
  return { vault: c.vault, from, token: c.terms.token, buy: c.buy, buyData: data }
}

/**
 * Runs the whole purchase against Base mainnet without sending it and returns its gas, or why it would fail in plain
 * words. In order: the shape is checked against what allowanceBatch or relayedBuy would build from its own arguments
 * ('not_a_purchase'), and must carry a serverOk ('not_ready'); the client and the RPC must be Base mainnet
 * ('wrong_chain'); buyAndGift's gas is estimated at the latest block from the shape's sender, with the payer's
 * allowance to the vault already in place for the allowance batch ('reverted' with the refusal if the estimate
 * reverts); the limit is 1.5 times the estimate, rounded up (Q9), and at most BUY_GAS_CAP ('gas_over_cap'); then one
 * eth_simulateV1 block on top of that same block runs the vault's stock balance read, the approval (allowance batch
 * only), buyAndGift with exactly that limit, and the balance read again. The simulated block is a fresh one, the path
 * on which the Aero fee hook has no fee cached for the block and needs the most gas, so a limit that passes here
 * covers the block the real transaction lands in. A buyAndGift that ran short of gas, by the hook's "IG", a vault
 * gas floor error or by using at least 63/64 of its limit, is 'gas_short'; any other refusal is 'reverted' (or
 * 'approve_reverted') with its name in `revert`. `ok` is true only when the vault logged exactly one GiftBought for
 * the payer with at least minStockOut received and its own stock balance rose by received less the remainder
 * ('no_stock' otherwise). `stateOverride` applies to the estimate and the simulation alike. Nothing is sent.
 * Not covered: a wallet's own batch contract. The batch's two calls run back to back from the payer, as an atomic
 * batch runs them, but the wallet's wrapper and its gas are the wallet's.
 */
export async function simulateBuy(request: BuySimulationRequest): Promise<BuySimulation> {
  const log = request.log ?? (() => undefined)
  const fail = (failure: BuyFailure, reason: string, extra: Partial<{ revert: string; gas: { estimate: bigint; limit: bigint; used?: bigint } }> = {}): BuySimulation =>
    Object.freeze({ ok: false, failure, reason, ...extra })
  const refusal = (failure: 'reverted' | 'approve_reverted' | 'gas_short', revert: Readonly<{ name: string; text?: string }>, gas?: { estimate: bigint; limit: bigint; used?: bigint }) => {
    if (revert.text !== undefined) log(`revert text: ${revert.text}`)
    return fail(failure, wordsFor(revert.name), { revert: revert.name, ...(gas === undefined ? {} : { gas }) })
  }

  const plan = planOf(request.shape)
  if (plan === 'not_ready') return fail('not_ready', 'Moi has not approved this purchase yet.')
  if (typeof plan === 'string') return fail('not_a_purchase', 'The calls are not a purchase this server builds.')
  const { client } = request
  if (client?.chain?.id !== BASE_MAINNET_CHAIN_ID) return fail('wrong_chain', 'The client is not on Base mainnet.')

  let blockNumber: bigint
  let estimateOverride: StateOverride
  let runOverride: StateOverride
  try {
    if ((await client.getChainId()) !== BASE_MAINNET_CHAIN_ID) return fail('wrong_chain', 'The RPC is not Base mainnet.')
    blockNumber = await client.getBlockNumber({ cacheTime: 0 })
  } catch (error) {
    log(`upstream: ${reasonOf(error)}`)
    return fail('upstream_error', 'Base could not be reached.')
  }
  try {
    runOverride = mergeOverrides(request.stateOverride)
    // The batch approves the vault first, so its buyAndGift is estimated with that allowance already given.
    const allowance: StateOverride =
      plan.approve === undefined
        ? []
        : [{ address: BASE_USDC, stateDiff: [{ slot: usdcAllowanceSlot(plan.buy.payer, plan.vault), value: toHex(plan.buy.amountIn, { size: 32 }) }] }]
    estimateOverride = mergeOverrides(request.stateOverride, allowance)
  } catch (error) {
    log(`override: ${reasonOf(error)}`)
    return fail('not_a_purchase', 'The simulation was handed conflicting state.')
  }

  let estimate: bigint
  try {
    estimate = await client.estimateGas({
      account: plan.from,
      to: plan.vault,
      data: plan.buyData,
      blockNumber,
      ...(estimateOverride.length === 0 ? {} : { stateOverride: estimateOverride }),
    })
  } catch (error) {
    const revert = estimateRevert(error)
    if (revert === null) {
      log(`upstream: ${reasonOf(error)}`)
      return fail('upstream_error', 'Base could not estimate the purchase.')
    }
    return refusal(GAS_REVERTS.has(revert.name) ? 'gas_short' : 'reverted', revert)
  }
  if (typeof estimate !== 'bigint' || estimate <= 0n) return fail('upstream_error', 'Base gave no gas estimate.')
  const limit = gasWithMargin(estimate, BUY_GAS_MARGIN_PERCENT)
  if (limit > BUY_GAS_CAP) return fail('gas_over_cap', 'The purchase needs more gas than Moi allows for one.', { gas: { estimate, limit } })

  const stockBalance = { from: plan.from, to: plan.token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [plan.vault] }) }
  const buyCall = { from: plan.from, to: plan.vault, data: plan.buyData, gas: limit }
  const calls = plan.approve === undefined
    ? [stockBalance, buyCall, stockBalance]
    : [stockBalance, { from: plan.from, to: plan.approve.to, data: plan.approve.data }, buyCall, stockBalance]

  let results: ReadonlyArray<Readonly<{ status: string; data: Hex; gasUsed: bigint; logs?: readonly unknown[] | undefined }>>
  try {
    const [block] = await client.simulateBlocks({
      blockNumber,
      blocks: [{ calls, ...(runOverride.length === 0 ? {} : { stateOverrides: runOverride }) }],
    })
    results = (block?.calls ?? []) as typeof results
  } catch (error) {
    log(`upstream: ${reasonOf(error)}`)
    return fail('upstream_error', 'Base could not simulate the purchase.')
  }
  if (results.length !== calls.length) return fail('upstream_error', 'Base answered the simulation with the wrong number of calls.')

  const before = results[0]
  const after = results[results.length - 1]
  const approved = plan.approve === undefined ? undefined : results[1]
  const bought = results[results.length - 2]
  if (before?.status !== 'success' || after?.status !== 'success' || bought === undefined) {
    return fail('upstream_error', 'The vault\'s stock balance could not be read.')
  }
  if (approved !== undefined && approved.status !== 'success') return refusal('approve_reverted', revertOf(approved.data))
  const gas = { estimate, limit, used: bought.gasUsed }
  if (bought.status !== 'success') {
    const revert = revertOf(bought.data)
    // An inner call that runs out leaves the outer frame only the 1/64 it held back, so at least 63/64 is used.
    const ranOut = revert.name === NO_REASON && bought.gasUsed * 64n >= limit * 63n
    if (GAS_REVERTS.has(revert.name) || ranOut) {
      return fail('gas_short', ranOut ? 'The purchase ran out of gas at 1.5 times the estimate.' : wordsFor(revert.name), { revert: revert.name, gas })
    }
    return refusal('reverted', revert, gas)
  }

  const logs = (bought.logs ?? []) as Parameters<typeof parseEventLogs>[0]['logs']
  const events = parseEventLogs({ abi: b20GiftVaultAbi, eventName: 'GiftBought', logs }).filter(
    (event) => parseAddress(event.address) === plan.vault && isAddressEqual(event.args.payer, plan.buy.payer),
  )
  const [event] = events
  const balanceBefore = BigInt(before.data)
  const balanceAfter = BigInt(after.data)
  const stockToVault = balanceAfter - balanceBefore
  if (events.length !== 1 || event === undefined) return fail('no_stock', 'The vault recorded no purchase for this payer.', { gas })
  const { giftId, amountIn: spent, received, remainder } = event.args
  if (received < plan.buy.minStockOut || stockToVault <= 0n || stockToVault !== received - remainder || spent > plan.buy.amountIn) {
    log(`received ${received}, remainder ${remainder}, vault balance rose ${stockToVault}, spent ${spent}`)
    return fail('no_stock', 'The vault did not end up holding the stock the purchase reports.', { gas })
  }
  return Object.freeze({
    ok: true,
    blockNumber,
    gas: Object.freeze({ ...gas, ...(approved === undefined ? {} : { approveUsed: approved.gasUsed }) }),
    giftId,
    spent,
    received,
    remainder,
    stockToVault,
  })
}
