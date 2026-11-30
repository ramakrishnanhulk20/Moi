import { BNB_DECLARATION_V1_HASH } from '@moi/bnb/escrow/region'
import type { GiftTerms } from '@moi/escrow/typedData'
import { maxUint256, maxUint64, type Address, type Hex } from 'viem'
import { addressOf, decimalBig, hexBytes, postJson } from './buyCommon.ts'

// The four BNB Chain purchase routes as the send page asks them: the price while the sender types, then the payer
// proof, the quote and, on the Permit2 path, the relay. Each reply is read strictly into one known shape; a refusal
// keeps the server's own code, and anything else is 'bad_reply'. Nothing here judges whether an order is right for
// the gift: bnbBuyCheck does that.

const CHAIN_ID = 56
const PRICE_PATH = '/api/bnb/buy-price'
const CHALLENGE_PATH = '/api/bnb/buy-challenge'
const QUOTE_PATH = '/api/bnb/buy-quote'
const RELAY_PATH = '/api/bnb/buy-relay'

// The shape of a code Moi's routes publish (gate.ts isPublicCode, which needs node:crypto and so cannot load here).
const CODE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+(?:_[a-z]+)*)?$/
const MOST_CODE_LENGTH = 64

/** A refusal: Moi's own code, unchanged, or 'bad_reply' for an answer that is not one Moi sends. */
export type BnbRefused = Readonly<{ kind: 'refused'; code: string }>
/** No answer at all: the network failed or the request was called off. */
export type BnbUnreachable = Readonly<{ kind: 'unreachable' }>
export type BnbAnswer<T> = T | BnbRefused | BnbUnreachable

export type BnbPriceAsk = Readonly<{ vault: Address; token: Address; slots: number; amountIn: bigint }>
export type BnbPrice = Readonly<{ kind: 'price'; block: bigint; stockOut: bigint; minStockOut: bigint; sharesPerSlotAtLeast: bigint }>

/** `typedData` is left unread here: payerProofLooksRight reads it against chain time taken after this reply. */
export type BnbChallenge = Readonly<{ kind: 'challenge'; typedData: unknown }>

export type BnbPath = 'allowance' | 'permit2'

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

/** One call of the allowance batch, as the payer's wallet sends it. */
export type BnbCall = Readonly<{ to: Address; data: Hex; value: 0n }>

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

export type BnbAllowanceOrder = OrderFields &
  Readonly<{
    path: 'allowance'
    calls: readonly [BnbCall, BnbCall]
    gas: Readonly<{ estimate: bigint; limit: bigint; used: bigint; approveUsed: bigint }>
  }>

/** `typedData` is left unread here: bnbBuyCheck compares it with the page's own copy. */
export type BnbPermit2Order = OrderFields &
  Readonly<{
    path: 'permit2'
    typedData: unknown
    nonce: bigint
    permit2Allowance: Readonly<{ needed: bigint; current: bigint }>
  }>

export type BnbOrder = BnbAllowanceOrder | BnbPermit2Order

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
type Options = Readonly<{ signal?: AbortSignal }>

const UNREACHABLE: BnbUnreachable = Object.freeze({ kind: 'unreachable' })
const BAD_REPLY: BnbRefused = Object.freeze({ kind: 'refused', code: 'bad_reply' })

// Exactly these keys and no others, so nothing the page did not read can ride along to the next step.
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

function refusalOf(body: unknown): BnbRefused {
  try {
    const { kind, code } = exact(body, ['kind', 'code'])
    if (kind !== 'refused' || typeof code !== 'string' || code.length > MOST_CODE_LENGTH || !CODE.test(code)) return BAD_REPLY
    return { kind: 'refused', code }
  } catch {
    return BAD_REPLY
  }
}

// A 200 must be the one success shape, and anything else must be a refusal in Moi's own form.
async function ask<T>(path: string, body: unknown, read: (body: unknown) => T, options?: Options): Promise<BnbAnswer<T>> {
  let reply: Awaited<ReturnType<typeof postJson>>
  try {
    reply = await postJson(path, body, options)
  } catch (error) {
    return error instanceof RangeError ? BAD_REPLY : UNREACHABLE
  }
  if (reply.status !== 200) return refusalOf(reply.body)
  try {
    return read(reply.body)
  } catch {
    return BAD_REPLY
  }
}

const termsBody = (terms: GiftTerms) => ({
  token: terms.token,
  slots: terms.slots,
  opensAt: terms.opensAt.toString(),
  expiry: terms.expiry.toString(),
  gateToken: terms.gateToken,
  gateMin: terms.gateMin.toString(),
  claimKey: terms.claimKey,
})

function readPrice(body: unknown, slots: number): BnbPrice {
  const b = exact(body, ['kind', 'block', 'stockOut', 'minStockOut', 'sharesPerSlotAtLeast'])
  if (b.kind !== 'price') throw new RangeError('Not a price.')
  const price: BnbPrice = { kind: 'price', block: uint64(b.block), stockOut: positive(b.stockOut), minStockOut: positive(b.minStockOut), sharesPerSlotAtLeast: uint(b.sharesPerSlotAtLeast) }
  // Read like an input: the least each person gets must be the floor shared out, and the floor at most the quote.
  if (price.minStockOut > price.stockOut || price.sharesPerSlotAtLeast !== price.minStockOut / BigInt(slots)) throw new RangeError('The price does not add up.')
  return price
}

/**
 * POST /api/bnb/buy-price { chainId: 56, vault, token, slots, amountIn }: what quoteVaultBuy would buy now, with no
 * wallet, session or signature. Answers { kind: 'price', block, stockOut, minStockOut, sharesPerSlotAtLeast } only when
 * 0 < minStockOut <= stockOut and sharesPerSlotAtLeast is minStockOut / slots rounded down; else 'bad_reply'.
 * `amountIn` is BSC-USD in its 18-decimal units.
 */
export function bnbPrice(priceAsk: BnbPriceAsk, options?: Options): Promise<BnbAnswer<BnbPrice>> {
  const body = { chainId: CHAIN_ID, vault: priceAsk.vault, token: priceAsk.token, slots: priceAsk.slots, amountIn: priceAsk.amountIn.toString() }
  return ask(PRICE_PATH, body, (reply) => readPrice(reply, priceAsk.slots), options)
}

/** POST /api/bnb/buy-challenge { chainId: 56, vault, payer }. Answers { kind: 'challenge', typedData } and nothing else. */
export function bnbChallenge(challengeAsk: Readonly<{ vault: Address; payer: Address }>, options?: Options): Promise<BnbAnswer<BnbChallenge>> {
  return ask(
    CHALLENGE_PATH,
    { chainId: CHAIN_ID, vault: challengeAsk.vault, payer: challengeAsk.payer },
    (reply) => {
      const b = exact(reply, ['kind', 'typedData'])
      if (b.kind !== 'challenge') throw new RangeError('Not a challenge.')
      return { kind: 'challenge', typedData: b.typedData }
    },
    options,
  )
}

function readCall(value: unknown): BnbCall {
  const c = exact(value, ['to', 'data', 'value'])
  if (c.value !== '0') throw new RangeError('A call carries no coin.')
  return { to: addressOf(c.to), data: hexBytes(c.data), value: 0n }
}

function readOrder(body: unknown, path: BnbPath): BnbOrder {
  const common = ['kind', 'path', 'block', 'deadline', 'amountIn', 'minStockOut', 'stockOut', 'routeHash', 'termsHash', 'serverOk']
  const own = path === 'allowance' ? ['calls', 'gas'] : ['typedData', 'nonce', 'permit2Allowance']
  const b = exact(body, [...common, ...own])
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
  if (path === 'allowance') {
    if (!Array.isArray(b.calls) || b.calls.length !== 2) throw new RangeError('The batch is two calls.')
    const g = exact(b.gas, ['estimate', 'limit', 'used', 'approveUsed'])
    return {
      ...fields,
      path,
      calls: [readCall(b.calls[0]), readCall(b.calls[1])],
      gas: { estimate: uint(g.estimate), limit: uint(g.limit), used: uint(g.used), approveUsed: uint(g.approveUsed) },
    }
  }
  const p = exact(b.permit2Allowance, ['needed', 'current'])
  return { ...fields, path, typedData: b.typedData, nonce: uint(b.nonce), permit2Allowance: { needed: uint(p.needed), current: uint(p.current) } }
}

/**
 * POST /api/bnb/buy-quote with exactly the keys bnbBuy.ts parseQuoteBody reads: chain 56, the vault, the payer, the
 * terms with every number as decimal text, the note, amountIn, BNB Chain's declaration hash, the key proof, the path
 * and the payer proof. Answers the order on the asked path, every number back as a bigint, or 'bad_reply' for an
 * order on another path, with a key missing or extra, or a field of the wrong kind.
 */
export function bnbQuote(quoteAsk: BnbQuoteAsk, options?: Options): Promise<BnbAnswer<BnbOrder>> {
  const body = {
    chainId: CHAIN_ID,
    vault: quoteAsk.vault,
    payer: quoteAsk.payer,
    terms: termsBody(quoteAsk.terms),
    note: quoteAsk.note,
    amountIn: quoteAsk.amountIn.toString(),
    declarationHash: BNB_DECLARATION_V1_HASH.toLowerCase(),
    keyProof: quoteAsk.keyProof,
    path: quoteAsk.path,
    payerProof: { nonce: quoteAsk.payerProof.nonce, signature: quoteAsk.payerProof.signature },
  }
  return ask(QUOTE_PATH, body, (reply) => readOrder(reply, quoteAsk.path), options)
}

function readRelayed(body: unknown): BnbRelayed {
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

/**
 * POST /api/bnb/buy-relay with exactly the keys bnbBuy.ts parseRelayBody reads. The route goes by its hash only: the
 * bytes stay on Moi's server. Answers { kind: 'sent', hash, blockNumber, bought, reused } as a lead to read back from
 * the chain, never as proof of a gift.
 */
export function bnbRelay(relayAsk: BnbRelayAsk, options?: Options): Promise<BnbAnswer<BnbRelayed>> {
  const { buy } = relayAsk
  const body = {
    chainId: CHAIN_ID,
    vault: relayAsk.vault,
    terms: termsBody(relayAsk.terms),
    note: relayAsk.note,
    keyProof: relayAsk.keyProof,
    buy: { payer: buy.payer, amountIn: buy.amountIn.toString(), minStockOut: buy.minStockOut.toString(), deadline: buy.deadline.toString() },
    routeHash: relayAsk.routeHash,
    permitNonce: relayAsk.permitNonce.toString(),
    permitSignature: relayAsk.permitSignature,
    serverOk: relayAsk.serverOk,
  }
  return ask(RELAY_PATH, body, readRelayed, options)
}
