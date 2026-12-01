// Not covered here: whether a route still trades. These tests read bytes only: the captured routes in
// test/fixtures/escrow-routes are real answers from Binance (30 November 2026), and every refusal is built by this
// file's own encoder, which describes the layout independently of the module. A separate live run, not part of
// this suite, simulates each captured kind of route through the deployed vault against live BNB Chain state.
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { concat, encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, keccak256, maxUint256, numberToHex, slice, type Address, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { checkRoute, FEE_RECIPIENT, INNER_ROUTER, MAX_ROUTE_BYTES, type RouteExpectation } from '../src/escrow/routeCheck.ts'

const FIXTURES = new URL('./fixtures/escrow-routes/', import.meta.url)
const BSC_USD = getAddress('0x55d398326f99059fF775485246999027B3197955')
const NVDAB = getAddress('0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436')
const AAPLB = getAddress('0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A')
const WBNB = getAddress('0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c')
const ADAPTER = getAddress('0x13643189A39E3d6b2C6cAB20bB705A11cCB76AF9')
const POOL = getAddress('0xDD9d5164CcBc57bE377a964Fc064135b03D06177')
const V4_ADAPTER = getAddress('0xe4DF7c2DFBDa34D75b5BcBD484c66A6E67F815e9')
const PANCAKE_MANAGER = getAddress('0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b')
const STRANGER = getAddress('0x1111111111111111111111111111111111111111')
// A real Topaz CL hop from the MSFTB route of 30 November 2026: BSC-USD to TOPAZ_MID in pool TOPAZ_POOL at spacing 50.
const TOPAZ_FACTORY = getAddress('0x73DC984D9490286E735548f61dfCCec67Af82ed9')
const TOPAZ_IMPLEMENTATION = getAddress('0x18e68051d1b1fB44cb539cA4436F112D28577AF7')
const TOPAZ_ADAPTER = getAddress('0x0c73AeAD5E10438356265c93d8C47567bdce6CeC')
const TOPAZ_MID = getAddress('0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c')
const TOPAZ_POOL = getAddress('0x4915F50365FcbE72198aaD40F9a835E21809C327')
const ZERO = '0x0000000000000000000000000000000000000000' as const
const TEN = 10n * 10n ** 18n
const NOW = 1_796_018_000n
const DEADLINE = NOW + 500n
const QUOTED = 66_255_914_953_319_840n
const MIN = (QUOTED * 99n) / 100n

const pathComponents = [
  { type: 'address[]' },
  { type: 'address[]' },
  { type: 'uint256[]' },
  { type: 'bytes[]' },
  { type: 'uint256' },
] as const

type Hop = { adapters: Address[]; assetTo: Address[]; rawData: bigint[]; venueData: Hex[]; fromToken: bigint }

type Route = {
  orderId: bigint
  reserved: bigint
  router: Address
  fromToken: Address
  fromAmount: bigint
  toToken: Address
  minReturn: bigint
  feeRecipient: Address
  quotedOut: bigint
  innerSelector: Hex
  innerOrderId: bigint
  innerReserved: [bigint, bigint, bigint, bigint]
  innerQuotedOut: bigint
  baseFromToken: bigint
  baseToToken: Address
  baseAmount: bigint
  baseMinReturn: bigint
  baseDeadline: bigint
  batchAmounts: bigint[]
  batches: Hop[][]
  makerOrders: bigint[]
  trailer: Hex
}

const word = (address: Address) => BigInt(address)
const raw = (pool: Address | typeof ZERO, weight = 10_000n, reverse = true) => (reverse ? 1n << 255n : 0n) | (weight << 160n) | BigInt(pool)

function concentrated(tokenIn: Address, tokenOut: Address, more: Partial<{ priceLimit: bigint; reserved: bigint; fee: number }> = {}): Hex {
  const pool = encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'uint256' }],
    [tokenIn, tokenOut, more.fee ?? 500, more.reserved ?? 0n],
  )
  return encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [more.priceLimit ?? 0n, pool])
}

function topaz(tokenIn: Address, tokenOut: Address, more: Partial<{ tickSpacing: number; factory: Address; priceLimit: bigint }> = {}): Hex {
  const pool = encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'int24' }, { type: 'address' }],
    [tokenIn, tokenOut, more.tickSpacing ?? 50, more.factory ?? TOPAZ_FACTORY],
  )
  return encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [more.priceLimit ?? 0n, pool])
}

// CREATE2 written out by hand: keccak256(0xff, factory, salt, keccak256(clone creation code)), last 20 bytes.
function topazPoolOf(tokenA: Address, tokenB: Address, tickSpacing: number): Address {
  const [token0, token1] = BigInt(tokenA) < BigInt(tokenB) ? [tokenA, tokenB] : [tokenB, tokenA]
  const salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'int24' }], [token0, token1, tickSpacing]))
  const creation = keccak256(concat(['0x3d602d80600a3d3981f3363d3d373d3d3d363d73', TOPAZ_IMPLEMENTATION, '0x5af43d82803e903d91602b57fd5bf3']))
  return getAddress(slice(keccak256(concat(['0xff', TOPAZ_FACTORY, salt, creation])), 12))
}

const topazHop = (tokenIn: Address, tokenOut: Address, pool: Address = topazPoolOf(tokenIn, tokenOut, 50), venue: Hex = topaz(tokenIn, tokenOut)): Hop => ({
  adapters: [TOPAZ_ADAPTER],
  assetTo: [TOPAZ_ADAPTER],
  rawData: [raw(pool)],
  venueData: [venue],
  fromToken: word(tokenIn),
})

const pair = (tokenIn: Address, tokenOut: Address, extra: Hex = '0x'): Hex =>
  encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'bytes' }], [tokenIn, tokenOut, extra])

function uniswapV4(currencyIn: Address, steps: { currency: Address; hooks?: Address; hookData?: Hex }[]): Hex {
  return encodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          { type: 'address' },
          { type: 'tuple[]', components: [{ type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }, { type: 'bytes' }] },
        ],
      },
    ],
    [[currencyIn, steps.map((s) => [s.currency, 20_000, 200, s.hooks ?? ZERO, s.hookData ?? '0x'] as const)]],
  )
}

function pancakeV4(currencyIn: Address, steps: { currency: Address; hooks?: Address }[]): Hex {
  return encodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          { type: 'address' },
          {
            type: 'tuple[]',
            components: [{ type: 'address' }, { type: 'uint24' }, { type: 'address' }, { type: 'address' }, { type: 'bytes' }, { type: 'bytes32' }],
          },
        ],
      },
    ],
    [[currencyIn, steps.map((s) => [s.currency, 67, s.hooks ?? ZERO, PANCAKE_MANAGER, '0x', numberToHex(0x10000n, { size: 32 })] as const)]],
  )
}

const singleHop = (venueData: Hex = concentrated(BSC_USD, NVDAB)): Hop => ({
  adapters: [ADAPTER],
  assetTo: [ADAPTER],
  rawData: [raw(POOL)],
  venueData: [venueData],
  fromToken: word(BSC_USD),
})

function route(more: Partial<Route> = {}): Route {
  return {
    orderId: 5_384_192_543_992_840_290n,
    reserved: 0n,
    router: INNER_ROUTER,
    fromToken: BSC_USD,
    fromAmount: TEN,
    toToken: NVDAB,
    minReturn: MIN,
    feeRecipient: FEE_RECIPIENT,
    quotedOut: QUOTED,
    innerSelector: '0x47ee97ff',
    innerOrderId: 12_211_117_068_474_274_042n,
    innerReserved: [0n, 0n, 0n, 0n],
    innerQuotedOut: QUOTED,
    baseFromToken: word(BSC_USD),
    baseToToken: NVDAB,
    baseAmount: TEN,
    baseMinReturn: MIN + 1n,
    baseDeadline: DEADLINE,
    batchAmounts: [TEN],
    batches: [[singleHop()]],
    makerOrders: [],
    trailer: `0x${'00'.repeat(64)}`,
    ...more,
  }
}

function encode(r: Route): Hex {
  const [a, b, c, d] = r.innerReserved
  const args = encodeAbiParameters(
    [
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'tuple', components: [{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }] },
      { type: 'uint256[]' },
      { type: 'tuple[][]', components: pathComponents },
      { type: 'uint256[]' },
    ],
    [
      r.innerOrderId,
      a,
      b,
      c,
      r.innerQuotedOut,
      d,
      [r.baseFromToken, r.baseToToken, r.baseAmount, r.baseMinReturn, r.baseDeadline],
      r.batchAmounts,
      r.batches.map((hops) => hops.map((h) => [h.adapters, h.assetTo, h.rawData, h.venueData, h.fromToken] as const)),
      r.makerOrders,
    ],
  )
  const inner = `${r.innerSelector}${args.slice(2)}${r.trailer.slice(2)}` as Hex
  const outer = encodeAbiParameters(
    [
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'bytes' },
    ],
    [r.orderId, r.reserved, r.router, r.fromToken, r.fromAmount, r.toToken, r.minReturn, r.feeRecipient, r.quotedOut, inner],
  )
  return `0xad43f73d${outer.slice(2)}`
}

const expectNvdab: RouteExpectation = { stock: NVDAB, amountIn: TEN, serverOkDeadline: NOW + 300n }
const reason = (data: unknown, expectation: RouteExpectation = expectNvdab) => {
  const result = checkRoute(data, expectation)
  return result.ok ? 'ok' : result.reason
}

// The word of the trading call at `index`, counted after the selector, replaced by `value`.
function withOuterWord(data: Hex, index: number, value: Hex): Hex {
  const at = 10 + 64 * index
  return `${data.slice(0, at)}${value.slice(2)}${data.slice(at + 64)}` as Hex
}

type Fixture = { symbol: string; token: string; amountIn: string; block: { timestamp: string }; swap: { tx: { data: Hex } } }

describe('checkRoute on real routes', () => {
  it('passes the captured route for each of the seven stocks at $1 and for NVDAB at $10', () => {
    const files = readdirSync(fileURLToPath(FIXTURES)).filter((name) => name.endsWith('.json')).sort()
    expect(files).toEqual(['aaplb-1.json', 'amznb-1.json', 'googlb-1.json', 'metab-1.json', 'msftb-1.json', 'nvdab-1.json', 'nvdab-10.json', 'tslab-1.json'])
    for (const name of files) {
      const fixture = JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8')) as Fixture
      const result = checkRoute(fixture.swap.tx.data, {
        stock: fixture.token,
        amountIn: BigInt(fixture.amountIn),
        serverOkDeadline: BigInt(fixture.block.timestamp) + 300n,
      })
      expect(result.ok, name).toBe(true)
      if (result.ok) expect(result.route.stock).toBe(getAddress(fixture.token))
    }
  })

  it('refuses the October route whose venue data carries a market maker signed quote', () => {
    const october = JSON.parse(readFileSync(new URL('./fixtures/plan-buy.json', import.meta.url), 'utf8')) as { swap: { tx: { data: Hex } } }
    expect(reason(october.swap.tx.data, { stock: NVDAB, amountIn: 10n ** 18n, serverOkDeadline: 0n })).toBe('unknown_venue')
  })
})

describe('checkRoute on built routes', () => {
  it('passes each venue layout, a split and a multi-hop route, and reports what it read', () => {
    const result = checkRoute(encode(route()), expectNvdab)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.route).toMatchObject({ amountIn: TEN, stock: NVDAB, deadline: DEADLINE, quotedOut: QUOTED, minReturn: MIN, innerMinReturn: MIN + 1n })
      expect(result.route.batches[0]?.hops[0]?.venues[0]).toEqual({ kind: 'concentrated_pool', adapter: ADAPTER, pool: POOL, weight: 10_000n })
    }
    expect(reason(encode(route({ batches: [[singleHop(pair(BSC_USD, NVDAB))]] })))).toBe('ok')
    expect(reason(encode(route({ batches: [[singleHop(uniswapV4(BSC_USD, [{ currency: NVDAB }]))]] })))).toBe('ok')
    expect(reason(encode(route({ batches: [[singleHop(pancakeV4(BSC_USD, [{ currency: NVDAB }]))]] })))).toBe('ok')
    const halves = [TEN / 2n, TEN / 2n]
    expect(reason(encode(route({ batchAmounts: halves, batches: [[singleHop()], [singleHop(pair(BSC_USD, NVDAB))]] })))).toBe('ok')
    const throughAaplb: Hop[] = [
      singleHop(concentrated(BSC_USD, AAPLB)),
      { ...singleHop(uniswapV4(AAPLB, [{ currency: NVDAB }])), adapters: [V4_ADAPTER], assetTo: [V4_ADAPTER], rawData: [raw(ZERO)], fromToken: word(AAPLB) },
    ]
    expect(reason(encode(route({ batches: [throughAaplb] })))).toBe('ok')
    const toPair: Hop = { adapters: [STRANGER], assetTo: [POOL], rawData: [raw(POOL)], venueData: ['0x'], fromToken: word(WBNB) }
    expect(reason(encode(route({ batches: [[singleHop(concentrated(BSC_USD, WBNB)), toPair]] })))).toBe('ok')
    expect(topazPoolOf(BSC_USD, TOPAZ_MID, 50)).toBe(TOPAZ_POOL)
    const throughTopaz = checkRoute(encode(route({ batches: [[topazHop(BSC_USD, TOPAZ_MID, TOPAZ_POOL), { ...singleHop(concentrated(TOPAZ_MID, NVDAB)), fromToken: word(TOPAZ_MID) }]] })), expectNvdab)
    expect(throughTopaz.ok && throughTopaz.route.batches[0]?.hops[0]?.venues[0]).toEqual({ kind: 'topaz_cl', adapter: TOPAZ_ADAPTER, pool: TOPAZ_POOL, weight: 10_000n })
    const twoVenues: Hop = { ...singleHop(), adapters: [ADAPTER, ADAPTER], assetTo: [ADAPTER, ADAPTER], rawData: [raw(POOL, 4_000n), raw(POOL, 6_000n, false)], venueData: [concentrated(BSC_USD, NVDAB), concentrated(BSC_USD, NVDAB)] }
    expect(reason(encode(route({ batches: [[twoVenues]] })))).toBe('ok')
  })

  it('refuses call data that is not a call of the trading function', () => {
    const good = encode(route())
    expect(reason(`0x12345678${good.slice(10)}`)).toBe('wrong_selector')
    expect(reason('0xad43f73')).toBe('not_bytes')
    expect(reason(good.slice(0, -1))).toBe('not_bytes')
    expect(reason(`${good}zz`)).toBe('not_bytes')
    expect(reason(42)).toBe('not_bytes')
    expect(reason(`0xad43f73d${'00'.repeat(MAX_ROUTE_BYTES)}`)).toBe('too_long')
    expect(reason(good.slice(0, 400))).toBe('undecodable')
  })

  it('refuses an inner router or inner function other than the one the layout describes', () => {
    expect(reason(encode(route({ router: STRANGER })))).toBe('unknown_router')
    expect(reason(encode(route({ innerSelector: '0xb80c2f09' })))).toBe('unknown_router')
  })

  it('refuses any input other than BSC-USD', () => {
    expect(reason(encode(route({ fromToken: STRANGER })))).toBe('input_not_bsc_usd')
    expect(reason(encode(route({ baseFromToken: word(STRANGER) })))).toBe('input_not_bsc_usd')
    expect(reason(encode(route({ baseFromToken: word(BSC_USD) | (1n << 255n) })))).toBe('input_not_bsc_usd')
    expect(reason(encode(route({ batches: [[{ ...singleHop(concentrated(WBNB, NVDAB)), fromToken: word(WBNB) }]] })))).toBe('input_not_bsc_usd')
    expect(reason(encode(route({ batches: [[{ ...singleHop(), fromToken: word(BSC_USD) | (1n << 200n) }]] })))).toBe('unknown_field')
  })

  it('refuses any amount other than amountIn, in every place the route states it', () => {
    expect(reason(encode(route()), { ...expectNvdab, amountIn: TEN - 1n })).toBe('amount_mismatch')
    expect(reason(encode(route({ fromAmount: TEN + 1n })))).toBe('amount_mismatch')
    expect(reason(encode(route({ baseAmount: TEN + 1n })))).toBe('amount_mismatch')
    expect(reason(encode(route({ batchAmounts: [TEN - 1n] })))).toBe('amount_mismatch')
    expect(reason(encode(route({ batchAmounts: [TEN, 0n], batches: [[singleHop()], [singleHop()]] })))).toBe('amount_mismatch')
    expect(reason(encode(route({ batchAmounts: [TEN, TEN], batches: [[singleHop()]] })))).toBe('amount_mismatch')
    expect(reason(encode(route({ batches: [[{ ...singleHop(), rawData: [raw(POOL, 9_999n)] }]] })))).toBe('amount_mismatch')
  })

  it('refuses any output other than the gift stock', () => {
    expect(reason(encode(route()), { ...expectNvdab, stock: AAPLB })).toBe('output_not_stock')
    expect(reason(encode(route({ toToken: AAPLB })))).toBe('output_not_stock')
    expect(reason(encode(route({ baseToToken: AAPLB })))).toBe('output_not_stock')
    expect(reason(encode(route({ batches: [[singleHop(concentrated(BSC_USD, AAPLB))]] })))).toBe('output_not_stock')
    expect(reason(encode(route({ batches: [[singleHop(uniswapV4(BSC_USD, [{ currency: NVDAB }, { currency: ZERO }]))]] })))).toBe('output_not_stock')
  })

  it('refuses a route deadline earlier than the ServerOk deadline and passes one equal to it', () => {
    expect(reason(encode(route()), { ...expectNvdab, serverOkDeadline: DEADLINE })).toBe('ok')
    expect(reason(encode(route()), { ...expectNvdab, serverOkDeadline: DEADLINE + 1n })).toBe('deadline_too_early')
    expect(reason(encode(route({ baseDeadline: 1n << 64n })))).toBe('unknown_field')
  })

  it('refuses a changed fee recipient and any set field where a receiver or a fee split could sit', () => {
    expect(reason(encode(route({ feeRecipient: STRANGER })))).toBe('fee_recipient')
    expect(reason(encode(route({ reserved: word(STRANGER) })))).toBe('unknown_field')
    for (let i = 0; i < 4; i += 1) {
      const innerReserved: Route['innerReserved'] = [0n, 0n, 0n, 0n]
      innerReserved[i] = word(STRANGER)
      expect(reason(encode(route({ innerReserved }))), `inner word ${i}`).toBe('unknown_field')
    }
    const commission = `0x${'00'.repeat(32)}3ca20afc2aaa0000000000000000000000000000000000000000000000000000` as Hex
    expect(reason(encode(route({ trailer: commission })))).toBe('trailer_set')
    expect(reason(encode(route({ batches: [[{ ...singleHop(), rawData: [raw(POOL) | (1n << 200n)] }]] })))).toBe('unknown_field')
    expect(reason(encode(route({ batches: [[{ ...singleHop(), assetTo: [STRANGER] }]] })))).toBe('hop_input_elsewhere')
  })

  it('refuses an approval hidden anywhere in the bytes', () => {
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [STRANGER, maxUint256] })
    const good = encode(route())
    expect(reason(`${good}${approve.slice(2)}`)).toBe('undecodable')
    expect(reason(encode(route({ batches: [[singleHop(approve)]] })))).toBe('unknown_venue')
    expect(reason(encode(route({ batches: [[singleHop(pair(BSC_USD, NVDAB, approve))]] })))).toBe('unknown_venue')
    expect(reason(encode(route({ trailer: `0x${approve.slice(2, 130)}` })))).toBe('trailer_set')
    expect(reason(encode(route({ batches: [[singleHop(uniswapV4(BSC_USD, [{ currency: NVDAB, hookData: approve }]))]] })))).toBe('venue_hook')
  })

  it('refuses market-maker orders, hooked pools and venue data it cannot read', () => {
    expect(reason(encode(route({ makerOrders: [1n] })))).toBe('market_maker_order')
    expect(reason(encode(route({ batches: [[singleHop(uniswapV4(BSC_USD, [{ currency: NVDAB, hooks: STRANGER }]))]] })))).toBe('venue_hook')
    expect(reason(encode(route({ batches: [[singleHop(pancakeV4(BSC_USD, [{ currency: NVDAB, hooks: STRANGER }]))]] })))).toBe('venue_hook')
    expect(reason(encode(route({ batches: [[singleHop(concentrated(BSC_USD, NVDAB, { priceLimit: 1n }))]] })))).toBe('unknown_venue')
    expect(reason(encode(route({ batches: [[singleHop(concentrated(BSC_USD, NVDAB, { reserved: 1n }))]] })))).toBe('unknown_venue')
    expect(reason(encode(route({ batches: [[singleHop(`0x${'ab'.repeat(96)}`)]] })))).toBe('unknown_venue')
    expect(reason(encode(route({ batches: [[singleHop(concentrated(AAPLB, NVDAB))]] })))).toBe('venue_mismatch')
  })

  it('holds a Topaz CL hop to the proven factory and to the pool that factory deploys', () => {
    expect(reason(encode(route({ batches: [[topazHop(BSC_USD, NVDAB)]] })))).toBe('ok')
    expect(reason(encode(route({ batches: [[topazHop(BSC_USD, NVDAB, undefined, topaz(BSC_USD, NVDAB, { factory: STRANGER }))]] })))).toBe('unknown_venue')
    expect(reason(encode(route({ batches: [[topazHop(BSC_USD, NVDAB, POOL)]] })))).toBe('venue_mismatch')
    expect(reason(encode(route({ batches: [[topazHop(BSC_USD, NVDAB, topazPoolOf(BSC_USD, NVDAB, 100))]] })))).toBe('venue_mismatch')
    for (const tickSpacing of [0, -50]) {
      expect(reason(encode(route({ batches: [[topazHop(BSC_USD, NVDAB, undefined, topaz(BSC_USD, NVDAB, { tickSpacing }))]] }))), `spacing ${tickSpacing}`).toBe('unknown_venue')
    }
    expect(reason(encode(route({ batches: [[topazHop(BSC_USD, NVDAB, undefined, topaz(BSC_USD, NVDAB, { priceLimit: 1n }))]] })))).toBe('unknown_venue')
    expect(reason(encode(route({ batches: [[topazHop(BSC_USD, NVDAB, undefined, topaz(AAPLB, NVDAB))]] })))).toBe('venue_mismatch')
    expect(reason(encode(route({ batches: [[{ ...topazHop(BSC_USD, NVDAB), rawData: [raw(ZERO)] }]] })))).toBe('venue_mismatch')
    // A fee-pool blob whose fourth word is the Topaz factory reads as a Topaz hop, so it must name its Topaz pool.
    expect(reason(encode(route({ batches: [[singleHop(concentrated(BSC_USD, NVDAB, { reserved: BigInt(TOPAZ_FACTORY) }))]] })))).toBe('venue_mismatch')
  })

  it('refuses an encoding that does not re-encode to itself', () => {
    const good = encode(route())
    const dirtyToToken = `0x01${'00'.repeat(11)}${NVDAB.slice(2).toLowerCase()}` as Hex
    expect(reason(withOuterWord(good, 5, dirtyToToken))).toBe('undecodable')
    const movedBytes = withOuterWord(good, 9, numberToHex(0x160n, { size: 32 }))
    expect(reason(movedBytes)).toBe('undecodable')
  })

  it('refuses a quote or minimum that does not hang together', () => {
    expect(reason(encode(route({ innerQuotedOut: QUOTED + 1n })))).toBe('quote_mismatch')
    expect(reason(encode(route({ quotedOut: 0n, innerQuotedOut: 0n, minReturn: 0n, baseMinReturn: 0n })))).toBe('quote_mismatch')
    expect(reason(encode(route({ minReturn: 0n })))).toBe('bad_minimum')
    expect(reason(encode(route({ baseMinReturn: QUOTED + 1n })))).toBe('bad_minimum')
  })

  it('refuses a malformed expectation and never throws on anything', () => {
    const good = encode(route())
    expect(reason(good, { ...expectNvdab, stock: 'NVDAB' })).toBe('bad_expectation')
    expect(reason(good, { ...expectNvdab, stock: BSC_USD })).toBe('bad_expectation')
    expect(reason(good, { ...expectNvdab, amountIn: 0n })).toBe('bad_expectation')
    expect(reason(good, { ...expectNvdab, serverOkDeadline: -1n })).toBe('bad_expectation')
    expect(reason(good, null as unknown as RouteExpectation)).toBe('bad_expectation')
    for (const junk of [null, undefined, {}, [], '0x', `0xad43f73d${'ff'.repeat(320)}`]) expect(() => checkRoute(junk, expectNvdab)).not.toThrow()
    expect(reason(encode(route({ batches: [], batchAmounts: [] })))).toBe('too_many_parts')
  })
})
