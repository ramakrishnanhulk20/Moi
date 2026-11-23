// Not covered here: Upstash's own limiter scripts. A fake answers them in the shape the library reads
// ([remaining, limit] for a sliding window, [used, limit] for a fixed one), so this file proves the limits and
// keys we configure, the fail-closed reading of every answer and the order of checks; prove-store runs the
// per-identity limit against the real database.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkLimits, LIMITS, makeLimiters, type Limiter, type Limiters } from '../src/ratelimit.ts'
import type { Store, StoreRedis } from '../src/store.ts'

type Mode = 'answer' | 'hang' | 'throw' | 'null'

class LimiterRedis {
  readonly counts = new Map<string, number>()
  readonly calls: Array<{ keys: string[]; args: unknown[] }> = []
  mode: Mode = 'answer'

  evalsha = async (_sha: string, keys: string[], args: unknown[]) => {
    this.calls.push({ keys, args })
    if (this.mode === 'hang') return new Promise(() => undefined)
    if (this.mode === 'throw') throw new Error('fetch failed')
    if (this.mode === 'null') return null
    const tokens = Number(args[0])
    const key = keys[0] ?? ''
    const used = (this.counts.get(key) ?? 0) + 1
    if (keys.length === 2) {
      if (used > tokens) return [-1, tokens]
      this.counts.set(key, used)
      return [tokens - used, tokens]
    }
    this.counts.set(key, used)
    return [used, tokens]
  }

  eval = this.evalsha
  get = async () => null
  set = async () => 'OK'
}

const identity = `0x${'a1'.repeat(32)}`

function setup(): { fake: LimiterRedis; cache: Map<string, number>; limiters: Limiters } {
  const fake = new LimiterRedis()
  const cache = new Map<string, number>()
  const store: Store = { redis: fake as unknown as StoreRedis, prefix: 'moi:t:' }
  return { fake, cache, limiters: makeLimiters(store, cache) }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('makeLimiters', () => {
  it('sets 30 a minute per address and 10 per identity (sliding), 60 approvals per gift (fixed), under the store prefix', async () => {
    const { fake, limiters } = setup()
    expect(await checkLimits(limiters, { clientKey: '203.0.113.7', identityHash: identity, giftKey: '84532:46' })).toBe('ok')
    const [client, id, gift] = fake.calls
    expect(client?.keys[0]).toMatch(/^moi:t:rl:ip:203\.0\.113\.7:\d+$/)
    expect([client?.args[0], client?.args[2]]).toEqual([30, 60_000])
    expect(id?.keys[0]).toMatch(new RegExp(`^moi:t:rl:id:${identity}:\\d+$`))
    expect([id?.args[0], id?.args[2]]).toEqual([10, 60_000])
    expect(gift?.keys).toEqual([expect.stringMatching(/^moi:t:rl:gift:84532:46:\d+$/)])
    expect(gift?.args).toEqual([60, 60_000, 1])
    expect(LIMITS).toEqual({
      clientPerMinute: 30,
      clientAggregatePerMinute: 120,
      clientIpv4AggregatePerMinute: 600,
      identityPerMinute: 10,
      giftApprovalsPerMinute: 60,
      sendPerMinute: 12,
    })
  })

  it('sets 12 sends a minute per address (sliding), under its own key, and leaves the request ceiling alone', async () => {
    const { fake, limiters } = setup()
    const k = { clientKey: '203.0.113.7', aggregateKey: '203.0.113.0/24', counting: 'send' } as const
    expect(await checkLimits(limiters, k)).toBe('ok')
    const [send, aggregate] = fake.calls
    expect(fake.calls).toHaveLength(2)
    expect(send?.keys[0]).toMatch(/^moi:t:rl:send:203\.0\.113\.7:\d+$/)
    expect([send?.args[0], send?.args[2]]).toEqual([12, 60_000])
    expect(aggregate?.keys[0]).toMatch(/^moi:t:rl:net:203\.0\.113\.0\/24:\d+$/)
    for (let i = 1; i < 12; i += 1) expect(await checkLimits(limiters, k)).toBe('ok')
    expect(await checkLimits(limiters, k)).toBe('limited')
    // The same address still has its whole request ceiling: a blocked sender can still claim.
    expect(await checkLimits(limiters, { clientKey: '203.0.113.7' })).toBe('ok')
  })

  it('counts an IPv6 caller on its /64 at 30 and then on its /48 at 120 a minute, both sliding', async () => {
    const { fake, limiters } = setup()
    const k = { clientKey: '2001:db8:abcd:12::/64', aggregateKey: '2001:db8:abcd::/48' }
    expect(await checkLimits(limiters, k)).toBe('ok')
    const [address, aggregate] = fake.calls
    expect(address?.keys[0]).toMatch(/^moi:t:rl:ip:2001:db8:abcd:12::\/64:\d+$/)
    expect(aggregate?.keys[0]).toMatch(/^moi:t:rl:net:2001:db8:abcd::\/48:\d+$/)
    expect([aggregate?.args[0], aggregate?.args[2]]).toEqual([120, 60_000])
  })

  it('counts an IPv4 caller on its address at 30 and then on its /24 at 600 a minute, both sliding', async () => {
    const { fake, limiters } = setup()
    expect(await checkLimits(limiters, { clientKey: '203.0.113.7', aggregateKey: '203.0.113.0/24' })).toBe('ok')
    const [address, aggregate] = fake.calls
    expect(address?.keys[0]).toMatch(/^moi:t:rl:ip:203\.0\.113\.7:\d+$/)
    expect([address?.args[0], address?.args[2]]).toEqual([30, 60_000])
    expect(aggregate?.keys[0]).toMatch(/^moi:t:rl:net:203\.0\.113\.0\/24:\d+$/)
    expect([aggregate?.args[0], aggregate?.args[2]]).toEqual([600, 60_000])
  })

  it('a carrier /24: 600 requests a minute from 20 addresses pass and the 601st is limited; one address still stops at 30', async () => {
    const { limiters } = setup()
    const net = '198.51.100.0/24'
    const answers: string[] = []
    for (let n = 0; n < 20; n += 1) {
      for (let i = 0; i < 30; i += 1) answers.push(await checkLimits(limiters, { clientKey: `198.51.100.${n + 1}`, aggregateKey: net }))
    }
    expect(answers.every((a) => a === 'ok')).toBe(true)
    expect(await checkLimits(limiters, { clientKey: '198.51.100.21', aggregateKey: net })).toBe('limited')
    const solo = setup()
    for (let i = 0; i < 30; i += 1) await checkLimits(solo.limiters, { clientKey: '198.51.100.1', aggregateKey: net })
    expect(await checkLimits(solo.limiters, { clientKey: '198.51.100.1', aggregateKey: net })).toBe('limited')
  })

  it('refuses a cache that is not a Map', () => {
    const store: Store = { redis: new LimiterRedis() as unknown as StoreRedis, prefix: 'moi:t:' }
    expect(() => makeLimiters(store, {} as Map<string, number>)).toThrow(TypeError)
  })
})

describe('checkLimits', () => {
  it('limited: the 11th request from one identity in a minute, then blocked from the caller-owned cache', async () => {
    const { fake, cache, limiters } = setup()
    const answers = []
    for (let i = 0; i < 11; i += 1) answers.push(await checkLimits(limiters, { clientKey: '203.0.113.7', identityHash: identity }))
    expect(answers.filter((a) => a === 'ok')).toHaveLength(10)
    expect(answers[10]).toBe('limited')
    expect([...cache.keys()]).toEqual([`moi:t:rl:id:${identity}`])
    const callsBefore = fake.calls.length
    expect(await checkLimits(limiters, { clientKey: '203.0.113.8', identityHash: identity })).toBe('limited')
    expect(fake.calls.length).toBe(callsBefore + 1)
  })

  it('store_unavailable on a timeout, which the library itself would have passed', async () => {
    vi.useFakeTimers()
    const { fake, limiters } = setup()
    fake.mode = 'hang'
    const raw = limiters.client.limit('ip:203.0.113.7')
    const ours = checkLimits(limiters, { clientKey: '203.0.113.7' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await raw).toMatchObject({ success: true, reason: 'timeout' })
    expect(await ours).toBe('store_unavailable')
  })

  it.each(['throw', 'null'] as const)('store_unavailable when the store answers with %s', async (mode) => {
    const { fake, limiters } = setup()
    fake.mode = mode
    expect(await checkLimits(limiters, { clientKey: '203.0.113.7' })).toBe('store_unavailable')
  })

  it('stops at the first refusal, so an over-limit address spends no identity or gift allowance', async () => {
    const calls: string[] = []
    const limiter = (name: string, success: boolean, reason?: 'cacheBlock'): Limiter => ({
      limit: async (identifier: string) => {
        calls.push(`${name} ${identifier}`)
        return { success, limit: 1, remaining: 0, reset: 0, pending: Promise.resolve(), reason }
      },
    })
    const limiters = {
      client: limiter('client', false, 'cacheBlock'),
      clientAggregate: limiter('aggregate', true),
      clientIpv4Aggregate: limiter('ipv4 aggregate', true),
      identity: limiter('id', true),
      gift: limiter('gift', true),
      send: limiter('send', true),
    }
    const k = { clientKey: '2001:db8::/64', aggregateKey: '2001:db8::/48', identityHash: identity, giftKey: '84532:46' }
    expect(await checkLimits(limiters, k)).toBe('limited')
    expect(calls).toEqual(['client ip:2001:db8::/64'])
  })

  it('a /48 over its ceiling stops before the identity and the gift are counted', async () => {
    const calls: string[] = []
    const limiter = (name: string, success: boolean): Limiter => ({
      limit: async (identifier: string) => {
        calls.push(`${name} ${identifier}`)
        return { success, limit: 1, remaining: 0, reset: 0, pending: Promise.resolve() }
      },
    })
    const limiters = {
      client: limiter('client', true),
      clientAggregate: limiter('aggregate', false),
      clientIpv4Aggregate: limiter('ipv4 aggregate', true),
      identity: limiter('id', true),
      gift: limiter('gift', true),
      send: limiter('send', false),
    }
    const k = { clientKey: '2001:db8::/64', aggregateKey: '2001:db8::/48', identityHash: identity, giftKey: '84532:46' }
    expect(await checkLimits(limiters, k)).toBe('limited')
    expect(calls).toEqual(['client ip:2001:db8::/64', 'aggregate net:2001:db8::/48'])
    calls.length = 0
    expect(await checkLimits(limiters, { clientKey: '203.0.113.7', aggregateKey: '203.0.113.0/24' })).toBe('ok')
    expect(calls).toEqual(['client ip:203.0.113.7', 'ipv4 aggregate net:203.0.113.0/24'])
    calls.length = 0
    // An address over its send ceiling stops before the block around it is counted.
    expect(await checkLimits(limiters, { clientKey: '203.0.113.7', aggregateKey: '203.0.113.0/24', counting: 'send' })).toBe('limited')
    expect(calls).toEqual(['send send:203.0.113.7'])
  })

  it.each([
    ['a forwarded list as the client key', { clientKey: '203.0.113.7, 10.0.0.1' }],
    ['a full IPv6 address instead of its /64', { clientKey: '2001:db8::1' }],
    ['a /64 given as the aggregate key', { clientKey: '2001:db8::/64', aggregateKey: '2001:db8::/64' }],
    ['a full IPv4 address as the aggregate key', { clientKey: '203.0.113.7', aggregateKey: '203.0.113.7' }],
    ['an IPv4 /24 that is not cut to its block', { clientKey: '203.0.113.7', aggregateKey: '203.0.113.7/24' }],
    ['an email as identity', { clientKey: '203.0.113.7', identityHash: 'alice@example.com' }],
    ['a gift id without its chain', { clientKey: '203.0.113.7', giftKey: '46' }],
    ['a padded chain id', { clientKey: '203.0.113.7', giftKey: '084532:46' }],
    ['a ceiling that does not exist', { clientKey: '203.0.113.7', counting: 'claim' as unknown as 'send' }],
  ])('throws before any request on %s', async (_, k) => {
    const { fake, limiters } = setup()
    await expect(checkLimits(limiters, k)).rejects.toThrow(TypeError)
    expect(fake.calls).toHaveLength(0)
  })
})
