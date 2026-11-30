import { maxUint256, zeroAddress, type Address } from 'viem'
import type { ChainAdapter, SharedServices } from '@moi/escrow/adapter'
import { adapterFor, clientKeysOf, isPublicCode, loggableDetail, regionDecision } from '@moi/escrow/gate'
import { parseAddress } from '@moi/escrow/registry'
import { quoteBuy, type BuyQuoteResult } from '@moi/base/escrow/buyQuote'
import { checkLimits, type Limiters } from '@moi/base/ratelimit'
import { clientLogHash } from './baseBuy.ts'
import type { BaseEscrowDeps } from './baseDeps.ts'
import type { Handled, RouteContext } from './frame.ts'

// The price a sender sees while still typing (RAM 30 Nov): quoteBuy for the ask, before any wallet opens. It takes no
// payer, no payer proof and no session, signs nothing and stores nothing, so it answers what Moi would quote and never
// anything a purchase can be made from; buy-quote prices the purchase again when the sender sends.

/** How long an answer is kept for the same ask. */
export const PRICE_CACHE_MS = 5_000
/** The most asks kept at once, so the memory never grows with what callers send. */
export const PRICE_CACHE_ENTRIES = 256

const MAX_SLOTS = 500
const POSITIVE = /^[1-9][0-9]*$/

/** The same ask in quick succession costs one upstream read: the answer kept, or the one still on its way. */
export type PriceCache<T> = Readonly<{
  answer: (key: string, make: () => Promise<T>, keep: (value: T) => boolean) => Promise<T>
}>

/**
 * A cache of at most `maxEntries` answers, each kept for `ttlMs` from when it arrived and only when `keep` says so; an
 * ask already on its way is shared while it is. A full cache drops what has run out, then the oldest. `now` is read
 * on every use, so a test's clock reaches it.
 */
export function priceCache<T>(ttlMs: number = PRICE_CACHE_MS, maxEntries: number = PRICE_CACHE_ENTRIES, now: () => number = () => Date.now()): PriceCache<T> {
  type Entry = { value: Promise<T>; until: number | null }
  const entries = new Map<string, Entry>()
  const live = (entry: Entry) => entry.until === null || now() < entry.until
  const makeRoom = () => {
    for (const [key, entry] of entries) if (!live(entry)) entries.delete(key)
    for (const key of entries.keys()) {
      if (entries.size < maxEntries) break
      entries.delete(key)
    }
  }
  return Object.freeze({
    answer: (key: string, make: () => Promise<T>, keep: (value: T) => boolean) => {
      const held = entries.get(key)
      if (held !== undefined && live(held)) return held.value
      makeRoom()
      const entry: Entry = { value: make(), until: null }
      entries.set(key, entry)
      const drop = () => {
        if (entries.get(key) === entry) entries.delete(key)
      }
      entry.value.then((value) => {
        if (keep(value)) entry.until = now() + ttlMs
        else drop()
      }, drop)
      return entry.value
    },
  })
}

type Fields = Readonly<Record<string, unknown>>

/** Exactly the named keys, so a field the price does not take, a payer above all, is a refusal. */
export function exactKeys(value: unknown, keys: readonly string[]): Fields | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const names = Object.keys(value)
  return names.length === keys.length && keys.every((key) => Object.hasOwn(value, key)) ? (value as Fields) : undefined
}

/** A whole number of slots, 1 to 500, as every purchase route takes it. */
export function slotsOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SLOTS ? value : undefined
}

/** A positive amount in the pay-in coin's raw units, written as decimal text. */
export function amountOf(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || value.length > 78 || !POSITIVE.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed <= maxUint256 ? parsed : undefined
}

/** An address other than zero, through the registry's one parser. */
export function tokenOf(value: unknown): Address | undefined {
  if (typeof value !== 'string' || value.length > 42) return undefined
  const parsed = parseAddress(value)
  return parsed === null || parsed === zeroAddress ? undefined : parsed
}

type Ask = Readonly<{ vault: Address; token: Address; slots: number; amountIn: bigint; blockNumber: bigint }>

export type BasePriceDeps = Readonly<{
  shared: Pick<SharedServices, 'platformCountry' | 'clientAddress' | 'failureKind' | 'identityHashKey'>
  limiters: Limiters
  adapter: Pick<ChainAdapter, 'chainId' | 'vault' | 'rules'>
  /** Base's latest block number, read fresh. */
  latestBlock: () => Promise<bigint>
  /** quoteBuy on the vault with every read pinned to `blockNumber`. */
  quote: (ask: Ask) => Promise<BuyQuoteResult>
  cache: PriceCache<BuyQuoteResult>
  log: (line: object) => void
}>

const baseCache = priceCache<BuyQuoteResult>()

/**
 * The price route's deps from the version 3 Base deps: their region rules, limiters and Base client only. The store,
 * the approver, the relayer, the payer proof and the signature log are never handed on. One cache per instance.
 */
export function basePriceDeps(deps: BaseEscrowDeps, cache: PriceCache<BuyQuoteResult> = baseCache): BasePriceDeps {
  const { client, log } = deps
  return Object.freeze({
    shared: deps.buy.shared,
    limiters: deps.buy.limiters,
    adapter: Object.freeze({ chainId: deps.adapter.chainId, vault: deps.adapter.vault, rules: deps.adapter.rules }),
    latestBlock: () => client.getBlockNumber({ cacheTime: 0 }),
    quote: (ask: Ask) =>
      quoteBuy({ client, ...ask, log: (line) => log({ event: 'buy_price_detail', code: line.code, detail: loggableDetail(line.detail) }) }),
    cache,
    log,
  })
}

type Outcome = Readonly<{ kind: string; [field: string]: unknown }>
type Trail = { onThrow: string; detail?: string; clientKey?: string; blockNumber?: bigint }

function refuse(trail: Trail, code: string, detail?: string): Outcome {
  if (detail !== undefined) trail.detail = detail
  return { kind: 'refused', code }
}

/**
 * POST /api/base/buy-price { chainId: 8453, vault, token, slots, amountIn }: what quoteBuy answers for this ask at
 * Base's latest block, with no wallet, session or signature. In order, each refusal prefixed 'price:': the platform's
 * country and region against Base's rules, as buy-quote decides them ('blocked_place', also with no country); the
 * request ceiling on the caller's address, not the send ceiling, because the page asks as the sender types
 * ('rate_limited', 'store_unavailable'); exactly these five fields for Moi's version 3 Base vault, a non-zero token,
 * 1 to 500 slots and a positive amount of USDC in its 6-decimal units ('bad_request'); the latest block
 * ('upstream_error'); then quoteBuy pinned to it ('<its code>'), shared with an identical ask at the same block for
 * PRICE_CACHE_MS. Answers { kind: 'price', blockNumber, stockOut, minStockOut, priceImpactBps, sharesPerSlotAtLeast },
 * the last being minStockOut / slots rounded down. Sets no cookie.
 */
export async function baseBuyPrice(deps: BasePriceDeps, body: unknown, context: RouteContext): Promise<Handled> {
  const keys = clientKeysOf(deps.shared.clientAddress, context.meta.clientIp, true)
  const trail: Trail = { onThrow: 'price:blocked_place', clientKey: keys?.address }
  let result: Outcome
  try {
    result = await price(deps, body, context, trail, keys?.aggregate)
  } catch (error) {
    result = refuse(trail, trail.onThrow, `unexpected_failure: ${loggableDetail(deps.shared.failureKind(error))}`)
  }
  if (result.kind === 'refused' && !isPublicCode(result.code)) result = refuse(trail, trail.onThrow, 'unpublished_code')
  const fields: Record<string, string | undefined> = {
    event: result.kind === 'refused' ? 'buy_price_refused' : 'buy_price',
    code: result.kind === 'refused' ? String(result.code) : undefined,
    detail: trail.detail,
    clientHash: clientLogHash(deps.shared.identityHashKey, trail.clientKey),
    blockNumber: trail.blockNumber?.toString(),
  }
  deps.log(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)))
  return result
}

async function price(deps: BasePriceDeps, body: unknown, context: RouteContext, trail: Trail, aggregateKey: string | undefined): Promise<Outcome> {
  const place = deps.shared.platformCountry(context.meta.headers)
  const decision = regionDecision(deps.adapter.rules.regions, place.country, place.region)
  if (!decision.allowed) return refuse(trail, 'price:blocked_place', decision.reason)

  trail.onThrow = 'price:rate_limited'
  const { clientKey } = trail
  if (clientKey === undefined) return refuse(trail, 'price:rate_limited', 'no_client_address')
  const limited = await checkLimits(deps.limiters, { clientKey, ...(aggregateKey === undefined ? {} : { aggregateKey }), counting: 'request' })
  if (limited === 'limited') return refuse(trail, 'price:rate_limited', 'client_address')
  if (limited !== 'ok') return refuse(trail, 'price:store_unavailable', 'rate_limit')

  trail.onThrow = 'price:bad_request'
  const b = exactKeys(body, ['chainId', 'vault', 'token', 'slots', 'amountIn'])
  const chainId = typeof b?.chainId === 'number' && Number.isSafeInteger(b.chainId) ? b.chainId : undefined
  const vault = typeof b?.vault === 'string' && b.vault.length <= 42 ? parseAddress(b.vault) : null
  const token = tokenOf(b?.token)
  const slots = slotsOf(b?.slots)
  const amountIn = amountOf(b?.amountIn)
  if (chainId === undefined || vault === null || token === undefined || slots === undefined || amountIn === undefined) return refuse(trail, 'price:bad_request')
  const served = adapterFor([deps.adapter], chainId, vault)
  if (typeof served === 'string') return refuse(trail, 'price:bad_request', served)

  trail.onThrow = 'price:upstream_error'
  const blockNumber = await deps.latestBlock()
  if (typeof blockNumber !== 'bigint' || blockNumber <= 0n) return refuse(trail, 'price:upstream_error', 'latest_block')
  trail.blockNumber = blockNumber
  const ask: Ask = { vault: served.vault, token, slots, amountIn, blockNumber }
  const key = `${served.vault}:${token}:${slots}:${amountIn}:${blockNumber}`
  const quote = await deps.cache.answer(key, () => deps.quote(ask), (answer) => answer.kind === 'quote')
  if (quote.kind !== 'quote') return refuse(trail, `price:${quote.code}`)
  // The quote is checked like input: it must answer this very ask, or the price shown is someone else's.
  const same =
    parseAddress(quote.token) === token &&
    parseAddress(quote.vault) === served.vault &&
    quote.slots === slots &&
    quote.amountIn === amountIn &&
    quote.blockNumber === blockNumber
  if (!same) return refuse(trail, 'price:upstream_error', 'quote_mismatch')
  return {
    kind: 'price',
    blockNumber,
    stockOut: quote.stockOut,
    minStockOut: quote.minStockOut,
    priceImpactBps: quote.priceImpactBps,
    sharesPerSlotAtLeast: quote.minStockOut / BigInt(slots),
  }
}
