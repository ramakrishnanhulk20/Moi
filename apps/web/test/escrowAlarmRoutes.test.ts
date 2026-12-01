// Not covered here: the alarm's own reading of the chain (escrowServer.test.ts, escrowBase.test.ts and
// escrowBnbAlarm.test.ts), the refund keepers' own work, and Next.js itself. The route files, the escrow frame and the
// BNB keeper handler are the real ones; each chain's deps are stand-ins built per test, and the BNB alarm reads fake
// nodes. This file proves what the daily jobs answer when the alarm fails or finds a purchase Moi never approved, and
// that a raised alarm stops every claim and purchase approval on its vault while hand-backs go on. The claim, decline
// and buy-quote handlers are stand-ins that record being reached; their suites are chains/escrow/core,
// escrowBase.test.ts and escrowBnbBuy.test.ts.
import { getAddress, keccak256, toHex, type Address } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Store, StoreRedis } from '@moi/base/store'
import { currentVault } from '@moi/escrow/registry'
import { alarmKey } from '../src/server/escrow/purchaseAlarm.ts'

const state = vi.hoisted(() => ({
  reached: [] as string[],
  order: [] as string[],
  baseDeps: null as unknown,
  bnbDeps: null as unknown,
  baseAlarm: (async () => ({ kind: 'up_to_date', nextBlock: 5n })) as () => Promise<unknown>,
  bnbKeeperThrows: false,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/server/escrow/frame.ts', () => import('../src/server/escrow/frame.ts'))
vi.mock('@/server/escrow/bnbAlarm.ts', () => import('../src/server/escrow/bnbAlarm.ts'))
vi.mock('@/server/http.ts', () => import('../src/server/http.ts'))
vi.mock('@/server/keeperHealth.ts', () => import('../src/server/keeperHealth.ts'))
vi.mock('@/server/escrow/baseDeps.ts', async () => ({
  bodyNamesVault: (await import('../src/server/escrow/baseDeps.ts')).bodyNamesVault,
  baseEscrowDeps: async () => state.baseDeps,
}))
vi.mock('@/server/escrow/bnbDeps.ts', () => ({ bnbDeps: async () => state.bnbDeps }))
vi.mock('@/server/deps.ts', () => ({
  serverDeps: async () => ({ keeper: 'first vault keeper', chains: [8453] }),
}))
vi.mock('@moi/base/keeper', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runKeeper: async () => {
    state.order.push('runKeeper')
    return { ran: true }
  },
}))
vi.mock('@moi/base/escrow/keeper', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runBaseEscrowKeeper: async () => {
    state.order.push('runBaseEscrowKeeper')
    return { ran: true }
  },
}))
vi.mock('@moi/bnb/escrow/keeper', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runBnbEscrowKeeper: async () => {
    state.order.push('runBnbEscrowKeeper')
    if (state.bnbKeeperThrows) throw new TypeError('https://bsc.example/key timed out')
    return { ran: true }
  },
}))
vi.mock('@/server/escrow/baseAlarm.ts', () => ({
  runBaseAlarm: async () => {
    state.order.push('runBaseAlarm')
    return state.baseAlarm()
  },
}))
vi.mock('@/server/escrow/purchaseAlarm.ts', () => import('../src/server/escrow/purchaseAlarm.ts'))
vi.mock('@/server/route.ts', () => ({
  postRoute: async () => {
    state.reached.push('first vault')
    return Response.json({ kind: 'handled', by: 'first vault' })
  },
}))

function reached(name: string) {
  return async (deps: unknown) => {
    state.reached.push(`${name} ${String(deps)}`)
    return { kind: 'handled', by: name }
  }
}

vi.mock('@moi/escrow/gate', async (importOriginal) => ({ ...(await importOriginal<object>()), handleClaimRequest: reached('claim') }))
vi.mock('@moi/escrow/decline', async (importOriginal) => ({ ...(await importOriginal<object>()), handleDeclineRequest: reached('decline') }))
vi.mock('@/server/escrow/baseBuy.ts', () => ({ baseBuyQuote: reached('quote') }))
vi.mock('@/server/escrow/bnbBuy.ts', () => ({ handleBnbBuyQuote: reached('quote') }))

const baseKeeper = await import('../src/app/api/base/keeper/route.ts')
const bnbKeeper = await import('../src/app/api/bnb/keeper/route.ts')
const routes = {
  base: {
    claim: await import('../src/app/api/base/claim/route.ts'),
    decline: await import('../src/app/api/base/decline/route.ts'),
    'buy-quote': await import('../src/app/api/base/buy-quote/route.ts'),
  },
  bnb: {
    claim: await import('../src/app/api/bnb/claim/route.ts'),
    decline: await import('../src/app/api/bnb/decline/route.ts'),
    'buy-quote': await import('../src/app/api/bnb/buy-quote/route.ts'),
  },
}

const BASE_VAULT = currentVault(8453)?.address as Address
const BNB_VAULT = currentVault(56)?.address as Address
const PAYER = getAddress('0xe32ED9B9FD52C156856Dea37F65D04F13363F898')
const TX = keccak256(toHex('a purchase Moi never approved'))
const SECRET = 'c'.repeat(32)

// The store's GET and SET, which is all the alarm halt and an alarm that fails at its first read ask of it.
class FakeRedis {
  readonly strings = new Map<string, string>()
  failGet = false

  async get(key: string): Promise<string | null> {
    if (this.failGet) throw new Error('store unreachable')
    return this.strings.get(key) ?? null
  }

  async set(key: string, value: string): Promise<'OK'> {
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

// A logs node that cannot say which chain it is on, so the BNB alarm ends 'failed' at its first chain read.
const silentLogs = { chain: { id: 56 }, getChainId: async () => Promise.reject(new Error('https://logs.example/key down')) }

function baseDeps(store: Store) {
  return {
    client: 'base client',
    relayerDeps: 'base relayer',
    store,
    signatureLog: 'signature log',
    adapter: { chainId: 8453, vault: BASE_VAULT },
    gate: 'base gate',
    decline: 'base decline',
    buy: 'base buy',
    log: () => undefined,
  }
}

function bnbDeps(store: Store, over: Partial<{ vault: Address; logs: unknown }> = {}) {
  return {
    services: { store },
    adapter: { chainId: 56, vault: BNB_VAULT },
    gate: 'bnb gate',
    decline: 'bnb decline',
    buy: 'bnb buy',
    keeper: { vault: over.vault ?? BNB_VAULT, client: {}, history: {}, logs: over.logs ?? silentLogs, relayer: {}, store, signatureLog: { entriesFor: async () => [] }, log: () => undefined },
  }
}

const cron = (chain: 'base' | 'bnb') => new Request(`https://moigift.site/api/${chain}/keeper`, { headers: { authorization: `Bearer ${SECRET}` } })

// Every version 3 body names its vault, which is how the Base routes tell it from a first-vault body.
const post = (chain: 'base' | 'bnb', route: 'claim' | 'decline' | 'buy-quote') =>
  routes[chain][route].POST(
    new Request(`https://moigift.site/api/${chain}/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chainId: chain === 'base' ? 8453 : 56, vault: chain === 'base' ? BASE_VAULT : BNB_VAULT, giftId: '1' }),
    }),
  )

async function answers(chain: 'base' | 'bnb', route: 'claim' | 'decline' | 'buy-quote') {
  const response = await post(chain, route)
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

beforeEach(() => {
  state.reached.length = 0
  state.order.length = 0
  state.baseAlarm = async () => ({ kind: 'up_to_date', nextBlock: 5n })
  state.bnbKeeperThrows = false
  vi.stubEnv('CRON_SECRET', SECRET)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('the daily jobs and the purchase alarm', () => {
  it('a Base keeper run that finds an unlogged purchase answers 500', async () => {
    const { store } = fakeStore()
    state.baseDeps = baseDeps(store)
    const unlogged = [{ giftId: 7n, transactionHash: TX, payer: PAYER, amountIn: 5_000_000n, reason: 'not_logged' }]
    state.baseAlarm = async () => ({ kind: 'scanned', fromBlock: 10n, toBlock: 20n, purchases: 1, unlogged, caughtUp: true })

    const found = await baseKeeper.GET(cron('base'))
    expect(found.status).toBe(500)
    const body = (await found.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      escrowKeeper: { ran: true },
      purchaseAlarm: { kind: 'scanned', unlogged: [{ giftId: '7', transactionHash: TX, payer: PAYER, amountIn: '5000000', reason: 'not_logged' }] },
      failed: ['unlogged_purchase'],
    })
    // The refunds still ran: the alarm is reported beside them, never instead of them.
    expect(state.order).toEqual(['runKeeper', 'runBaseEscrowKeeper', 'runBaseAlarm'])
    expect(JSON.stringify(body)).not.toContain(SECRET)

    // A run that stopped at a window after finding one names both.
    state.baseAlarm = async () => ({ kind: 'failed', step: 'receipt', nextBlock: 21n, unlogged })
    const both = await baseKeeper.GET(cron('base'))
    expect(both.status).toBe(500)
    expect(await both.json()).toMatchObject({ failed: ['purchase_alarm', 'unlogged_purchase'] })

    state.baseAlarm = async () => ({ kind: 'scanned', fromBlock: 10n, toBlock: 20n, purchases: 1, unlogged: [], caughtUp: true })
    const clean = await baseKeeper.GET(cron('base'))
    expect(clean.status).toBe(200)
    expect(await clean.json()).toMatchObject({ failed: [] })
  })

  it('a failed alarm answers 500 on both chains', async () => {
    const { store } = fakeStore()
    state.baseDeps = baseDeps(store)
    state.baseAlarm = async () => ({ kind: 'failed', step: 'incomplete_logs', nextBlock: 10n, unlogged: [] })
    const base = await baseKeeper.GET(cron('base'))
    expect(base.status).toBe(500)
    expect(await base.json()).toMatchObject({ purchaseAlarm: { kind: 'failed', step: 'incomplete_logs' }, failed: ['purchase_alarm'] })

    state.bnbDeps = bnbDeps(store)
    const bnb = await bnbKeeper.GET(cron('bnb'))
    expect(bnb.status).toBe(500)
    const text = await bnb.text()
    expect(JSON.parse(text)).toMatchObject({ kind: 'keeper', keeper: { ran: true }, alarm: { kind: 'failed', step: 'latest_block' }, failed: ['purchase_alarm'] })
    expect(text).not.toContain('logs.example')

    // An alarm that cannot start at all, and a refund keeper that threw, are failures too.
    state.bnbDeps = bnbDeps(store, { vault: BASE_VAULT })
    expect(await (await bnbKeeper.GET(cron('bnb'))).json()).toMatchObject({ alarm: { kind: 'failed', step: 'start' }, failed: ['purchase_alarm'] })
    state.bnbKeeperThrows = true
    const keeperThrew = await bnbKeeper.GET(cron('bnb'))
    expect(keeperThrew.status).toBe(500)
    const threw = await keeperThrew.text()
    expect(JSON.parse(threw)).toMatchObject({ keeper: { ran: false, reason: 'failed' }, failed: ['keeper', 'purchase_alarm'] })
    expect(threw).not.toContain('bsc.example')

    // Without the cron's secret nothing runs.
    state.order.length = 0
    expect((await bnbKeeper.GET(new Request('https://moigift.site/api/bnb/keeper'))).status).toBe(401)
    expect(state.order).toEqual([])
  })

  it('a raised alarm refuses buy-quote and claim and leaves decline open', async () => {
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    state.bnbDeps = bnbDeps(store)
    const logged = vi.mocked(console.log)
    // Nothing raised: every route reaches its handler.
    for (const chain of ['base', 'bnb'] as const) {
      for (const route of ['claim', 'buy-quote', 'decline'] as const) expect((await answers(chain, route)).status, `${chain} ${route}`).toBe(200)
    }
    expect(state.reached).toEqual(['claim base gate', 'quote base buy', 'decline base decline', 'claim bnb gate', 'quote bnb buy', 'decline bnb decline'])

    // The alarm on Base stops Base's approvals only.
    state.reached.length = 0
    redis.strings.set(alarmKey(store, 8453, BASE_VAULT), '{"count":1}')
    expect(await answers('base', 'claim')).toEqual({ status: 409, json: { kind: 'refused', code: 'alarm_raised' } })
    expect(await answers('base', 'buy-quote')).toEqual({ status: 409, json: { kind: 'refused', code: 'alarm_raised' } })
    expect((await answers('base', 'decline')).json).toEqual({ kind: 'handled', by: 'decline' })
    expect((await answers('bnb', 'claim')).json).toEqual({ kind: 'handled', by: 'claim' })
    expect(state.reached).toEqual(['decline base decline', 'claim bnb gate'])

    // Any value under the key counts, even one the alarm would not write.
    state.reached.length = 0
    redis.strings.set(alarmKey(store, 56, BNB_VAULT), 'x')
    expect(await answers('bnb', 'claim')).toEqual({ status: 409, json: { kind: 'refused', code: 'alarm_raised' } })
    expect(await answers('bnb', 'buy-quote')).toEqual({ status: 409, json: { kind: 'refused', code: 'alarm_raised' } })
    expect((await answers('bnb', 'decline')).json).toEqual({ kind: 'handled', by: 'decline' })
    expect(state.reached).toEqual(['decline bnb decline'])
    const halts = logged.mock.calls.map((call) => JSON.parse(String(call[0]))).filter((line) => line.event === 'alarm_halt')
    expect(halts).toContainEqual({ event: 'alarm_halt', route: 'claim', code: 'alarm_raised', chainId: 56, vault: BNB_VAULT })
    expect(halts).toHaveLength(4)

    // A body for the first Base vault never reads the version 3 alarm.
    state.reached.length = 0
    const first = await routes.base.claim.POST(new Request('https://moigift.site/api/base/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"giftId":"1"}' }))
    expect(await first.json()).toEqual({ kind: 'handled', by: 'first vault' })

    // Once a person clears it, approvals go on.
    redis.strings.clear()
    state.reached.length = 0
    expect((await answers('base', 'buy-quote')).json).toEqual({ kind: 'handled', by: 'quote' })
    expect((await answers('bnb', 'claim')).json).toEqual({ kind: 'handled', by: 'claim' })
  })

  it('the alarm read failing refuses closed', async () => {
    const { redis, store } = fakeStore()
    state.baseDeps = baseDeps(store)
    state.bnbDeps = bnbDeps(store)
    redis.failGet = true
    for (const chain of ['base', 'bnb'] as const) {
      expect(await answers(chain, 'claim'), chain).toEqual({ status: 503, json: { kind: 'refused', code: 'store_unavailable' } })
      expect(await answers(chain, 'buy-quote'), chain).toEqual({ status: 503, json: { kind: 'refused', code: 'store_unavailable' } })
      expect((await answers(chain, 'decline')).json, chain).toEqual({ kind: 'handled', by: 'decline' })
    }
    expect(state.reached).toEqual(['decline base decline', 'decline bnb decline'])

    // A store that answers with something other than text or nothing is no "clear" either.
    redis.failGet = false
    ;(redis as unknown as { get: () => Promise<unknown> }).get = async () => undefined
    expect((await answers('base', 'claim')).json).toEqual({ kind: 'refused', code: 'store_unavailable' })
  })
})
