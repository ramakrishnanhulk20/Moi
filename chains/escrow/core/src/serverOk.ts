import { isAddressEqual, keccak256, maxUint256, maxUint64, zeroAddress, type Address, type Hash, type Hex } from 'viem'
import { z } from 'zod'
import type { ChainAdapter, ChainBlock, ChainReads, SharedServices } from './adapter.ts'
import { adapterFor, isPublicCode, loggableDetail, regionDecision } from './gate.ts'
import { MAX_BUY_WINDOW_SECONDS } from './orderCommon.ts'
import { takePayerProof, type PayerProofDeps } from './payerProof.ts'
import { parseAddress } from './registry.ts'
import {
  moiDomain,
  normaliseSignature,
  recoverStrict,
  serverOkDigest,
  serverOkTypedData,
  termsHash,
  type GiftTerms,
  type Purchase,
} from './typedData.ts'

// The approver's purchase permit. A vault runs buyAndGift only with a ServerOk from its approver key, so this is
// where Moi decides what may be bought: only by a session that controls the payer, only from a permitted place,
// only inside the value bounds, only at a price an independent source agrees with, on a venue that has not changed
// since its review, with a minimum and a deadline inside their bounds. It signs nothing else: the claim approval is
// approver.ts, on its own code path, so a bug in one cannot sign the other's type. A stopped approver still signs
// here, because the vault still takes its ServerOk (V3-C17) and Ram chose that new gifts keep working during a
// stop; the stolen-key runbook pairs the stop with pause for exactly that reason.

/** How long a ServerOk stays good, counted from the decision block's time: today's Base quote deadline. */
export const BUY_LIFETIME_SECONDS = 300n
// Defined in orderCommon.ts, which the send page also loads, so the page's order check and this server share one
// window without the page pulling in this file's server-only imports.
export { MAX_BUY_WINDOW_SECONDS }

// V3-C47 on what the payer pays, Base's bounds today (quote.ts MAX_USDC_IN, send.ts DROP_LEAST_EACH_USDC): at most
// $100 for a personal gift and $1,000 for a drop, and at least $1 a person in a drop. A purchase is valued at the
// stablecoin it spent (ruling Q5), which is never more than amountIn, so every purchase OKed here fits the gate's
// $105 and $1,050 caps with 5 percent to spare. Dollars carry 8 decimals.
export const PERSONAL_BUY_CAP_USD8 = 10_000_000_000n
export const DROP_BUY_CAP_USD8 = 100_000_000_000n
export const DROP_LEAST_EACH_USD8 = 100_000_000n

/** V3-C22: the trade's quote may sit at most this far from the second price, either way. Base's pool rule today. */
export const SECOND_PRICE_GAP_LIMIT_BPS = 500n
/**
 * minStockOut may sit at most this far below the checked quote (Base's ruling C3, a 99 percent floor). Aero's pool
 * fee moves on its own from block to block (218 to 399 parts per million within minutes, threat model V3-C22), so a
 * trade can land under a different fee than its quote saw; this floor holds about 55 times that swing.
 */
export const MIN_OUT_GAP_BPS = 100n
/**
 * The freshness rule for the second price, judged at the purchase deadline (V3-C84). Stock feeds publish nothing
 * while US markets are shut: from Friday's close to Monday's open is about 65.5 hours and a holiday adds a day.
 * A price up to 24 hours old stands on 'within_24h'; one up to 96 hours old, a weekend or a holiday weekend, stands
 * on 'closed_market'; the quote must agree with it within SECOND_PRICE_GAP_LIMIT_BPS on either basis, as Base's
 * C24 rule asks of the pool. Anything older is stale, and a price dated after the block is refused.
 */
export const SECOND_PRICE_FRESH_SECONDS = 86_400n
export const SECOND_PRICE_CLOSED_MARKET_SECONDS = 345_600n

const USD8 = 100_000_000n
const BPS = 10_000n
const MAX_SLOTS = 500
const MAX_TOKEN_DECIMALS = 36

// Each version 3 vault's pay-in coin is a constant of its code: USDC with 6 decimals on Base, BSC-USD with 18 on BNB
// Chain. Pinned here and never taken from an adapter, because a wrong figure would move every value bound by powers
// of ten. A chain missing here gets no ServerOk.
const PAY_IN_DECIMALS: ReadonlyMap<number, number> = new Map([
  [8453, 6],
  [56, 18],
])

function pinned(address: string): Address {
  const parsed = parseAddress(address)
  if (parsed === null) throw new Error(`${address} is not an address.`)
  return parsed
}

/**
 * Tokens that never get a ServerOk, whatever price source is wired in: SPYB and QQQB on BNB Chain, which have no
 * independent price feed (Ram's ruling of 28 November 2026, "The 7 with a second check"). They stay listed on the
 * vault, so gifts of stock already held still work. Every other token is held to the second-price rule instead, so
 * a token with no independent feed is refused there; this pin keeps these two refused even if a price source is
 * wired in for them by mistake. Lifting one needs an independent feed pinned first and a new ruling.
 */
export const NO_INDEPENDENT_PRICE: ReadonlyMap<number, ReadonlySet<Address>> = new Map([
  [56, new Set([pinned('0x7138b48df7D98D7e3cc221BfE7192D0a178182D8'), pinned('0x205812CdBed920aFf76C6580abD681a46D11efc7')])],
])

/**
 * Who published a price or built a trade. Only these ids parse, so an alias cannot make one provider look like two.
 * Not covered: an adapter that mislabels where its number came from; adapters are Moi's own code.
 */
export type PriceProvider = 'aero' | 'binance' | 'chainlink'
const PROVIDERS: ReadonlySet<string> = new Set<PriceProvider>(['aero', 'binance', 'chainlink'])

export type TradeQuestion = Readonly<{ token: Address; amountIn: bigint; route: Hex; payer: Address }>

/**
 * The trade's own quote at one block, from the venue or API that builds the trade (S7 on Base, S8 on BNB Chain).
 * `stockOut` is the raw stock units `amountIn` buys on `route`, after the venue's fees at that block.
 */
export type TradeQuote = Readonly<{ provider: PriceProvider; token: Address; amountIn: bigint; route: Hex; stockOut: bigint }>

/**
 * An independent price for the gift's token (V3-C22, V3-C84): `usd8PerToken` is the dollars, with 8 decimals, of
 * one whole token as the chain counts it (10 ** tokenDecimals raw units, any share multiplier already applied), and
 * `updatedAt` the second the source last updated, on the chain's clock. The source applies its own feed checks (a
 * sequencer that is down, a multiplier change) and answers 'none' when any of them fails.
 */
export type SecondPrice =
  | Readonly<{ kind: 'price'; provider: PriceProvider; token: Address; usd8PerToken: bigint; tokenDecimals: number; updatedAt: bigint }>
  | Readonly<{ kind: 'none'; detail: string }>

export type VenueQuestion = Readonly<{ token: Address; route: Hex }>

/**
 * The venue a route trades on, as a person last reviewed it and as it is now (V3-C83): its address, its code hash
 * and a hash of every setting the chain watches. Aero's per-block pool fee is never part of `settingsHash`; where a
 * venue has one it travels as `feePpm`, which is logged and never compared, because it moves on its own.
 */
export type VenueFingerprint = Readonly<{ venue: Address; codeHash: Hex; settingsHash: Hex; feePpm?: number }>
export type VenueReading = Readonly<{ reviewed: VenueFingerprint | null; current: VenueFingerprint }>

/**
 * What a chain supplies for one of its version 3 vaults, beside its ChainAdapter (S12a wires it from the same
 * adapter). Each read throws on an RPC failure, a timeout or an answer that does not decode.
 */
export type ServerOkChain = Pick<ChainAdapter, 'chainId' | 'vault' | 'rules' | 'approverAccount'> &
  Readonly<{
    reads: Pick<ChainReads, 'chainId' | 'latestBlock' | 'approverState'>
    quoteTrade: (question: TradeQuestion, block: ChainBlock) => Promise<TradeQuote>
    readSecondPrice: (token: Address, block: ChainBlock) => Promise<SecondPrice>
    readVenue: (question: VenueQuestion, block: ChainBlock) => Promise<VenueReading>
  }>

export type SecondPriceBasis = 'within_24h' | 'closed_market'

/**
 * One signed ServerOk with everything it covered and every value it was judged on (V3-C86). It holds a hash of
 * the signature, never the signature itself. `terms` is termsHash(terms, note); the terms' own fields sit beside it
 * so the alarm can hold a purchase to them.
 */
export type ServerOkLogEntry = Readonly<{
  chainId: number
  vault: Address
  approver: Address
  digest: Hex
  signatureHash: Hex
  payer: Address
  terms: Hex
  token: Address
  slots: number
  opensAt: bigint
  expiry: bigint
  gateToken: Address
  gateMin: bigint
  claimKey: Address
  noteHash: Hex
  amountIn: bigint
  minStockOut: bigint
  route: Hex
  deadline: bigint
  blockNumber: bigint
  blockTimestamp: bigint
  signedAt: bigint
  quote: Readonly<{ provider: PriceProvider; stockOut: bigint }>
  secondPrice: Readonly<{ provider: PriceProvider; usd8PerToken: bigint; tokenDecimals: number; updatedAt: bigint; basis: SecondPriceBasis }>
  venue: VenueFingerprint
}>

/** The durable record of every ServerOk. 'recorded' only once the entry is safely stored. */
export type ServerOkLog = Readonly<{ record: (entry: ServerOkLogEntry) => Promise<'recorded' | 'store_unavailable'> }>

export type ServerOkRefusal =
  | 'bad_request'
  | 'unknown_vault'
  | 'old_vault'
  | 'blocked_place'
  | 'declaration_required'
  | 'bad_amount'
  | 'over_cap'
  | 'too_little_each'
  | 'no_independent_price'
  | 'payer_not_proven'
  | 'store_unavailable'
  | 'wrong_chain'
  | 'deadline_too_far'
  | 'approver_mismatch'
  | 'venue_not_reviewed'
  | 'venue_changed'
  | 'quote_unavailable'
  | 'second_price_unavailable'
  | 'second_price_not_independent'
  | 'second_price_stale'
  | 'price_off'
  | 'min_out_too_loose'
  | 'bad_signature'
  | 'upstream_error'

export type ServerOkResult =
  | Readonly<{ kind: 'signed'; serverOk: Hex; deadline: bigint; route: Hex }>
  | Readonly<{ kind: 'refused'; code: ServerOkRefusal }>

/** One line per request. Parsed values and our own codes only: never the session, a signature or the proof. */
export type ServerOkLogLine = Readonly<{
  event: 'server_ok_signed' | 'server_ok_refused'
  code?: ServerOkRefusal
  detail?: string
  chainId?: number
  vault?: Address
  blockNumber?: string
  deadline?: string
  digest?: Hex
}>

export type ServerOkDeps = Pick<SharedServices, 'platformCountry' | 'failureKind'> &
  PayerProofDeps &
  Readonly<{
    /** One per version 3 vault this server serves. */
    chains: readonly ServerOkChain[]
    signatureLog: ServerOkLog
    log: (line: ServerOkLogLine) => void
  }>

export type ServerOkRequest = Readonly<{
  /** The caller's JSON body, parsed here under a strict schema. */
  body: unknown
  /** Moi's own session id from the caller's session cookie, never from the body. */
  session: string
  /** The request's own headers. Only the hosting platform's country fields are read from them. */
  headers: Headers
}>

const HEX32 = /^0x[0-9a-fA-F]{64}$/
const DECIMAL = /^(0|[1-9][0-9]*)$/
const POSITIVE = /^[1-9][0-9]*$/
const address = z.string().max(42)

const bodySchema = z.strictObject({
  chainId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  vault: address,
  payer: address,
  terms: z.strictObject({
    token: address,
    slots: z.number().int().min(1).max(MAX_SLOTS),
    opensAt: z.string().max(20).regex(DECIMAL),
    expiry: z.string().max(20).regex(POSITIVE),
    gateToken: address,
    gateMin: z.string().max(78).regex(DECIMAL),
    claimKey: address,
  }),
  note: z
    .string()
    .max(2 + 2 * 512)
    .regex(/^0x(?:[0-9a-fA-F]{2})*$/),
  amountIn: z.string().max(78).regex(POSITIVE),
  minStockOut: z.string().max(78).regex(POSITIVE),
  route: z.string().regex(HEX32),
  declarationHash: z.string().regex(HEX32),
  payerProof: z
    .strictObject({
      nonce: z.string().regex(HEX32),
      signature: z
        .string()
        .max(2 + 2 * 8_192)
        .regex(/^0x(?:[0-9a-fA-F]{2})+$/),
    })
    .optional(),
})

type ParsedBody = Readonly<{
  chainId: number
  vault: Address
  payer: Address
  terms: GiftTerms
  note: Hex
  amountIn: bigint
  minStockOut: bigint
  route: Hex
  declarationHash: Hex
  payerProof?: Readonly<{ nonce: Hex; signature: Hex }>
}>

// One parse for every value that reaches a signature, a store key or the chain: every address through the
// registry's one parser, numbers as range-checked integers, hex lowercased.
function parseBody(input: unknown): ParsedBody | undefined {
  const parsed = bodySchema.safeParse(input)
  if (!parsed.success) return undefined
  const b = parsed.data
  const vault = parseAddress(b.vault)
  const payer = parseAddress(b.payer)
  const token = parseAddress(b.terms.token)
  const gateToken = parseAddress(b.terms.gateToken)
  const claimKey = parseAddress(b.terms.claimKey)
  if (vault === null || payer === null || token === null || gateToken === null || claimKey === null) return undefined
  if (payer === zeroAddress || token === zeroAddress || claimKey === zeroAddress) return undefined
  const opensAt = BigInt(b.terms.opensAt)
  const expiry = BigInt(b.terms.expiry)
  const gateMin = BigInt(b.terms.gateMin)
  const amountIn = BigInt(b.amountIn)
  const minStockOut = BigInt(b.minStockOut)
  if (opensAt > maxUint64 || expiry > maxUint64 || gateMin > maxUint256 || amountIn > maxUint256 || minStockOut > maxUint256) {
    return undefined
  }
  return {
    chainId: b.chainId,
    vault,
    payer,
    terms: { token, slots: b.terms.slots, opensAt, expiry, gateToken, gateMin, claimKey },
    note: b.note.toLowerCase() as Hex,
    amountIn,
    minStockOut,
    route: b.route.toLowerCase() as Hex,
    declarationHash: b.declarationHash.toLowerCase() as Hex,
    ...(b.payerProof === undefined
      ? {}
      : { payerProof: { nonce: b.payerProof.nonce.toLowerCase() as Hex, signature: b.payerProof.signature.toLowerCase() as Hex } }),
  }
}

export type BuyBounds =
  | Readonly<{ allowed: true }>
  | Readonly<{ allowed: false; reason: 'no_pay_in_coin' | 'bad_amount' | 'over_personal_cap' | 'over_drop_cap' | 'too_little_each' }>

/**
 * The V3-C47 bounds on what a payer pays, in the chain's pinned pay-in coin, compared exactly in integers: a
 * personal gift (one slot) at most PERSONAL_BUY_CAP_USD8, a drop at most DROP_BUY_CAP_USD8 and at least
 * DROP_LEAST_EACH_USD8 for each slot, each limit itself allowed. A chain with no pinned pay-in coin, slots outside 1
 * to 500 or an amount that is not a positive integer is refused.
 */
export function buyBoundsDecision(chainId: number, slots: number, amountIn: bigint): BuyBounds {
  const decimals = PAY_IN_DECIMALS.get(chainId)
  if (decimals === undefined) return { allowed: false, reason: 'no_pay_in_coin' }
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS || typeof amountIn !== 'bigint' || amountIn <= 0n) {
    return { allowed: false, reason: 'bad_amount' }
  }
  const paid = amountIn * USD8
  const unit = 10n ** BigInt(decimals)
  if (slots === 1) return paid > PERSONAL_BUY_CAP_USD8 * unit ? { allowed: false, reason: 'over_personal_cap' } : { allowed: true }
  if (paid > DROP_BUY_CAP_USD8 * unit) return { allowed: false, reason: 'over_drop_cap' }
  if (paid < DROP_LEAST_EACH_USD8 * BigInt(slots) * unit) return { allowed: false, reason: 'too_little_each' }
  return { allowed: true }
}

/**
 * Whether a quote of `stockOut` raw stock units for `amountIn` raw units of the pay-in coin sits within `limitBps`
 * of the second price, either way: the stock's value at the second price differs from what is paid by at most
 * limitBps of what is paid. Exact integer arithmetic, no rounding. Values the pay-in coin at one dollar a coin.
 */
export function quoteAgrees(
  q: Readonly<{ amountIn: bigint; payDecimals: number; stockOut: bigint; usd8PerToken: bigint; tokenDecimals: number }>,
  limitBps: bigint = SECOND_PRICE_GAP_LIMIT_BPS,
): boolean {
  const paid = q.amountIn * USD8 * 10n ** BigInt(q.tokenDecimals)
  const bought = q.stockOut * q.usd8PerToken * 10n ** BigInt(q.payDecimals)
  const gap = bought > paid ? bought - paid : paid - bought
  return gap * BPS <= paid * limitBps
}

/** The loosest minStockOut a quote of `stockOut` allows: MIN_OUT_GAP_BPS below it, rounded up. */
export function minStockOutFloor(stockOut: bigint): bigint {
  return (stockOut * (BPS - MIN_OUT_GAP_BPS) + BPS - 1n) / BPS
}

/**
 * The basis a second price updated at `updatedAt` stands on for a purchase that can land as late as `deadline`:
 * 'future' when it is dated after the block, 'stale' when it is more than SECOND_PRICE_CLOSED_MARKET_SECONDS old
 * at the deadline.
 */
export function secondPriceBasis(updatedAt: bigint, blockTimestamp: bigint, deadline: bigint): SecondPriceBasis | 'future' | 'stale' {
  if (updatedAt > blockTimestamp) return 'future'
  const age = deadline - updatedAt
  if (age <= SECOND_PRICE_FRESH_SECONDS) return 'within_24h'
  if (age <= SECOND_PRICE_CLOSED_MARKET_SECONDS) return 'closed_market'
  return 'stale'
}

function fingerprintOf(value: unknown): VenueFingerprint | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { venue, codeHash, settingsHash, feePpm } = value as Record<string, unknown>
  const at = parseAddress(venue)
  if (at === null || typeof codeHash !== 'string' || !HEX32.test(codeHash) || typeof settingsHash !== 'string' || !HEX32.test(settingsHash)) {
    return undefined
  }
  const fee = typeof feePpm === 'number' && Number.isSafeInteger(feePpm) && feePpm >= 0 ? { feePpm } : {}
  return { venue: at, codeHash: codeHash.toLowerCase() as Hex, settingsHash: settingsHash.toLowerCase() as Hex, ...fee }
}

/**
 * Whether the venue is as its last recorded review left it (V3-C83): 'unchanged' only when the address, the code
 * hash and the settings hash all match after one parser, 'not_reviewed' with no review on record, 'changed'
 * otherwise, and 'malformed' for a reading that does not parse. The fee is never compared.
 */
export function venueCheck(reading: unknown): Readonly<{ verdict: 'unchanged'; current: VenueFingerprint }> | Readonly<{ verdict: 'not_reviewed' | 'changed' | 'malformed' }> {
  if (typeof reading !== 'object' || reading === null) return { verdict: 'malformed' }
  const { reviewed, current } = reading as Record<string, unknown>
  const now = fingerprintOf(current)
  if (now === undefined) return { verdict: 'malformed' }
  if (reviewed === null) return { verdict: 'not_reviewed' }
  const then = fingerprintOf(reviewed)
  if (then === undefined) return { verdict: 'malformed' }
  const same = then.venue === now.venue && then.codeHash === now.codeHash && then.settingsHash === now.settingsHash
  return same ? { verdict: 'unchanged', current: now } : { verdict: 'changed' }
}

function providerOf(value: unknown): PriceProvider | undefined {
  return typeof value === 'string' && PROVIDERS.has(value) ? (value as PriceProvider) : undefined
}

// The quote is checked like input: it must answer for exactly the token, amount and route asked about.
function checkedQuote(value: unknown, want: Readonly<{ token: Address; amountIn: bigint; route: Hex }>): TradeQuote | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const q = value as Record<string, unknown>
  const provider = providerOf(q.provider)
  if (provider === undefined || parseAddress(q.token) !== want.token || q.amountIn !== want.amountIn) return undefined
  if (typeof q.route !== 'string' || q.route.toLowerCase() !== want.route) return undefined
  if (typeof q.stockOut !== 'bigint' || q.stockOut <= 0n || q.stockOut > maxUint256) return undefined
  return { provider, token: want.token, amountIn: want.amountIn, route: want.route, stockOut: q.stockOut }
}

type CheckedPrice = Readonly<{ provider: PriceProvider; usd8PerToken: bigint; tokenDecimals: number; updatedAt: bigint }>

function checkedPrice(value: unknown, token: Address): CheckedPrice | string {
  if (typeof value !== 'object' || value === null) return 'malformed'
  const p = value as Record<string, unknown>
  if (p.kind === 'none') return `none_${loggableDetail(p.detail)}`
  if (p.kind !== 'price') return 'malformed'
  const provider = providerOf(p.provider)
  if (provider === undefined) return 'unknown_provider'
  if (parseAddress(p.token) !== token) return 'other_token'
  const { usd8PerToken, tokenDecimals, updatedAt } = p
  if (typeof usd8PerToken !== 'bigint' || usd8PerToken <= 0n || usd8PerToken > maxUint256) return 'nonpositive'
  if (typeof tokenDecimals !== 'number' || !Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > MAX_TOKEN_DECIMALS) {
    return 'malformed'
  }
  if (typeof updatedAt !== 'bigint' || updatedAt < 0n || updatedAt > maxUint64) return 'malformed'
  return { provider, usd8PerToken, tokenDecimals, updatedAt }
}

function isUint64(value: unknown): value is bigint {
  return typeof value === 'bigint' && value >= 0n && value <= maxUint64
}

type Trail = { onThrow: ServerOkRefusal; detail?: string; chainId?: number; vault?: Address; blockNumber?: bigint; deadline?: bigint; digest?: Hex }

/**
 * Decides whether this vault's approver signs a ServerOk for one purchase on a version 3 vault, and signs it. The
 * checks run in this order, local ones first, and a check's reads are never made once an earlier check refused:
 * 1. the body parses under a strict schema ('bad_request');
 * 2. the vault is one of Moi's version 3 vaults in the registry ('unknown_vault', 'old_vault'), served here by
 *    exactly one chain ('bad_request');
 * 3. the platform's country and region against that chain's region list (V3-C26, V3-C49, 'blocked_place');
 * 4. the declaration hash is that chain's ('declaration_required');
 * 5. the value bounds on amountIn in the chain's pinned pay-in coin (V3-C47, 'over_cap', 'too_little_each');
 * 6. the token is not one ruled to have no independent price (SPYB and QQQB on BNB Chain, 'no_independent_price');
 * 7. the payer proof, taken once, names this payer, this session, this chain and vault (V3-C88,
 *    'payer_not_proven', 'store_unavailable'); only a proven payer gets any chain read, and a refusal from here on
 *    still uses the proof up;
 * 8. the RPC reports the vault's chain ('wrong_chain') and the latest block reads; the deadline is that block's
 *    time plus BUY_LIFETIME_SECONDS and at most MAX_BUY_WINDOW_SECONDS past the server's clock (V3-C89,
 *    'deadline_too_far');
 * 9. at that block, the approver in effect is this key ('approver_mismatch'), stopped or not, and the venue is as
 *    its review left it (V3-C83, 'venue_not_reviewed', 'venue_changed');
 * 10. at that block, the trade's quote for exactly this token, amount and route ('quote_unavailable'), and the
 *     second price: from a provider other than the quote's ('second_price_not_independent'), for this token,
 *     fresh by the rule at the deadline ('second_price_stale'), and within SECOND_PRICE_GAP_LIMIT_BPS of the quote
 *     (V3-C22, V3-C84, 'price_off'; anything unreadable is 'second_price_unavailable');
 * 11. minStockOut is no looser than minStockOutFloor of the quote ('min_out_too_loose');
 * 12. the approver signs ServerOk over exactly (payer, termsHash, amountIn, minStockOut, route, deadline), and the
 *     answer must be the strict 65-byte form and recover to the approver ('bad_signature');
 * 13. the signature is recorded in the signature log with everything it covered before it leaves (V3-C86,
 *     'store_unavailable').
 * Any unexpected failure refuses with the code of the step it happened in. A reply holds only its own fields, a
 * refusal only a fixed public code; details stay in the log, written once per request. Nothing here sends anything.
 * Not covered: rate limits (the route's), the token's own rules and the token watch at this block (the quote route
 * and the chain refuse those), and a weekend move of under SECOND_PRICE_GAP_LIMIT_BPS while the feed is silent.
 */
export async function decideServerOk(request: ServerOkRequest, deps: ServerOkDeps): Promise<ServerOkResult> {
  const trail: Trail = { onThrow: 'bad_request' }
  let result: ServerOkResult
  try {
    result = await decide(request, deps, trail)
  } catch (error) {
    // The kind of failure only, for whoever reads the log: never its message, which can carry an RPC address.
    trail.detail = `unexpected_failure: ${loggableDetail(deps.failureKind(error))}`
    result = { kind: 'refused', code: trail.onThrow }
  }
  let reply: ServerOkResult
  if (result.kind === 'signed') reply = { kind: 'signed', serverOk: result.serverOk, deadline: result.deadline, route: result.route }
  else if (isPublicCode(result.code)) reply = { kind: 'refused', code: result.code }
  else {
    trail.detail = 'unpublished_code'
    reply = { kind: 'refused', code: trail.onThrow }
  }
  const fields: Record<string, string | number | undefined> = {
    event: reply.kind === 'signed' ? 'server_ok_signed' : 'server_ok_refused',
    code: reply.kind === 'refused' ? reply.code : undefined,
    detail: trail.detail,
    chainId: trail.chainId,
    vault: trail.vault,
    blockNumber: trail.blockNumber?.toString(),
    deadline: reply.kind === 'signed' ? reply.deadline.toString() : undefined,
    digest: reply.kind === 'signed' ? trail.digest : undefined,
  }
  deps.log(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as ServerOkLogLine)
  return reply
}

function unwrap<T>(result: PromiseSettledResult<T>, trail: Trail, onThrow: ServerOkRefusal): T {
  trail.onThrow = onThrow
  if (result.status === 'rejected') throw result.reason
  return result.value
}

async function decide(request: ServerOkRequest, deps: ServerOkDeps, trail: Trail): Promise<ServerOkResult> {
  const refused = (code: ServerOkRefusal, detail?: string): ServerOkResult => {
    if (detail !== undefined) trail.detail = detail
    return { kind: 'refused', code }
  }

  const body = parseBody(request?.body)
  if (body === undefined) return refused('bad_request')
  const { chainId, payer, terms, amountIn, minStockOut, route } = body
  trail.chainId = chainId
  const served = adapterFor(deps.chains, chainId, body.vault)
  if (served === 'unknown_vault' || served === 'old_vault') return refused(served)
  if (typeof served === 'string') return refused('bad_request', served)
  const { adapter: chain, vault } = served
  trail.vault = vault

  trail.onThrow = 'blocked_place'
  const place = deps.platformCountry(request.headers)
  const placeDecision = regionDecision(chain.rules.regions, place.country, place.region)
  if (!placeDecision.allowed) return refused('blocked_place', placeDecision.reason)

  trail.onThrow = 'declaration_required'
  const declarationHash = chain.rules.declarationHash
  if (typeof declarationHash !== 'string' || !HEX32.test(declarationHash)) return refused('declaration_required', 'no_declaration')
  if (body.declarationHash !== declarationHash.toLowerCase()) return refused('declaration_required')

  trail.onThrow = 'bad_amount'
  const bounds = buyBoundsDecision(chainId, terms.slots, amountIn)
  if (!bounds.allowed) {
    if (bounds.reason === 'over_personal_cap' || bounds.reason === 'over_drop_cap') return refused('over_cap', bounds.reason)
    if (bounds.reason === 'too_little_each') return refused('too_little_each')
    return refused(bounds.reason === 'no_pay_in_coin' ? 'bad_request' : 'bad_amount', bounds.reason)
  }
  if (NO_INDEPENDENT_PRICE.get(chainId)?.has(terms.token) === true) return refused('no_independent_price')

  trail.onThrow = 'bad_request'
  const termsDigest = termsHash(terms, body.note)

  trail.onThrow = 'payer_not_proven'
  if (body.payerProof === undefined) return refused('payer_not_proven', 'no_proof')
  const proof = await takePayerProof(deps, { chainId, vault, payer, session: request.session, ...body.payerProof })
  if (proof === 'store_unavailable') return refused('store_unavailable', 'payer_proof')
  if (proof !== 'ok') return refused('payer_not_proven', `proof_${proof}`)

  trail.onThrow = 'upstream_error'
  const { reads, approverAccount } = chain
  if ((await reads.chainId()) !== chainId) return refused('wrong_chain')
  const block = await reads.latestBlock()
  if (!isUint64(block?.number) || !isUint64(block.timestamp)) return refused('upstream_error', 'latest_block')
  trail.blockNumber = block.number
  const at: ChainBlock = { number: block.number, timestamp: block.timestamp }

  const signedAt: unknown = deps.serverClock()
  if (!isUint64(signedAt)) return refused('upstream_error', 'server_clock')
  const deadline = at.timestamp + BUY_LIFETIME_SECONDS
  if (deadline > signedAt + MAX_BUY_WINDOW_SECONDS || deadline > maxUint64) return refused('deadline_too_far')
  trail.deadline = deadline

  // The two reads share one round trip; each is unwrapped only when its check is reached, so an earlier refusal
  // still wins over a later failed read.
  const [approverRead, venueRead] = await Promise.allSettled([
    reads.approverState(vault, at.number),
    chain.readVenue({ token: terms.token, route }, at),
  ])
  // The vault's stop is deliberately not read: the vault takes a stopped approver's ServerOk (V3-C17, V3-C80).
  const inEffect = parseAddress(unwrap(approverRead, trail, 'upstream_error')?.approver)
  if (inEffect === null) return refused('upstream_error', 'approver_state')
  if (!isAddressEqual(inEffect, approverAccount.address)) return refused('approver_mismatch')
  const venue = venueCheck(unwrap(venueRead, trail, 'upstream_error'))
  if (venue.verdict === 'not_reviewed') return refused('venue_not_reviewed')
  if (venue.verdict === 'changed') return refused('venue_changed')
  if (venue.verdict !== 'unchanged') return refused('upstream_error', 'venue_malformed')

  const [quoteRead, priceRead] = await Promise.allSettled([
    chain.quoteTrade({ token: terms.token, amountIn, route, payer }, at),
    chain.readSecondPrice(terms.token, at),
  ])
  const quote = checkedQuote(unwrap(quoteRead, trail, 'quote_unavailable'), { token: terms.token, amountIn, route })
  if (quote === undefined) return refused('quote_unavailable', 'quote_mismatch')
  const price = checkedPrice(unwrap(priceRead, trail, 'second_price_unavailable'), terms.token)
  if (typeof price === 'string') return refused('second_price_unavailable', price)
  if (price.provider === quote.provider) return refused('second_price_not_independent', price.provider)
  const basis = secondPriceBasis(price.updatedAt, at.timestamp, deadline)
  if (basis === 'future') return refused('second_price_unavailable', 'future')
  if (basis === 'stale') return refused('second_price_stale')
  const payDecimals = PAY_IN_DECIMALS.get(chainId)
  if (payDecimals === undefined) return refused('bad_request', 'no_pay_in_coin')
  if (!quoteAgrees({ amountIn, payDecimals, stockOut: quote.stockOut, usd8PerToken: price.usd8PerToken, tokenDecimals: price.tokenDecimals })) {
    return refused('price_off', basis)
  }

  if (minStockOut < minStockOutFloor(quote.stockOut)) return refused('min_out_too_loose')

  trail.onThrow = 'bad_signature'
  const domain = moiDomain(chainId, vault)
  const purchase: Purchase = { payer, terms: termsDigest, amountIn, minStockOut, route, deadline }
  const answered: unknown = await approverAccount.signTypedData(serverOkTypedData(domain, purchase))
  // V3-C11: the vault refuses anything but 65 bytes with v 27 or 28 and a low s, so the signer's answer is checked
  // like an input before it can leave.
  const serverOk = normaliseSignature(answered)
  if (serverOk === null) return refused('bad_signature', 'form')
  const digest = serverOkDigest(domain, purchase)
  const signer = await recoverStrict(digest, serverOk)
  if (signer === null || !isAddressEqual(signer, approverAccount.address)) return refused('bad_signature', 'signer')

  trail.onThrow = 'store_unavailable'
  const recorded = await deps.signatureLog.record({
    chainId,
    vault,
    approver: inEffect,
    digest,
    signatureHash: keccak256(serverOk),
    payer,
    terms: termsDigest,
    ...terms,
    noteHash: keccak256(body.note),
    amountIn,
    minStockOut,
    route,
    deadline,
    blockNumber: at.number,
    blockTimestamp: at.timestamp,
    signedAt,
    quote: { provider: quote.provider, stockOut: quote.stockOut },
    secondPrice: { ...price, basis },
    venue: venue.current,
  })
  if (recorded !== 'recorded') return refused('store_unavailable', 'signature_log')
  trail.digest = digest
  return { kind: 'signed', serverOk, deadline, route }
}

/** A GiftBought event of one vault, with its block's time. `amountIn` is the stablecoin the purchase spent. */
export type GiftBoughtEvent = Readonly<{
  giftId: bigint
  payer: Address
  amountIn: bigint
  received: bigint
  transactionHash: Hash
  blockNumber: bigint
  blockTimestamp: bigint
}>

/** A GiftCreated event of the same vault. A purchase emits it in the same transaction as its GiftBought. */
export type GiftCreatedEvent = Readonly<{
  giftId: bigint
  token: Address
  sender: Address
  claimKey: Address
  slots: number
  opensAt: bigint
  expiry: bigint
  gateToken: Address
  gateMin: bigint
  transactionHash: Hash
}>

export type UnloggedReason = 'not_logged' | 'logged_terms_differ' | 'no_gift_created' | 'duplicate_event' | 'malformed_event'

export type UnloggedPurchase = Readonly<{
  giftId: bigint | null
  transactionHash: Hash | null
  payer: Address | null
  amountIn: bigint | null
  reason: UnloggedReason
}>

/** The most events or log entries one call reads. Lookups are by map, so the cap bounds memory, not time. */
export const MAX_ALARM_ITEMS = 100_000

const HASH = /^0x[0-9a-f]{64}$/

type Bought = Readonly<{ giftId: bigint; payer: Address; amountIn: bigint; received: bigint; tx: string; time: bigint }>
type Created = Readonly<{
  token: Address
  sender: Address
  claimKey: Address
  slots: number
  opensAt: bigint
  expiry: bigint
  gateToken: Address
  gateMin: bigint
  tx: string
}>
type Signed = Readonly<{
  digest: string
  payer: Address
  token: Address
  slots: number
  opensAt: bigint
  expiry: bigint
  gateToken: Address
  gateMin: bigint
  amountIn: bigint
  minStockOut: bigint
  deadline: bigint
}>

const isBig = (value: unknown): value is bigint => typeof value === 'bigint' && value >= 0n && value <= maxUint256
const txOf = (value: unknown) => (typeof value === 'string' && HASH.test(value.toLowerCase()) ? value.toLowerCase() : null)

function parseBought(e: GiftBoughtEvent): Bought | undefined {
  const payer = parseAddress(e?.payer)
  const tx = txOf(e?.transactionHash)
  if (payer === null || tx === null || !isBig(e.giftId) || !isBig(e.amountIn) || !isBig(e.received) || !isUint64(e.blockTimestamp)) return undefined
  return { giftId: e.giftId, payer, amountIn: e.amountIn, received: e.received, tx, time: e.blockTimestamp }
}

function parseCreated(e: GiftCreatedEvent): Created | undefined {
  const token = parseAddress(e?.token)
  const sender = parseAddress(e?.sender)
  const claimKey = parseAddress(e?.claimKey)
  const gateToken = parseAddress(e?.gateToken)
  const tx = txOf(e?.transactionHash)
  if (token === null || sender === null || claimKey === null || gateToken === null || tx === null) return undefined
  if (!Number.isInteger(e.slots) || !isUint64(e.opensAt) || !isUint64(e.expiry) || !isBig(e.gateMin)) return undefined
  return { token, sender, claimKey, slots: e.slots, opensAt: e.opensAt, expiry: e.expiry, gateToken, gateMin: e.gateMin, tx }
}

function parseSigned(e: ServerOkLogEntry, chainId: number, vault: Address): (Signed & Readonly<{ claimKey: Address }>) | undefined {
  if (e?.chainId !== chainId || parseAddress(e.vault) !== vault) return undefined
  const payer = parseAddress(e.payer)
  const token = parseAddress(e.token)
  const gateToken = parseAddress(e.gateToken)
  const claimKey = parseAddress(e.claimKey)
  const digest = txOf(e.digest)
  if (payer === null || token === null || gateToken === null || claimKey === null || digest === null) return undefined
  if (!Number.isInteger(e.slots) || !isUint64(e.opensAt) || !isUint64(e.expiry) || !isBig(e.gateMin)) return undefined
  if (!isBig(e.amountIn) || !isBig(e.minStockOut) || !isUint64(e.deadline)) return undefined
  const { slots, opensAt, expiry, gateMin, amountIn, minStockOut, deadline } = e
  return { digest, payer, token, slots, opensAt, expiry, gateToken, gateMin, amountIn, minStockOut, deadline, claimKey }
}

// A ServerOk can have paid for this purchase only if the chain would have accepted it here: the same payer, who
// is the gift's sender; the same terms the events show; no more spent than it allowed; at least its minimum
// received; and a block no later than its deadline and no earlier than the 10 minutes before it.
function covers(s: Signed, b: Bought, c: Created): boolean {
  return (
    s.payer === b.payer &&
    b.payer === c.sender &&
    s.token === c.token &&
    s.slots === c.slots &&
    s.opensAt === c.opensAt &&
    s.expiry === c.expiry &&
    s.gateToken === c.gateToken &&
    s.gateMin === c.gateMin &&
    b.amountIn > 0n &&
    b.amountIn <= s.amountIn &&
    b.received >= s.minStockOut &&
    b.time <= s.deadline &&
    b.time + MAX_BUY_WINDOW_SECONDS >= s.deadline
  )
}

/**
 * The stolen-key alarm (V3-C86): every purchase on `vault` whose ServerOk Moi did not log. Each GiftBought is
 * joined to the GiftCreated of the same gift in the same transaction, then to the logged ServerOks for that gift's
 * claim key, which the vault accepts once ever, and is cleared only by an entry that could have paid for it on chain
 * (see `covers`). One entry clears at most one purchase. Anything that does not clear is listed with its reason:
 * 'not_logged' (no ServerOk for that claim key, the mark of a key used outside the server), 'logged_terms_differ',
 * 'no_gift_created', 'duplicate_event' (a second event for one gift id) or 'malformed_event'. Log entries for other
 * vaults, and entries that do not parse, clear nothing. Throws RangeError past MAX_ALARM_ITEMS in any list, so a
 * caller pages a long scan, and TypeError for a vault that does not parse. Not covered: the note, whose hash the
 * events do not carry, and the route, which they do not show either; a purchase that matches on everything else is
 * cleared.
 */
export function findUnloggedPurchases(
  input: Readonly<{
    chainId: number
    vault: Address
    bought: readonly GiftBoughtEvent[]
    created: readonly GiftCreatedEvent[]
    signed: readonly ServerOkLogEntry[]
  }>,
): readonly UnloggedPurchase[] {
  const vault = parseAddress(input.vault)
  if (vault === null || !Number.isSafeInteger(input.chainId)) throw new TypeError('The vault is not an address on a chain.')
  for (const list of [input.bought, input.created, input.signed]) {
    if (!Array.isArray(list) || list.length > MAX_ALARM_ITEMS) throw new RangeError(`Each list holds at most ${MAX_ALARM_ITEMS} items.`)
  }

  // A vault never emits two GiftCreated for one id, so a second one makes that id unclearable.
  const createdById = new Map<bigint, Created | null>()
  for (const event of input.created) {
    const created = parseCreated(event)
    if (created === undefined || !isBig(event?.giftId)) continue
    createdById.set(event.giftId, createdById.has(event.giftId) ? null : created)
  }
  const signedByKey = new Map<Address, Signed[]>()
  for (const entry of input.signed) {
    const signed = parseSigned(entry, input.chainId, vault)
    if (signed === undefined) continue
    const sameKey = signedByKey.get(signed.claimKey)
    if (sameKey === undefined) signedByKey.set(signed.claimKey, [signed])
    else sameKey.push(signed)
  }

  const unlogged: UnloggedPurchase[] = []
  const used = new Set<string>()
  const seen = new Set<bigint>()
  for (const event of input.bought) {
    const bought = parseBought(event)
    const flag = (reason: UnloggedReason) =>
      unlogged.push({
        giftId: isBig(event?.giftId) ? event.giftId : null,
        transactionHash: (txOf(event?.transactionHash) as Hash | null) ?? null,
        payer: bought?.payer ?? null,
        amountIn: bought?.amountIn ?? null,
        reason,
      })
    if (bought === undefined) {
      flag('malformed_event')
      continue
    }
    if (seen.has(bought.giftId)) {
      flag('duplicate_event')
      continue
    }
    seen.add(bought.giftId)
    const created = createdById.get(bought.giftId)
    if (created === undefined || created === null || created.tx !== bought.tx) {
      flag('no_gift_created')
      continue
    }
    const entries = signedByKey.get(created.claimKey) ?? []
    if (entries.length === 0) {
      flag('not_logged')
      continue
    }
    const match = entries.find((entry) => !used.has(entry.digest) && covers(entry, bought, created))
    if (match === undefined) {
      flag('logged_terms_differ')
      continue
    }
    used.add(match.digest)
  }
  return unlogged
}
