import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  ExecutionRevertedError,
  getAddress,
  HttpRequestError,
  isHex,
  keccak256,
  parseTransaction,
  RawContractError,
  recoverTransactionAddress,
  RpcRequestError,
  slice,
  toFunctionSelector,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  zeroAddress,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type TransactionReceipt,
  type TransactionSerialized,
  type WalletClient,
} from 'viem'
import type {
  ClaimRelayer,
  ClaimRelayResult,
  ClaimToRelay,
  DeclineRelayResult,
  DeclineToRelay,
  EscrowGift,
  GiftRef,
  GiftValueReading,
  LockResult,
  RelayerLock,
  RelayRefusalCode,
} from '@moi/escrow/adapter'
import { parseAddress, vaultByAddress, vaultsOn } from '@moi/escrow/registry'
import { normaliseSignature } from '@moi/escrow/typedData'
import { CHAIN_ID } from '../chain.ts'
import { giftVaultAbi } from '../generated/giftVaultAbi.ts'
import { isSharedStore, keys, type KvStore, type StoreKey } from '../store.ts'
import { bStockGiftVaultAbi } from './abi.ts'
import { classifyRefusal, loggable, type PrivateRpc, type SendOutcome } from './privateRpc.ts'
import { escrowVault, type EscrowEvent } from './vault.ts'

// The BNB relayer for the version 3 vault, BStockGiftVault. Its one wallet is the same one that serves the first BNB
// vault (Q10), and here it sends four calls and nothing else: relayed purchases (buyAndGift paid by the payer's
// Permit2 signature), claims, declines and refunds, each to this one vault under its pinned selector. Every send is
// simulated at the latest block, takes its gas limit from eth_estimateGas plus 30 percent under a cap per call
// kind (V3-C27, V3-C75), is counted against this vault's day caps before it goes out, and counts as done only from
// the vault's own event in a mined receipt. Purchases go out only through the private RPC (V3-C87).
//
// One nonce sequence (V3-C52). The first BNB relayer (../relayer.ts) signs from the same wallet, so both take the
// same send lock, read the same nonce counter, keep their signed bytes under the same per-nonce keys and judge a gap
// in that sequence by the one rule here, gapStanding. A private purchase is invisible to the public node until it
// lands, so a stored counter above the node's pending count is normal. The bytes in such a gap are offered again
// only by the route they first went out on, so purchase bytes never reach the public node.
//
// ../relayer.ts reaches the browser through confirmClaim, so this module imports nothing that needs Node.

/** The four vault functions the relayer signs for, by selector, checked against the generated ABI at load. */
export const ESCROW_SELECTORS = Object.freeze({
  buyAndGift: '0x5133661d',
  claim: '0x4f79fffe',
  decline: '0x1d0c95ae',
  refund: '0x278ecde1',
} as const)

export type CallKind = keyof typeof ESCROW_SELECTORS

for (const [name, selector] of Object.entries(ESCROW_SELECTORS)) {
  const items = bStockGiftVaultAbi.filter((item) => item.type === 'function' && item.name === name)
  const [only] = items
  if (items.length !== 1 || only?.type !== 'function' || toFunctionSelector(only) !== selector) {
    throw new Error(`The generated BStockGiftVault ABI no longer has ${name} at ${selector}.`)
  }
}

/** The gas limit is the latest-block estimate plus 30 percent, rounded up (DECISIONS 28 Nov, Q9). */
export const GAS_PAD_PERCENT = 130n

/**
 * The highest gas limit the relayer signs for each call, after the pad (DECISIONS 28 Nov, Q9). Each sits above the
 * measured worst case (chains/vault-core/ARCHITECTURE.md section 8) once the 21,000 base, the call data, the
 * roughly 106,600 gas every payout read must have left (V3-C27) and the pad are added, with room for a few more
 * listed tokens:
 * - claim: 317,349 used for a recipient with code against nine listed stocks, so about 440,000 estimated and
 *   about 572,000 padded. Each further listed or owed token adds about 15,500 used for such a recipient.
 * - buyAndGift: 751,006 used relayed and 791,361 with all nine stocks owed, so about 1,240,000 padded.
 * - decline and refund: about 112,000 and 104,000 used, so about 320,000 padded.
 * The cap stops a changed contract or a lying node from naming any price; the day caps bound the money.
 */
export const DEFAULT_GAS_CAPS: Readonly<Record<CallKind, bigint>> = Object.freeze({
  buyAndGift: 1_600_000n,
  claim: 800_000n,
  decline: 450_000n,
  refund: 450_000n,
})

/** Claims, declines and purchases together use at most this share of the day; refunds may use all of it. */
export const NON_REFUND_SHARE_PERCENT = 80n
/** Purchases cost four to six claims each, so they get their own ceiling inside the day. */
export const PURCHASE_SHARE_PERCENT = 50n
/** One sending wallet (a gift's sender, or a purchase's payer) uses at most this fraction of the day (C51). */
export const SENDER_SHARE_DIVISOR = 10n
/** No claim is sent this close to its gift's expiry by the latest block's time (V3-C52). */
export const EXPIRY_MARGIN_SECONDS = 60n
/**
 * Moi pays for a decline or a refund only when one slot was worth at least $0.50 at creation, in dollars with 8
 * decimals: @moi/escrow's SPONSOR_GAS_FLOOR_USD8, which a test holds this equal to. Not imported, because that module
 * needs node:crypto and this one must load in a browser.
 */
export const SPONSOR_FLOOR_USD8 = 50_000_000n

// Long enough for a simulation, an estimate and a send on a slow node; checked again right before signing.
const LOCK_TTL_SECONDS = 30
const MAX_LOCK_WAIT_MS = 15_000
const LOCK_POLL_MS = 100
// Most BNB blocks come within a second and private inclusion averages four to five seconds (BNB Chain's MEV
// guide), so a minute is many times either.
const DEFAULT_RECEIPT_TIMEOUT_MS = 60_000
const DEFAULT_RECEIPT_POLL_MS = 1_000
const SPENT_TTL_SECONDS = 2 * 24 * 60 * 60
const RELAYER_TX_TTL_SECONDS = 24 * 60 * 60
// A purchase deadline is at most ten minutes away (MAX_BUY_WINDOW), so a day outlives any send it could name.
const PURCHASE_RECORD_TTL_SECONDS = 24 * 60 * 60
// WHY 5, as in ../relayer.ts: every gap nonce is one store read and one offer under the send lock.
const MAX_GAP_REFILL = 5
// geth replaces a pooled transaction only for 10 percent more; 15 leaves room for a pool that asks a little more.
const REPLACEMENT_PRICE_PERCENT = 115n

const UINT64_LIMIT = 1n << 64n
const UINT256_LIMIT = 1n << 256n
const MAX_SLOTS = 500
const MAX_NOTE_BYTES = 512
const TRADE_SELECTOR = '0xad43f73d'
// The one real route Moi has run is about 1,800 bytes. A longer route only costs more gas, which the purchase cap
// bounds; this keeps a request and the bytes stored for it small.
const MAX_ROUTER_CALL_BYTES = 8_192
// Permit2 checks the payer's signature itself, and a contract wallet's (ERC-1271) can be longer than 65 bytes, so
// only its size is bounded here; the simulation is the real check.
const MIN_PERMIT_SIGNATURE_BYTES = 64
const MAX_PERMIT_SIGNATURE_BYTES = 2_048
// A purchase at the largest router call and permit signature is about 11,000 bytes signed.
const MAX_STORED_TX_HEX = 2 + 2 * 16_384
const RAW_TX_TEXT = /^0x(?:[0-9a-f]{2})+$/
const HASH_TEXT = /^0x[0-9a-f]{64}$/

const firstVault = vaultsOn(CHAIN_ID).find((record) => record.generation === 'v1-bnb')?.address ?? null
/** The registry's version 3 vault on BNB Chain, which ../relayer.ts names in its GapContext. */
export const BNB_ESCROW_VAULT: Address | null = vaultsOn(CHAIN_ID).find((record) => record.generation === 'v3' && record.live)?.address ?? null
const firstVaultClaim = giftVaultAbi.find((item) => item.type === 'function' && item.name === 'claim')
if (firstVaultClaim === undefined) throw new Error('The generated GiftVault ABI has no claim function.')
const FIRST_VAULT_CLAIM_SELECTOR = toFunctionSelector(firstVaultClaim)

/** The refusals this relayer answers with: @moi/escrow's, plus four for purchases and the sponsor floor. */
export type EscrowRefusalCode = RelayRefusalCode | 'no_private_rpc' | 'in_flight' | 'bad_input' | 'not_sponsored'
export type EscrowRefused = Readonly<{ kind: 'refused'; code: EscrowRefusalCode; detail?: string }>

// Typed over every code, so a new one cannot be added without deciding which side of the send it is on.
const REFUSED_BEFORE_SEND: Readonly<Record<EscrowRefusalCode, boolean>> = Object.freeze({
  lock_lost: true,
  relayer_unsettled: true,
  store_unavailable: true,
  rpc_unavailable: true,
  simulation_failed: true,
  gas_price_ceiling: true,
  daily_cap: true,
  no_private_rpc: true,
  bad_input: true,
  not_sponsored: true,
  reverted: false,
  no_event: false,
  timeout: false,
  in_flight: false,
})

/**
 * True when the relayer answers `code` only before anything of this call reached a node, so it can never land
 * through us. False for 'timeout' (it may still land), 'reverted' and 'no_event' (it was mined), 'in_flight' (an
 * earlier send for the same purchase is still out) and anything that is not one of this relayer's codes.
 */
export function refusedBeforeSend(code: unknown): boolean {
  return typeof code === 'string' && Object.hasOwn(REFUSED_BEFORE_SEND, code) && REFUSED_BEFORE_SEND[code as EscrowRefusalCode]
}

/** A purchase to relay: the gift's terms and note, the payer's key proof, the Buy, the route and both signatures. */
export type BuyToRelay = Readonly<{
  terms: Readonly<{ token: Address; slots: number; opensAt: bigint; expiry: bigint; gateToken: Address; gateMin: bigint; claimKey: Address }>
  note: Hex
  keyProof: Hex
  buy: Readonly<{ payer: Address; amountIn: bigint; minStockOut: bigint; deadline: bigint }>
  routerCallData: Hex
  /** The Permit2 nonce the payer signed, and the payer's PermitWitnessTransferFrom signature. */
  permitNonce: bigint
  permitSignature: Hex
  serverOk: Hex
}>

export type RefundToRelay = Readonly<{ giftId: bigint; sender: Address }>

type Sent = Readonly<{ kind: 'sent'; hash: Hex; blockNumber: bigint }>
export type BuyRelayResult =
  | (Sent & Readonly<{ bought: Readonly<{ giftId: bigint; amountIn: bigint; received: bigint }>; reused: boolean }>)
  | EscrowRefused
export type RefundRelayResult = (Sent & Readonly<{ refunded: Readonly<{ amount: bigint }> }>) | EscrowRefused

export type RelayerLogLine = Readonly<Record<string, string | number>>

export type EscrowRelayer = ClaimRelayer &
  Readonly<{
    relayBuy: (lock: RelayerLock, buy: BuyToRelay) => Promise<BuyRelayResult>
    relayRefund: (lock: RelayerLock, refund: RefundToRelay) => Promise<RefundRelayResult>
  }>

function uint(value: unknown, limit: bigint, what: string, positive = false): bigint {
  if (typeof value !== 'bigint' || value < (positive ? 1n : 0n) || value >= limit) throw new RangeError(`${what} is out of range.`)
  return value
}

function address(value: unknown, what: string, zeroAllowed = false): Address {
  const parsed = parseAddress(value)
  if (parsed === null || (!zeroAllowed && parsed === zeroAddress)) throw new TypeError(`${what} is not an address.`)
  return parsed
}

function bytes(value: unknown, what: string, min: number, max: number): Hex {
  if (typeof value !== 'string' || !isHex(value, { strict: true }) || value.length % 2 !== 0) {
    throw new TypeError(`${what} is not whole bytes of hex.`)
  }
  const size = (value.length - 2) / 2
  if (size < min || size > max) throw new RangeError(`${what} must be ${min} to ${max} bytes.`)
  return value.toLowerCase() as Hex
}

// The vault checks the key proof, the ServerOk, the claim key's signature and the approval with OpenZeppelin's
// strict ECDSA (V3-C11), so anything else could only revert.
function vaultSignature(value: unknown, what: string): Hex {
  const normal = normaliseSignature(value)
  if (normal === null) throw new TypeError(`${what} is not a 65-byte low-s signature with v of 27 or 28.`)
  return normal
}

function parseBuy(input: BuyToRelay): BuyToRelay {
  if (typeof input !== 'object' || input === null) throw new TypeError('The purchase is missing.')
  const { terms, buy } = input
  if (typeof terms !== 'object' || terms === null || typeof buy !== 'object' || buy === null) {
    throw new TypeError('The purchase needs its terms and its Buy.')
  }
  if (!Number.isSafeInteger(terms.slots) || terms.slots < 1 || terms.slots > MAX_SLOTS) {
    throw new RangeError(`slots must be a whole number from 1 to ${MAX_SLOTS}.`)
  }
  const routerCallData = bytes(input.routerCallData, 'The router call data', 4, MAX_ROUTER_CALL_BYTES)
  if (slice(routerCallData, 0, 4) !== TRADE_SELECTOR) throw new TypeError('The router call data is not the trading contract function.')
  return Object.freeze({
    terms: Object.freeze({
      token: address(terms.token, 'The token'),
      slots: terms.slots,
      opensAt: uint(terms.opensAt, UINT64_LIMIT, 'opensAt'),
      expiry: uint(terms.expiry, UINT64_LIMIT, 'expiry', true),
      gateToken: address(terms.gateToken, 'The gate token', true),
      gateMin: uint(terms.gateMin, UINT256_LIMIT, 'gateMin'),
      claimKey: address(terms.claimKey, 'The claim key'),
    }),
    note: bytes(input.note, 'The note', 0, MAX_NOTE_BYTES),
    keyProof: vaultSignature(input.keyProof, 'The key proof'),
    buy: Object.freeze({
      payer: address(buy.payer, 'The payer'),
      amountIn: uint(buy.amountIn, UINT256_LIMIT, 'amountIn', true),
      minStockOut: uint(buy.minStockOut, UINT256_LIMIT, 'minStockOut', true),
      deadline: uint(buy.deadline, UINT64_LIMIT, 'The deadline', true),
    }),
    routerCallData,
    permitNonce: uint(input.permitNonce, UINT256_LIMIT, 'The Permit2 nonce'),
    permitSignature: bytes(input.permitSignature, 'The Permit2 signature', MIN_PERMIT_SIGNATURE_BYTES, MAX_PERMIT_SIGNATURE_BYTES),
    serverOk: vaultSignature(input.serverOk, 'The ServerOk'),
  })
}

/**
 * The `payment` a relayed purchase hands the vault: abi.encode(uint256 nonce, bytes signature), which
 * BStockGiftVault._pull decodes and passes to Permit2 (V3-C16). Never empty, because an empty payment is the
 * allowance path, which pulls from the caller. Throws for a nonce outside uint256 or a signature that is not 64 to
 * 2,048 whole bytes.
 */
export function permit2Payment(nonce: bigint, signature: Hex): Hex {
  const n = uint(nonce, UINT256_LIMIT, 'The Permit2 nonce')
  const s = bytes(signature, 'The Permit2 signature', MIN_PERMIT_SIGNATURE_BYTES, MAX_PERMIT_SIGNATURE_BYTES)
  return encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [n, s])
}

function encodeBuy(b: BuyToRelay): Hex {
  return encodeFunctionData({
    abi: bStockGiftVaultAbi,
    functionName: 'buyAndGift',
    args: [b.terms, b.note, b.keyProof, b.buy, b.routerCallData, permit2Payment(b.permitNonce, b.permitSignature), b.serverOk],
  })
}

/**
 * buyAndGift(t, note, keyProof, b, routerCallData, payment, serverOk) for one relayed purchase, with `payment`
 * from permit2Payment. Throws for any field outside its Solidity type, an address that fails the registry's parser,
 * a key proof or ServerOk the vault's ECDSA would refuse, or router call data that is not the trading contract's one
 * function (selector 0xad43f73d) of 4 to 8,192 bytes.
 */
export function buyAndGiftCallData(input: BuyToRelay): Hex {
  return encodeBuy(parseBuy(input))
}

function parseClaim(c: ClaimToRelay) {
  if (typeof c !== 'object' || c === null) throw new TypeError('The claim is missing.')
  return Object.freeze({
    giftId: uint(c.giftId, UINT256_LIMIT, 'The gift id', true),
    recipient: address(c.recipient, 'The recipient'),
    keySignature: vaultSignature(c.keySignature, 'The claim key signature'),
    approval: vaultSignature(c.approval, 'The approval'),
    deadline: uint(c.deadline, UINT64_LIMIT, 'The deadline', true),
  })
}

/** claim(giftId, recipient, keySignature, approverSignature, deadline), the version 3 argument order (F2). Throws like buyAndGiftCallData. */
export function claimCallData(claim: ClaimToRelay): Hex {
  const c = parseClaim(claim)
  return encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: 'claim', args: [c.giftId, c.recipient, c.keySignature, c.approval, c.deadline] })
}

/** decline(giftId, keySignature). Throws like buyAndGiftCallData. */
export function declineCallData(giftId: bigint, keySignature: Hex): Hex {
  const id = uint(giftId, UINT256_LIMIT, 'The gift id', true)
  return encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: 'decline', args: [id, vaultSignature(keySignature, 'The claim key signature')] })
}

/** refund(giftId). Throws for a gift id outside 1 to 2^256 - 1. */
export function refundCallData(giftId: bigint): Hex {
  return encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: 'refund', args: [uint(giftId, UINT256_LIMIT, 'The gift id', true)] })
}

/** The estimate plus GAS_PAD_PERCENT, rounded up. */
export function paddedGasLimit(estimate: bigint): bigint {
  return (estimate * GAS_PAD_PERCENT + 99n) / 100n
}

function refused(code: EscrowRefusalCode, detail?: string): EscrowRefused {
  return detail === undefined ? { kind: 'refused', code } : { kind: 'refused', code, detail: loggable(detail) }
}

// viem nests the node's revert data and message a few levels down, so the whole cause chain is read. The bound
// keeps a cyclic chain finite.
function causes(err: unknown): unknown[] {
  const chain: unknown[] = []
  let node: unknown = err
  for (let depth = 0; depth < 16 && typeof node === 'object' && node !== null; depth += 1) {
    chain.push(node)
    node = (node as { cause?: unknown }).cause
  }
  return chain
}

function revertData(err: unknown): Hex | null {
  for (const node of causes(err)) {
    const data = (node as { data?: unknown }).data
    if (typeof data === 'string' && isHex(data, { strict: true }) && data.length >= 10) return data
  }
  return null
}

function isRevert(err: unknown): boolean {
  if (revertData(err) !== null) return true
  return (
    err instanceof BaseError &&
    err.walk((e) => e instanceof ExecutionRevertedError || e instanceof RawContractError || e instanceof ContractFunctionRevertedError) !== null
  )
}

function revertName(err: unknown): string {
  const data = revertData(err)
  if (data === null) return 'reverted'
  try {
    return decodeErrorResult({ abi: bStockGiftVaultAbi, data }).errorName
  } catch {
    return `reverted ${slice(data, 0, 4)}`
  }
}

/**
 * Simulates `data` from `from` to `vault` at the latest block, then takes its gas limit from eth_estimateGas at the
 * latest block plus 30 percent. 'simulation_failed' (with the vault's error name) when either reverts or the padded
 * limit is above `cap`; 'rpc_unavailable' when the node fails; 'bad_input' when `data` does not carry `kind`'s pinned
 * selector. Sends nothing. The relayer runs every call through this; a separate dry run, not part of the tests,
 * runs it on live state.
 */
export async function planVaultCall(
  client: Pick<PublicClient, 'call' | 'estimateGas'>,
  from: Address,
  vault: Address,
  kind: CallKind,
  data: Hex,
  cap: bigint,
): Promise<Readonly<{ kind: 'planned'; estimate: bigint; gas: bigint }> | EscrowRefused> {
  if (typeof data !== 'string' || !isHex(data, { strict: true }) || data.length < 10 || slice(data, 0, 4).toLowerCase() !== ESCROW_SELECTORS[kind]) {
    return refused('bad_input', `not a ${kind} call`)
  }
  try {
    await client.call({ account: from, to: vault, data, blockTag: 'latest' })
  } catch (err) {
    return isRevert(err) ? refused('simulation_failed', revertName(err)) : refused('rpc_unavailable', 'simulation')
  }
  let estimate: bigint
  try {
    estimate = await client.estimateGas({ account: from, to: vault, data, blockTag: 'latest' })
  } catch (err) {
    return isRevert(err) ? refused('simulation_failed', revertName(err)) : refused('rpc_unavailable', 'gas estimate')
  }
  const gas = paddedGasLimit(estimate)
  if (estimate <= 0n || gas > cap) return refused('simulation_failed', `gas limit ${gas} is over the ${kind} cap of ${cap}`)
  return { kind: 'planned', estimate, gas }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function utcDay(timestamp: bigint): string {
  return new Date(Number(timestamp) * 1000).toISOString().slice(0, 10)
}

/**
 * Offers signed bytes to the normal node once and says what it answered. Only a JSON-RPC error reply, or a 429, is
 * the node's own answer that it did not take them; any other failure is 'unknown'. Never throws.
 */
async function sendPublic(walletClient: Pick<WalletClient, 'sendRawTransaction'>, raw: Hex): Promise<SendOutcome> {
  const expected = keccak256(raw)
  try {
    const hash = await walletClient.sendRawTransaction({ serializedTransaction: raw as TransactionSerialized })
    if (typeof hash === 'string' && hash.toLowerCase() === expected) return { kind: 'accepted', hash: expected }
    return { kind: 'unknown', detail: 'the node named another hash' }
  } catch (err) {
    const chain = causes(err)
    const answered = chain.some((e) => e instanceof RpcRequestError) || chain.some((e) => e instanceof HttpRequestError && e.status === 429)
    const text = chain
      .flatMap((e) => [(e as { details?: unknown }).details, (e as { shortMessage?: unknown }).shortMessage, (e as { message?: unknown }).message])
      .filter((t): t is string => typeof t === 'string')
      .join(' | ')
    if (!answered) return { kind: 'unknown', detail: 'no answer from the node' }
    const kind = classifyRefusal(text)
    return kind === 'refused' ? { kind, detail: text } : { kind }
  }
}

async function nodeKnows(client: Pick<PublicClient, 'getTransaction'>, hash: Hex): Promise<boolean> {
  try {
    await client.getTransaction({ hash })
    return true
  } catch (err) {
    if (err instanceof TransactionNotFoundError) return false
    throw err
  }
}

/** What either BNB relayer tells gapStanding about one nonce of the wallet's shared sequence. */
export type GapContext = Readonly<{
  /** The relayer wallet both relayers sign with. */
  relayer: Address
  /** The first BNB vault, whose one relayed call is claim, and the version 3 vault: the only places it sends to. */
  vaults: Readonly<{ first: Address | null; escrow: Address | null }>
  /** The gap nonce the bytes were stored under. */
  nonce: number
  /** The latest block's time, by which a purchase's deadline is judged. */
  timestamp: bigint
  privateRpc: PrivateRpc | null
  walletClient: Pick<WalletClient, 'sendRawTransaction'>
  client: Pick<PublicClient, 'getTransaction'>
}>

export type GapStanding = 'kept' | 'lost' | 'unsure'

/** Signed bytes read back from the store and judged this wallet's: where they went, at what nonce and price. */
export type GapTx = Readonly<{ raw: Hex; hash: Hex; nonce: number; gasPrice: bigint; route: 'public' | 'private'; buyDeadline: bigint | null }>

/**
 * The bytes stored for `ctx.nonce`, when they are what one of the two BNB relayers signs: a legacy, zero-value
 * transaction on chain 56 from `ctx.relayer` at exactly that nonce, to the version 3 vault under one of the four
 * pinned selectors, or to the first vault decoding as its claim (standard 3). Anything else is null.
 */
export async function readGapTx(value: unknown, ctx: GapContext): Promise<GapTx | null> {
  if (typeof value !== 'string' || value.length > MAX_STORED_TX_HEX || !RAW_TX_TEXT.test(value)) return null
  const raw = value as Hex
  try {
    const tx = parseTransaction(raw)
    if (tx.type !== 'legacy' || tx.chainId !== CHAIN_ID || tx.nonce !== ctx.nonce || (tx.value ?? 0n) !== 0n) return null
    if (typeof tx.to !== 'string' || tx.data === undefined || typeof tx.gasPrice !== 'bigint') return null
    const to = getAddress(tx.to)
    let route: GapTx['route'] = 'public'
    let buyDeadline: bigint | null = null
    if (ctx.vaults.escrow !== null && to === getAddress(ctx.vaults.escrow)) {
      const call = decodeFunctionData({ abi: bStockGiftVaultAbi, data: tx.data })
      if (!Object.hasOwn(ESCROW_SELECTORS, call.functionName)) return null
      if (slice(tx.data, 0, 4) !== ESCROW_SELECTORS[call.functionName as CallKind]) return null
      if (call.functionName === 'buyAndGift') {
        route = 'private'
        buyDeadline = call.args[3].deadline
      }
    } else if (ctx.vaults.first !== null && to === getAddress(ctx.vaults.first)) {
      if (slice(tx.data, 0, 4) !== FIRST_VAULT_CLAIM_SELECTOR) return null
      if (decodeFunctionData({ abi: giftVaultAbi, data: tx.data }).functionName !== 'claim') return null
    } else {
      return null
    }
    const signer = await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized })
    if (getAddress(signer) !== getAddress(ctx.relayer)) return null
    return { raw, hash: keccak256(raw), nonce: tx.nonce, gasPrice: tx.gasPrice, route, buyDeadline }
  } catch {
    return null
  }
}

/**
 * Whether the transaction stored under one gap nonce may still land: the one rule both BNB relayers apply before
 * they reuse a nonce of the shared wallet (V3-C52). A nonce is reused only when nothing this wallet signed for it can
 * still land.
 * - 'lost': no bytes, bytes neither relayer would sign (readGapTx), or a purchase past its deadline, which can only
 *   revert and is never offered again.
 * - 'kept': the bytes were offered again by their own route and taken, already held, or their nonce is already mined,
 *   or the node still knows their hash. A purchase only ever goes to the private RPC.
 * - 'unsure': they may still land and nobody could say. The private RPC gave anything but a clear take (a refusal
 *   does not prove it dropped an earlier copy); no private RPC is set while the purchase is inside its deadline; or
 *   the node refused other bytes and does not know them, when another node behind it may.
 * Never throws: a failure anywhere is 'unsure'.
 */
export async function gapStanding(value: string | null, ctx: GapContext): Promise<GapStanding> {
  try {
    const tx = await readGapTx(value, ctx)
    if (tx === null) return 'lost'
    if (tx.route === 'private') {
      if (tx.buyDeadline !== null && tx.buyDeadline < ctx.timestamp) return 'lost'
      if (ctx.privateRpc === null) return 'unsure'
      const outcome = await ctx.privateRpc.send(tx.raw)
      return outcome.kind === 'accepted' || outcome.kind === 'held' || outcome.kind === 'nonce_used' ? 'kept' : 'unsure'
    }
    const outcome = await sendPublic(ctx.walletClient, tx.raw)
    if (outcome.kind === 'accepted' || outcome.kind === 'held' || outcome.kind === 'nonce_used') return 'kept'
    return (await nodeKnows(ctx.client, tx.hash)) ? 'kept' : 'unsure'
  } catch {
    return 'unsure'
  }
}

/**
 * The lowest gas price a send that reuses `ctx.nonce` may pay: 15 percent above the stored bytes, rounded up, so a
 * pool still holding them takes the new send as their replacement. 0 for bytes readGapTx does not accept.
 */
export async function replacementFloor(value: string | null, ctx: GapContext): Promise<bigint> {
  const tx = await readGapTx(value, ctx)
  return tx === null ? 0n : (tx.gasPrice * REPLACEMENT_PRICE_PERCENT + 99n) / 100n
}

type PurchaseRecord = Readonly<{ hash: Hex; nonce: number; sentAt: string }>

/** One call on its way: what it is, whose day share it spends, and for a purchase the record that guards it. */
type Call = Readonly<{ kind: CallKind; data: Hex; sender: Address; recordKey?: StoreKey }>

type Landed = Readonly<{ kind: 'landed'; hash: Hex; receipt: TransactionReceipt }>

/**
 * The version 3 BNB relayer for `vault`, which must be the registry's version 3 vault on BNB Chain. `client` reads
 * BNB Chain (its chain must be 56); `walletClient` is the normal node every claim, decline and refund goes to;
 * `privateRpc` is the only way a purchase goes out, and null refuses every purchase. `store` must be the shared store
 * (createUpstashStore); any other is accepted only with `allowMemoryStore: true`, for tests and one-process scripts
 * (C38). `slotValue` is the chain adapter's valueAtCreation, read before Moi pays for a decline or a refund.
 * `gasCaps` may replace the caps per kind. Throws at creation for a vault that is not that one, an account that does
 * not sign locally, a limit not above zero, a store that is not shared, or a client on another chain.
 */
export function createEscrowRelayer(opts: Readonly<{
  account: LocalAccount
  client: PublicClient
  walletClient: Pick<WalletClient, 'sendRawTransaction'>
  privateRpc: PrivateRpc | null
  vault: Address
  store: KvStore
  maxGasPriceWei: bigint
  dailyCapWei: bigint
  slotValue: (gift: EscrowGift, ref: GiftRef) => Promise<GiftValueReading>
  gasCaps?: Partial<Record<CallKind, bigint>>
  allowMemoryStore?: boolean
  receiptTimeoutMs?: number
  receiptPollMs?: number
  log?: (line: RelayerLogLine) => void
}>): EscrowRelayer {
  const { account, client, walletClient, privateRpc, store, maxGasPriceWei, dailyCapWei, slotValue } = opts
  const record = vaultByAddress(CHAIN_ID, opts.vault)
  if (record === null || record.generation !== 'v3') throw new Error(`${String(opts.vault)} is not Moi's version 3 vault on BNB Chain.`)
  const vault = record.address
  const reader = escrowVault(client, vault)
  if (account?.type !== 'local' || typeof account.signTransaction !== 'function') {
    throw new Error('The relayer needs a local account that signs in this process.')
  }
  const relayer = getAddress(account.address)
  const gasCaps: Record<CallKind, bigint> = { ...DEFAULT_GAS_CAPS, ...opts.gasCaps }
  const limits: [string, unknown][] = [['maxGasPriceWei', maxGasPriceWei], ['dailyCapWei', dailyCapWei], ...Object.entries(gasCaps)]
  for (const [name, value] of limits) {
    if (typeof value !== 'bigint' || value <= 0n) throw new Error(`${name} must be a bigint above zero.`)
  }
  if (typeof walletClient?.sendRawTransaction !== 'function') throw new Error('The relayer needs a wallet client that sends raw transactions.')
  if (typeof slotValue !== 'function') throw new Error('The relayer needs the gift value reader.')
  if (typeof store?.setNx !== 'function') throw new Error('The relayer needs a key-value store.')
  if (!isSharedStore(store) && opts.allowMemoryStore !== true) {
    throw new Error('The relayer needs the shared store. allowMemoryStore: true is for tests and one-process scripts only.')
  }
  const receiptTimeoutMs = opts.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS
  const receiptPollMs = opts.receiptPollMs ?? DEFAULT_RECEIPT_POLL_MS
  if (!Number.isSafeInteger(receiptTimeoutMs) || receiptTimeoutMs < 1 || receiptTimeoutMs > 120_000) throw new Error('receiptTimeoutMs must be 1 to 120000.')
  if (!Number.isSafeInteger(receiptPollMs) || receiptPollMs < 1 || receiptPollMs > 10_000) throw new Error('receiptPollMs must be 1 to 10000.')
  const note = opts.log ?? (() => undefined)
  const sendLock = keys.relayerSendLock(relayer)
  const issued = new WeakSet<RelayerLock>()
  let chainChecked = false

  /**
   * Runs `fn` holding the relayer wallet's send lock, the same lock ../relayer.ts takes, for at most 30 seconds.
   * With `options.waitMs` (up to 15,000) a busy lock is tried again every 100 ms until taken or that long has
   * passed on this machine's clock; without it a busy lock answers at once. { ran: false, reason } when it stays
   * busy or the store cannot say, and `fn` never runs. `lost` is true when the lock had already run out by the time
   * it was released. Throws TypeError for a waitMs outside 0 to 15,000, before any request.
   */
  async function withRelayerLock<T>(fn: (lock: RelayerLock) => Promise<T>, options: Readonly<{ waitMs?: number }> = {}): Promise<LockResult<T>> {
    const waitMs = options?.waitMs ?? 0
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_LOCK_WAIT_MS) {
      throw new TypeError(`waitMs must be an integer from 0 to ${MAX_LOCK_WAIT_MS}.`)
    }
    const token = globalThis.crypto.randomUUID()
    const giveUpAt = Date.now() + waitMs
    for (;;) {
      let taken: boolean
      try {
        taken = await store.setNx(sendLock, token, LOCK_TTL_SECONDS)
      } catch {
        return { ran: false, reason: 'store_unavailable' }
      }
      if (taken) break
      if (Date.now() + LOCK_POLL_MS > giveUpAt) return { ran: false, reason: 'busy' }
      await sleep(LOCK_POLL_MS)
    }
    let releasing: Promise<boolean> | undefined
    const stillHeld = async (): Promise<boolean> => {
      try {
        return (await store.get(sendLock)) === token
      } catch {
        return false
      }
    }
    // The store has no compare-and-delete, so this reads then deletes, as ../relayer.ts does. A lock that runs out
    // in between could lose the next holder's lock early; every holder checks stillHeld right before it signs.
    const release = (): Promise<boolean> => {
      releasing ??= (async () => {
        try {
          if ((await store.get(sendLock)) !== token) return false
          await store.del(sendLock)
          return true
        } catch {
          return false
        }
      })()
      return releasing
    }
    const lock: RelayerLock = Object.freeze({ stillHeld, release })
    issued.add(lock)
    let value: T
    try {
      value = await fn(lock)
    } catch (err) {
      await release()
      throw err
    } finally {
      issued.delete(lock)
    }
    return { ran: true, value, lost: !(await release()) }
  }

  async function begin(lock: RelayerLock): Promise<EscrowRefused | Readonly<{ timestamp: bigint }>> {
    if (!issued.has(lock)) return refused('lock_lost', 'not a lock this relayer issued')
    try {
      if (!chainChecked) {
        const id = await client.getChainId()
        if (id !== CHAIN_ID) return refused('rpc_unavailable', `the node is on chain ${id}`)
        chainChecked = true
      }
      const block = await client.getBlock({ blockTag: 'latest' })
      return { timestamp: block.timestamp }
    } catch {
      return refused('rpc_unavailable', 'latest block')
    }
  }

  async function receiptOf(hash: Hex): Promise<TransactionReceipt | null> {
    try {
      return await client.getTransactionReceipt({ hash })
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) return null
      throw err
    }
  }

  /**
   * The nonce for the next send, under the send lock. The node's pending count, unless the shared counter is above
   * it; then each nonce in between (at most five, lowest first) is judged by gapStanding. The first 'lost' one is
   * the answer, the counter goes back to it, and the new send pays at least replacementFloor; an 'unsure' one refuses
   * 'relayer_unsettled' and changes nothing. All kept: the counter is the answer.
   */
  async function chooseNonce(timestamp: bigint): Promise<Readonly<{ nonce: number; floorPrice: bigint }> | EscrowRefused> {
    let counted: number | null
    try {
      const value = await store.get(keys.relayerNonce(relayer))
      counted = value === null ? null : /^(?:0|[1-9][0-9]{0,15})$/.test(value) ? Number(value) : Number.NaN
    } catch {
      return refused('store_unavailable', 'nonce counter')
    }
    if (counted !== null && !Number.isSafeInteger(counted)) return refused('store_unavailable', 'the stored nonce is not a whole number')
    let pending: number
    try {
      pending = await client.getTransactionCount({ address: relayer, blockTag: 'pending' })
    } catch {
      return refused('rpc_unavailable', 'pending nonce')
    }
    if (counted === null || counted <= pending) return { nonce: pending, floorPrice: 0n }
    const top = Math.min(counted, pending + MAX_GAP_REFILL)
    for (let n = pending; n < top; n += 1) {
      const ctx: GapContext = { relayer, vaults: { first: firstVault, escrow: vault }, nonce: n, timestamp, privateRpc, walletClient, client }
      let stored: string | null
      try {
        stored = await store.get(keys.relayerTx(relayer, BigInt(n)))
      } catch {
        return refused('store_unavailable', 'sent transaction')
      }
      const standing = await gapStanding(stored, ctx)
      if (standing === 'unsure') return refused('relayer_unsettled', `nonce ${n}: what was sent with it may still land`)
      if (standing === 'lost') {
        try {
          await store.set(keys.relayerNonce(relayer), String(n))
        } catch {
          return refused('store_unavailable', 'nonce counter')
        }
        note({ event: 'relayer_nonce_reset', nonce: n, counter: counted })
        return { nonce: n, floorPrice: await replacementFloor(stored, ctx) }
      }
    }
    return { nonce: counted, floorPrice: 0n }
  }

  // The only place the relayer key signs for this vault: a zero-value legacy transaction to this vault on chain 56
  // whose data carries one of the four pinned selectors and decodes as that function, so a later edit elsewhere
  // cannot widen what the key signs.
  async function signVaultTx(kind: CallKind, data: Hex, gas: bigint, gasPrice: bigint, nonce: number): Promise<Hex> {
    if (slice(data, 0, 4).toLowerCase() !== ESCROW_SELECTORS[kind]) throw new Error('The relayer signs only the four pinned vault calls.')
    if (decodeFunctionData({ abi: bStockGiftVaultAbi, data }).functionName !== kind) throw new Error('The call data is not the call it claims to be.')
    const raw = await account.signTransaction({ type: 'legacy', chainId: CHAIN_ID, to: vault, value: 0n, data, gas, gasPrice, nonce })
    return raw.toLowerCase() as Hex
  }

  type Reservation = Readonly<{ counters: readonly StoreKey[]; cost: bigint; day: string }>

  async function adjust(counters: readonly StoreKey[], change: bigint): Promise<void> {
    if (change === 0n) return
    const results = await Promise.allSettled(counters.map((k) => store.incrBy(k, change, SPENT_TTL_SECONDS)))
    if (results.some((r) => r.status === 'rejected')) note({ event: 'relayer_spend_not_counted', change: change.toString() })
  }

  /**
   * V3-C27: this call's worst case (gas limit times price) is added to the vault's day, then for a purchase to the
   * purchase share, then to the sending wallet's share, each tested against its ceiling once added. Over a ceiling,
   * or a store failure, gives back what was added and refuses.
   */
  async function reserve(call: Call, day: string, cost: bigint): Promise<Reservation | EscrowRefused> {
    const ceilings: [StoreKey, bigint, string][] = [
      [keys.escrowSpent(vault, day), call.kind === 'refund' ? dailyCapWei : (dailyCapWei * NON_REFUND_SHARE_PERCENT) / 100n, 'day'],
    ]
    if (call.kind === 'buyAndGift') ceilings.push([keys.escrowPurchaseSpent(vault, day), (dailyCapWei * PURCHASE_SHARE_PERCENT) / 100n, 'purchase share'])
    ceilings.push([keys.escrowSenderSpent(vault, call.sender, day), dailyCapWei / SENDER_SHARE_DIVISOR, call.kind === 'buyAndGift' ? 'payer share' : 'sender share'])
    const added: StoreKey[] = []
    for (const [counter, ceiling, name] of ceilings) {
      let total: bigint
      try {
        total = await store.incrBy(counter, cost, SPENT_TTL_SECONDS)
      } catch {
        // An add that threw may still have landed; it stays counted, which errs toward spending less.
        await adjust(added, -cost)
        return refused('store_unavailable', `${name} spend`)
      }
      added.push(counter)
      if (total > ceiling) {
        await adjust(added, -cost)
        return refused('daily_cap', `${day}: the ${name} would reach ${total} wei, over ${ceiling} for a ${call.kind}`)
      }
    }
    note({ event: 'relayer_spend_reserved', kind: call.kind, day, costWei: cost.toString() })
    return { counters: added, cost, day }
  }

  async function awaitReceipt(hash: Hex, nonce: number): Promise<TransactionReceipt | 'timeout' | 'replaced'> {
    const giveUpAt = Date.now() + receiptTimeoutMs
    for (let poll = 1; ; poll += 1) {
      try {
        const receipt = await receiptOf(hash)
        if (receipt !== null) return receipt
      } catch {
        // A node error is a miss; the next poll asks again.
      }
      if (Date.now() >= giveUpAt) return 'timeout'
      if (poll % 5 === 0) {
        try {
          if ((await client.getTransactionCount({ address: relayer, blockTag: 'latest' })) > nonce) {
            return (await receiptOf(hash)) ?? 'replaced'
          }
        } catch {
          // Asked again five polls later.
        }
      }
      await sleep(receiptPollMs)
    }
  }

  /**
   * The one send path. In order, and nothing reaches a node unless each step passes: the call is simulated and its
   * gas planned under its kind's cap; the nonce is chosen; the node's gas price (raised to any replacement floor)
   * must be at most maxGasPriceWei; the worst case is reserved against the day caps; the lock must still be ours.
   * Then the bytes are signed, and before they go out the purchase record, the bytes under their nonce and the
   * counter are written, so no later send can reuse the nonce or send this purchase twice. Purchases go to the
   * private RPC, the rest to the node. The lock is released once the bytes are out, and the receipt is awaited.
   */
  async function sendCall(lock: RelayerLock, call: Call, timestamp: bigint): Promise<Landed | EscrowRefused> {
    const plan = await planVaultCall(client, relayer, vault, call.kind, call.data, gasCaps[call.kind])
    if (plan.kind !== 'planned') return plan
    const chosen = await chooseNonce(timestamp)
    if ('kind' in chosen) return chosen
    const { nonce, floorPrice } = chosen
    let nodePrice: bigint
    try {
      nodePrice = await client.getGasPrice()
    } catch {
      return refused('rpc_unavailable', 'gas price')
    }
    const gasPrice = nodePrice > floorPrice ? nodePrice : floorPrice
    if (gasPrice <= 0n || gasPrice > maxGasPriceWei) return refused('gas_price_ceiling', `${gasPrice} wei is over ${maxGasPriceWei}`)

    const reservation = await reserve(call, utcDay(timestamp), plan.gas * gasPrice)
    if ('kind' in reservation) return reservation
    const giveBack = () => adjust(reservation.counters, -reservation.cost)

    // C41: a lock that ran out since it was taken may belong to another sender choosing this same nonce.
    if (!(await lock.stillHeld())) {
      await giveBack()
      return refused('lock_lost', 'expired before signing')
    }
    let raw: Hex
    try {
      raw = await signVaultTx(call.kind, call.data, plan.gas, gasPrice, nonce)
    } catch {
      await giveBack()
      return refused('relayer_unsettled', 'the relayer key did not sign')
    }
    const hash = keccak256(raw)
    const forget = async (counterBack: boolean) => {
      await Promise.allSettled([
        ...(call.recordKey === undefined ? [] : [store.del(call.recordKey)]),
        store.del(keys.relayerTx(relayer, BigInt(nonce))),
        ...(counterBack ? [store.set(keys.relayerNonce(relayer), String(nonce))] : []),
      ])
    }
    try {
      if (call.recordKey !== undefined) {
        const entry: PurchaseRecord = { hash, nonce, sentAt: new Date().toISOString() }
        await store.set(call.recordKey, JSON.stringify(entry), PURCHASE_RECORD_TTL_SECONDS)
      }
      await store.set(keys.relayerTx(relayer, BigInt(nonce)), raw, RELAYER_TX_TTL_SECONDS)
      await store.set(keys.relayerNonce(relayer), String(nonce + 1))
    } catch {
      await forget(false)
      await giveBack()
      return refused('store_unavailable', 'send record')
    }

    const route = call.kind === 'buyAndGift' ? 'private' : 'public'
    let outcome: SendOutcome
    if (route === 'private') {
      outcome = privateRpc === null ? { kind: 'refused', detail: 'no private RPC' } : await privateRpc.send(raw)
    } else {
      outcome = await sendPublic(walletClient, raw)
    }
    if (outcome.kind === 'refused' || outcome.kind === 'nonce_used') {
      // The endpoint answered and holds nothing of this call. A refusal leaves the nonce free, so the counter goes
      // back; "nonce too low" means the nonce is already used, so the counter stays past it.
      await forget(outcome.kind === 'refused')
      await giveBack()
      await lock.release()
      note({ event: 'relayer_send_refused', kind: call.kind, nonce, route })
      return outcome.kind === 'refused' ? refused('rpc_unavailable', `refused: ${outcome.detail}`) : refused('relayer_unsettled', `nonce ${nonce} is already used`)
    }
    if (outcome.kind === 'unknown') {
      // The bytes may be out, so their nonce, record and reservation all stay; the next send offers them again.
      await lock.release()
      note({ event: 'relayer_send_unknown', kind: call.kind, nonce, route, txHash: hash })
      return refused('timeout', `${hash}: ${outcome.detail}`)
    }
    await lock.release()
    note({ event: 'relayer_sent', kind: call.kind, nonce, route, txHash: hash })

    const receipt = await awaitReceipt(hash, nonce)
    if (receipt === 'timeout') return refused('timeout', hash)
    if (receipt === 'replaced') {
      await giveBack()
      return refused('timeout', `${hash}: another transaction took nonce ${nonce}`)
    }
    const costWei = receipt.gasUsed * receipt.effectiveGasPrice
    await adjust(reservation.counters, costWei - reservation.cost)
    note({ event: 'relayer_spent', kind: call.kind, day: reservation.day, costWei: costWei.toString(), txHash: hash })
    if (receipt.status !== 'success') return refused('reverted', hash)
    return { kind: 'landed', hash, receipt }
  }

  // Only this vault's own events, decoded by the registry-checked reader; a log it cannot decode is no proof.
  function eventsIn(receipt: TransactionReceipt): EscrowEvent[] | null {
    try {
      return receipt.logs.flatMap((log) => {
        const event = reader.decodeEvent(log)
        return event === null ? [] : [event]
      })
    } catch {
      return null
    }
  }

  async function sponsored(gift: EscrowGift, giftId: bigint): Promise<EscrowRefused | null> {
    let reading: GiftValueReading
    try {
      reading = await slotValue(gift, { chainId: CHAIN_ID, vault, giftId })
    } catch {
      return refused('store_unavailable', 'gift value')
    }
    if (reading?.kind === 'store_unavailable') return refused('store_unavailable', 'gift value')
    if (reading?.kind !== 'priced' || typeof reading.perSlotUsd8 !== 'bigint' || reading.perSlotUsd8 < SPONSOR_FLOOR_USD8) {
      return refused('not_sponsored', 'a slot was worth less than $0.50 at creation, or has no price')
    }
    return null
  }

  async function readGift(giftId: bigint): Promise<EscrowGift | EscrowRefused> {
    try {
      return await reader.getGift(giftId)
    } catch {
      return refused('rpc_unavailable', 'gift')
    }
  }

  // @moi/escrow's union has no code for these two; the gate checks both itself before it relays.
  function forGate(r: EscrowRefused): Readonly<{ kind: 'refused'; code: RelayRefusalCode; detail?: string }> {
    if (r.code === 'bad_input') return { kind: 'refused', code: 'simulation_failed', detail: r.detail ?? 'bad_input' }
    if (r.code === 'not_sponsored') return { kind: 'refused', code: 'daily_cap', detail: `not_sponsored: ${r.detail ?? ''}` }
    if (r.code === 'no_private_rpc' || r.code === 'in_flight') return { kind: 'refused', code: 'rpc_unavailable', detail: r.code }
    return { kind: 'refused', code: r.code, ...(r.detail === undefined ? {} : { detail: r.detail }) }
  }

  /**
   * Relays one approved claim in the version 3 argument order. Refuses 'simulation_failed' for input the vault
   * would refuse or an open gift within 60 seconds of its expiry (V3-C52), then every refusal of the send path.
   * 'sent' only with the vault's GiftClaimed for this gift and recipient; its amount is the slot paid.
   */
  async function relayClaim(lock: RelayerLock, claim: ClaimToRelay): Promise<ClaimRelayResult> {
    let c: ReturnType<typeof parseClaim>
    let data: Hex
    try {
      c = parseClaim(claim)
      data = claimCallData(c)
    } catch (err) {
      return forGate(refused('bad_input', err instanceof Error ? err.message : 'bad claim'))
    }
    const started = await begin(lock)
    if ('kind' in started) return forGate(started)
    const g = await readGift(c.giftId)
    if ('kind' in g) return forGate(g)
    // V3-C52: a claim mined after expiry reverts and Moi still pays for it.
    if (g.state === 'Open' && g.expiry - started.timestamp < EXPIRY_MARGIN_SECONDS) return forGate(refused('simulation_failed', 'gift_expiring'))
    const sent = await sendCall(lock, { kind: 'claim', data, sender: g.sender }, started.timestamp)
    if (sent.kind !== 'landed') return forGate(sent)
    const events = eventsIn(sent.receipt)
    const claimed = events?.find((e) => e.eventName === 'GiftClaimed' && e.args.giftId === c.giftId && getAddress(e.args.recipient) === c.recipient)
    if (claimed === undefined || claimed.eventName !== 'GiftClaimed') return { kind: 'refused', code: 'no_event', detail: sent.hash }
    return { kind: 'sent', hash: sent.hash, blockNumber: sent.receipt.blockNumber, claimed: { amount: claimed.args.amount } }
  }

  /**
   * Relays a personal gift's decline signed by its claim key, only when `decline.sender` is the gift's sender in the
   * vault and one slot was worth at least $0.50 at creation by `slotValue` (Q7). 'sent' only with the vault's
   * GiftDeclined for this gift and sender.
   */
  async function relayDecline(lock: RelayerLock, decline: DeclineToRelay): Promise<DeclineRelayResult> {
    let data: Hex
    let giftId: bigint
    let sender: Address
    try {
      giftId = uint(decline?.giftId, UINT256_LIMIT, 'The gift id', true)
      sender = address(decline.sender, 'The sender')
      data = declineCallData(giftId, decline.keySignature)
    } catch (err) {
      return forGate(refused('bad_input', err instanceof Error ? err.message : 'bad decline'))
    }
    const started = await begin(lock)
    if ('kind' in started) return forGate(started)
    const g = await readGift(giftId)
    if ('kind' in g) return forGate(g)
    if (getAddress(g.sender) !== sender) return forGate(refused('simulation_failed', 'sender_mismatch'))
    const floor = await sponsored(g, giftId)
    if (floor !== null) return forGate(floor)
    const sent = await sendCall(lock, { kind: 'decline', data, sender }, started.timestamp)
    if (sent.kind !== 'landed') return forGate(sent)
    const events = eventsIn(sent.receipt)
    if (!events?.some((e) => e.eventName === 'GiftDeclined' && e.args.giftId === giftId && getAddress(e.args.sender) === sender)) {
      return { kind: 'refused', code: 'no_event', detail: sent.hash }
    }
    return { kind: 'sent', hash: sent.hash, blockNumber: sent.receipt.blockNumber }
  }

  /**
   * Relays an expired gift's refund (V3-C54), only when `refund.sender` is the gift's sender in the vault and one
   * slot was worth at least $0.50 at creation ('not_sponsored' otherwise). 'sent' only with the vault's
   * GiftRefunded for this gift and sender; its amount is what went back.
   */
  async function relayRefund(lock: RelayerLock, refund: RefundToRelay): Promise<RefundRelayResult> {
    let data: Hex
    let giftId: bigint
    let sender: Address
    try {
      giftId = uint(refund?.giftId, UINT256_LIMIT, 'The gift id', true)
      sender = address(refund.sender, 'The sender')
      data = refundCallData(giftId)
    } catch (err) {
      return refused('bad_input', err instanceof Error ? err.message : 'bad refund')
    }
    const started = await begin(lock)
    if ('kind' in started) return started
    const g = await readGift(giftId)
    if ('kind' in g) return g
    if (getAddress(g.sender) !== sender) return refused('simulation_failed', 'sender_mismatch')
    const floor = await sponsored(g, giftId)
    if (floor !== null) return floor
    const sent = await sendCall(lock, { kind: 'refund', data, sender }, started.timestamp)
    if (sent.kind !== 'landed') return sent
    const refunded = eventsIn(sent.receipt)?.find((e) => e.eventName === 'GiftRefunded' && e.args.giftId === giftId && getAddress(e.args.sender) === sender)
    if (refunded === undefined || refunded.eventName !== 'GiftRefunded') return refused('no_event', sent.hash)
    return { kind: 'sent', hash: sent.hash, blockNumber: sent.receipt.blockNumber, refunded: { amount: refunded.args.amount } }
  }

  // Read back like input: exactly the shape sendCall writes, or no record at all.
  function parsePurchaseRecord(value: string): PurchaseRecord | null {
    try {
      const json = JSON.parse(value) as Record<string, unknown>
      if (typeof json !== 'object' || json === null || Object.keys(json).length !== 3) return null
      const { hash, nonce, sentAt } = json
      if (typeof hash !== 'string' || !HASH_TEXT.test(hash) || !Number.isSafeInteger(nonce) || (nonce as number) < 0) return null
      if (typeof sentAt !== 'string' || Number.isNaN(Date.parse(sentAt))) return null
      return { hash: hash as Hex, nonce: nonce as number, sentAt }
    } catch {
      return null
    }
  }

  /**
   * Where an earlier send for this claim key stands: 'free' when there is none, it reverted, or another transaction
   * took its nonce; 'in_flight' while it may still land; 'landed' with its receipt once it succeeded.
   */
  async function earlierPurchase(recordKey: StoreKey): Promise<
    Readonly<{ standing: 'free' }> | Readonly<{ standing: 'in_flight'; hash: Hex }> | Readonly<{ standing: 'landed'; hash: Hex; receipt: TransactionReceipt }> | EscrowRefused
  > {
    let value: string | null
    try {
      value = await store.get(recordKey)
    } catch {
      return refused('store_unavailable', 'purchase record')
    }
    const earlier = value === null ? null : parsePurchaseRecord(value)
    if (earlier === null) return { standing: 'free' }
    try {
      const judge = (receipt: TransactionReceipt) =>
        receipt.status === 'success' ? ({ standing: 'landed', hash: earlier.hash, receipt } as const) : ({ standing: 'free' } as const)
      const receipt = await receiptOf(earlier.hash)
      if (receipt !== null) return judge(receipt)
      if (earlier.nonce < (await client.getTransactionCount({ address: relayer, blockTag: 'latest' }))) {
        // Read after the count, so this very purchase being mined in between is seen as mined.
        const late = await receiptOf(earlier.hash)
        return late === null ? { standing: 'free' } : judge(late)
      }
      return { standing: 'in_flight', hash: earlier.hash }
    } catch {
      return refused('rpc_unavailable', 'purchase record')
    }
  }

  function bought(hash: Hex, receipt: TransactionReceipt, b: BuyToRelay, reused: boolean): BuyRelayResult {
    const events = eventsIn(receipt) ?? []
    const created = events.find(
      (e) =>
        e.eventName === 'GiftCreated' &&
        getAddress(e.args.sender) === b.buy.payer &&
        getAddress(e.args.claimKey) === b.terms.claimKey &&
        getAddress(e.args.token) === b.terms.token,
    )
    if (created === undefined || created.eventName !== 'GiftCreated') return refused('no_event', hash)
    const giftId = created.args.giftId
    const paid = events.find((e) => e.eventName === 'GiftBought' && e.args.giftId === giftId && getAddress(e.args.payer) === b.buy.payer)
    if (paid === undefined || paid.eventName !== 'GiftBought') return refused('no_event', hash)
    return { kind: 'sent', hash, blockNumber: receipt.blockNumber, bought: { giftId, amountIn: paid.args.amountIn, received: paid.args.received }, reused }
  }

  /**
   * Relays one purchase paid by the payer's Permit2 signature (V3-C85, V3-C87). In order: 'no_private_rpc' when no
   * private RPC is configured, before anything else; 'bad_input' for a field buyAndGiftCallData refuses; the lock and
   * the chain; 'no_private_rpc' unless the endpoint passes verify(); an earlier send for the same claim key answers
   * 'in_flight' while it may land, or 'sent' with reused true once it did, and nothing new is sent; then the send path
   * of every other call, through the private RPC only. 'sent' only with this vault's GiftCreated for this payer, claim
   * key and token and its GiftBought for that gift and payer in the mined receipt.
   */
  async function relayBuy(lock: RelayerLock, input: BuyToRelay): Promise<BuyRelayResult> {
    if (privateRpc === null) return refused('no_private_rpc', 'BNB_PRIVATE_RPC is not set')
    let b: BuyToRelay
    let data: Hex
    try {
      b = parseBuy(input)
      data = encodeBuy(b)
    } catch (err) {
      return refused('bad_input', err instanceof Error ? err.message : 'bad purchase')
    }
    const started = await begin(lock)
    if ('kind' in started) return started
    const check = await privateRpc.verify()
    if (check !== 'ok') return refused('no_private_rpc', `the private RPC at ${privateRpc.host} answered ${check}`)
    const recordKey = keys.escrowPurchase(vault, b.terms.claimKey)
    const earlier = await earlierPurchase(recordKey)
    if ('kind' in earlier) return earlier
    if (earlier.standing === 'in_flight') return refused('in_flight', earlier.hash)
    if (earlier.standing === 'landed') return bought(earlier.hash, earlier.receipt, b, true)
    const sent = await sendCall(lock, { kind: 'buyAndGift', data, sender: b.buy.payer, recordKey }, started.timestamp)
    if (sent.kind !== 'landed') return sent
    return bought(sent.hash, sent.receipt, b, false)
  }

  return Object.freeze({ withRelayerLock, relayClaim, relayDecline, relayRefund, relayBuy, refusedBeforeSend })
}
