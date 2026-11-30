import { FLOOR_PERCENT, ORDER_WINDOW_SECONDS, addressOf, decimalBig, hexBytes } from '@moi/escrow/orderCommon'
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import { parseAddress } from '@moi/escrow/registry'
import { BNB_USDT, moiDomain, permit2BuyTypedData, permit2BuyTypes, PERMIT2, recoverStrict, serverOkDigest, termsHash, type GiftTerms, type Purchase } from '@moi/escrow/typedData'
import { maxUint256, maxUint64, type Address, type Hex } from 'viem'
import type { BnbOrder, BnbPath } from './buyOrder.ts'

// The page's own check of a BNB Chain order before any wallet sees it (V3-C32): every value the wallet will sign is
// rebuilt here from what the sender set up and compared with what Moi answered, and Moi's ServerOk must be the vault
// approver's signature over exactly this purchase. A server that is not Moi's, or a reply changed on the way, cannot
// get the wallet to pay for anything else.
// Not covered: the route bytes never reach the page, so only their hash is bound (by the ServerOk and the witness);
// the server checks the bytes and the vault holds the outcome to minStockOut. The price itself is judged on the server
// against a second source.

/** The vault approver every ServerOk must recover to, from the version 3 BNB deploy record. */
export const BNB_APPROVER: Address = loadBnbEscrowRecord().approver as Address

/** The least time an order may leave before its deadline: less, and the wallet and the chain could not finish in time. */
export const ORDER_LEAST_SECONDS = 60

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
 * the approver's signature over this payer, terms, amount, minimum, route hash and deadline. 'wrong_typed_data': Moi's
 * message is not the page's own. 'wrong_permit2_need': it asks for another amount allowed to Permit2 than the gift.
 */
type BnbOrderFault =
  | 'wrong_path'
  | 'wrong_amount'
  | 'wrong_terms'
  | 'deadline_too_soon'
  | 'deadline_too_far'
  | 'loose_floor'
  | 'bad_server_ok'
  | 'wrong_typed_data'
  | 'wrong_permit2_need'

/** The Permit2 message the payer signs, as the page builds it. */
export type BnbPermit2TypedData = ReturnType<typeof permit2BuyTypedData>

type CheckedFields = Readonly<{ deadline: bigint; minStockOut: bigint; stockOut: bigint; routeHash: Hex; serverOk: Hex; purchase: Purchase }>

/** An order that passed every rule, with the page's own Permit2 message for the wallet to sign. */
export type CheckedBnbOrder = CheckedFields & Readonly<{ path: 'permit2'; nonce: bigint; typedData: BnbPermit2TypedData }>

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

/**
 * Checks a quote reply before anything of it reaches the wallet, and answers the first rule it breaks (BnbOrderFault)
 * or the order as it may be signed. Every purchase value is the page's own: the payer, terms, note, key proof and
 * amount it asked with, plus the reply's minStockOut, route hash and deadline once each has passed its rule. The
 * ServerOk must recover to `approver` (BNB_APPROVER unless a test names another). Moi's message must equal
 * permit2BuyTypedData(vault, purchase, nonce) field by field, and permit2Allowance.needed must be amountIn. Never
 * throws.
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

  const typedData = permit2BuyTypedData(addressOf(expect.vault), purchase, order.nonce)
  if (!samePermit2(order.typedData, typedData)) return 'wrong_typed_data'
  if (order.permit2Allowance.needed !== expect.amountIn) return 'wrong_permit2_need'
  return { ...fields, path: 'permit2', nonce: order.nonce, typedData }
}
