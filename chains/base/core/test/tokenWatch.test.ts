// Not covered here: Upstash and a live token. A fake Redis runs the watch's own scripts and a fake client answers
// each read, so this file proves which values are watched, that a policy, pause, vault or seize-exemption change
// or a short vault holds the token until a review, that a multiplier change only pauses pricing and lifts itself
// once the feed catches up, and that failures refuse. review-token.ts and prove-send run the same code against
// Base Sepolia, Base mainnet and the real store.
import { getAddress, keccak256, toHex, type Address } from 'viem'
import { describe, expect, it } from 'vitest'
import type { ChainReader } from '../src/chain.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import type { Store, StoreRedis } from '../src/store.ts'
import {
  SEIZE_EXEMPT_SCOPE,
  TOKEN_WATCH_SCRIPTS,
  WATCHED_SCOPES,
  checkToken,
  holdKey,
  priceFeedFor,
  pricingKey,
  readHold,
  readPricingHold,
  readReviewed,
  recordReview,
  reviewedKey,
  type TokenWatchDeps,
  type WatchedScope,
} from '../src/tokenWatch.ts'

const SEPOLIA = 84532
const MAINNET = 8453
const sepoliaToken: Address = '0xb2000000000000000000003885BfE5E8e724848a'
const nvda = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')
if (nvda === undefined) throw new Error('NVDA is a launch stock')
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const BLOCK = 7_000n
const T0 = 1_900_000_000n
const WAD = 10n ** 18n
const P = 'moi:t:'
// Block n is stamped T0 + n seconds, so chain time moves with the block number.
const at = (number: bigint) => ({ number, timestamp: T0 + number })

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly failing = new Set<string>()

  eval = async (script: string, keys: string[], args: unknown[]) => {
    if (this.failing.has('eval')) throw new Error('The operation was aborted due to timeout')
    const [first = '', second = '', third = ''] = keys
    if (script === TOKEN_WATCH_SCRIPTS.review) {
      const previous = this.strings.get(second)
      this.strings.set(first, String(args[0]))
      this.strings.delete(second)
      this.strings.delete(third)
      return previous ?? ''
    }
    if (script === TOKEN_WATCH_SCRIPTS.lift) {
      if (this.strings.get(first) !== args[0] || this.strings.get(second) !== args[1]) return 'changed'
      this.strings.set(first, String(args[2]))
      this.strings.delete(second)
      return 'lifted'
    }
    throw new Error('ERR unknown script')
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => {
    if (this.failing.has('get')) throw new Error('The operation was aborted due to timeout')
    return this.strings.get(key) ?? null
  }

  set = async (key: string, value: string, opts?: { nx?: boolean }) => {
    if (this.failing.has('set')) throw new Error('The operation was aborted due to timeout')
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }
}

type World = {
  chainId: number
  policyIds: Record<WatchedScope, bigint>
  paused: boolean
  uiMultiplier: bigint
  newUIMultiplier: bigint
  effectiveAt: bigint
  blocked: Record<WatchedScope, boolean>
  balance: bigint
  owed: bigint
  feedUpdatedAt: bigint
  failRead?: boolean
  failFeed?: boolean
  reads: Array<{ functionName: string; blockNumber?: bigint }>
}

function world(more: Partial<World> = {}): World {
  return {
    chainId: SEPOLIA,
    policyIds: { sender: 11n, receiver: 12n, executor: 13n, seizeExempt: 14n },
    paused: false,
    uiMultiplier: WAD,
    newUIMultiplier: WAD,
    effectiveAt: 0n,
    blocked: { sender: false, receiver: false, executor: false, seizeExempt: false },
    balance: 5_000n,
    owed: 5_000n,
    feedUpdatedAt: T0,
    reads: [],
    ...more,
  }
}

function client(w: World): ChainReader {
  const scopeOf = (hash: unknown) => (Object.keys(WATCHED_SCOPES) as WatchedScope[]).find((s) => WATCHED_SCOPES[s] === hash)
  const readContract = async ({ functionName, args = [], blockNumber }: { functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
    w.reads.push({ functionName, blockNumber })
    if (w.failRead === true) throw new Error('HTTP request failed. Status: 429')
    switch (functionName) {
      case 'policyId':
        return w.policyIds[scopeOf(args[0]) as WatchedScope]
      case 'isPaused':
        return w.paused
      case 'uiMultiplier':
        return w.uiMultiplier
      case 'newUIMultiplier':
        return w.newUIMultiplier
      case 'effectiveAt':
        return w.effectiveAt
      case 'isAuthorized': {
        const scope = (Object.keys(w.policyIds) as WatchedScope[]).find((s) => w.policyIds[s] === args[0])
        return scope === undefined ? false : !w.blocked[scope]
      }
      case 'balanceOf':
        return w.balance
      case 'liabilities':
        return w.owed
      case 'latestRoundData':
        if (w.failFeed === true) throw new Error('HTTP request failed. Status: 429')
        return [9n, 15_000_000_000n, w.feedUpdatedAt, w.feedUpdatedAt, 9n]
      default:
        throw new Error(`unexpected read ${functionName}`)
    }
  }
  return { chain: { id: w.chainId }, getChainId: async () => w.chainId, readContract } as unknown as ChainReader
}

function setup(more: Partial<World> = {}, onVault: Address | null = vault) {
  const w = world(more)
  const redis = new FakeRedis()
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: P }
  const deps: TokenWatchDeps = { client: client(w), chainId: w.chainId, vault: onVault, store }
  return { w, redis, store, deps }
}

// A Base mainnet launch stock, the only kind with a price feed on its own chain.
function mainnetSetup(more: Partial<World> = {}) {
  return { ...setup({ chainId: MAINNET, ...more }, null), token: nvda?.token as Address }
}

describe('the token watch keys and scopes', () => {
  it('live under the token hash tag, apart from every gift key', () => {
    const store: Store = { redis: new FakeRedis() as unknown as StoreRedis, prefix: P }
    const tag = `${P}token:{t:${SEPOLIA}:${sepoliaToken.toLowerCase()}}`
    expect(reviewedKey(store, SEPOLIA, sepoliaToken)).toBe(`${tag}:reviewed`)
    expect(holdKey(store, SEPOLIA, getAddress(sepoliaToken.toLowerCase()))).toBe(`${tag}:hold`)
    expect(pricingKey(store, SEPOLIA, sepoliaToken)).toBe(`${tag}:pricing`)
    expect(() => holdKey(store, 0, sepoliaToken)).toThrow(TypeError)
    expect(() => holdKey(store, SEPOLIA, '0x1234' as Address)).toThrow(TypeError)
  })

  it('reads the seize exemption under keccak256 of its name, so it never silently reads policy 0', () => {
    expect(SEIZE_EXEMPT_SCOPE).toBe(keccak256(toHex('SEIZE_EXEMPT_POLICY')))
    expect(Object.keys(WATCHED_SCOPES)).toEqual(['sender', 'receiver', 'executor', 'seizeExempt'])
  })

  it('finds a price feed only for a launch stock on Base mainnet', () => {
    expect(priceFeedFor(MAINNET, nvda?.token as Address)).toBe(nvda?.feed)
    expect(priceFeedFor(SEPOLIA, nvda?.token as Address)).toBeUndefined()
    expect(priceFeedFor(MAINNET, sepoliaToken)).toBeUndefined()
  })
})

describe('checkToken: the full hold', () => {
  it('under_review with no reviewed snapshot, and holds the token', async () => {
    const { deps, store } = setup()
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('under_review')
    expect(await readHold(store, SEPOLIA, sepoliaToken)).toEqual({ reason: 'no_review', block: BLOCK, changed: [] })
  })

  it('ok once reviewed, with every read at the given block and the vault asked under all four scopes', async () => {
    const { deps, w } = setup()
    expect((await recordReview(deps, sepoliaToken, BLOCK - 5n)).kind).toBe('recorded')
    w.reads = []
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('ok')
    expect(new Set(w.reads.map((r) => r.blockNumber))).toEqual(new Set([BLOCK]))
    expect(w.reads.map((r) => r.functionName).sort()).toEqual(
      [
        'balanceOf',
        'effectiveAt',
        ...Array(4).fill('isAuthorized'),
        'isPaused',
        'liabilities',
        'newUIMultiplier',
        ...Array(4).fill('policyId'),
        'uiMultiplier',
      ].sort(),
    )
  })

  const full: Array<[string, Partial<World>]> = [
    ['policyId.sender', { policyIds: { sender: 99n, receiver: 12n, executor: 13n, seizeExempt: 14n } }],
    ['policyId.receiver', { policyIds: { sender: 11n, receiver: 99n, executor: 13n, seizeExempt: 14n } }],
    ['policyId.executor', { policyIds: { sender: 11n, receiver: 12n, executor: 99n, seizeExempt: 14n } }],
    ['policyId.seizeExempt', { policyIds: { sender: 11n, receiver: 12n, executor: 13n, seizeExempt: 99n } }],
    ['paused', { paused: true }],
    ['vaultAllowed.sender', { blocked: { sender: true, receiver: false, executor: false, seizeExempt: false } }],
    ['vaultAllowed.receiver', { blocked: { sender: false, receiver: true, executor: false, seizeExempt: false } }],
    ['vaultAllowed.executor', { blocked: { sender: false, receiver: false, executor: true, seizeExempt: false } }],
    // The vault made seizable, before any seizure has touched its balance.
    ['vaultAllowed.seizeExempt', { blocked: { sender: false, receiver: false, executor: false, seizeExempt: true } }],
  ]

  it.each(full)('a change in %s holds the token until a review records the new state', async (field, change) => {
    const { deps, w, store } = setup()
    await recordReview(deps, sepoliaToken, BLOCK)
    const reviewed = { ...w }
    Object.assign(w, change)
    expect(await checkToken(deps, sepoliaToken, at(BLOCK + 1n))).toBe('under_review')
    const hold = await readHold(store, SEPOLIA, sepoliaToken)
    expect(hold).toMatchObject({ reason: 'changed', block: BLOCK + 1n })
    expect(hold === 'store_unavailable' ? [] : hold?.changed).toContain(field)
    // Undoing the change does not lift the hold: only a human review does.
    Object.assign(w, { ...reviewed, reads: w.reads })
    expect(await checkToken(deps, sepoliaToken, at(BLOCK + 2n))).toBe('under_review')
    Object.assign(w, change)
    expect(await recordReview(deps, sepoliaToken, BLOCK + 3n)).toMatchObject({ kind: 'recorded', clearedHold: { reason: 'changed' } })
    expect(await checkToken(deps, sepoliaToken, at(BLOCK + 4n))).toBe('ok')
  })

  it('a full-hold change on a mainnet stock still needs a review, even with a feed to wait for', async () => {
    const { deps, w, token } = mainnetSetup()
    await recordReview(deps, token, BLOCK)
    w.policyIds = { ...w.policyIds, seizeExempt: 200n }
    w.uiMultiplier = 2n * WAD
    expect(await checkToken(deps, token, at(BLOCK + 1n))).toBe('under_review')
    w.feedUpdatedAt = T0 + BLOCK + 5n
    expect(await checkToken(deps, token, at(BLOCK + 9n))).toBe('under_review')
  })

  it('reserve_short: the vault holds one raw unit less than its open gifts owe; exactly enough is ok', async () => {
    const { deps, w, store } = setup()
    await recordReview(deps, sepoliaToken, BLOCK)
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('ok')
    w.balance = w.owed - 1n
    expect(await checkToken(deps, sepoliaToken, at(BLOCK + 1n))).toBe('under_review')
    expect(await readHold(store, SEPOLIA, sepoliaToken)).toEqual({ reason: 'reserve_short', block: BLOCK + 1n, changed: [] })
  })

  it('keeps the first reason when a second check would hold the token again', async () => {
    const { deps, w, store } = setup()
    await recordReview(deps, sepoliaToken, BLOCK)
    w.paused = true
    await checkToken(deps, sepoliaToken, at(BLOCK + 1n))
    w.balance = 0n
    expect(await checkToken(deps, sepoliaToken, at(BLOCK + 2n))).toBe('under_review')
    expect(await readHold(store, SEPOLIA, sepoliaToken)).toMatchObject({ reason: 'changed', changed: ['paused'] })
  })

  it('with no vault on the chain, reads no vault authorization or reserve, and a vault appearing later holds the token', async () => {
    const { deps, w, store } = setup({}, null)
    await recordReview(deps, sepoliaToken, BLOCK)
    w.reads = []
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('ok')
    expect(w.reads.map((r) => r.functionName)).not.toContain('isAuthorized')
    expect(w.reads.map((r) => r.functionName)).not.toContain('liabilities')
    expect(await checkToken({ ...deps, vault }, sepoliaToken, at(BLOCK + 1n))).toBe('under_review')
    expect(await readHold(store, SEPOLIA, sepoliaToken)).toMatchObject({ reason: 'changed', changed: expect.arrayContaining(['vault']) })
  })

  it('a snapshot reviewed for another chain, an older version, or that does not parse holds the token; a review mends it', async () => {
    const { deps, redis, store } = setup()
    await recordReview(deps, sepoliaToken, BLOCK)
    const key = reviewedKey(store, SEPOLIA, sepoliaToken)
    const good = redis.strings.get(key) as string
    redis.strings.set(key, good.replace(`"chainId":${SEPOLIA}`, '"chainId":8453'))
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('under_review')
    expect(await readHold(store, SEPOLIA, sepoliaToken)).toMatchObject({ reason: 'unreadable_review' })
    redis.strings.set(key, good.replace('"v":2', '"v":1'))
    expect(await readReviewed(store, SEPOLIA, sepoliaToken)).toBe('unreadable')
    redis.strings.set(key, '{"v":2')
    expect(await recordReview(deps, sepoliaToken, BLOCK + 1n)).toMatchObject({ kind: 'recorded', previous: 'unreadable' })
    expect(await checkToken(deps, sepoliaToken, at(BLOCK + 2n))).toBe('ok')
  })

  it('refuses without a hold when the chain cannot answer or reports another chain id', async () => {
    const { deps, w, store } = setup()
    await recordReview(deps, sepoliaToken, BLOCK)
    w.failRead = true
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('upstream_error')
    w.failRead = false
    w.chainId = MAINNET
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('upstream_error')
    expect(await readHold(store, SEPOLIA, sepoliaToken)).toBeUndefined()
  })

  it('store_unavailable when the store cannot be read; a hold that cannot be written still refuses', async () => {
    const { deps, redis, w } = setup()
    await recordReview(deps, sepoliaToken, BLOCK)
    redis.failing.add('get')
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('store_unavailable')
    redis.failing.delete('get')
    redis.failing.add('set')
    w.paused = true
    expect(await checkToken(deps, sepoliaToken, at(BLOCK))).toBe('under_review')
  })
})

describe('checkToken: the pricing hold on a multiplier change', () => {
  it('a dividend-style instant uiMultiplier tick holds pricing only, and lifts once the feed updates after it', async () => {
    const { deps, w, store, token } = mainnetSetup({ feedUpdatedAt: T0 + BLOCK - 100n })
    await recordReview(deps, token, BLOCK)
    // The deprecated instant setter: the multiplier moves and effectiveAt stays 0.
    w.uiMultiplier = 1_000_500_389_301_980_219n
    w.newUIMultiplier = w.uiMultiplier
    expect(await checkToken(deps, token, at(BLOCK + 10n))).toBe('pricing_hold')
    expect(await readHold(store, MAINNET, token)).toBeUndefined()
    expect(await readPricingHold(store, MAINNET, token)).toMatchObject({ since: T0 + BLOCK + 10n, block: BLOCK + 10n })
    // A feed answer from the very second the change was seen may still carry the old multiplier.
    w.feedUpdatedAt = T0 + BLOCK + 10n
    expect(await checkToken(deps, token, at(BLOCK + 20n))).toBe('pricing_hold')
    w.feedUpdatedAt = T0 + BLOCK + 11n
    expect(await checkToken(deps, token, at(BLOCK + 20n))).toBe('ok')
    expect(await readPricingHold(store, MAINNET, token)).toBeUndefined()
    expect(await readReviewed(store, MAINNET, token)).toMatchObject({ block: BLOCK + 20n, state: { uiMultiplier: w.uiMultiplier } })
    expect(await checkToken(deps, token, at(BLOCK + 21n))).toBe('ok')
  })

  it('a scheduled split holds pricing at the schedule and again when it takes effect, never needing a review', async () => {
    const { deps, w, token } = mainnetSetup({ feedUpdatedAt: T0 })
    await recordReview(deps, token, BLOCK)
    w.newUIMultiplier = 2n * WAD
    w.effectiveAt = T0 + BLOCK + 500n
    expect(await checkToken(deps, token, at(BLOCK + 1n))).toBe('pricing_hold')
    w.feedUpdatedAt = T0 + BLOCK + 2n
    expect(await checkToken(deps, token, at(BLOCK + 3n))).toBe('ok')
    w.uiMultiplier = 2n * WAD
    expect(await checkToken(deps, token, at(BLOCK + 501n))).toBe('pricing_hold')
    w.feedUpdatedAt = T0 + BLOCK + 502n
    expect(await checkToken(deps, token, at(BLOCK + 503n))).toBe('ok')
  })

  it('a second change before the feed catches up starts the wait again from the later time', async () => {
    const { deps, w, store, token } = mainnetSetup({ feedUpdatedAt: T0 })
    await recordReview(deps, token, BLOCK)
    w.uiMultiplier = WAD + 1n
    expect(await checkToken(deps, token, at(BLOCK + 10n))).toBe('pricing_hold')
    w.uiMultiplier = WAD + 2n
    expect(await checkToken(deps, token, at(BLOCK + 30n))).toBe('pricing_hold')
    expect(await readPricingHold(store, MAINNET, token)).toMatchObject({ since: T0 + BLOCK + 30n })
    w.feedUpdatedAt = T0 + BLOCK + 20n
    expect(await checkToken(deps, token, at(BLOCK + 40n))).toBe('pricing_hold')
    w.feedUpdatedAt = T0 + BLOCK + 31n
    expect(await checkToken(deps, token, at(BLOCK + 40n))).toBe('ok')
  })

  it('a feed answer dated after the block never lifts the hold', async () => {
    const { deps, w, token } = mainnetSetup({ feedUpdatedAt: T0 })
    await recordReview(deps, token, BLOCK)
    w.uiMultiplier = WAD + 1n
    await checkToken(deps, token, at(BLOCK + 10n))
    w.feedUpdatedAt = T0 + BLOCK + 50n
    expect(await checkToken(deps, token, at(BLOCK + 20n))).toBe('pricing_hold')
  })

  it('a token with no feed on its chain has nothing to wait for, so a multiplier change needs a review', async () => {
    const { deps, w, store } = setup()
    await recordReview(deps, sepoliaToken, BLOCK)
    w.uiMultiplier = 3n * WAD
    w.newUIMultiplier = 3n * WAD
    expect(await checkToken(deps, sepoliaToken, at(BLOCK + 1n))).toBe('under_review')
    expect(await readHold(store, SEPOLIA, sepoliaToken)).toMatchObject({ reason: 'changed', changed: ['uiMultiplier', 'newUIMultiplier'] })
  })

  it('a review lifts a pricing hold too, and a lift never overwrites a review made in between', async () => {
    const { deps, w, store, redis, token } = mainnetSetup({ feedUpdatedAt: T0 })
    await recordReview(deps, token, BLOCK)
    w.uiMultiplier = WAD + 1n
    expect(await checkToken(deps, token, at(BLOCK + 1n))).toBe('pricing_hold')
    expect((await recordReview(deps, token, BLOCK + 2n)).kind).toBe('recorded')
    expect(await readPricingHold(store, MAINNET, token)).toBeUndefined()
    expect(await checkToken(deps, token, at(BLOCK + 3n))).toBe('ok')
    // The lift script refuses when the snapshot it read is no longer the stored one.
    const reviewed = reviewedKey(store, MAINNET, token)
    expect(await redis.eval(TOKEN_WATCH_SCRIPTS.lift, [reviewed, pricingKey(store, MAINNET, token)], ['stale', '', 'next'])).toBe('changed')
    expect(redis.strings.get(reviewed)).not.toBe('next')
  })

  it('upstream_error when the feed cannot be read, with the pricing hold kept', async () => {
    const { deps, w, store, token } = mainnetSetup({ feedUpdatedAt: T0 })
    await recordReview(deps, token, BLOCK)
    w.uiMultiplier = WAD + 1n
    await checkToken(deps, token, at(BLOCK + 1n))
    w.failFeed = true
    expect(await checkToken(deps, token, at(BLOCK + 2n))).toBe('upstream_error')
    expect(await readPricingHold(store, MAINNET, token)).toMatchObject({ since: T0 + BLOCK + 1n })
  })
})

describe('recordReview', () => {
  it('stores what the chain says at the block, returns the old snapshot, and lifts the hold in one step', async () => {
    const { deps, w, store } = setup()
    await checkToken(deps, sepoliaToken, at(BLOCK))
    const first = await recordReview(deps, sepoliaToken, BLOCK + 1n)
    expect(first).toMatchObject({ kind: 'recorded', previous: undefined, clearedHold: { reason: 'no_review' } })
    w.uiMultiplier = 2n * WAD
    w.newUIMultiplier = 2n * WAD
    const second = await recordReview(deps, sepoliaToken, BLOCK + 2n)
    if (second.kind !== 'recorded') throw new Error('expected a review')
    expect(second.previous).toMatchObject({ block: BLOCK + 1n, state: { uiMultiplier: WAD } })
    expect(second.clearedHold).toBeUndefined()
    expect(await readReviewed(store, SEPOLIA, sepoliaToken)).toEqual({
      chainId: SEPOLIA,
      token: sepoliaToken,
      block: BLOCK + 2n,
      state: {
        vault,
        policyIds: { sender: 11n, receiver: 12n, executor: 13n, seizeExempt: 14n },
        paused: false,
        uiMultiplier: 2n * WAD,
        newUIMultiplier: 2n * WAD,
        effectiveAt: 0n,
        vaultAllowed: { sender: true, receiver: true, executor: true, seizeExempt: true },
      },
    })
  })

  it('records nothing when the chain cannot answer, and settles a lost reply by reading the snapshot back', async () => {
    const { deps, w, redis, store } = setup()
    w.failRead = true
    expect(await recordReview(deps, sepoliaToken, BLOCK)).toEqual({ kind: 'upstream_error' })
    expect(await readReviewed(store, SEPOLIA, sepoliaToken)).toBeUndefined()
    w.failRead = false
    redis.failing.add('eval')
    expect(await recordReview(deps, sepoliaToken, BLOCK)).toEqual({ kind: 'store_unavailable' })
    const landed = redis.eval
    redis.failing.delete('eval')
    redis.eval = async (script: string, keys: string[], args: unknown[]) => {
      await landed(script, keys, args)
      throw new Error('fetch failed')
    }
    expect(await recordReview(deps, sepoliaToken, BLOCK)).toMatchObject({ kind: 'recorded' })
  })
})
