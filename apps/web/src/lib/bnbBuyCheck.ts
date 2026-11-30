import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { checkRoute } from '@moi/bnb/escrow/routeCheck'
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import { parseAddress } from '@moi/escrow/registry'
import { BNB_USDT, moiDomain, permit2BuyTypedData, permit2BuyTypes, PERMIT2, recoverStrict, routeHash, serverOkDigest, termsHash, type GiftTerms, type Purchase } from '@moi/escrow/typedData'
import { decodeFunctionData, encodeFunctionData, erc20Abi, maxUint256, maxUint64, type Address, type Hex } from 'viem'
import type { BnbCall, BnbOrder, BnbPath } from './bnbBuyRequest.ts'
import { FLOOR_PERCENT, ORDER_WINDOW_SECONDS, addressOf, decimalBig, hexBytes } from './buyCommon.ts'

// The page's own check of a BNB Chain order before any wallet sees it (V3-C32): every value the wallet will sign or
// send is rebuilt here from what the sender set up and compared with what Moi answered, and Moi's ServerOk must be
// the vault approver's signature over exactly this purchase. A server that is not Moi's, or a reply changed on the
// way, cannot get the wallet to pay for anything else.
// Not covered: on the Permit2 path the route bytes never reach the page, so only their hash is bound (by the ServerOk
// and the witness); the server checks the bytes and the vault holds the outcome to minStockOut. The price itself is
// judged on the server against a second source.

/** The vault approver every ServerOk must recover to, from the version 3 BNB deploy record. */
export const BNB_APPROVER: Address = loadBnbEscrowRecord().approver as Address

/**
 * The most gas a purchase may be given: the relayer's own buyAndGift cap (relayer.ts DEFAULT_GAS_CAPS), which the
 * server's simulation also holds every allowance batch to.
 */
export const BUY_GAS_MOST = 1_600_000n

/** The least time an order may leave before its deadline: less, and the wallet and the chain could not finish in time. */
export const ORDER_LEAST_SECONDS = 60

/**
 * The longest route Moi's relayer sends (relayer.ts MAX_ROUTER_CALL_BYTES, PERMIT2_ROUTE_MAX_BYTES in bnbBuy.ts). An
 * allowance order with a longer route cannot be reused on the Permit2 path.
 */
export const PERMIT2_ROUTE_MOST_BYTES = 8_192

const BSC_USD = addressOf(BNB_USDT)
const PERMIT2_ADDRESS = addressOf(PERMIT2)

/** What the sender set up, and chain time read after the quote came back. */
export type BnbOrderExpect = Readonly<{
  vault: Address
  payer: Address
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  amountIn: bigint
  path: BnbPath
  nowSeconds: bigint
}>

/**
 * Why an order was refused before the wallet saw it, in the order the rules run. 'wrong_path' and 'wrong_amount':
 * not the path or amount asked. 'wrong_terms': its terms hash is not this gift's terms and note. 'deadline_too_soon'
 * and 'deadline_too_far': its deadline is under ORDER_LEAST_SECONDS or over ORDER_WINDOW_SECONDS from chain time.
 * 'loose_floor': minStockOut is below 99 percent of the quote, above it, or zero. 'bad_server_ok': the ServerOk is not
 * the approver's signature over this payer, terms, amount, minimum, route hash and deadline. Allowance: 'wrong_approve'
 * (the first call is not BSC-USD.approve(vault, amountIn)), 'wrong_buy_call' (the second is not this vault's
 * buyAndGift with exactly this gift's values, encoded canonically), 'route_hash' (the route bytes do not hash to the
 * route hash), 'route_refused' (checkRoute refuses them against the deadline), 'gas_out_of_range'. Permit2:
 * 'wrong_typed_data' (Moi's message is not the page's own), 'wrong_permit2_need'.
 */
export type BnbOrderFault =
  | 'wrong_path'
  | 'wrong_amount'
  | 'wrong_terms'
  | 'deadline_too_soon'
  | 'deadline_too_far'
  | 'loose_floor'
  | 'bad_server_ok'
  | 'wrong_approve'
  | 'wrong_buy_call'
  | 'route_hash'
  | 'route_refused'
  | 'gas_out_of_range'
  | 'wrong_typed_data'
  | 'wrong_permit2_need'

/** The Permit2 message the payer signs, as the page builds it. */
export type BnbPermit2TypedData = ReturnType<typeof permit2BuyTypedData>

type CheckedFields = Readonly<{ deadline: bigint; minStockOut: bigint; stockOut: bigint; routeHash: Hex; serverOk: Hex; purchase: Purchase }>

/**
 * An order that passed every rule. Allowance: the two calls exactly as checked, the gas limit for a wallet that sends
 * them one by one, and the route's length in bytes. Permit2: the page's own message for the wallet to sign.
 */
export type CheckedBnbOrder =
  | (CheckedFields & Readonly<{ path: 'allowance'; calls: readonly [BnbCall, BnbCall]; gasLimit: bigint; routeBytes: number }>)
  | (CheckedFields & Readonly<{ path: 'permit2'; nonce: bigint; typedData: BnbPermit2TypedData }>)

type Plain = Record<string, unknown>

function exact(value: unknown, keys: readonly string[]): Plain | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key)) ? (value as Plain) : null
}

// Both sides through the registry's one address parser, so a lowercase and a checksummed address agree.
const sameAddress = (given: unknown, want: Address): boolean => parseAddress(given) === parseAddress(want)

function sameDecimal(given: unknown, want: bigint, max: bigint): boolean {
  try {
    return decimalBig(given, max) === want
  } catch {
    return false
  }
}

function sameHex(given: unknown, want: Hex, size: number): boolean {
  try {
    return hexBytes(given, size) === want.toLowerCase()
  } catch {
    return false
  }
}

function sameTypes(given: unknown): boolean {
  const names = Object.keys(permit2BuyTypes) as (keyof typeof permit2BuyTypes)[]
  const types = exact(given, names)
  if (types === null) return false
  return names.every((name) => {
    const fields: unknown = types[name]
    const want = permit2BuyTypes[name]
    return (
      Array.isArray(fields) &&
      fields.length === want.length &&
      want.every((field, index) => {
        const read = exact(fields[index], ['name', 'type'])
        return read !== null && read.name === field.name && read.type === field.type
      })
    )
  })
}

// Moi's Permit2 message, read field by field against the page's own copy. Each value goes through the same reader
// on both sides: addresses through the registry parser, hex lowercased, numbers from decimal text to bigints.
function samePermit2(given: unknown, own: BnbPermit2TypedData): boolean {
  const typed = exact(given, ['domain', 'types', 'primaryType', 'message'])
  if (typed === null || typed.primaryType !== own.primaryType || !sameTypes(typed.types)) return false
  const domain = exact(typed.domain, ['name', 'chainId', 'verifyingContract'])
  if (domain === null || domain.name !== own.domain.name || domain.chainId !== own.domain.chainId || !sameAddress(domain.verifyingContract, PERMIT2_ADDRESS)) return false
  const message = exact(typed.message, ['permitted', 'spender', 'nonce', 'deadline', 'witness'])
  const permitted = exact(message?.permitted, ['token', 'amount'])
  const witness = exact(message?.witness, ['terms', 'minStockOut', 'route', 'deadline'])
  if (message === null || permitted === null || witness === null) return false
  const m = own.message
  return (
    sameAddress(permitted.token, BSC_USD) &&
    sameDecimal(permitted.amount, m.permitted.amount, maxUint256) &&
    sameAddress(message.spender, m.spender) &&
    sameDecimal(message.nonce, m.nonce, maxUint256) &&
    sameDecimal(message.deadline, m.deadline, maxUint256) &&
    sameHex(witness.terms, m.witness.terms, 32) &&
    sameDecimal(witness.minStockOut, m.witness.minStockOut, maxUint256) &&
    sameHex(witness.route, m.witness.route, 32) &&
    sameDecimal(witness.deadline, m.witness.deadline, maxUint64)
  )
}

function approveData(spender: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] })
}

// The route bytes carried inside the buyAndGift call, or null when the call is not buyAndGift.
function routeIn(data: Hex): Hex | null {
  try {
    const decoded = decodeFunctionData({ abi: bStockGiftVaultAbi, data })
    if (decoded.functionName !== 'buyAndGift') return null
    const route = decoded.args[4]
    return typeof route === 'string' ? (route.toLowerCase() as Hex) : null
  } catch {
    return null
  }
}

function buyData(expect: BnbOrderExpect, purchase: Purchase, serverOk: Hex, route: Hex): Hex {
  const buy = { payer: purchase.payer, amountIn: purchase.amountIn, minStockOut: purchase.minStockOut, deadline: purchase.deadline }
  return encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: 'buyAndGift', args: [expect.terms, expect.note, expect.keyProof, buy, route, '0x', serverOk] })
}

/**
 * Checks a quote reply before anything of it reaches the wallet, and answers the first rule it breaks (BnbOrderFault)
 * or the order as it may be signed or sent. Every purchase value is the page's own: the payer, terms, note, key proof
 * and amount it asked with, plus the reply's minStockOut, route hash and deadline once each has passed its rule. The
 * ServerOk must recover to `approver` (BNB_APPROVER unless a test names another). Allowance: calls[0] must be exactly
 * BSC-USD.approve(vault, amountIn); calls[1] must be this vault's buyAndGift and must equal, byte for byte, the call
 * the page encodes from its own values and the route bytes it carries, with an empty payment; those bytes must hash to
 * the route hash and pass checkRoute for this stock and amount against the deadline; and 0 < gas.estimate <= gas.limit
 * <= BUY_GAS_MOST. Permit2: Moi's message must equal permit2BuyTypedData(vault, purchase, nonce) field by field, and
 * permit2Allowance.needed must be amountIn. Never throws.
 */
export async function checkBnbOrder(order: BnbOrder, expect: BnbOrderExpect, approver: Address = BNB_APPROVER): Promise<CheckedBnbOrder | BnbOrderFault> {
  if (order.path !== expect.path) return 'wrong_path'
  if (order.amountIn !== expect.amountIn) return 'wrong_amount'
  let terms: Hex
  try {
    terms = termsHash(expect.terms, expect.note)
  } catch {
    return 'wrong_terms'
  }
  if (terms !== order.termsHash.toLowerCase()) return 'wrong_terms'

  const left = order.deadline - expect.nowSeconds
  if (left < BigInt(ORDER_LEAST_SECONDS)) return 'deadline_too_soon'
  if (left > BigInt(ORDER_WINDOW_SECONDS)) return 'deadline_too_far'
  if (order.minStockOut <= 0n || order.minStockOut > order.stockOut || order.minStockOut * 100n < order.stockOut * FLOOR_PERCENT) return 'loose_floor'

  const purchase: Purchase = { payer: expect.payer, terms, amountIn: expect.amountIn, minStockOut: order.minStockOut, route: order.routeHash, deadline: order.deadline }
  let signer: Address | null
  try {
    signer = await recoverStrict(serverOkDigest(moiDomain(56, expect.vault), purchase), order.serverOk)
  } catch {
    signer = null
  }
  if (signer === null || parseAddress(signer) !== parseAddress(approver)) return 'bad_server_ok'
  const fields: CheckedFields = { deadline: order.deadline, minStockOut: order.minStockOut, stockOut: order.stockOut, routeHash: order.routeHash, serverOk: order.serverOk, purchase }

  if (order.path === 'allowance') {
    const [approve, buy] = order.calls
    if (!sameAddress(approve.to, BSC_USD) || approve.value !== 0n || approve.data !== approveData(expect.vault, expect.amountIn)) return 'wrong_approve'
    const route = routeIn(buy.data)
    if (!sameAddress(buy.to, expect.vault) || buy.value !== 0n || route === null || buy.data !== buyData(expect, purchase, order.serverOk, route)) return 'wrong_buy_call'
    if (routeHash(route) !== order.routeHash.toLowerCase()) return 'route_hash'
    if (!checkRoute(route, { stock: expect.terms.token, amountIn: expect.amountIn, serverOkDeadline: order.deadline }).ok) return 'route_refused'
    const { estimate, limit } = order.gas
    if (estimate <= 0n || estimate > limit || limit > BUY_GAS_MOST) return 'gas_out_of_range'
    return { ...fields, path: 'allowance', calls: [approve, buy], gasLimit: limit, routeBytes: (route.length - 2) / 2 }
  }

  const typedData = permit2BuyTypedData(addressOf(expect.vault), purchase, order.nonce)
  if (!samePermit2(order.typedData, typedData)) return 'wrong_typed_data'
  if (order.permit2Allowance.needed !== expect.amountIn) return 'wrong_permit2_need'
  return { ...fields, path: 'permit2', nonce: order.nonce, typedData }
}
