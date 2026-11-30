// Not covered here: Base and BNB Chain, Aero's quoter, Binance's API, the real store and Next.js. quoteBuy is a stub
// (its suite is chains/base/core/test/escrowBuyQuote.test.ts) and so is BNB's quoteVaultBuy port (its suite is
// chains/bnb/core/test/escrowRouteQuote.test.ts); the store, the approver, the relayer, the payer proof and the
// signature log are traps that record any touch. The route files, the escrow frame, the platform meta and the
// handlers are the real ones. scratchpad/s12e/price-live.mjs asks both routes on a dev server against the live chains.
import { getAddress, keccak256, toHex, type Address, type Hex } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clientAddressKeys } from '@moi/base/clientAddress'
import { readPlatformCountry } from '@moi/base/country'
import { DECLARATION_V1_HASH } from '@moi/base/declaration'
import { BASE_REGION_RULES } from '@moi/base/escrow/adapter'
import { failureKind } from '@moi/base/failure'
import type { Limiters } from '@moi/base/ratelimit'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import { bnbChainRules } from '@moi/bnb/escrow/region'
import type { VaultBuyQuote, VaultBuyRequest, VaultBuyResult } from '@moi/bnb/escrow/routeQuote'
import { BSTOCKS } from '@moi/bnb/escrow/value'
import { currentVault } from '@moi/escrow/registry'
import { minStockOutFloor } from '@moi/escrow/serverOk'
import { PRICE_ONLY_PAYER } from '../src/server/escrow/bnbPrice.ts'

const state = vi.hoisted(() => ({
  baseDeps: null as unknown,
  bnbDeps: null as unknown,
  quoteBuy: (async () => undefined) as (request: Record<string, unknown>) => Promise<unknown>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/server/escrow/frame.ts', () => import('../src/server/escrow/frame.ts'))
vi.mock('@/server/escrow/basePrice.ts', () => import('../src/server/escrow/basePrice.ts'))
vi.mock('@/server/escrow/bnbPrice.ts', () => import('../src/server/escrow/bnbPrice.ts'))
vi.mock('@/server/escrow/baseDeps.ts', () => ({ baseEscrowDeps: async () => state.baseDeps }))
vi.mock('@/server/escrow/bnbDeps.ts', () => ({ bnbDeps: async () => state.bnbDeps }))
vi.mock('@moi/base/escrow/buyQuote', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  quoteBuy: (request: Record<string, unknown>) => state.quoteBuy(request),
}))

const baseRoute = await import('../src/app/api/base/buy-price/route.ts')
const bnbRoute = await import('../src/app/api/bnb/buy-price/route.ts')

const BASE_VAULT = currentVault(8453)?.address as Address
const BNB_VAULT = currentVault(56)?.address as Address
const NVDA = LAUNCH_STOCKS.find((stock) => stock.ticker === 'NVDA')?.token as Address
const bStock = (symbol: string) => BSTOCKS.find((stock) => stock.symbol === symbol)?.token as Address
const NVDAB = bStock('NVDAB')
const DOLLAR_BSC_USD = 10n ** 18n
const BNB_BLOCK = Object.freeze({ number: 70_000_000n, timestamp: 1_800_000_000n })
const ALLOWED = { 'x-vercel-ip-country': 'FR', 'x-real-ip': '203.0.113.7' }

const touched: string[] = []
// Any read of a trap, or call through one, is recorded: nothing the price routes do may reach these.
function trap(name: string): unknown {
  return new Proxy(() => undefined, {
    get: (_target, key) => {
      touched.push(`${name}.${String(key)}`)
      return trap(`${name}.${String(key)}`)
    },
    apply: () => {
      touched.push(`${name}()`)
      throw new Error(`${name} was called`)
    },
  })
}

let block = 40_000_000n
let round = 0
const limited: string[] = []
const blockReads: unknown[] = []
const baseAsks: Array<Record<string, unknown>> = []
const bnbAsks: VaultBuyRequest[] = []
let bnbAnswer: (request: VaultBuyRequest) => VaultBuyResult = (request) => bnbQuoted(request)

const pass = {
  limit: async (id: string) => {
    limited.push(id)
    return { success: true, limit: 30, remaining: 29, reset: 0, pending: Promise.resolve() }
  },
}
const limiters = { client: pass, clientAggregate: pass, clientIpv4Aggregate: pass, identity: pass, gift: pass, send: pass } as unknown as Limiters
const shared = { platformCountry: readPlatformCountry, clientAddress: clientAddressKeys, failureKind, identityHashKey: keccak256(toHex('price test identity key')) }
const lines: object[] = []
const log = (line: object) => lines.push(line)

const stockFor = (amountIn: bigint) => (amountIn * 667_365n) / 1_000_000n

async function baseQuoted(request: Record<string, unknown>): Promise<unknown> {
  baseAsks.push(request)
  const amountIn = request.amountIn as bigint
  const stockOut = stockFor(amountIn)
  return {
    kind: 'quote',
    chainId: 8453,
    vault: request.vault,
    token: request.token,
    slots: request.slots,
    amountIn,
    blockNumber: request.blockNumber,
    stockOut,
    priceImpactBps: 31n,
    minStockOut: minStockOutFloor(stockOut),
    route: '0x000000000000000000000000000000000000000000000000000000000000000a',
    basis: { provider: 'aero', token: request.token, amountIn, route: '0x0a', stockOut },
  }
}

function bnbQuoted(request: VaultBuyRequest, over: Partial<Record<keyof VaultBuyQuote, unknown>> = {}): VaultBuyResult {
  const amountIn = request.amountIn
  const stockOut = (amountIn * 6_610_307_176_409_894n) / DOLLAR_BSC_USD
  const routerCallData = '0x1234' as Hex
  const quote = {
    token: request.token,
    amountIn,
    vault: request.vault,
    payer: request.payer,
    builtFor: 'vault',
    vaultRefusal: null,
    block: BNB_BLOCK,
    serverOkDeadline: BNB_BLOCK.timestamp + 300n,
    routerCallData,
    routeHash: keccak256(routerCallData),
    stockOut,
    minStockOut: minStockOutFloor(stockOut),
    routeDeadline: BNB_BLOCK.timestamp + 800n,
    ...over,
  }
  return { kind: 'quoted', quote: quote as unknown as VaultBuyQuote }
}

function baseEscrowDeps() {
  return {
    client: {
      getBlockNumber: async (args: unknown) => {
        blockReads.push(args)
        return block
      },
    },
    store: trap('store'),
    approver: trap('approver'),
    relayer: trap('relayer'),
    relayerDeps: trap('relayerDeps'),
    signatureLog: trap('signatureLog'),
    venueReviews: trap('venueReviews'),
    gate: trap('gate'),
    decline: trap('decline'),
    challenge: trap('challenge'),
    adapter: {
      chainId: 8453,
      vault: BASE_VAULT,
      rules: { regions: BASE_REGION_RULES, declarationHash: DECLARATION_V1_HASH },
      approverAccount: trap('adapter.approverAccount'),
      relayer: trap('adapter.relayer'),
      reads: trap('adapter.reads'),
      tokenWatch: trap('adapter.tokenWatch'),
    },
    buy: {
      shared,
      limiters,
      adapter: trap('buy.adapter'),
      payerProof: trap('buy.payerProof'),
      signatureLog: trap('buy.signatureLog'),
      chain: trap('buy.chain'),
      serverOkChain: trap('buy.serverOkChain'),
      relayer: trap('buy.relayer'),
      log,
    },
    log,
  }
}

function bnbDeps() {
  return {
    vault: BNB_VAULT,
    approver: trap('bnb approver'),
    services: trap('bnb services'),
    client: trap('bnb client'),
    adapter: trap('bnb adapter'),
    relayer: trap('bnb relayer'),
    gate: trap('bnb gate'),
    decline: trap('bnb decline'),
    challenge: trap('bnb challenge'),
    keeper: trap('bnb keeper'),
    buy: {
      vault: BNB_VAULT,
      store: trap('bnb buy.store'),
      limiters,
      shared,
      rules: bnbChainRules,
      payerProof: trap('bnb buy.payerProof'),
      signatureLog: trap('bnb buy.signatureLog'),
      reader: trap('bnb buy.reader'),
      tokenWatch: trap('bnb buy.tokenWatch'),
      approver: trap('bnb buy.approver'),
      quote: async (request: VaultBuyRequest) => {
        bnbAsks.push(request)
        return bnbAnswer(request)
      },
      serverOkChain: trap('bnb buy.serverOkChain'),
      simulate: trap('bnb buy.simulate'),
      relayer: trap('bnb buy.relayer'),
      log,
    },
  }
}

const ask = (chain: 'base' | 'bnb', body: unknown, headers: Record<string, string> = ALLOWED) =>
  new Request(`https://moigift.site/api/${chain}/buy-price`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

// Each test asks at a block and an amount no earlier test used, so the routes' shared caches never answer across tests.
const baseBody = (over: Record<string, unknown> = {}) => ({ chainId: 8453, vault: BASE_VAULT, token: NVDA, slots: 2, amountIn: '5000000', ...over })
const bnbAmount = () => 5n * DOLLAR_BSC_USD + BigInt(round)
const bnbBody = (over: Record<string, unknown> = {}) => ({ chainId: 56, vault: BNB_VAULT, token: NVDAB, slots: 2, amountIn: bnbAmount().toString(), ...over })

async function answered(response: Response) {
  return { status: response.status, json: (await response.json()) as Record<string, unknown>, cookies: response.headers.getSetCookie() }
}

beforeEach(() => {
  round += 1
  block += 100n
  for (const list of [touched, limited, blockReads, baseAsks, bnbAsks, lines]) list.length = 0
  state.baseDeps = baseEscrowDeps()
  state.bnbDeps = bnbDeps()
  state.quoteBuy = baseQuoted
  bnbAnswer = (request) => bnbQuoted(request)
  vi.stubEnv('VERCEL', '1')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('buy-price', () => {
  it('buy-price answers without any wallet or session', async () => {
    const base = await answered(await baseRoute.POST(ask('base', baseBody())))
    const stockOut = stockFor(5_000_000n)
    expect(base).toEqual({
      status: 200,
      json: {
        kind: 'price',
        blockNumber: block.toString(),
        stockOut: stockOut.toString(),
        minStockOut: minStockOutFloor(stockOut).toString(),
        priceImpactBps: '31',
        sharesPerSlotAtLeast: (minStockOutFloor(stockOut) / 2n).toString(),
      },
      cookies: [],
    })
    expect(baseAsks).toHaveLength(1)
    expect(baseAsks[0]).toMatchObject({ vault: BASE_VAULT, token: NVDA, slots: 2, amountIn: 5_000_000n, blockNumber: block })
    expect(blockReads).toEqual([{ cacheTime: 0 }])
    // Counted on the request ceiling, never the send ceiling the purchase routes use.
    expect(limited).toEqual(['ip:203.0.113.7', 'net:203.0.113.0/24'])
    expect(baseRoute.maxDuration).toBe(30)

    const bnb = await answered(await bnbRoute.POST(ask('bnb', bnbBody({ slots: 3 }))))
    const bnbStock = (bnbAmount() * 6_610_307_176_409_894n) / DOLLAR_BSC_USD
    expect(bnb).toEqual({
      status: 200,
      json: {
        kind: 'price',
        block: BNB_BLOCK.number.toString(),
        stockOut: bnbStock.toString(),
        minStockOut: minStockOutFloor(bnbStock).toString(),
        sharesPerSlotAtLeast: (minStockOutFloor(bnbStock) / 3n).toString(),
      },
      cookies: [],
    })
    expect(bnbAsks).toEqual([{ token: NVDAB, amountIn: bnbAmount(), payer: PRICE_ONLY_PAYER, vault: BNB_VAULT }])
    expect(limited.slice(2)).toEqual(['ip:203.0.113.7', 'net:203.0.113.0/24'])
    expect(bnbRoute.maxDuration).toBe(60)

    // A payer, or any field the price does not take, is refused before anything is read.
    const stranger = getAddress(keccak256(toHex('stranger')).slice(0, 42))
    const badBase = [
      baseBody({ payer: stranger }),
      baseBody({ chainId: 56 }),
      baseBody({ vault: BNB_VAULT }),
      baseBody({ slots: 0 }),
      baseBody({ slots: 501 }),
      baseBody({ amountIn: '0' }),
      baseBody({ amountIn: 5_000_000 }),
      { chainId: 8453, vault: BASE_VAULT, token: NVDA, slots: 2 },
    ]
    for (const body of badBase) {
      expect(await answered(await baseRoute.POST(ask('base', body))), JSON.stringify(body)).toEqual({ status: 400, json: { kind: 'refused', code: 'price:bad_request' }, cookies: [] })
    }
    for (const body of [bnbBody({ payer: stranger }), bnbBody({ chainId: 8453 }), bnbBody({ vault: BASE_VAULT }), bnbBody({ amountIn: '-1' })]) {
      expect((await answered(await bnbRoute.POST(ask('bnb', body)))).json, JSON.stringify(body)).toEqual({ kind: 'refused', code: 'price:bad_request' })
    }
    expect(baseAsks).toHaveLength(1)
    expect(bnbAsks).toHaveLength(1)

    // Each quote's own refusal goes out under the price prefix, and a BNB route built for anyone but the vault is refused.
    state.quoteBuy = async () => ({ kind: 'refused', code: 'impact_too_high' })
    expect(await answered(await baseRoute.POST(ask('base', baseBody({ amountIn: '7000000' }))))).toEqual({ status: 409, json: { kind: 'refused', code: 'price:impact_too_high' }, cookies: [] })
    bnbAnswer = () => ({ kind: 'refused', code: 'price_off', detail: null, vaultRefusal: null })
    expect((await answered(await bnbRoute.POST(ask('bnb', bnbBody({ amountIn: (7n * DOLLAR_BSC_USD).toString() })))))).toMatchObject({ json: { kind: 'refused', code: 'price:price_off' } })
    bnbAnswer = (request) => bnbQuoted(request, { builtFor: 'payer' })
    expect((await answered(await bnbRoute.POST(ask('bnb', bnbBody({ amountIn: (8n * DOLLAR_BSC_USD).toString() })))))).toMatchObject({ json: { kind: 'refused', code: 'price:quote_refused' } })
  })

  it('buy-price stores nothing and signs nothing', async () => {
    const withSession = { ...ALLOWED, cookie: `moi_buy_session=${'A'.repeat(43)}` }
    const base = await answered(await baseRoute.POST(ask('base', baseBody(), withSession)))
    const bnb = await answered(await bnbRoute.POST(ask('bnb', bnbBody())))
    expect([base.status, bnb.status]).toEqual([200, 200])
    // Nothing reached the store, the approver, the relayer, the payer proof or the signature log on either chain.
    expect(touched).toEqual([])
    // No cookie is set, and the replies carry nothing a purchase could be made from: no ServerOk, route or calls.
    expect([base.cookies, bnb.cookies]).toEqual([[], []])
    expect(Object.keys(base.json).sort()).toEqual(['blockNumber', 'kind', 'minStockOut', 'priceImpactBps', 'sharesPerSlotAtLeast', 'stockOut'])
    expect(Object.keys(bnb.json).sort()).toEqual(['block', 'kind', 'minStockOut', 'sharesPerSlotAtLeast', 'stockOut'])

    // A refused ask touches none of them either.
    state.quoteBuy = async () => ({ kind: 'refused', code: 'vault_paused' })
    expect((await answered(await baseRoute.POST(ask('base', baseBody({ amountIn: '9000000' }))))).json).toEqual({ kind: 'refused', code: 'price:vault_paused' })
    expect(touched).toEqual([])
  })

  it('buy-price refuses a blocked country', async () => {
    const places: Array<Record<string, string>> = [
      { 'x-vercel-ip-country': 'US', 'x-real-ip': '203.0.113.7' },
      { 'x-vercel-ip-country': 'GB', 'x-real-ip': '203.0.113.7' },
      { 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43', 'x-real-ip': '203.0.113.7' },
      { 'x-vercel-ip-country': 'UA', 'x-real-ip': '203.0.113.7' },
      { 'x-real-ip': '203.0.113.7' },
    ]
    for (const headers of places) {
      for (const [route, body] of [
        [baseRoute, baseBody()],
        [bnbRoute, bnbBody()],
      ] as const) {
        const refused = await answered(await route.POST(ask(route === baseRoute ? 'base' : 'bnb', body, headers)))
        expect(refused, JSON.stringify(headers)).toEqual({ status: 403, json: { kind: 'refused', code: 'price:blocked_place' }, cookies: [] })
      }
    }
    // Nothing was counted or priced for any of them.
    expect(limited).toEqual([])
    expect(blockReads).toEqual([])
    expect([baseAsks, bnbAsks]).toEqual([[], []])
    // A deployment that cannot see the caller's country refuses too.
    vi.stubEnv('VERCEL', '0')
    expect((await answered(await baseRoute.POST(ask('base', baseBody())))).json).toEqual({ kind: 'refused', code: 'price:blocked_place' })
    expect(baseAsks).toEqual([])
  })

  it('BNB buy-price refuses SPYB', async () => {
    for (const token of [bStock('SPYB'), bStock('QQQB'), NVDA]) {
      const refused = await answered(await bnbRoute.POST(ask('bnb', bnbBody({ token }))))
      expect(refused.json, token).toEqual({ kind: 'refused', code: 'price:bad_token' })
    }
    expect(bnbAsks).toEqual([])
    expect((await answered(await bnbRoute.POST(ask('bnb', bnbBody())))).json.kind).toBe('price')
    expect(bnbAsks).toHaveLength(1)
  })

  it('BNB buy-price refuses a gift outside the send bounds before asking Binance', async () => {
    const dollars = (n: bigint) => (n * 10n ** 18n).toString()
    const outside = [
      [bnbBody({ slots: 1, amountIn: dollars(101n) }), 'price:over_cap'],
      [bnbBody({ slots: 3, amountIn: dollars(1001n) }), 'price:over_cap'],
      [bnbBody({ slots: 5, amountIn: dollars(4n) }), 'price:too_little_each'],
    ] as const
    for (const [body, code] of outside) {
      expect((await answered(await bnbRoute.POST(ask('bnb', body)))).json).toEqual({ kind: 'refused', code })
    }
    expect(bnbAsks).toEqual([])
  })

  it('buy-price keeps an identical ask for 5 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'))
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

    expect((await answered(await baseRoute.POST(ask('base', baseBody())))).status).toBe(200)
    expect((await answered(await baseRoute.POST(ask('base', baseBody())))).status).toBe(200)
    expect(baseAsks).toHaveLength(1)
    expect(blockReads).toHaveLength(2)
    // Another slot count is another ask; a new block is a new price.
    await baseRoute.POST(ask('base', baseBody({ slots: 3 })))
    expect(baseAsks).toHaveLength(2)
    block += 1n
    await baseRoute.POST(ask('base', baseBody()))
    expect(baseAsks).toHaveLength(3)
    later(4_999)
    await baseRoute.POST(ask('base', baseBody()))
    expect(baseAsks).toHaveLength(3)
    later(1)
    await baseRoute.POST(ask('base', baseBody()))
    expect(baseAsks).toHaveLength(4)

    // A refusal is never kept.
    state.quoteBuy = async (request) => {
      baseAsks.push(request)
      return { kind: 'refused', code: 'upstream_error' }
    }
    await baseRoute.POST(ask('base', baseBody({ amountIn: '6000000' })))
    await baseRoute.POST(ask('base', baseBody({ amountIn: '6000000' })))
    expect(baseAsks).toHaveLength(6)

    // On BNB Chain the slots do not change Binance's answer, so one route serves both, each with its own share.
    const two = await answered(await bnbRoute.POST(ask('bnb', bnbBody({ slots: 2 }))))
    const four = await answered(await bnbRoute.POST(ask('bnb', bnbBody({ slots: 4 }))))
    expect(bnbAsks).toHaveLength(1)
    expect(BigInt(two.json.sharesPerSlotAtLeast as string)).toBe(BigInt(four.json.minStockOut as string) / 2n)
    expect(BigInt(four.json.sharesPerSlotAtLeast as string)).toBe(BigInt(four.json.minStockOut as string) / 4n)
    later(5_000)
    await bnbRoute.POST(ask('bnb', bnbBody()))
    expect(bnbAsks).toHaveLength(2)
  })
})
