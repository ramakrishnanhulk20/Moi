import { DECLARATION_V1_HASH } from '@moi/base/declaration'
import type { GiftTerms } from '@moi/escrow/typedData'
import { maxUint256, maxUint64, type Address, type Hex } from 'viem'
import { addressOf, decimalBig, hexBytes, postJson, type PostReply } from './buyCommon.ts'

// What the Base send page asks Moi's server about a purchase into the version 3 vault, and how it reads each answer.
// Every body carries exactly the keys its route takes, amounts as decimal text. Every answer is read strictly: a
// typed value, the server's own refusal code unchanged, or 'bad_reply' for anything else, so nothing the page did
// not read can reach a wallet or the screen. What the answers mean is judged elsewhere (buyCheck.ts).

const CHAIN_ID = 8453

export const PRICE_PATH = '/api/base/buy-price'
export const CHALLENGE_PATH = '/api/base/buy-challenge'
export const QUOTE_PATH = '/api/base/buy-quote'
export const RELAY_PATH = '/api/base/buy-relay'

/** The page's own code for an answer that is not the shape its route promises. */
export const BAD_REPLY = 'bad_reply'
/** The page's own code for a request that got no answer at all: a lost connection or a blocked request. */
export const NO_REPLY = 'no_reply'

export type Refused = Readonly<{ kind: 'refused'; code: string }>

/** How a purchase reaches the vault: one batch from the payer's wallet, or a USDC signature Moi's relayer sends. */
export type BuyPath = 'allowance' | 'signed'

/** What the price route answers while the sender types. Every figure is in the token's or USDC's smallest unit. */
export type BasePrice = Readonly<{
  kind: 'price'
  blockNumber: bigint
  stockOut: bigint
  minStockOut: bigint
  priceImpactBps: bigint
  sharesPerSlotAtLeast: bigint
}>

export type PriceAsk = Readonly<{ vault: Address; token: Address; slots: number; amountIn: bigint }>

/** The payer-proof challenge, unread past its outer shape: payerProofLooksRight judges the typed data itself. */
export type Challenge = Readonly<{ kind: 'challenge'; typedData: Readonly<Record<string, unknown>> }>

export type ChallengeAsk = Readonly<{ vault: Address; payer: Address }>

export type QuoteAsk = Readonly<{
  vault: Address
  payer: Address
  terms: GiftTerms
  note: Hex
  amountIn: bigint
  keyProof: Hex
  path: BuyPath
  payerProof: Readonly<{ nonce: Hex; signature: Hex }>
}>

/** One call of an allowance batch, as the server wrote it. */
export type OrderCall = Readonly<{ to: Address; data: Hex; value: bigint }>

export type OrderGas = Readonly<{ estimate: bigint; limit: bigint; used: bigint; approveUsed?: bigint }>

/** The USDC authorization the server says the payer signs, read field by field and not yet trusted. */
export type ReceiveTypedDataRead = Readonly<{
  domain: Readonly<{ name: string; version: string; chainId: number; verifyingContract: Address }>
  types: Readonly<{ ReceiveWithAuthorization: readonly Readonly<{ name: string; type: string }>[] }>
  primaryType: string
  message: Readonly<{ from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex }>
}>

type OrderCommon = Readonly<{
  kind: 'order'
  blockNumber: bigint
  deadline: bigint
  amountIn: bigint
  minStockOut: bigint
  stockOut: bigint
  priceImpactBps: bigint
  route: Hex
  termsHash: Hex
  serverOk: Hex
}>

/** A priced, approved purchase as buy-quote answers it, for the path asked. */
export type BaseOrder = OrderCommon &
  (
    | Readonly<{ path: 'allowance'; calls: readonly [OrderCall, OrderCall]; gas: OrderGas }>
    | Readonly<{ path: 'signed'; typedData: ReceiveTypedDataRead; nonce: Hex }>
  )

export type RelayAsk = Readonly<{
  vault: Address
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  buy: Readonly<{ payer: Address; amountIn: bigint; minStockOut: bigint; deadline: bigint }>
  payment: Hex
  serverOk: Hex
}>

export type RelayStatus = 'pending' | 'sent' | 'reverted' | 'no_event' | 'timeout'

export type Relayed =
  | Readonly<{ kind: 'relayed'; hash: Hex; blockNumber: bigint; giftId: bigint; amountIn: bigint }>
  | Readonly<{ kind: 'relayed_before'; status: RelayStatus; hash?: Hex }>

// isPublicCode's shape in @moi/escrow/gate, which cannot load in the browser: lowercase words joined by "_", with at
// most one ":" between a step and its code. A code of any other shape is not one Moi sends.
const CODE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+(?:_[a-z]+)*)?$/
const MOST_CODE_LENGTH = 64
const MOST_BPS = 10_000n
const MOST_TEXT = 64
const MOST_TYPE_FIELDS = 16
const RELAY_STATUSES: ReadonlySet<string> = new Set(['pending', 'sent', 'reverted', 'no_event', 'timeout'])

const BAD: Refused = Object.freeze({ kind: 'refused', code: BAD_REPLY })
const SILENT: Refused = Object.freeze({ kind: 'refused', code: NO_REPLY })

type Fields = Readonly<Record<string, unknown>>

function exactly(value: unknown, required: readonly string[], optional: readonly string[] = []): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RangeError('Not an object.')
  const allowed = new Set([...required, ...optional])
  const keys = Object.keys(value)
  if (keys.some((key) => !allowed.has(key)) || required.some((key) => !Object.hasOwn(value, key))) throw new RangeError('Not the keys Moi sends.')
  return value as Fields
}

function shortText(value: unknown): string {
  if (typeof value !== 'string' || value.length > MOST_TEXT) throw new RangeError('Not short text.')
  return value
}

function refusalOf(reply: PostReply): Refused | undefined {
  if (reply.status < 400 || reply.status > 599) return undefined
  try {
    const body = exactly(reply.body, ['kind', 'code'])
    const { code } = body
    if (body.kind !== 'refused' || typeof code !== 'string' || code.length > MOST_CODE_LENGTH || !CODE.test(code)) return undefined
    return { kind: 'refused', code }
  } catch {
    return undefined
  }
}

// An answer is a success only with status 200 and a refusal only with an error status, so a body that claims one
// under the other's status is out of shape.
function readWith<T>(reply: PostReply, success: (body: unknown) => T): T | Refused {
  if (reply.status === 200) {
    try {
      return success(reply.body)
    } catch {
      return BAD
    }
  }
  return refusalOf(reply) ?? BAD
}

async function post<T>(path: string, body: unknown, read: (reply: PostReply) => T | Refused): Promise<T | Refused> {
  let reply: PostReply
  try {
    reply = await postJson(path, body)
  } catch (error) {
    // postJson throws RangeError only for a reply larger than any Moi sends; anything else means no reply came.
    return error instanceof RangeError ? BAD : SILENT
  }
  return read(reply)
}

const wholeSlots = (slots: number): number => {
  if (!Number.isSafeInteger(slots) || slots < 1) throw new RangeError('A gift is for at least one person.')
  return slots
}

/** The terms as every purchase route takes them: addresses as given, numbers of 64 bits and more as decimal text. */
export function termsBody(terms: GiftTerms): Readonly<Record<string, unknown>> {
  return {
    token: terms.token,
    slots: wholeSlots(terms.slots),
    opensAt: terms.opensAt.toString(),
    expiry: terms.expiry.toString(),
    gateToken: terms.gateToken,
    gateMin: terms.gateMin.toString(),
    claimKey: terms.claimKey,
  }
}

/** The body of POST /api/base/buy-price: exactly chainId, vault, token, slots and amountIn. */
export function priceBody(ask: PriceAsk): Readonly<Record<string, unknown>> {
  return { chainId: CHAIN_ID, vault: ask.vault, token: ask.token, slots: wholeSlots(ask.slots), amountIn: ask.amountIn.toString() }
}

/**
 * Reads the price route's answer: status 200 with exactly { kind 'price', blockNumber, stockOut, minStockOut,
 * priceImpactBps, sharesPerSlotAtLeast }, each decimal text; or the server's refusal; or 'bad_reply'.
 */
export function readPriceReply(reply: PostReply): BasePrice | Refused {
  return readWith(reply, (body) => {
    const b = exactly(body, ['kind', 'blockNumber', 'stockOut', 'minStockOut', 'priceImpactBps', 'sharesPerSlotAtLeast'])
    if (b.kind !== 'price') throw new RangeError('Not a price.')
    return {
      kind: 'price',
      blockNumber: decimalBig(b.blockNumber, maxUint64),
      stockOut: decimalBig(b.stockOut, maxUint256),
      minStockOut: decimalBig(b.minStockOut, maxUint256),
      priceImpactBps: decimalBig(b.priceImpactBps, MOST_BPS),
      sharesPerSlotAtLeast: decimalBig(b.sharesPerSlotAtLeast, maxUint256),
    }
  })
}

/**
 * What Moi would quote for this ask at Base's latest block, before any wallet opens. Signs nothing and sends no
 * payer. Answers 'no_reply' when no answer came. Rejects with RangeError for slots that are not a whole number from 1.
 */
export async function basePrice(ask: PriceAsk): Promise<BasePrice | Refused> {
  return post(PRICE_PATH, priceBody(ask), readPriceReply)
}

/** The body of POST /api/base/buy-challenge: exactly chainId, vault and payer. */
export function challengeBody(ask: ChallengeAsk): Readonly<Record<string, unknown>> {
  return { chainId: CHAIN_ID, vault: ask.vault, payer: ask.payer }
}

/** Reads the challenge route's answer: status 200 with exactly { kind 'challenge', typedData } where typedData is an object. */
export function readChallengeReply(reply: PostReply): Challenge | Refused {
  return readWith(reply, (body) => {
    const b = exactly(body, ['kind', 'typedData'])
    if (b.kind !== 'challenge') throw new RangeError('Not a challenge.')
    return { kind: 'challenge', typedData: exactly(b.typedData, ['domain', 'types', 'primaryType', 'message']) }
  })
}

/** Asks for the one-time payer-proof message. The server sets the buy session cookie on this answer. */
export async function baseChallenge(ask: ChallengeAsk): Promise<Challenge | Refused> {
  return post(CHALLENGE_PATH, challengeBody(ask), readChallengeReply)
}

/**
 * The body of POST /api/base/buy-quote, exactly: chainId, vault, payer, terms, note, amountIn, declarationHash (the
 * version 1 declaration, lowercase), keyProof, path and payerProof { nonce, signature }.
 */
export function quoteBody(ask: QuoteAsk): Readonly<Record<string, unknown>> {
  return {
    chainId: CHAIN_ID,
    vault: ask.vault,
    payer: ask.payer,
    terms: termsBody(ask.terms),
    note: ask.note,
    amountIn: ask.amountIn.toString(),
    declarationHash: DECLARATION_V1_HASH.toLowerCase(),
    keyProof: ask.keyProof,
    path: ask.path,
    payerProof: { nonce: ask.payerProof.nonce, signature: ask.payerProof.signature },
  }
}

function readCall(value: unknown): OrderCall {
  const c = exactly(value, ['to', 'data', 'value'])
  return { to: addressOf(c.to), data: hexBytes(c.data), value: decimalBig(c.value, maxUint256) }
}

function readGas(value: unknown): OrderGas {
  const g = exactly(value, ['estimate', 'limit', 'used'], ['approveUsed'])
  return {
    estimate: decimalBig(g.estimate, maxUint64),
    limit: decimalBig(g.limit, maxUint64),
    used: decimalBig(g.used, maxUint64),
    ...(g.approveUsed === undefined ? {} : { approveUsed: decimalBig(g.approveUsed, maxUint64) }),
  }
}

function readTypedData(value: unknown): ReceiveTypedDataRead {
  const t = exactly(value, ['domain', 'types', 'primaryType', 'message'])
  const d = exactly(t.domain, ['name', 'version', 'chainId', 'verifyingContract'])
  if (typeof d.chainId !== 'number' || !Number.isSafeInteger(d.chainId)) throw new RangeError('Not a chain id.')
  const types = exactly(t.types, ['ReceiveWithAuthorization'])
  const fields = types.ReceiveWithAuthorization
  if (!Array.isArray(fields) || fields.length > MOST_TYPE_FIELDS) throw new RangeError('Not a type list.')
  const m = exactly(t.message, ['from', 'to', 'value', 'validAfter', 'validBefore', 'nonce'])
  return {
    domain: { name: shortText(d.name), version: shortText(d.version), chainId: d.chainId, verifyingContract: addressOf(d.verifyingContract) },
    types: {
      ReceiveWithAuthorization: fields.map((field: unknown) => {
        const f = exactly(field, ['name', 'type'])
        return { name: shortText(f.name), type: shortText(f.type) }
      }),
    },
    primaryType: shortText(t.primaryType),
    message: {
      from: addressOf(m.from),
      to: addressOf(m.to),
      value: decimalBig(m.value, maxUint256),
      validAfter: decimalBig(m.validAfter, maxUint256),
      validBefore: decimalBig(m.validBefore, maxUint256),
      nonce: hexBytes(m.nonce, 32),
    },
  }
}

const ORDER_KEYS = ['kind', 'path', 'blockNumber', 'deadline', 'amountIn', 'minStockOut', 'stockOut', 'priceImpactBps', 'route', 'termsHash', 'serverOk'] as const

/**
 * Reads buy-quote's answer: status 200 with exactly the order's keys for its path (calls and gas for 'allowance',
 * typedData and nonce for 'signed'), every amount decimal text, route and termsHash 32 bytes, serverOk 65 bytes; or
 * the server's refusal; or 'bad_reply'. Two calls exactly on the allowance path.
 */
export function readOrderReply(reply: PostReply): BaseOrder | Refused {
  return readWith(reply, (body): BaseOrder => {
    const path = typeof body === 'object' && body !== null ? (body as { path?: unknown }).path : undefined
    if (path !== 'allowance' && path !== 'signed') throw new RangeError('Not a path.')
    const b = exactly(body, [...ORDER_KEYS, ...(path === 'allowance' ? ['calls', 'gas'] : ['typedData', 'nonce'])])
    if (b.kind !== 'order') throw new RangeError('Not an order.')
    const common: OrderCommon = {
      kind: 'order',
      blockNumber: decimalBig(b.blockNumber, maxUint64),
      deadline: decimalBig(b.deadline, maxUint64),
      amountIn: decimalBig(b.amountIn, maxUint256),
      minStockOut: decimalBig(b.minStockOut, maxUint256),
      stockOut: decimalBig(b.stockOut, maxUint256),
      priceImpactBps: decimalBig(b.priceImpactBps, MOST_BPS),
      route: hexBytes(b.route, 32),
      termsHash: hexBytes(b.termsHash, 32),
      serverOk: hexBytes(b.serverOk, 65),
    }
    if (path === 'signed') return { ...common, path, typedData: readTypedData(b.typedData), nonce: hexBytes(b.nonce, 32) }
    const calls = b.calls
    if (!Array.isArray(calls) || calls.length !== 2) throw new RangeError('Not two calls.')
    return { ...common, path, calls: [readCall(calls[0]), readCall(calls[1])], gas: readGas(b.gas) }
  })
}

/** Asks Moi to price and approve the purchase for one path. Needs the session cookie the challenge set. */
export async function baseQuote(ask: QuoteAsk): Promise<BaseOrder | Refused> {
  return post(QUOTE_PATH, quoteBody(ask), readOrderReply)
}

/** The body of POST /api/base/buy-relay, exactly: chainId, vault, terms, note, keyProof, buy, payment and serverOk. */
export function relayBody(ask: RelayAsk): Readonly<Record<string, unknown>> {
  return {
    chainId: CHAIN_ID,
    vault: ask.vault,
    terms: termsBody(ask.terms),
    note: ask.note,
    keyProof: ask.keyProof,
    buy: {
      payer: ask.buy.payer,
      amountIn: ask.buy.amountIn.toString(),
      minStockOut: ask.buy.minStockOut.toString(),
      deadline: ask.buy.deadline.toString(),
    },
    payment: ask.payment,
    serverOk: ask.serverOk,
  }
}

/**
 * Reads buy-relay's answer: status 200 with exactly { kind 'relayed', hash, blockNumber, giftId, amountIn } or
 * { kind 'relayed_before', status, hash? } with a status the relayer records; or the server's refusal; or 'bad_reply'.
 * Either is only a lead: the gift counts once Moi's own reader has read it back.
 */
export function readRelayReply(reply: PostReply): Relayed | Refused {
  return readWith(reply, (body): Relayed => {
    const kind = typeof body === 'object' && body !== null ? (body as { kind?: unknown }).kind : undefined
    if (kind === 'relayed') {
      const b = exactly(body, ['kind', 'hash', 'blockNumber', 'giftId', 'amountIn'])
      return {
        kind,
        hash: hexBytes(b.hash, 32),
        blockNumber: decimalBig(b.blockNumber, maxUint64),
        giftId: decimalBig(b.giftId, maxUint256),
        amountIn: decimalBig(b.amountIn, maxUint256),
      }
    }
    if (kind !== 'relayed_before') throw new RangeError('Not a relay answer.')
    const b = exactly(body, ['kind', 'status'], ['hash'])
    if (typeof b.status !== 'string' || !RELAY_STATUSES.has(b.status)) throw new RangeError('Not a relay status.')
    const status = b.status as RelayStatus
    return b.hash === undefined ? { kind, status } : { kind, status, hash: hexBytes(b.hash, 32) }
  })
}

/** Hands a signed purchase to Moi's relayer. One relay per claim key. */
export async function baseRelay(ask: RelayAsk): Promise<Relayed | Refused> {
  return post(RELAY_PATH, relayBody(ask), readRelayReply)
}
