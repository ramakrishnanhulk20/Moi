import { decimalBig, hexBytes } from '@moi/escrow/orderCommon'
import type { GiftTerms } from '@moi/escrow/typedData'
import { maxUint256, maxUint64, type Address, type Hex } from 'viem'

// What the four BNB Chain purchase routes are asked and answer, for every caller that buys through them: the send
// page and the sender agent write the gift's terms with the same builder and read each reply with the same readers.
// Each reply is read strictly into one known shape; a refusal keeps the server's own code, and anything else is
// 'bad_reply'. Nothing here fetches, and nothing here judges whether an order is right for the gift: orderCheck
// does that.

// The shape of a code Moi's routes publish (gate.ts isPublicCode, which needs node:crypto and so cannot load here).
const CODE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+(?:_[a-z]+)*)?$/
const MOST_CODE_LENGTH = 64

/** A refusal: Moi's own code, unchanged, or 'bad_reply' for an answer that is not one Moi sends. */
export type BnbRefused = Readonly<{ kind: 'refused'; code: string }>

export type BnbPriceAsk = Readonly<{ vault: Address; token: Address; slots: number; amountIn: bigint }>
export type BnbPrice = Readonly<{ kind: 'price'; block: bigint; stockOut: bigint; minStockOut: bigint; sharesPerSlotAtLeast: bigint }>

/** `typedData` is left unread here: payerProofLooksRight reads it against chain time taken after this reply. */
export type BnbChallenge = Readonly<{ kind: 'challenge'; typedData: unknown }>

/** The quote route still reads a path, and Permit2 is the only one it takes. */
export type BnbPath = 'permit2'

export type BnbQuoteAsk = Readonly<{
  vault: Address
  payer: Address
  terms: GiftTerms
  note: Hex
  amountIn: bigint
  keyProof: Hex
  path: BnbPath
  payerProof: Readonly<{ nonce: Hex; signature: Hex }>
}>

type OrderFields = Readonly<{
  kind: 'order'
  block: bigint
  deadline: bigint
  amountIn: bigint
  minStockOut: bigint
  stockOut: bigint
  routeHash: Hex
  termsHash: Hex
  serverOk: Hex
}>

/** `typedData` is left unread here: orderCheck compares it with the caller's own copy. */
export type BnbPermit2Order = OrderFields &
  Readonly<{
    path: 'permit2'
    typedData: unknown
    nonce: bigint
    permit2Allowance: Readonly<{ needed: bigint; current: bigint }>
  }>

export type BnbOrder = BnbPermit2Order

export type BnbRelayAsk = Readonly<{
  vault: Address
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  buy: Readonly<{ payer: Address; amountIn: bigint; minStockOut: bigint; deadline: bigint }>
  routeHash: Hex
  permitNonce: bigint
  permitSignature: Hex
  serverOk: Hex
}>

export type BnbRelayed = Readonly<{
  kind: 'sent'
  hash: Hex
  blockNumber: bigint
  bought: Readonly<{ giftId: bigint; amountIn: bigint; received: bigint }>
  reused: boolean
}>

type Fields = Record<string, unknown>

/** The refusal for any answer that is not one Moi sends. */
export const BAD_REPLY: BnbRefused = Object.freeze({ kind: 'refused', code: 'bad_reply' })

// Exactly these keys and no others, so nothing the caller did not read can ride along to the next step.
function exact(value: unknown, keys: readonly string[]): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RangeError('Not an object.')
  const own = Object.keys(value)
  if (own.length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) throw new RangeError('Not the keys Moi sends.')
  return value as Fields
}

const uint = (value: unknown) => decimalBig(value, maxUint256)
const uint64 = (value: unknown) => decimalBig(value, maxUint64)

function positive(value: unknown): bigint {
  const read = uint(value)
  if (read === 0n) throw new RangeError('Zero where Moi sends more.')
  return read
}

/**
 * Reads the body of a reply that was not a success: exactly { kind: 'refused', code } with `code` in the form Moi's
 * routes publish, at most 64 characters. Answers that refusal, or BAD_REPLY for anything else. Never throws.
 */
export function refusalOf(body: unknown): BnbRefused {
  try {
    const { kind, code } = exact(body, ['kind', 'code'])
    if (kind !== 'refused' || typeof code !== 'string' || code.length > MOST_CODE_LENGTH || !CODE.test(code)) return BAD_REPLY
    return { kind: 'refused', code }
  } catch {
    return BAD_REPLY
  }
}

/**
 * Turns one route reply into its answer: for status 200, what `read` makes of the parsed body, or BAD_REPLY when
 * `read` throws; for any other status, refusalOf(body). `body` is the reply parsed as JSON, or null when it was
 * empty or not JSON. Never throws.
 */
export function readReply<T>(status: number, body: unknown, read: (body: unknown) => T): T | BnbRefused {
  // A 200 must be the one success shape, and anything else must be a refusal in Moi's own form.
  if (status !== 200) return refusalOf(body)
  try {
    return read(body)
  } catch {
    return BAD_REPLY
  }
}

/** A gift's terms as the quote and relay routes read them: every number as decimal text, addresses as given. */
export const termsBody = (terms: GiftTerms) => ({
  token: terms.token,
  slots: terms.slots,
  opensAt: terms.opensAt.toString(),
  expiry: terms.expiry.toString(),
  gateToken: terms.gateToken,
  gateMin: terms.gateMin.toString(),
  claimKey: terms.claimKey,
})

/**
 * Reads a buy-price success for a gift of `slots`: exactly { kind: 'price', block, stockOut, minStockOut,
 * sharesPerSlotAtLeast }, numbers as decimal text, with 0 < minStockOut <= stockOut and sharesPerSlotAtLeast equal
 * to minStockOut / slots rounded down. Throws RangeError for anything else.
 */
export function readPrice(body: unknown, slots: number): BnbPrice {
  const b = exact(body, ['kind', 'block', 'stockOut', 'minStockOut', 'sharesPerSlotAtLeast'])
  if (b.kind !== 'price') throw new RangeError('Not a price.')
  const price: BnbPrice = { kind: 'price', block: uint64(b.block), stockOut: positive(b.stockOut), minStockOut: positive(b.minStockOut), sharesPerSlotAtLeast: uint(b.sharesPerSlotAtLeast) }
  // Read like an input: the least each person gets must be the floor shared out, and the floor at most the quote.
  if (price.minStockOut > price.stockOut || price.sharesPerSlotAtLeast !== price.minStockOut / BigInt(slots)) throw new RangeError('The price does not add up.')
  return price
}

/** Reads a buy-challenge success: exactly { kind: 'challenge', typedData }. Throws RangeError for anything else. */
export function readChallenge(body: unknown): BnbChallenge {
  const b = exact(body, ['kind', 'typedData'])
  if (b.kind !== 'challenge') throw new RangeError('Not a challenge.')
  return { kind: 'challenge', typedData: b.typedData }
}

/**
 * Reads a buy-quote success on `path`: exactly the order's keys, every number back as a bigint, the route and
 * terms hashes 32 bytes and the ServerOk 65. Throws RangeError for an order on another path, with a key missing or
 * extra, or a field of the wrong kind.
 */
export function readOrder(body: unknown, path: BnbPath): BnbOrder {
  const common = ['kind', 'path', 'block', 'deadline', 'amountIn', 'minStockOut', 'stockOut', 'routeHash', 'termsHash', 'serverOk']
  const b = exact(body, [...common, 'typedData', 'nonce', 'permit2Allowance'])
  if (b.kind !== 'order' || b.path !== path) throw new RangeError('Not an order on this path.')
  const fields: OrderFields = {
    kind: 'order',
    block: uint64(b.block),
    deadline: uint64(b.deadline),
    amountIn: positive(b.amountIn),
    minStockOut: positive(b.minStockOut),
    stockOut: positive(b.stockOut),
    routeHash: hexBytes(b.routeHash, 32),
    termsHash: hexBytes(b.termsHash, 32),
    serverOk: hexBytes(b.serverOk, 65),
  }
  const p = exact(b.permit2Allowance, ['needed', 'current'])
  return { ...fields, path, typedData: b.typedData, nonce: uint(b.nonce), permit2Allowance: { needed: uint(p.needed), current: uint(p.current) } }
}

/**
 * Reads a buy-relay success: exactly { kind: 'sent', hash, blockNumber, bought: { giftId, amountIn, received },
 * reused }. A lead to read back from the chain, never proof of a gift. Throws RangeError for anything else.
 */
export function readRelayed(body: unknown): BnbRelayed {
  const b = exact(body, ['kind', 'hash', 'blockNumber', 'bought', 'reused'])
  const bought = exact(b.bought, ['giftId', 'amountIn', 'received'])
  if (b.kind !== 'sent' || typeof b.reused !== 'boolean') throw new RangeError('Not a sent purchase.')
  return {
    kind: 'sent',
    hash: hexBytes(b.hash, 32),
    blockNumber: uint64(b.blockNumber),
    bought: { giftId: positive(bought.giftId), amountIn: positive(bought.amountIn), received: positive(bought.received) },
    reused: b.reused,
  }
}
