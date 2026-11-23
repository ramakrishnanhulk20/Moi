import { Ratelimit } from '@upstash/ratelimit'
import type { Store } from './store.ts'

/**
 * The ceilings C29 sets. Per client address, per aggregate (an IPv6 /48 or an IPv4 /24) and per identity they
 * slide; per gift the window is fixed. The /48 ceiling is four addresses' worth, so a few busy addresses in one
 * site still fit under it. Mobile carriers put many people behind one IPv4 /24, so its ceiling is twenty
 * addresses' worth; one caller is still held to 30 a minute by its own address and 10 by its identity, which
 * stay as they are. A send is the one request that costs us seconds of chain reads with no sign-in in front of
 * it, so one address prepares at most 12 a minute, one every five seconds, on a ceiling of its own.
 */
export const LIMITS = Object.freeze({
  clientPerMinute: 30,
  clientAggregatePerMinute: 120,
  clientIpv4AggregatePerMinute: 600,
  identityPerMinute: 10,
  giftApprovalsPerMinute: 60,
  sendPerMinute: 12,
})

/** A limit check that has not answered by then counts as a store failure, never as a pass. */
export const RATE_LIMIT_TIMEOUT_MS = 1_000

export type Limiter = Pick<Ratelimit, 'limit'>

/** `clientAggregate` counts IPv6 /48s, `clientIpv4Aggregate` IPv4 /24s, and `send` one address's sends. */
export type Limiters = Readonly<{
  client: Limiter
  clientAggregate: Limiter
  clientIpv4Aggregate: Limiter
  identity: Limiter
  gift: Limiter
  send: Limiter
}>

/**
 * The six limiters, sharing the store's Redis and the prefix `<store prefix>rl` (`moi:v1:rl` in
 * production), with analytics off. `cache` is the in-memory list of callers already blocked; it must be a Map
 * made outside any request handler, so a warm server instance remembers blocks and answers them without a
 * Redis call. Windows are counted on this machine's clock, which is fine for a rate and is never used as
 * chain time. Throws when `cache` is not a Map.
 */
export function makeLimiters(store: Store, cache: Map<string, number>): Limiters {
  if (!(cache instanceof Map)) throw new TypeError('makeLimiters needs a Map that outlives the request.')
  const shared = {
    redis: store.redis,
    prefix: `${store.prefix}rl`,
    timeout: RATE_LIMIT_TIMEOUT_MS,
    analytics: false,
    ephemeralCache: cache,
  }
  return Object.freeze({
    client: new Ratelimit({ ...shared, limiter: Ratelimit.slidingWindow(LIMITS.clientPerMinute, '1 m') }),
    clientAggregate: new Ratelimit({ ...shared, limiter: Ratelimit.slidingWindow(LIMITS.clientAggregatePerMinute, '1 m') }),
    clientIpv4Aggregate: new Ratelimit({ ...shared, limiter: Ratelimit.slidingWindow(LIMITS.clientIpv4AggregatePerMinute, '1 m') }),
    identity: new Ratelimit({ ...shared, limiter: Ratelimit.slidingWindow(LIMITS.identityPerMinute, '1 m') }),
    gift: new Ratelimit({ ...shared, limiter: Ratelimit.fixedWindow(LIMITS.giftApprovalsPerMinute, '1 m') }),
    send: new Ratelimit({ ...shared, limiter: Ratelimit.slidingWindow(LIMITS.sendPerMinute, '1 m') }),
  })
}

export type LimitResult = 'ok' | 'limited' | 'store_unavailable'

// A client key is clientAddressKey's output: an IPv4 address or an IPv6 /64 prefix; an aggregate key is the
// IPv4 /24 or the IPv6 /48 prefix clientAddressKeys gives.
const CLIENT_KEY_PATTERN = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9a-f:]{2,39}\/64)$/
const IPV4_AGGREGATE_PATTERN = /^[0-9]{1,3}(?:\.[0-9]{1,3}){2}\.0\/24$/
const IPV6_AGGREGATE_PATTERN = /^[0-9a-f:]{2,39}\/48$/
const IDENTITY_PATTERN = /^0x[0-9a-fA-F]{64}$/
const GIFT_KEY_PATTERN = /^[1-9][0-9]{0,15}:(?:0|[1-9][0-9]{0,77})$/

/**
 * Counts one request against each limit that applies (C29): always the client address (from
 * clientAddressKey), plus the IPv4 /24 or IPv6 /48 around it (`aggregateKey`, from clientAddressKeys, each on
 * its own ceiling), the identity hash and the gift (`<chainId>:<giftId>`, for approvals) when given.
 * 'limited' when any ceiling is reached, including callers the in-memory cache already blocks.
 * 'store_unavailable' when a check throws or times out: the library would let a timed-out check pass
 * (reason 'timeout'), and here that is a refusal. Checks run in that order and stop at the first refusal, so a
 * caller already over the address limit cannot spend a /48's, an identity's or a gift's allowance.
 * `counting: 'send'` counts the address on the send ceiling in place of the request ceiling, under its own
 * key, so preparing gifts and claiming them never eat each other's allowance; the aggregate is shared.
 * Throws on a malformed key, before any request.
 */
export async function checkLimits(
  limiters: Limiters,
  k: Readonly<{ clientKey: string; aggregateKey?: string; identityHash?: string; giftKey?: string; counting?: 'request' | 'send' }>,
): Promise<LimitResult> {
  if (typeof k.clientKey !== 'string' || !CLIENT_KEY_PATTERN.test(k.clientKey)) {
    throw new TypeError('clientKey must come from clientAddressKey.')
  }
  const ipv4Aggregate = typeof k.aggregateKey === 'string' && IPV4_AGGREGATE_PATTERN.test(k.aggregateKey)
  if (k.aggregateKey !== undefined && !ipv4Aggregate && (typeof k.aggregateKey !== 'string' || !IPV6_AGGREGATE_PATTERN.test(k.aggregateKey))) {
    throw new TypeError('aggregateKey must be the /24 or /48 from clientAddressKeys.')
  }
  if (k.identityHash !== undefined && (typeof k.identityHash !== 'string' || !IDENTITY_PATTERN.test(k.identityHash))) {
    throw new TypeError('identityHash must be a 32-byte hex hash.')
  }
  if (k.giftKey !== undefined && (typeof k.giftKey !== 'string' || !GIFT_KEY_PATTERN.test(k.giftKey))) {
    throw new TypeError('giftKey must be <chainId>:<giftId> in decimal.')
  }

  if (k.counting !== undefined && k.counting !== 'request' && k.counting !== 'send') {
    throw new TypeError("counting must be 'request' or 'send'.")
  }
  const checks: Array<[Limiter, string]> = [
    k.counting === 'send' ? [limiters.send, `send:${k.clientKey}`] : [limiters.client, `ip:${k.clientKey}`],
  ]
  if (k.aggregateKey !== undefined) {
    checks.push([ipv4Aggregate ? limiters.clientIpv4Aggregate : limiters.clientAggregate, `net:${k.aggregateKey}`])
  }
  if (k.identityHash !== undefined) checks.push([limiters.identity, `id:${k.identityHash.toLowerCase()}`])
  if (k.giftKey !== undefined) checks.push([limiters.gift, `gift:${k.giftKey}`])

  for (const [limiter, identifier] of checks) {
    let answer: Awaited<ReturnType<Limiter['limit']>>
    try {
      answer = await limiter.limit(identifier)
    } catch {
      return 'store_unavailable'
    }
    if (answer.reason === 'timeout') return 'store_unavailable'
    if (answer.success !== true) return 'limited'
  }
  return 'ok'
}
