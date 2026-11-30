import 'server-only'
import { swapRouterAbi } from '@moi/base/abi/aero'
import { giftVaultAbi } from '@moi/base/abi/giftVault'
import { AERO_SWAP_ROUTER, BASE_MAINNET_CHAIN_ID, BASE_USDC } from '@moi/base/aero'
import { carriesBuilderCode, withoutBuilderCode } from '@moi/base/builderCode'
import { clientAddressKeys } from '@moi/base/clientAddress'
import { loadMainnetDeployment } from '@moi/base/deployment'
import { loadStoreEnv } from '@moi/base/env'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { withAlignedBuilderCode } from '@moi/base/escrow/buyCalls'
import { BoundedFetchError, boundedFetch } from '@moi/base/http'
import { checkLimits, makeLimiters, type Limiters } from '@moi/base/ratelimit'
import { stockByToken } from '@moi/base/stocks'
import { makeStore, type Store } from '@moi/base/store'
import { loadBaseEscrowRecord, type BaseEscrowRecord } from '@moi/escrow/records'
import { moiDomain, poolRoute, recoverStrict, serverOkDigest, termsHash } from '@moi/escrow/typedData'
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, hexToString, isAddress, isAddressEqual, zeroAddress, type Abi, type Address, type Hex } from 'viem'
import { entryPoint06Address } from 'viem/account-abstraction'
import { MAX_BODY_BYTES, readJsonBody, refusal } from './http.ts'
import type { PlatformMeta } from './platform.ts'

// The paymaster a Base passkey wallet asks to pay its network fee (ERC-7677). Coinbase's paymaster URL carries
// Moi's key and spends Moi's gas credit, so the wallet is handed this route instead, and a request goes on to
// Coinbase only when its user operation is exactly the four calls of a Moi gift into the first vault, or exactly
// the two calls of a purchase into the version 3 vault that Moi's approver signed, from a wallet inside its daily
// limits. Coinbase's own allowlist and spend limits sit behind this as a second, independent wall.
// Not covered: whether the sender really is a Coinbase Smart Wallet (its code and init code are not read), the
// amounts inside the four calls, whether the approver key on chain is still the one in the deploy record (the
// vault refuses a ServerOk from any other), and someone who rotates through many sender addresses, who is held
// only by the day's total and the per-address request ceiling.

/** How long Coinbase's paymaster has to answer, headers and body. */
export const UPSTREAM_TIMEOUT_MS = 10_000
/** Gifts one sender address may have sponsored in a UTC day when PAYMASTER_DAILY_GIFTS_PER_SENDER is blank. */
export const DEFAULT_GIFTS_PER_SENDER = 5
/** Gifts sponsored in a UTC day across every sender when PAYMASTER_DAILY_GIFTS_TOTAL is blank. */
export const DEFAULT_GIFTS_TOTAL = 200
/**
 * The least time a purchase's ServerOk must have left for Moi to pay its fee. A bundler can take a few blocks to
 * include an operation, and one that lands after the deadline reverts with the fee already spent.
 */
export const SPONSOR_DEADLINE_MARGIN_SECONDS = 60n

// A paymaster's answer is a few hundred bytes; anything near this is not one.
const UPSTREAM_MAX_BYTES = 65_536
// A day's counters outlive the day, so one written in its last second is still there when read.
const COUNT_TTL_SECONDS = 172_800
const BASE_MAINNET_HEX = '0x2105'
const METHODS: ReadonlySet<unknown> = new Set(['pm_getPaymasterStubData', 'pm_getPaymasterData'])

type Method = 'pm_getPaymasterStubData' | 'pm_getPaymasterData'
type RpcId = string | number | null

// The Coinbase Smart Wallet's batch call, as @base-org/account 1.1.1 lists it in
// dist/sign/base-account/utils/constants.js, the account the passkey sign-up makes.
const smartWalletAbi = [
  {
    type: 'function',
    name: 'executeBatch',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'calls',
        type: 'tuple[]',
        components: [
          { name: 'target', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'data', type: 'bytes' },
        ],
      },
    ],
    outputs: [],
  },
] as const

type WalletCall = Readonly<{ target: Address; value: bigint; data: Hex }>

/** The Lua script, exported so the test fake can run the same logic under the same name. */
export const PAYMASTER_SCRIPTS = {
  // KEYS: the sender's count for the day, the day's total, both under one hash tag. ARGV: the sender's ceiling,
  // the day's ceiling, the seconds both keys live. A replayed command counts twice, which is the safe side.
  count: `#!lua flags=allow-key-locking
local mine = tonumber(redis.call('GET', KEYS[1]) or '0')
if mine >= tonumber(ARGV[1]) then return 'sender_limit' end
local all = tonumber(redis.call('GET', KEYS[2]) or '0')
if all >= tonumber(ARGV[2]) then return 'daily_limit' end
redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ARGV[3])
redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], ARGV[3])
return 'counted'`,
  // KEYS: the day's total, then the sender's count when one is asked about. Reads only, so a status check can
  // never use up a gift.
  read: `#!lua flags=no-writes,allow-key-locking
local out = {}
for i = 1, #KEYS do out[i] = redis.call('GET', KEYS[i]) or '0' end
return out`,
} as const

export type PaymasterDeps = Readonly<{
  /** Coinbase's paymaster and bundler URL for Base mainnet. Secret: never logged and never returned. */
  upstreamUrl: string
  perSender: number
  total: number
  /** Moi's vault on Base mainnet, from its deploy record. */
  vault: Address
  /** Moi's version 3 vault on Base mainnet, from its deploy record. */
  escrowVault: Address
  /** The key whose ServerOk the version 3 vault accepts, from the same record. */
  escrowApprover: Address
  store: Store
  limiters: Limiters
  now: () => number
  timeoutMs: number
}>

/**
 * Why the route cannot sponsor anything: a setting that is blank or malformed, or no vault, version 3 vault record
 * or store to work with.
 */
export type UnavailableReason = 'unset' | 'bad_url' | 'bad_per_sender' | 'bad_total' | 'no_vault' | 'no_escrow' | 'no_store'

export type PaymasterSetup = Readonly<{ kind: 'ready'; deps: PaymasterDeps }> | Readonly<{ kind: 'unavailable'; reason: UnavailableReason }>

/** A gift check that failed, by name, for the log. The caller only ever hears 'not_a_moi_gift'. */
export type GiftFault =
  | 'not_execute_batch'
  | 'call_count'
  | 'call_value'
  | 'builder_code'
  | 'usdc_target'
  | 'usdc_call'
  | 'usdc_spender'
  | 'swap_target'
  | 'swap_call'
  | 'swap_token_in'
  | 'swap_stock'
  | 'swap_recipient'
  | 'stock_target'
  | 'stock_call'
  | 'stock_spender'
  | 'gift_target'
  | 'gift_call'
  | 'gift_token'
  | 'buy_usdc_target'
  | 'buy_usdc_call'
  | 'buy_usdc_spender'
  | 'buy_usdc_amount'
  | 'buy_target'
  | 'buy_call'
  | 'buy_builder_code'
  | 'buy_payer'
  | 'buy_payment'
  | 'buy_stock'
  | 'buy_expired'
  | 'buy_server_ok'

/** The vaults a sponsored batch may reach: the first Base vault, and the version 3 vault with its approver. */
export type SponsoredVaults = Readonly<{ first: Address; escrow: Address; approver: Address }>

type PublicCode =
  | 'bad_request'
  | 'method_not_found'
  | 'bad_params'
  | 'wrong_chain'
  | 'wrong_entry_point'
  | 'bad_user_operation'
  | 'not_a_moi_gift'
  | 'rate_limited'
  | 'sender_limit'
  | 'daily_limit'
  | 'store_unavailable'
  | 'upstream_timeout'
  | 'upstream_error'

// -32005 is the "limit exceeded" code of EIP-1474; the rest are JSON-RPC 2.0's own.
const RPC_CODES: Readonly<Record<PublicCode, number>> = {
  bad_request: -32600,
  method_not_found: -32601,
  bad_params: -32602,
  wrong_chain: -32602,
  wrong_entry_point: -32602,
  bad_user_operation: -32602,
  not_a_moi_gift: -32602,
  rate_limited: -32005,
  sender_limit: -32005,
  daily_limit: -32005,
  store_unavailable: -32603,
  upstream_timeout: -32603,
  upstream_error: -32603,
}

type Decision =
  | PublicCode
  | GiftFault
  | 'sponsor_unavailable'
  | 'bad_body'
  | 'batch'
  | 'no_client_address'
  | 'forwarded'
  | 'status_read'
  | 'server_error'

/** One line per request. Built from parsed values and fixed codes only: never the upstream URL or a body. */
export type PaymasterLogLine = Readonly<{
  event: 'paymaster'
  decision: Decision
  method?: Method | 'other'
  sender?: Address
  reason?: UnavailableReason
  upstreamStatus?: number
  upstreamCode?: number
}>

type Verdict = Readonly<{
  id: RpcId
  decision: Decision
  method?: Method | 'other'
  sender?: Address
  refuse?: PublicCode
  result?: Record<string, unknown>
  upstreamStatus?: number
  upstreamCode?: number
}>

const QUANTITY = /^0x[0-9a-fA-F]{1,64}$/
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/
// A paymaster that pays names itself in the first 20 bytes.
const PAYMASTER_AND_DATA = /^0x[0-9a-fA-F]{40}(?:[0-9a-fA-F]{2})*$/
const RPC_ID = /^[\x20-\x7e]{0,100}$/
const COUNT_SETTING = /^[1-9][0-9]{0,5}$/
const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['jsonrpc', 'id', 'method', 'params'])
// The EntryPoint v0.6 user operation, the version the Coinbase Smart Wallet runs on, field for field.
const QUANTITY_FIELDS: ReadonlySet<string> = new Set([
  'nonce',
  'callGasLimit',
  'verificationGasLimit',
  'preVerificationGas',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
])
const DATA_FIELDS: ReadonlySet<string> = new Set(['initCode', 'callData', 'paymasterAndData', 'signature'])
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
}

function isMethod(value: unknown): value is Method {
  return METHODS.has(value)
}

function countSetting(value: string | undefined, fallback: number): number | undefined {
  if (value === undefined || value === '') return fallback
  return COUNT_SETTING.test(value) ? Number(value) : undefined
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

const blockedCallers = new Map<string, number>()
let live: PaymasterSetup | undefined

/**
 * The route's wiring from the settings: CDP_PAYMASTER_URL (https), PAYMASTER_DAILY_GIFTS_PER_SENDER (default 5)
 * and PAYMASTER_DAILY_GIFTS_TOTAL (default 200), each a whole number from 1 to 999,999, the store, Moi's first
 * Base mainnet vault from its deploy record, and the version 3 vault and its approver from theirs. 'unavailable'
 * with the reason when the URL is blank, any of these is malformed, or there is no vault, version 3 record or
 * store, so a half-configured server sponsors nothing. Built once per
 * server instance for process.env; never throws, and makes no request.
 */
export function paymasterSetup(source: Record<string, string | undefined> = process.env): PaymasterSetup {
  if (source === process.env && live !== undefined) return live
  const setup = buildSetup(source)
  if (source === process.env) live = setup
  return setup
}

function buildSetup(source: Record<string, string | undefined>): PaymasterSetup {
  const unavailable = (reason: UnavailableReason): PaymasterSetup => ({ kind: 'unavailable', reason })
  const upstreamUrl = source.CDP_PAYMASTER_URL
  if (upstreamUrl === undefined || upstreamUrl === '') return unavailable('unset')
  if (!isHttpsUrl(upstreamUrl)) return unavailable('bad_url')
  const perSender = countSetting(source.PAYMASTER_DAILY_GIFTS_PER_SENDER, DEFAULT_GIFTS_PER_SENDER)
  if (perSender === undefined) return unavailable('bad_per_sender')
  const total = countSetting(source.PAYMASTER_DAILY_GIFTS_TOTAL, DEFAULT_GIFTS_TOTAL)
  if (total === undefined) return unavailable('bad_total')
  let vault: Address | undefined
  try {
    vault = loadMainnetDeployment()?.vault
  } catch {
    vault = undefined
  }
  if (vault === undefined) return unavailable('no_vault')
  let escrow: BaseEscrowRecord
  try {
    escrow = loadBaseEscrowRecord()
  } catch {
    return unavailable('no_escrow')
  }
  let store: Store
  try {
    store = makeStore(loadStoreEnv(source))
  } catch {
    return unavailable('no_store')
  }
  return {
    kind: 'ready',
    deps: {
      upstreamUrl,
      perSender,
      total,
      vault,
      escrowVault: escrow.address,
      escrowApprover: escrow.approver,
      store,
      limiters: makeLimiters(store, blockedCallers),
      now: Date.now,
      timeoutMs: UPSTREAM_TIMEOUT_MS,
    },
  }
}

// A decoder ignores trailing bytes and accepts encodings no encoder writes, so what was decoded is encoded
// again and must give back the same bytes. Then the wallet's own decoder can only read what this one read.
function strictDecode<const abi extends Abi>(abi: abi, data: Hex) {
  try {
    const read = decodeFunctionData({ abi, data })
    const again = encodeFunctionData({ abi, functionName: read.functionName, args: read.args } as never)
    return again.toLowerCase() === data.toLowerCase() ? read : undefined
  } catch {
    return undefined
  }
}

function callBody<const abi extends Abi>(abi: abi, call: WalletCall) {
  const body = withoutBuilderCode(call.data)
  return body === undefined ? undefined : strictDecode(abi, body)
}

const ATTRIBUTION_MARKER = '8021'.repeat(8)
// Every byte a wallet adds is call data Moi's gas credit pays for. Moi's own suffix is 29 bytes, which leaves
// room for a wallet's code or two merged into it, and no more.
const MAX_WALLET_SUFFIX_BYTES = 64
// Schema 0 frames the codes with their one-byte length, the one-byte schema id and the 16-byte marker.
const SUFFIX_FRAME_BYTES = 18
// ERC-8021 codes are ASCII and never hold the comma between them. Printable characters only and no empty code,
// so whatever ox reads as Moi's code was written as exactly that.
const SUFFIX_CODES = /^[\x21-\x2b\x2d-\x7e]+(?:,[\x21-\x2b\x2d-\x7e]+)*$/

/**
 * `callData` without the one ERC-8021 suffix a wallet writes after the batch when Moi asks for its Builder Code,
 * or `callData` unchanged when it does not end with one. The suffix is read by its structure, not matched as
 * fixed bytes, because a wallet may merge its own code into it: schema 0, at most 64 bytes in all, printable
 * codes, and ox must read Moi's code from exactly those bytes. Anything else stays in place, where the exact
 * decode refuses it (C48). A gift's batch always ends in the zero padding after createGift's data, so a suffix
 * found here was added after the batch and is never part of it.
 */
function withoutWalletSuffix(callData: Hex): Hex {
  if (!DATA.test(callData)) return callData
  const hex = callData.slice(2).toLowerCase()
  const marker = hex.length - ATTRIBUTION_MARKER.length
  if (marker < 4 || hex.slice(marker) !== ATTRIBUTION_MARKER || hex.slice(marker - 2, marker) !== '00') return callData
  const codesBytes = Number.parseInt(hex.slice(marker - 4, marker - 2), 16)
  const suffixBytes = codesBytes + SUFFIX_FRAME_BYTES
  if (suffixBytes > MAX_WALLET_SUFFIX_BYTES || suffixBytes * 2 > hex.length) return callData
  const cut = hex.length - suffixBytes * 2
  const suffix: Hex = `0x${hex.slice(cut)}`
  if (!SUFFIX_CODES.test(hexToString(`0x${hex.slice(cut, cut + codesBytes * 2)}`)) || !carriesBuilderCode(suffix)) return callData
  return `0x${hex.slice(0, cut)}`
}

/**
 * Why `callData` is not a Moi gift sent by `sender`, or undefined when it is: the smart wallet's executeBatch
 * with exactly four calls, each with no ETH and each call's data ending with Moi's Builder Code, in this order:
 * USDC's approve to Aero's router; the router's exactInputSingle from USDC into a launch stock, paid out to the
 * sender; that stock's approve to Moi's vault; and the vault's createGift of that stock. Every call is held to
 * its exact encoding, so nothing can be slipped in before the Builder Code or after the batch. The one addition
 * allowed is a single ERC-8021 suffix after the batch, at most 64 bytes, naming Moi's code (withoutWalletSuffix):
 * that is where Base reads a user operation's Builder Code, and only the wallet can write it.
 */
export function giftFault(callData: Hex, sender: Address, vault: Address): GiftFault | undefined {
  const batch = strictDecode(smartWalletAbi, withoutWalletSuffix(callData))
  if (batch === undefined) return 'not_execute_batch'
  const [calls] = batch.args
  if (calls.length !== 4) return 'call_count'
  if (calls.some((call) => call.value !== 0n)) return 'call_value'
  if (calls.some((call) => withoutBuilderCode(call.data) === undefined)) return 'builder_code'
  const [usdcAllow, swap, stockAllow, create] = calls as readonly [WalletCall, WalletCall, WalletCall, WalletCall]

  if (!isAddressEqual(usdcAllow.target, BASE_USDC)) return 'usdc_target'
  const allowUsdc = callBody(erc20Abi, usdcAllow)
  if (allowUsdc?.functionName !== 'approve') return 'usdc_call'
  if (!isAddressEqual(allowUsdc.args[0], AERO_SWAP_ROUTER)) return 'usdc_spender'

  if (!isAddressEqual(swap.target, AERO_SWAP_ROUTER)) return 'swap_target'
  const purchase = callBody(swapRouterAbi, swap)
  if (purchase?.functionName !== 'exactInputSingle') return 'swap_call'
  const [terms] = purchase.args
  if (!isAddressEqual(terms.tokenIn, BASE_USDC)) return 'swap_token_in'
  const stock = stockByToken(terms.tokenOut)
  if (stock === undefined) return 'swap_stock'
  if (!isAddressEqual(terms.recipient, sender)) return 'swap_recipient'

  if (!isAddressEqual(stockAllow.target, stock.token)) return 'stock_target'
  const allowStock = callBody(erc20Abi, stockAllow)
  if (allowStock?.functionName !== 'approve') return 'stock_call'
  if (!isAddressEqual(allowStock.args[0], vault)) return 'stock_spender'

  if (!isAddressEqual(create.target, vault)) return 'gift_target'
  const gift = callBody(giftVaultAbi, create)
  if (gift?.functionName !== 'createGift') return 'gift_call'
  if (!isAddressEqual(gift.args[0].token, stock.token)) return 'gift_token'
  return undefined
}

// The batch is read as it is first. On the version 3 batch the last call already ends in Moi's word-aligned
// suffix, so the batch itself ends in the ERC-8021 marker, and cutting that as if a wallet had added it would
// break the batch. A wallet's own suffix after it is still allowed: the batch read as it is then fails, and the
// read without the wallet's suffix is tried.
function walletCalls(callData: Hex): readonly WalletCall[] | undefined {
  const batch = strictDecode(smartWalletAbi, callData) ?? strictDecode(smartWalletAbi, withoutWalletSuffix(callData))
  return batch?.args[0]
}

// The decoder alone, which stops where the encoding ends; the caller holds every byte after that to the suffix.
function buyArgs(data: Hex) {
  try {
    const read = decodeFunctionData({ abi: b20GiftVaultAbi, data })
    return read.functionName === 'buyAndGift' ? read.args : undefined
  } catch {
    return undefined
  }
}

// A purchase the vault refuses still burns the gas Moi pays for. The ServerOk is the one input only Moi's server
// can make, so a batch is sponsored only when its ServerOk covers these exact values and has not run out; the
// payer and the empty payment make it the allowance path, which the payer sends itself. The vault's other checks
// (key proof, windows, the holder rule, the pool) stay the vault's.
async function purchaseFault(calls: readonly WalletCall[], sender: Address, vaults: SponsoredVaults, nowSeconds: bigint): Promise<GiftFault | undefined> {
  if (calls.length !== 2) return 'call_count'
  if (calls.some((call) => call.value !== 0n)) return 'call_value'
  const [allow, purchase] = calls as readonly [WalletCall, WalletCall]

  if (!isAddressEqual(allow.target, BASE_USDC)) return 'buy_usdc_target'
  const approve = strictDecode(erc20Abi, allow.data)
  if (approve?.functionName !== 'approve') return 'buy_usdc_call'
  const [spender, allowance] = approve.args
  if (!isAddressEqual(spender, vaults.escrow)) return 'buy_usdc_spender'

  if (!isAddressEqual(purchase.target, vaults.escrow)) return 'buy_target'
  const args = buyArgs(purchase.data)
  if (args === undefined) return 'buy_call'
  const rebuilt = withAlignedBuilderCode(encodeFunctionData({ abi: b20GiftVaultAbi, functionName: 'buyAndGift', args }))
  if (rebuilt.toLowerCase() !== purchase.data.toLowerCase()) return 'buy_builder_code'
  const [terms, note, , buy, payment, serverOk] = args
  if (allowance !== buy.amountIn) return 'buy_usdc_amount'
  if (!isAddressEqual(buy.payer, sender)) return 'buy_payer'
  if (payment !== '0x') return 'buy_payment'
  const stock = stockByToken(terms.token)
  if (stock === undefined) return 'buy_stock'
  if (buy.deadline < nowSeconds + SPONSOR_DEADLINE_MARGIN_SECONDS) return 'buy_expired'

  let digest: Hex
  try {
    digest = serverOkDigest(moiDomain(BASE_MAINNET_CHAIN_ID, vaults.escrow), {
      payer: buy.payer,
      terms: termsHash(terms, note),
      amountIn: buy.amountIn,
      minStockOut: buy.minStockOut,
      route: poolRoute(stock.tickSpacing),
      deadline: buy.deadline,
    })
  } catch {
    return 'buy_server_ok'
  }
  const signer = await recoverStrict(digest, serverOk)
  return signer !== null && isAddressEqual(signer, vaults.approver) ? undefined : 'buy_server_ok'
}

/**
 * Why `callData` is not a batch Moi pays the fee for when `sender` sends it, or undefined when it is. The smart
 * wallet's executeBatch, read as it is or without one wallet suffix after it, must hold exactly four or exactly
 * two calls ('not_execute_batch', 'call_count'). Four calls are a gift into the first vault, judged by giftFault
 * with `vaults.first`, unchanged. Two calls are a purchase into the version 3 vault, as allowanceBatch builds it,
 * in this order, each its own fault: no ETH on either call; USDC's approve, exactly encoded with nothing after it,
 * to `vaults.escrow`; the vault's buyAndGift whose data is its own exact encoding followed by the word-aligned
 * Builder Code (withAlignedBuilderCode); the approve for exactly the purchase's amountIn; the payer is `sender`;
 * the payment is empty; the gift's token is a launch stock; the purchase deadline is after `nowSeconds`; and the
 * ServerOk recovers, by recoverStrict, to `vaults.approver` over this vault's domain on Base and the purchase's own
 * payer, terms, amountIn, minStockOut, the stock's pool route and deadline.
 */
export async function sponsoredFault(callData: Hex, sender: Address, vaults: SponsoredVaults, nowSeconds: bigint): Promise<GiftFault | undefined> {
  const calls = walletCalls(callData)
  if (calls === undefined) return 'not_execute_batch'
  if (calls.length === 4) return giftFault(callData, sender, vaults.first)
  if (calls.length === 2) return purchaseFault(calls, sender, vaults, nowSeconds)
  return 'call_count'
}

type Envelope = Readonly<{ id: RpcId; method: unknown; params: unknown }>

// One JSON-RPC 2.0 request with an id: a notification would get no answer, and any other key is refused, so the
// body forwarded holds nothing this route did not read.
function parseEnvelope(body: unknown): Envelope | undefined {
  if (!isPlainObject(body) || !Object.keys(body).every((key) => ENVELOPE_KEYS.has(key))) return undefined
  if (body.jsonrpc !== '2.0' || !Object.hasOwn(body, 'id') || !Object.hasOwn(body, 'params')) return undefined
  const id = body.id
  const idOk = id === null || (typeof id === 'number' && Number.isSafeInteger(id)) || (typeof id === 'string' && RPC_ID.test(id))
  return idOk ? { id: id as RpcId, method: body.method, params: body.params } : undefined
}

// The v0.6 fields only, each a hex string. A field of another EntryPoint version, or anything unknown, is refused.
function parseUserOperation(value: unknown): Readonly<{ sender: Address; callData: Hex }> | undefined {
  if (!isPlainObject(value)) return undefined
  for (const [field, item] of Object.entries(value)) {
    if (typeof item !== 'string') return undefined
    if (field === 'sender') continue
    if (QUANTITY_FIELDS.has(field) ? !QUANTITY.test(item) : !DATA_FIELDS.has(field) || !DATA.test(item)) return undefined
  }
  const { sender, nonce, callData } = value
  if (typeof sender !== 'string' || !isAddress(sender) || typeof nonce !== 'string' || typeof callData !== 'string') return undefined
  return { sender: getAddress(sender), callData: callData as Hex }
}

type CountResult = 'counted' | 'sender_limit' | 'daily_limit' | 'store_unavailable'
const COUNT_REPLIES: ReadonlySet<unknown> = new Set(['counted', 'sender_limit', 'daily_limit'])

/** The UTC date of a moment, YYYY-MM-DD, the day the limits count in. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

// Both of a day's counters share the hash tag {pm:<day>}, so one script reads and moves them together.
function dayKeys(deps: PaymasterDeps, sender: Address): Readonly<{ sender: string; total: string }> {
  const tag = `${deps.store.prefix}paymaster:{pm:${utcDay(deps.now())}}`
  return { sender: `${tag}:sender:${sender.toLowerCase()}`, total: `${tag}:total` }
}

// A lost reply after the script ran leaves the count raised and the request refused, which is the safe side.
async function countSponsored(deps: PaymasterDeps, sender: Address): Promise<CountResult> {
  const keys = dayKeys(deps, sender)
  let reply: unknown
  try {
    reply = await deps.store.redis.eval(
      PAYMASTER_SCRIPTS.count,
      [keys.sender, keys.total],
      [String(deps.perSender), String(deps.total), String(COUNT_TTL_SECONDS)],
    )
  } catch {
    return 'store_unavailable'
  }
  return COUNT_REPLIES.has(reply) ? (reply as CountResult) : 'store_unavailable'
}

const STORED_COUNT = /^(0|[1-9][0-9]{0,15})$/

// The day's total and, when `sender` is given, that sender's count, read back as the decimal text INCR writes.
async function readCounts(deps: PaymasterDeps, sender: Address | undefined): Promise<Readonly<{ total: number; sender?: number }> | 'store_unavailable'> {
  const keys = dayKeys(deps, sender ?? zeroAddress)
  let reply: unknown
  try {
    reply = await deps.store.redis.eval(PAYMASTER_SCRIPTS.read, sender === undefined ? [keys.total] : [keys.total, keys.sender], [])
  } catch {
    return 'store_unavailable'
  }
  const wanted = sender === undefined ? 1 : 2
  if (!Array.isArray(reply) || reply.length !== wanted) return 'store_unavailable'
  const counts = reply.map((item: unknown) => (typeof item === 'string' && STORED_COUNT.test(item) ? Number(item) : undefined))
  const [total, mine] = counts
  if (total === undefined || (sender !== undefined && mine === undefined)) return 'store_unavailable'
  return mine === undefined ? { total } : { total, sender: mine }
}

type Forwarded =
  | Readonly<{ kind: 'result'; result: Record<string, unknown> }>
  | Readonly<{ kind: 'failed'; code: 'upstream_timeout' | 'upstream_error'; upstreamStatus?: number; upstreamCode?: number }>

// Coinbase's answer goes back to the wallet, which builds the operation from it, so it is read like any input:
// a JSON-RPC result holding paymasterAndData that names a paymaster. Its error text never leaves this function.
async function forward(deps: PaymasterDeps, body: string): Promise<Forwarded> {
  let response: Response
  try {
    response = await boundedFetch(
      deps.upstreamUrl,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'error' },
      { timeoutMs: deps.timeoutMs, maxBytes: UPSTREAM_MAX_BYTES },
    )
  } catch (error) {
    return { kind: 'failed', code: error instanceof BoundedFetchError && error.reason === 'timeout' ? 'upstream_timeout' : 'upstream_error' }
  }
  if (!response.ok) return { kind: 'failed', code: 'upstream_error', upstreamStatus: response.status }
  let reply: unknown
  try {
    reply = await response.json()
  } catch {
    return { kind: 'failed', code: 'upstream_error' }
  }
  if (!isPlainObject(reply)) return { kind: 'failed', code: 'upstream_error' }
  if (Object.hasOwn(reply, 'error')) {
    const code = isPlainObject(reply.error) ? reply.error.code : undefined
    return { kind: 'failed', code: 'upstream_error', ...(typeof code === 'number' && Number.isSafeInteger(code) ? { upstreamCode: code } : {}) }
  }
  const result = reply.result
  if (!isPlainObject(result) || typeof result.paymasterAndData !== 'string' || !PAYMASTER_AND_DATA.test(result.paymasterAndData)) {
    return { kind: 'failed', code: 'upstream_error' }
  }
  return { kind: 'result', result }
}

// Every check that needs no store comes first, so a request refused there costs no store command.
async function judge(deps: PaymasterDeps, body: unknown, meta: PlatformMeta): Promise<Verdict> {
  if (Array.isArray(body)) return { id: null, decision: 'batch', refuse: 'bad_request' }
  const envelope = parseEnvelope(body)
  if (envelope === undefined) return { id: null, decision: 'bad_request', refuse: 'bad_request' }
  const { id, params } = envelope
  if (!isMethod(envelope.method)) return { id, method: 'other', decision: 'method_not_found', refuse: 'method_not_found' }
  const method = envelope.method
  const refuse = (code: PublicCode, extra: Partial<Verdict> = {}): Verdict => ({ id, method, decision: code, refuse: code, ...extra })

  if (!Array.isArray(params) || params.length < 3 || params.length > 4) return refuse('bad_params')
  const [userOperation, entryPoint, chainId, context] = params as unknown[]
  if (chainId !== BASE_MAINNET_HEX) return refuse('wrong_chain')
  if (typeof entryPoint !== 'string' || !isAddress(entryPoint) || !isAddressEqual(entryPoint, entryPoint06Address)) return refuse('wrong_entry_point')
  if (params.length === 4 && context !== null && !isPlainObject(context)) return refuse('bad_params')
  const operation = parseUserOperation(userOperation)
  if (operation === undefined) return refuse('bad_user_operation')
  const { sender } = operation
  const vaults: SponsoredVaults = { first: deps.vault, escrow: deps.escrowVault, approver: deps.escrowApprover }
  const fault = await sponsoredFault(operation.callData, sender, vaults, BigInt(Math.floor(deps.now() / 1000)))
  if (fault !== undefined) return { id, method, sender, decision: fault, refuse: 'not_a_moi_gift' }

  let keys: ReturnType<typeof clientAddressKeys>
  try {
    keys = clientAddressKeys(meta.clientIp, { ipv4Aggregate: true })
  } catch {
    return { id, method, sender, decision: 'no_client_address', refuse: 'rate_limited' }
  }
  const limited = await checkLimits(deps.limiters, { clientKey: keys.address, ...(keys.aggregate === undefined ? {} : { aggregateKey: keys.aggregate }) })
  if (limited !== 'ok') return refuse(limited === 'limited' ? 'rate_limited' : 'store_unavailable', { sender })

  // Only the real request is counted: the wallet asks for stub data to size the operation, once or more.
  if (method === 'pm_getPaymasterData') {
    const counted = await countSponsored(deps, sender)
    if (counted !== 'counted') return refuse(counted, { sender })
  }

  // The parsed body, written out again, is exactly what was checked: a key sent twice in the raw text can never
  // reach Coinbase's parser as a value this route did not read.
  const forwarded = await forward(deps, JSON.stringify(body))
  if (forwarded.kind === 'failed') {
    const { upstreamStatus, upstreamCode } = forwarded
    return refuse(forwarded.code, { sender, ...(upstreamStatus === undefined ? {} : { upstreamStatus }), ...(upstreamCode === undefined ? {} : { upstreamCode }) })
  }
  return { id, method, sender, decision: 'forwarded', result: forwarded.result }
}

function rpcReply(verdict: Verdict): Response {
  const code = verdict.refuse ?? 'upstream_error'
  const body =
    verdict.result !== undefined
      ? { jsonrpc: '2.0', id: verdict.id, result: verdict.result }
      : { jsonrpc: '2.0', id: verdict.id, error: { code: RPC_CODES[code], message: code } }
  return new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS })
}

function lineOf(verdict: Verdict): PaymasterLogLine {
  const { decision, method, sender, upstreamStatus, upstreamCode } = verdict
  const line: Record<string, unknown> = { event: 'paymaster', decision, method, sender, upstreamStatus, upstreamCode }
  return Object.fromEntries(Object.entries(line).filter(([, value]) => value !== undefined)) as PaymasterLogLine
}

/** Prints one log line as JSON, the form every other route logs in. */
export function printLine(line: PaymasterLogLine): void {
  console.log(JSON.stringify(line))
}

/**
 * Answers one POST to the paymaster route (ERC-7677 pm_getPaymasterStubData and pm_getPaymasterData), in this
 * order, the first refusal being the answer:
 * 1. no usable setup: 503 { kind: 'refused', code: 'sponsor_unavailable' }, before the body is read;
 * 2. a body that is not JSON, over 16 KB, or not declared as JSON: http.ts's 'bad_request' refusal;
 * 3. a JSON-RPC error with a fixed code for: a batch or a malformed request ('bad_request'), another method
 *    ('method_not_found'), params that are not [userOperation, entryPoint, chainId, context?] ('bad_params'),
 *    a chain other than 0x2105 ('wrong_chain'), an EntryPoint other than v0.6 ('wrong_entry_point'), a user
 *    operation that is not v0.6's shape ('bad_user_operation'), calls that are not a Moi gift or purchase by the
 *    sender ('not_a_moi_gift', see sponsoredFault), the caller's address over its request ceiling or unknown
 *    ('rate_limited'), and, for pm_getPaymasterData only, the sender's or the day's gift count reached
 *    ('sender_limit', 'daily_limit'); a store that does not answer is 'store_unavailable';
 * 4. only then the request goes to Coinbase within UPSTREAM_TIMEOUT_MS, and its result comes back unchanged;
 *    a timeout is 'upstream_timeout' and any other failure 'upstream_error'.
 * Every request logs one line through `log`. Nothing here signs or sends a transaction.
 */
export async function answerPaymaster(
  request: Request,
  setup: PaymasterSetup,
  meta: PlatformMeta,
  log: (line: PaymasterLogLine) => void,
): Promise<Response> {
  if (setup.kind === 'unavailable') {
    log({ event: 'paymaster', decision: 'sponsor_unavailable', reason: setup.reason })
    return refusal('sponsor_unavailable', 503)
  }
  try {
    const read = await readJsonBody(request, MAX_BODY_BYTES)
    if (!read.ok) {
      log({ event: 'paymaster', decision: 'bad_body' })
      return refusal(read.code, read.status)
    }
    const verdict = await judge(setup.deps, read.body, meta)
    log(lineOf(verdict))
    return rpcReply(verdict)
  } catch {
    log({ event: 'paymaster', decision: 'server_error' })
    return refusal('server_error')
  }
}

/** What the send page reads before it promises that Moi pays the network fee. */
export type SponsorStatus = Readonly<{ kind: 'sponsor'; available: boolean; perSenderLeft: number | null }>

function statusReply(status: SponsorStatus): Response {
  return new Response(JSON.stringify(status), { status: 200, headers: JSON_HEADERS })
}

/**
 * Answers a GET to the paymaster route: 200 { kind: 'sponsor', available, perSenderLeft }. `available` is true
 * only when the setup is ready and the day's total is not used up. `perSenderLeft` is null unless the query
 * names `sender`, a checksummed address given once; then it is the sponsored gifts that sender has left today,
 * and 0 when nothing can be sponsored. A sender in any other form, or named twice, is 400 'bad_request'. The
 * counters are only read, never moved. A store that does not answer reads as unavailable, so the page never
 * promises what a POST would refuse.
 */
export async function answerSponsorStatus(request: Request, setup: PaymasterSetup, log: (line: PaymasterLogLine) => void): Promise<Response> {
  let named: string[]
  try {
    named = new URL(request.url).searchParams.getAll('sender')
  } catch {
    named = ['']
  }
  const asked = named[0]
  if (named.length > 1 || (asked !== undefined && (!isAddress(asked, { strict: true }) || getAddress(asked) !== asked))) {
    log({ event: 'paymaster', decision: 'bad_request' })
    return refusal('bad_request', 400)
  }
  const sender = asked as Address | undefined
  const closed: SponsorStatus = { kind: 'sponsor', available: false, perSenderLeft: sender === undefined ? null : 0 }
  if (setup.kind === 'unavailable') {
    log({ event: 'paymaster', decision: 'sponsor_unavailable', reason: setup.reason, ...(sender === undefined ? {} : { sender }) })
    return statusReply(closed)
  }
  const { deps } = setup
  const counts = await readCounts(deps, sender)
  if (counts === 'store_unavailable') {
    log({ event: 'paymaster', decision: 'store_unavailable', ...(sender === undefined ? {} : { sender }) })
    return statusReply(closed)
  }
  log({ event: 'paymaster', decision: 'status_read', ...(sender === undefined ? {} : { sender }) })
  return statusReply({
    kind: 'sponsor',
    available: counts.total < deps.total,
    perSenderLeft: counts.sender === undefined ? null : Math.max(0, deps.perSender - counts.sender),
  })
}
