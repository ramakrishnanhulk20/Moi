// Not covered here: a real store, Next.js itself, the refund keepers' own work, the outside monitor that reads the
// health route, or a browser. The health route, both keeper routes, the escrow frame, the BNB keeper handler and the
// server helper are the real ones; the store is a stand-in held in memory, each chain's deps are stand-ins, and each
// keeper part answers as a test sets it. This file proves what /api/keeper-health answers for no value, a fresh value,
// a value 48 hours and one second old and a store that fails; that each keeper route records its chain's run only when
// every part ran and finished, without a store failure changing its own answer; and that the browser helper reads the route once
// per tab and again on focus at most once a minute, retries a failed read, judges the answer's age at each render, believes
// only an answer in its shape, and never promises anything in a server render. What each page
// line says is in landing.test.ts, giftDeadEnds.test.ts, vaultGiftPage.test.ts, vaultSent.test.ts and vaultSentRow.test.ts.
import { currentVault } from '@moi/escrow/registry'
import type { Store, StoreRedis } from '@moi/base/store'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Address } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KEEPER_CHAINS, KEEPER_FRESH_SECONDS, keeperOkKey, readKeeperHealth } from '../src/server/keeperHealth.ts'

const state = vi.hoisted(() => {
  // A whole keeper run as the cores answer it: one gift refunded, one left to its sender below the floor by design.
  const report = (skipped: ReadonlyArray<{ giftId: bigint; reason: string }> = [{ giftId: 1n, reason: 'below_floor' }]) => ({
    ran: true,
    scanned: 3,
    valuations: 2,
    refunded: [{ giftId: 2n, hash: `0x${'ab'.repeat(32)}` }],
    skipped,
    cursorBefore: 1n,
    cursorAfter: 4n,
  })
  return {
    report,
    baseDeps: null as unknown,
    bnbDeps: null as unknown,
    baseAlarm: { kind: 'up_to_date', nextBlock: 5n } as unknown,
    bnbAlarm: { kind: 'up_to_date', nextBlock: 5n } as unknown,
    healthStore: null as unknown,
    chains: [84532, 8453] as number[],
    firstRun: (_chainId: number): unknown => ({ ...report(), nonce: 'settled' }),
    escrowRun: report() as unknown,
    bnbRun: report() as unknown,
  }
})

vi.mock('server-only', () => ({}))
vi.mock('@/server/escrow/frame.ts', () => import('../src/server/escrow/frame.ts'))
vi.mock('@/server/escrow/bnbAlarm.ts', () => import('../src/server/escrow/bnbAlarm.ts'))
vi.mock('@/server/http.ts', () => import('../src/server/http.ts'))
vi.mock('@/server/keeperHealth.ts', () => import('../src/server/keeperHealth.ts'))
vi.mock('@/server/escrow/baseDeps.ts', () => ({ baseEscrowDeps: async () => state.baseDeps }))
vi.mock('@/server/escrow/bnbDeps.ts', () => ({ bnbDeps: async () => state.bnbDeps }))
vi.mock('@/server/deps.ts', () => ({ serverDeps: async () => ({ keeper: 'first vault keeper', chains: state.chains }) }))
vi.mock('@moi/base/keeper', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runKeeper: async (_deps: unknown, options: { chainId: number }) => state.firstRun(options.chainId),
}))
vi.mock('@moi/base/escrow/keeper', async (importOriginal) => ({ ...(await importOriginal<object>()), runBaseEscrowKeeper: async () => state.escrowRun }))
vi.mock('@moi/bnb/escrow/keeper', async (importOriginal) => ({ ...(await importOriginal<object>()), runBnbEscrowKeeper: async () => state.bnbRun }))
vi.mock('@/server/escrow/baseAlarm.ts', () => ({ runBaseAlarm: async () => state.baseAlarm }))
vi.mock('../src/server/escrow/purchaseAlarm.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), runPurchaseAlarm: async () => state.bnbAlarm }))
// The health route builds its own store from the settings; here that store is the stand-in a test sets.
vi.mock('@moi/base/store', async (importOriginal) => ({ ...(await importOriginal<object>()), makeStore: () => state.healthStore }))

// A test that sets `tab.open` runs the browser hook as a tab would: the first call subscribes, as a line does when it
// first shows, and every call reads the tab's own answer. Otherwise the hook is React's own.
const tab = vi.hoisted(() => ({ open: false, stop: null as (() => void) | null }))
vi.mock('react', async (importOriginal) => {
  const real = await importOriginal<typeof import('react')>()
  const useSyncExternalStore = <T,>(subscribe: (onChange: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T): T => {
    if (!tab.open) return real.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
    tab.stop ??= subscribe(() => undefined)
    return getSnapshot()
  }
  return { ...real, useSyncExternalStore }
})

const baseKeeper = await import('../src/app/api/base/keeper/route.ts')
const bnbKeeper = await import('../src/app/api/bnb/keeper/route.ts')

const BASE_VAULT = currentVault(8453)?.address as Address
const BNB_VAULT = currentVault(56)?.address as Address
const SECRET = 'c'.repeat(32)
const HOURS_48 = 172_800

class FakeRedis {
  readonly strings = new Map<string, string>()
  failGet = false
  failSet = false
  gets = 0

  async get(key: string): Promise<string | null> {
    this.gets += 1
    if (this.failGet) throw new Error('https://store.example/token unreachable')
    return this.strings.get(key) ?? null
  }

  async set(key: string, value: string): Promise<'OK'> {
    if (this.failSet) throw new Error('https://store.example/token unreachable')
    this.strings.set(key, value)
    return 'OK'
  }

  async eval(): Promise<unknown> {
    throw new Error('The fake store runs no scripts.')
  }
}

function fakeStore(): { redis: FakeRedis; store: Store } {
  const redis = new FakeRedis()
  return { redis, store: Object.freeze({ redis: redis as unknown as StoreRedis, prefix: 'moi:test:' }) }
}

const nowSeconds = () => Math.floor(Date.now() / 1000)

function baseDeps(store: Store) {
  return { client: 'base client', relayerDeps: 'base relayer', store, signatureLog: 'signature log', adapter: { chainId: 8453, vault: BASE_VAULT }, log: () => undefined }
}

function bnbDeps(store: Store) {
  const logs = { chain: { id: 56 }, getChainId: async () => 56 }
  return { keeper: { vault: BNB_VAULT, client: {}, history: {}, logs, relayer: {}, store, signatureLog: { entriesFor: async () => [] }, log: () => undefined } }
}

const cron = (chain: 'base' | 'bnb') => new Request(`https://moigift.site/api/${chain}/keeper`, { headers: { authorization: `Bearer ${SECRET}` } })

async function healthRoute() {
  // A fresh copy each time, so the minute the route reuses an answer for never carries from one test to the next.
  vi.resetModules()
  return import('../src/app/api/keeper-health/route.ts')
}

beforeEach(() => {
  state.baseAlarm = { kind: 'up_to_date', nextBlock: 5n }
  state.bnbAlarm = { kind: 'up_to_date', nextBlock: 5n }
  state.healthStore = null
  state.chains = [84532, 8453]
  state.firstRun = () => ({ ...state.report(), nonce: 'settled' })
  state.escrowRun = state.report()
  state.bnbRun = state.report()
  vi.stubEnv('CRON_SECRET', SECRET)
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://store.example')
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'store-token')
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('the health answer', () => {
  const NOW = 1_800_000_000

  it('lists Base, then BNB Chain, by key moi:<prefix>keeper:ok:<chainId>', () => {
    const { store } = fakeStore()
    expect(KEEPER_CHAINS).toEqual([8453, 56])
    expect(KEEPER_FRESH_SECONDS).toBe(HOURS_48)
    expect(keeperOkKey(store, 8453)).toBe('moi:test:keeper:ok:8453')
    expect(keeperOkKey(store, 56)).toBe('moi:test:keeper:ok:56')
  })

  it('answers not healthy for a chain whose keeper never recorded a clean run', async () => {
    const { store } = fakeStore()
    expect(await readKeeperHealth(store, NOW)).toEqual({
      kind: 'keeper_health',
      chains: [
        { chainId: 8453, lastOkAt: null, healthy: false },
        { chainId: 56, lastOkAt: null, healthy: false },
      ],
    })
  })

  it('answers healthy for a fresh run and up to exactly 48 hours, and not one second later', async () => {
    const { redis, store } = fakeStore()
    redis.strings.set(keeperOkKey(store, 8453), String(NOW - 60))
    redis.strings.set(keeperOkKey(store, 56), String(NOW - HOURS_48))
    expect((await readKeeperHealth(store, NOW)).chains).toEqual([
      { chainId: 8453, lastOkAt: NOW - 60, healthy: true },
      { chainId: 56, lastOkAt: NOW - HOURS_48, healthy: true },
    ])
    expect((await readKeeperHealth(store, NOW + 1)).chains).toEqual([
      { chainId: 8453, lastOkAt: NOW - 60, healthy: true },
      { chainId: 56, lastOkAt: NOW - HOURS_48, healthy: false },
    ])
  })

  it('counts a stored value that is not whole seconds as no value', async () => {
    const { redis, store } = fakeStore()
    for (const odd of ['', '-5', '1.5', '0x10', ' 17', '17 ', '1e9', '9'.repeat(16), 'yes']) {
      redis.strings.set(keeperOkKey(store, 8453), odd)
      expect((await readKeeperHealth(store, NOW)).chains[0], JSON.stringify(odd)).toEqual({ chainId: 8453, lastOkAt: null, healthy: false })
    }
  })

  it('answers every chain not healthy and says store_unavailable when the store fails or is missing', async () => {
    const { redis, store } = fakeStore()
    redis.strings.set(keeperOkKey(store, 8453), String(NOW))
    redis.failGet = true
    const failed = {
      kind: 'keeper_health',
      chains: [
        { chainId: 8453, lastOkAt: null, healthy: false },
        { chainId: 56, lastOkAt: null, healthy: false },
      ],
      code: 'store_unavailable',
    }
    expect(await readKeeperHealth(store, NOW)).toEqual(failed)
    expect(await readKeeperHealth(null, NOW)).toEqual(failed)
  })
})

describe('GET /api/keeper-health', () => {
  async function answer() {
    const route = await healthRoute()
    const response = await route.GET()
    return { status: response.status, cache: response.headers.get('cache-control'), type: response.headers.get('content-type'), body: (await response.json()) as Record<string, unknown> }
  }

  it('answers 200, cached for a minute, with not healthy on both chains when no keeper has run', async () => {
    const { store } = fakeStore()
    state.healthStore = store
    expect(await answer()).toEqual({
      status: 200,
      cache: 'public, max-age=60',
      type: 'application/json; charset=utf-8',
      body: { kind: 'keeper_health', chains: [{ chainId: 8453, lastOkAt: null, healthy: false }, { chainId: 56, lastOkAt: null, healthy: false }] },
    })
  })

  it('answers healthy for a fresh value and not healthy for one 48 hours and a second old, and reveals nothing else', async () => {
    const { redis, store } = fakeStore()
    state.healthStore = store
    const now = nowSeconds()
    redis.strings.set(keeperOkKey(store, 8453), String(now - 60))
    redis.strings.set(keeperOkKey(store, 56), String(now - HOURS_48 - 1))
    const { status, body } = await answer()
    expect(status).toBe(200)
    expect(body).toEqual({ kind: 'keeper_health', chains: [{ chainId: 8453, lastOkAt: now - 60, healthy: true }, { chainId: 56, lastOkAt: now - HOURS_48 - 1, healthy: false }] })
    expect(Object.keys(body).sort()).toEqual(['chains', 'kind'])
  })

  it('never answers 500: a failing store and missing store settings both answer 200, not healthy, store_unavailable', async () => {
    const { redis, store } = fakeStore()
    state.healthStore = store
    redis.strings.set(keeperOkKey(store, 56), String(nowSeconds()))
    redis.failGet = true
    const failing = await answer()
    expect(failing.status).toBe(200)
    expect(failing.cache).toBe('public, max-age=60')
    expect(failing.body).toEqual({ kind: 'keeper_health', chains: [{ chainId: 8453, lastOkAt: null, healthy: false }, { chainId: 56, lastOkAt: null, healthy: false }], code: 'store_unavailable' })
    expect(JSON.stringify(failing.body)).not.toContain('store.example')

    vi.stubEnv('UPSTASH_REDIS_REST_URL', '')
    const unset = await answer()
    expect(unset.status).toBe(200)
    expect(unset.body).toMatchObject({ code: 'store_unavailable', chains: [{ healthy: false }, { healthy: false }] })
  })

  it('reads the store at most once a minute however often it is asked', async () => {
    const { redis, store } = fakeStore()
    state.healthStore = store
    const route = await healthRoute()
    await Promise.all([route.GET(), route.GET(), route.GET()])
    await route.GET()
    expect(redis.gets).toBe(KEEPER_CHAINS.length)
  })
})

describe('the keeper routes record a clean run', () => {
  it('a clean Base run writes its finish time under Base and nothing under BNB Chain', async () => {
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    const before = nowSeconds()
    const response = await baseKeeper.GET(cron('base'))
    const after = nowSeconds()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ failed: [] })
    const written = Number(redis.strings.get(keeperOkKey(store, 8453)))
    expect(written).toBeGreaterThanOrEqual(before)
    expect(written).toBeLessThanOrEqual(after)
    expect(redis.strings.has(keeperOkKey(store, 56))).toBe(false)
  })

  it('a Base run with any failed part writes nothing, so the last clean run keeps ageing', async () => {
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    redis.strings.set(keeperOkKey(store, 8453), '1700000000')
    state.baseAlarm = { kind: 'failed', step: 'incomplete_logs', nextBlock: 10n, unlogged: [] }
    const response = await baseKeeper.GET(cron('base'))
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ failed: ['purchase_alarm'] })
    expect(redis.strings.get(keeperOkKey(store, 8453))).toBe('1700000000')

    // The version 3 deps not starting is a failed run too.
    state.baseDeps = null
    expect((await baseKeeper.GET(cron('base'))).status).toBe(500)
    expect(redis.strings.get(keeperOkKey(store, 8453))).toBe('1700000000')
  })

  it('a Base store that fails the write leaves the route answering exactly as it would have', async () => {
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    const kept = await baseKeeper.GET(cron('base'))
    const keptText = await kept.text()
    redis.strings.clear()
    redis.failSet = true
    const failing = await baseKeeper.GET(cron('base'))
    expect(failing.status).toBe(kept.status)
    expect(await failing.text()).toBe(keptText)
    expect(redis.strings.size).toBe(0)
  })

  it('a clean BNB Chain run writes its finish time under BNB Chain and nothing under Base', async () => {
    const { redis, store } = fakeStore()
    state.bnbDeps = bnbDeps(store)
    const before = nowSeconds()
    const response = await bnbKeeper.GET(cron('bnb'))
    const after = nowSeconds()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ kind: 'keeper', failed: [] })
    const written = Number(redis.strings.get(keeperOkKey(store, 56)))
    expect(written).toBeGreaterThanOrEqual(before)
    expect(written).toBeLessThanOrEqual(after)
    expect(redis.strings.has(keeperOkKey(store, 8453))).toBe(false)
  })

  it('a BNB Chain run with any failed part writes nothing, and a failing write changes nothing it answers', async () => {
    const { redis, store } = fakeStore()
    state.bnbDeps = bnbDeps(store)
    state.bnbAlarm = { kind: 'failed', step: 'latest_block', nextBlock: 1n, unlogged: [] }
    const failedRun = await bnbKeeper.GET(cron('bnb'))
    expect(failedRun.status).toBe(500)
    expect(await failedRun.json()).toMatchObject({ failed: ['purchase_alarm'] })
    expect(redis.strings.has(keeperOkKey(store, 56))).toBe(false)

    state.bnbAlarm = { kind: 'up_to_date', nextBlock: 5n }
    const kept = await bnbKeeper.GET(cron('bnb'))
    const keptText = await kept.text()
    redis.strings.clear()
    redis.failSet = true
    const failing = await bnbKeeper.GET(cron('bnb'))
    expect(failing.status).toBe(200)
    expect(await failing.text()).toBe(keptText)
    expect(redis.strings.size).toBe(0)
  })

  it('writes nothing for a caller without the schedule secret', async () => {
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    state.bnbDeps = bnbDeps(store)
    expect((await baseKeeper.GET(new Request('https://moigift.site/api/base/keeper'))).status).toBe(401)
    expect((await bnbKeeper.GET(new Request('https://moigift.site/api/bnb/keeper'))).status).toBe(401)
    expect(redis.strings.size).toBe(0)
  })
})

describe('a keeper run that did not run, or did not finish, never counts', () => {
  // Every way a keeper core answers short of a whole run (keeper.ts KeeperRun, escrow keeper.ts EscrowKeeperRun): it
  // never got the lock or the store, it stopped early, it left a gift waiting for any reason but one it leaves by
  // design, or it answered something out of shape.
  const UNFINISHED: ReadonlyArray<readonly [string, unknown]> = [
    ['answered busy', { ran: false, reason: 'busy' }],
    ['answered store_unavailable', { ran: false, reason: 'store_unavailable' }],
    ['stopped at an RPC failure', { ...state.report(), stopped: 'rpc_unavailable' }],
    ['stopped at a store failure', { ...state.report(), stopped: 'store_unavailable' }],
    ['lost its lock', { ...state.report(), stopped: 'keeper_lock_lost' }],
    ...['price_unavailable', 'valuation_failed', 'valuation_cap', 'max_refunds', 'store_unavailable', 'relayer_busy', 'keeper_lock_lost', 'relay_failed:relay_error', 'a_reason_never_taught'].map(
      (reason) => [`left a gift waiting for ${reason}`, state.report([{ giftId: 1n, reason: 'below_floor' }, { giftId: 9n, reason }])] as const,
    ),
    ['answered with no list of skipped gifts', { ran: true, scanned: 0, valuations: 0, refunded: [], cursorBefore: 1n, cursorAfter: 1n }],
    ['answered nothing at all', undefined],
  ]
  const ALARM_SHORT = { kind: 'scanned', fromBlock: 10n, toBlock: 20n, purchases: 0, unlogged: [], caughtUp: false }

  async function baseRun(): Promise<{ status: number; written: boolean }> {
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    const response = await baseKeeper.GET(cron('base'))
    return { status: response.status, written: redis.strings.has(keeperOkKey(store, 8453)) }
  }

  async function bnbRun(): Promise<{ status: number; written: boolean }> {
    const { redis, store } = fakeStore()
    state.bnbDeps = bnbDeps(store)
    const response = await bnbKeeper.GET(cron('bnb'))
    return { status: response.status, written: redis.strings.has(keeperOkKey(store, 56)) }
  }

  it.each(UNFINISHED)('the first Base mainnet vault keeper that %s writes nothing, and the route still answers as before', async (_, run) => {
    state.firstRun = (chainId) => (chainId === 8453 ? run : { ...state.report(), nonce: 'settled' })
    expect(await baseRun()).toEqual({ status: 200, written: false })
  })

  // Base health is about the mainnet promise, so the first vault's Base Sepolia run never decides it, either way.
  it.each(UNFINISHED)('the first vault keeper on Base Sepolia that %s still lets a whole Base mainnet run count', async (_, run) => {
    state.firstRun = (chainId) => (chainId === 84532 ? run : { ...state.report(), nonce: 'settled' })
    expect(await baseRun()).toEqual({ status: 200, written: true })
  })

  it('a whole first vault run on Base Sepolia does not stand in for a Base mainnet run that was cut short', async () => {
    state.firstRun = (chainId) => (chainId === 8453 ? { ran: false, reason: 'busy' } : { ...state.report(), nonce: 'settled' })
    expect(await baseRun()).toEqual({ status: 200, written: false })
  })

  it('a first vault run on Base Sepolia that throws is still reported, still runs Base mainnet, and still lets it count', async () => {
    state.firstRun = (chainId) => {
      if (chainId === 84532) throw new TypeError('https://sepolia.example/key down')
      return { ...state.report(), nonce: 'settled' }
    }
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    const response = await baseKeeper.GET(cron('base'))
    expect(response.status).toBe(500)
    const body = (await response.json()) as { runs: Array<{ chainId: number }>; failed: string[] }
    expect(body.failed).toEqual(['keeper'])
    expect(body.runs.map((entry) => entry.chainId)).toEqual([8453])
    expect(redis.strings.has(keeperOkKey(store, 8453))).toBe(true)
  })

  it('a first vault run on Base mainnet that throws writes nothing, and is named once however many networks threw', async () => {
    state.firstRun = (chainId) => {
      if (chainId === 8453) throw new TypeError('https://mainnet.example/key down')
      return { ...state.report(), nonce: 'settled' }
    }
    expect(await baseRun()).toEqual({ status: 500, written: false })
    state.firstRun = () => {
      throw new TypeError('both down')
    }
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    const response = await baseKeeper.GET(cron('base'))
    expect(((await response.json()) as { failed: string[] }).failed).toEqual(['keeper'])
    expect(redis.strings.size).toBe(0)
  })

  it.each(UNFINISHED)('the version 3 Base keeper that %s writes nothing', async (_, run) => {
    state.escrowRun = run
    expect(await baseRun()).toEqual({ status: 200, written: false })
  })

  it.each(UNFINISHED)('the BNB Chain keeper that %s writes nothing', async (_, run) => {
    state.bnbRun = run
    expect(await bnbRun()).toEqual({ status: 200, written: false })
  })

  it('a Base run with no first-vault run on Base mainnet at all writes nothing', async () => {
    state.chains = [84532]
    expect(await baseRun()).toEqual({ status: 200, written: false })
  })

  it('a purchase alarm that stopped short of the latest block writes nothing on either chain', async () => {
    state.baseAlarm = ALARM_SHORT
    expect(await baseRun()).toEqual({ status: 200, written: false })
    state.bnbAlarm = ALARM_SHORT
    expect(await bnbRun()).toEqual({ status: 200, written: false })
  })

  it('logs that the run was held back, naming the chain and nothing else', async () => {
    state.escrowRun = { ran: false, reason: 'busy' }
    await baseRun()
    const lines = vi.mocked(console.log).mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
    expect(lines).toContainEqual({ event: 'keeper_ok_withheld', chainId: 8453 })
  })

  it('still counts a whole run whose only skips are gifts left to their senders by design, and an alarm that caught up', async () => {
    const byDesign = [
      { giftId: 1n, reason: 'below_floor' },
      { giftId: 2n, reason: 'price_refused' },
      { giftId: 3n, reason: 'not_a_launch_stock' },
    ]
    state.firstRun = () => ({ ...state.report(byDesign), nonce: 'settled' })
    state.escrowRun = state.report(byDesign.slice(0, 2))
    state.baseAlarm = { ...ALARM_SHORT, caughtUp: true }
    expect(await baseRun()).toEqual({ status: 200, written: true })
    state.bnbRun = state.report([])
    state.bnbAlarm = { ...ALARM_SHORT, caughtUp: true }
    expect(await bnbRun()).toEqual({ status: 200, written: true })
  })
})

describe('the browser helper', () => {
  const healthy = {
    kind: 'keeper_health',
    chains: [
      { chainId: 8453, lastOkAt: 1_800_000_000, healthy: true },
      { chainId: 56, lastOkAt: null, healthy: false },
    ],
  }

  async function helper() {
    // A fresh copy is a fresh page load: nothing read yet.
    vi.resetModules()
    return import('../src/lib/keeperHealth.ts')
  }

  it('reads /api/keeper-health once per page load, however many lines ask', async () => {
    const fetcher = vi.fn(async (_path: string) => Response.json(healthy))
    vi.stubGlobal('fetch', fetcher)
    const page = await helper()
    const [first, second] = await Promise.all([page.loadKeeperHealth(), page.loadKeeperHealth()])
    expect(await page.loadKeeperHealth()).toBe(first)
    expect(second).toBe(first)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe('/api/keeper-health')
    expect(first).toEqual(healthy)
    expect(page.keeperWorkingOn(first, [8453])).toBe(true)
    expect(page.keeperWorkingOn(first, [56])).toBe(false)
  })

  it('counts nothing as working when the read fails, is refused, or is out of shape', async () => {
    const answers: Array<() => Promise<Response>> = [
      async () => Promise.reject(new TypeError('offline')),
      async () => new Response('{}', { status: 503 }),
      async () => new Response('not json', { status: 200 }),
      async () => Response.json({ ...healthy, kind: 'keeper' }),
      async () => Response.json({ ...healthy, chains: [{ chainId: 8453, lastOkAt: 1, healthy: 'yes' }] }),
      async () => Response.json({ ...healthy, chains: [{ chainId: '8453', lastOkAt: 1, healthy: true }] }),
      async () => Response.json({ ...healthy, chains: [{ chainId: 8453, lastOkAt: -1, healthy: true }] }),
      async () => Response.json({ ...healthy, chains: 'all' }),
    ]
    for (const answer of answers) {
      vi.stubGlobal('fetch', vi.fn(answer))
      const page = await helper()
      const read = await page.loadKeeperHealth()
      expect(read).toBeNull()
      expect(page.keeperWorkingOn(read, [8453])).toBe(false)
    }
  })

  it('needs every chain asked about to be listed healthy, and says no for no chains or no answer', async () => {
    const { keeperWorkingOn, parseKeeperHealth } = await helper()
    const both = parseKeeperHealth({ kind: 'keeper_health', chains: [{ chainId: 8453, lastOkAt: 5, healthy: true }, { chainId: 56, lastOkAt: 5, healthy: true }] })
    expect(keeperWorkingOn(both, [8453, 56])).toBe(true)
    expect(keeperWorkingOn(parseKeeperHealth(healthy), [8453, 56])).toBe(false)
    expect(keeperWorkingOn(both, [84532])).toBe(false)
    expect(keeperWorkingOn(both, [])).toBe(false)
    expect(keeperWorkingOn(null, [8453])).toBe(false)
  })

  it('believes exactly what the route answers, including its store_unavailable answer', async () => {
    const { parseKeeperHealth } = await helper()
    const { redis, store } = fakeStore()
    redis.strings.set(keeperOkKey(store, 8453), '1799999000')
    const fresh = await readKeeperHealth(store, 1_800_000_000)
    expect(parseKeeperHealth(JSON.parse(JSON.stringify(fresh)))).toEqual(fresh)
    redis.failGet = true
    const down = parseKeeperHealth(JSON.parse(JSON.stringify(await readKeeperHealth(store, 1_800_000_000))))
    expect(down?.chains.every((chain) => !chain.healthy)).toBe(true)
  })

  describe('in an open tab', () => {
    const T = 1_800_000_000
    const at = (seconds: number) => vi.setSystemTime(seconds * 1000)
    const answer = (lastOkAt: number) => Response.json({ kind: 'keeper_health', chains: [{ chainId: 8453, lastOkAt, healthy: true }] })
    // Lets every answer already on its way arrive.
    const settle = () => new Promise((done) => setTimeout(done, 0))

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.stubGlobal('window', new EventTarget())
      tab.open = true
    })

    afterEach(() => {
      tab.stop?.()
      tab.stop = null
      tab.open = false
      vi.useRealTimers()
    })

    it('judges the answer against the clock at each render, so a run that ages past 48 hours hides the promise with no new read', async () => {
      const fetcher = vi.fn(async () => answer(T - HOURS_48 + 10))
      vi.stubGlobal('fetch', fetcher)
      at(T)
      const page = await helper()
      expect(page.useKeeperWorking([8453])).toBe(false)
      await settle()
      expect(page.useKeeperWorking([8453])).toBe(true)
      at(T + 10)
      expect(page.useKeeperWorking([8453])).toBe(true)
      at(T + 11)
      expect(page.useKeeperWorking([8453])).toBe(false)
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(page.KEEPER_FRESH_SECONDS).toBe(KEEPER_FRESH_SECONDS)
    })

    it('reads the route again when the tab comes back into focus, at most once a minute', async () => {
      const fetcher = vi.fn(async () => answer(nowSeconds()))
      vi.stubGlobal('fetch', fetcher)
      at(T)
      const page = await helper()
      page.useKeeperWorking([8453])
      await settle()
      at(T + HOURS_48 + 1)
      expect(page.useKeeperWorking([8453])).toBe(false)
      window.dispatchEvent(new Event('focus'))
      await settle()
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(page.useKeeperWorking([8453])).toBe(true)
      at(T + HOURS_48 + 60)
      window.dispatchEvent(new Event('focus'))
      expect(fetcher).toHaveBeenCalledTimes(2)
      at(T + HOURS_48 + 61)
      window.dispatchEvent(new Event('focus'))
      await settle()
      expect(fetcher).toHaveBeenCalledTimes(3)
    })

    it('forgets a failed read, so the next focus re-read tries the route again', async () => {
      const fetcher = vi.fn(async () => answer(nowSeconds()))
      fetcher.mockRejectedValueOnce(new TypeError('offline'))
      vi.stubGlobal('fetch', fetcher)
      at(T)
      const page = await helper()
      page.useKeeperWorking([8453])
      await settle()
      expect(page.useKeeperWorking([8453])).toBe(false)
      at(T + 30)
      window.dispatchEvent(new Event('focus'))
      expect(fetcher).toHaveBeenCalledTimes(1)
      at(T + 60)
      window.dispatchEvent(new Event('focus'))
      await settle()
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(page.useKeeperWorking([8453])).toBe(true)
    })
  })

  it('never says a keeper is working in a server render, even once an answer is in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...healthy, chains: [{ chainId: 8453, lastOkAt: 5, healthy: true }] })))
    const page = await helper()
    expect(page.keeperWorkingOn(await page.loadKeeperHealth(), [8453])).toBe(true)
    const Probe = () => createElement('p', null, page.useKeeperWorking([8453]) ? 'working' : 'not known')
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<p>not known</p>')
  })
})
