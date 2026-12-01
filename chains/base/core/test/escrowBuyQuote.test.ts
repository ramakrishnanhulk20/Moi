// Not covered here: Base mainnet. A fake node behind viem's custom transport answers every read, the Multicall3
// batch and the MetaQuoter, so this file proves which reads quoteBuy pins to which block, its arithmetic and each
// refusal, not how Aero prices a pool today or how its fee hook moves. A separate live run, not part of this suite,
// quotes the deployed vault against the real network and simulates the purchase it prices.
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { base } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { minStockOutFloor } from '@moi/escrow/serverOk'
import { poolRoute } from '@moi/escrow/typedData'
import { clFactoryAbi, clPoolAbi, metaquoterAbi, swapRouterAbi } from '../src/abi/aero.ts'
import { b20FactoryAbi } from '../src/abi/b20.ts'
import { aggregatorV3Abi } from '../src/abi/chainlink.ts'
import { AERO_CL_FACTORY, AERO_METAQUOTER, AERO_SWAP_ROUTER, BASE_USDC } from '../src/aero.ts'
import { B20_FACTORY_ADDRESS } from '../src/b20.ts'
import { MAX_PRICE_IMPACT_BPS, priceImpactBps, USDC_IN_PRICE_FLOOR } from '../src/quote.ts'
import { LAUNCH_STOCKS, type Stock } from '../src/stocks.ts'
import { b20GiftVaultAbi } from '../src/escrow/abi.ts'
import { quoteBuy, type BuyQuoteLogLine, type BuyQuoteReader, type BuyQuoteResult } from '../src/escrow/buyQuote.ts'

const VAULT: Address = '0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265'
const OLD_BASE_VAULT: Address = '0xf97e6c5e16233092a566a619c5e74F2303139C74'
const MULTICALL3 = getAddress(base.contracts.multicall3.address)
const NVDA = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA') as Stock
const ROUTE = poolRoute(10)
const BLOCK = 63_400_000n
const SQRT_AFTER = 1n << 96n
// About NVDAc's live rate: 5 USDC bought 3,336,827 raw units on 27 November.
const RAW_PER_USDC_MILLION = 667_365n

function isqrt(n: bigint): bigint {
  if (n < 2n) return n
  let x = n
  let y = (x + 1n) / 2n
  while (y < x) {
    x = y
    y = (x + n / x) / 2n
  }
  return x
}

/** The pool price before the trade at which `amountIn` buying `amountOut` pays no more than the mid price. */
function midFor(amountIn: bigint, amountOut: bigint): bigint {
  return isqrt((amountOut << 192n) / amountIn)
}
// The fake pool's mid is its rate before fees, so a quote at fee f pays about f over it.
const MID = midFor(1_000_000n, RAW_PER_USDC_MILLION)

const aggregate3Abi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
])

type Quote = Readonly<{ kind: 'ok'; feePpm: bigint; sqrtAfter?: bigint; amountOut?: bigint }> | Readonly<{ kind: 'revert' }> | Readonly<{ kind: 'down' }>

type World = {
  chainId: number
  blockNumber: bigint
  listed: boolean
  tickSpacing: number
  route: Hex
  paused: boolean
  poolTickSpacing: number
  sqrtBefore: bigint
  quote: Quote
  vaultDown: boolean
}

function world(overrides: Partial<World> = {}): World {
  return {
    chainId: base.id,
    blockNumber: BLOCK,
    listed: true,
    tickSpacing: 10,
    route: ROUTE,
    paused: false,
    poolTickSpacing: 10,
    sqrtBefore: MID,
    quote: { kind: 'ok', feePpm: 218n },
    vaultDown: false,
    ...overrides,
  }
}

/** What the fake pool delivers for `amountIn` USDC units at a pool fee of `feePpm` parts per million. */
function poolOut(amountIn: bigint, feePpm: bigint): bigint {
  return (amountIn * RAW_PER_USDC_MILLION * (1_000_000n - feePpm)) / 1_000_000_000_000n
}

class Reverted extends Error {
  code = 3
  data: Hex
  constructor(data: Hex) {
    super('execution reverted')
    this.data = data
  }
}

function fakeNode(w: World) {
  const methods: string[] = []
  const reads: Array<{ to: Address; functionName: string; block: unknown }> = []

  const answer = (to: Address, data: Hex, block: unknown): Hex => {
    const at = getAddress(to)
    const read = (abi: Parameters<typeof decodeFunctionData>[0]['abi'], result: (name: string, args: readonly unknown[]) => unknown) => {
      const { functionName, args } = decodeFunctionData({ abi, data })
      reads.push({ to: at, functionName, block })
      return encodeFunctionResult({ abi, functionName, result: result(functionName, args ?? []) } as never)
    }
    if (at === getAddress(VAULT)) {
      if (w.vaultDown) throw new Error('HTTP request failed. Status: 429')
      return read(b20GiftVaultAbi, (name, args) => {
        if (name === 'paused') return w.paused
        if (getAddress(args[0] as Address) !== NVDA.token) throw new Error(`unexpected token ${String(args[0])}`)
        if (name === 'isListed') return w.listed
        if (name === 'tickSpacingOf') return w.tickSpacing
        if (name === 'poolRoute') return w.route
        throw new Error(`unexpected vault read ${name}`)
      })
    }
    if (at === AERO_METAQUOTER) {
      const q = w.quote
      if (q.kind === 'down') throw new Error('HTTP request failed. Status: 503')
      if (q.kind === 'revert') throw new Reverted('0x')
      return read(metaquoterAbi, (_name, args) => {
        const [pool, tokenIn, amountIn, limit] = args as [Address, Address, bigint, bigint]
        if (getAddress(pool) !== NVDA.pool || getAddress(tokenIn) !== BASE_USDC || limit !== 0n) throw new Error('unexpected quote')
        return [q.amountOut ?? poolOut(amountIn, q.feePpm), q.sqrtAfter ?? SQRT_AFTER, 1]
      })
    }
    if (at === AERO_CL_FACTORY) return read(clFactoryAbi, () => true)
    if (at === NVDA.pool) {
      return read(clPoolAbi, (name) => {
        if (name === 'factory') return AERO_CL_FACTORY
        if (name === 'token0') return BASE_USDC
        if (name === 'token1') return NVDA.token
        if (name === 'tickSpacing') return w.poolTickSpacing
        if (name === 'slot0') return [w.sqrtBefore, 0, 0, 1, 1, true]
        throw new Error(`unexpected pool read ${name}`)
      })
    }
    if (at === AERO_SWAP_ROUTER) return read(swapRouterAbi, () => AERO_CL_FACTORY)
    if (at === NVDA.feed) return read(aggregatorV3Abi, () => 8)
    if (at === B20_FACTORY_ADDRESS) return read(b20FactoryAbi, () => true)
    throw new Error(`unexpected call to ${at}`)
  }

  const client = createPublicClient({
    chain: base,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        methods.push(method)
        if (method === 'eth_chainId') return toHex(w.chainId)
        if (method === 'eth_blockNumber') return toHex(w.blockNumber)
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
        const [call, block] = params as [{ to: Address; data: Hex }, unknown]
        if (getAddress(call.to) !== MULTICALL3) return answer(call.to, call.data, block)
        // The pool checks go out as one Multicall3 batch, each entry answered as if called alone.
        const { args } = decodeFunctionData({ abi: aggregate3Abi, data: call.data })
        const results = args[0].map((entry) => {
          try {
            return { success: true, returnData: answer(entry.target, entry.callData, block) }
          } catch {
            return { success: false, returnData: '0x' as Hex }
          }
        })
        return encodeFunctionResult({ abi: aggregate3Abi, functionName: 'aggregate3', result: results })
      },
    }),
  })
  return { client: client as unknown as BuyQuoteReader, methods, reads }
}

async function quote(w: World, req: Partial<Parameters<typeof quoteBuy>[0]> = {}) {
  const node = fakeNode(w)
  const lines: BuyQuoteLogLine[] = []
  const result = await quoteBuy({
    client: node.client,
    vault: VAULT,
    token: NVDA.token,
    slots: 1,
    amountIn: 1_000_000n,
    log: (line) => lines.push(line),
    ...req,
  })
  return { result, lines, ...node }
}

const refused = (code: string): BuyQuoteResult => ({ kind: 'refused', code }) as BuyQuoteResult

describe('quoteBuy', () => {
  it('quotes the listed pool at one block, with the route the vault answers and a floor rounded up', async () => {
    const { result, reads, methods } = await quote(world())
    const stockOut = poolOut(1_000_000n, 218n)
    expect(result).toEqual({
      kind: 'quote',
      chainId: 8453,
      vault: VAULT,
      token: NVDA.token,
      slots: 1,
      amountIn: 1_000_000n,
      blockNumber: BLOCK,
      stockOut,
      priceImpactBps: priceImpactBps(1_000_000n, stockOut, MID),
      minStockOut: (stockOut * 99n + 99n) / 100n,
      route: ROUTE,
      basis: { provider: 'aero', token: NVDA.token, amountIn: 1_000_000n, route: ROUTE, stockOut },
    })
    // The fake pool's 218 ppm fee is about 2 bps over its mid.
    expect(result).toMatchObject({ priceImpactBps: 3n })
    expect(Object.isFrozen(result)).toBe(true)
    // Every read, the quoter, the pool's price before the trade and the pool checks included, is at the one block.
    expect(new Set(reads.map((r) => r.block))).toEqual(new Set([toHex(BLOCK)]))
    expect(reads.map((r) => r.functionName)).toEqual(
      expect.arrayContaining(['isListed', 'tickSpacingOf', 'poolRoute', 'paused', 'slot0', 'quoteExactInputSingleV3', 'isPool', 'isB20Initialized']),
    )
    expect(methods.filter((m) => m === 'eth_blockNumber')).toHaveLength(1)
  })

  it('takes the floor from the same rule the approver checks, rounded up on a remainder', async () => {
    const { result } = await quote(world({ sqrtBefore: midFor(1_000_000n, 101n), quote: { kind: 'ok', feePpm: 0n, amountOut: 101n } }))
    expect(result).toMatchObject({ stockOut: 101n, minStockOut: 100n })
    expect(minStockOutFloor(101n)).toBe(100n)
    const even = await quote(world({ sqrtBefore: midFor(1_000_000n, 100_000n), quote: { kind: 'ok', feePpm: 0n, amountOut: 100_000n } }))
    expect(even.result).toMatchObject({ minStockOut: 99_000n })
  })

  it('pins every read to the block it is handed, for the approver to quote at its own block', async () => {
    const { result, reads, methods } = await quote(world(), { blockNumber: BLOCK - 7n })
    expect(result).toMatchObject({ kind: 'quote', blockNumber: BLOCK - 7n })
    expect(new Set(reads.map((r) => r.block))).toEqual(new Set([toHex(BLOCK - 7n)]))
    expect(methods).not.toContain('eth_blockNumber')
    await expect(quote(world(), { blockNumber: 0n })).rejects.toThrow(RangeError)
  })

  it('keeps the 99 percent floor valid through a pool fee swing between the quote block and the trade block', async () => {
    // Aero's pool fee moved from 218 to 399 parts per million within minutes (threat model V3-C22).
    for (const [slots, amountIn] of [
      [1, 1_000_000n],
      [1, 100_000_000n],
      [10, 1_000_000_000n],
      [500, 1_000_000_000n],
    ] as const) {
      const before = await quote(world({ blockNumber: BLOCK, quote: { kind: 'ok', feePpm: 218n } }), { slots, amountIn })
      const after = await quote(world({ blockNumber: BLOCK + 1n, quote: { kind: 'ok', feePpm: 399n } }), { slots, amountIn })
      if (before.result.kind !== 'quote' || after.result.kind !== 'quote') throw new Error('expected two quotes')
      expect(after.result.stockOut).toBeLessThan(before.result.stockOut)
      // The trade at the later block still delivers at least the floor, so the vault's TooLittleReceived never fires.
      expect(after.result.stockOut).toBeGreaterThanOrEqual(before.result.minStockOut)
      // And the approver, quoting at the later block, still finds the floor no looser than its own rule.
      expect(before.result.minStockOut).toBeGreaterThanOrEqual(minStockOutFloor(after.result.stockOut))
      expect(before.result.minStockOut).toBeGreaterThanOrEqual(BigInt(slots))
    }
  })

  it('refuses a token that is not a launch stock, before any request', async () => {
    for (const token of ['0xb200000000000000000000000000000000000001', BASE_USDC, '0xB20000000000000000000078ee7ce2fE4908108C', 'nvda']) {
      const { result, methods } = await quote(world(), { token: token as Address })
      expect(result, token).toEqual(refused('unlisted_token'))
      expect(methods).toEqual([])
    }
  })

  it('refuses a launch stock the vault does not list', async () => {
    const { result, lines } = await quote(world({ listed: false }))
    expect(result).toEqual(refused('unlisted_token'))
    expect(lines).toEqual([{ event: 'buy_quote_refused', code: 'unlisted_token', detail: 'the vault does not list the token' }])
  })

  it('refuses amounts and slot counts outside the send bounds, before any request', async () => {
    const cases: Array<[number, unknown, string]> = [
      [1, 0n, 'bad_amount'],
      [1, -1n, 'bad_amount'],
      [1, 1_000_000, 'bad_amount'],
      [1, '1000000', 'bad_amount'],
      [1, 100_000_001n, 'over_cap'],
      [2, 1_000_000_001n, 'over_cap'],
      [3, 2_999_999n, 'too_little_each'],
      [500, 499_999_999n, 'too_little_each'],
      [0, 1_000_000n, 'bad_slots'],
      [501, 1_000_000_000n, 'bad_slots'],
      [1.5, 1_000_000n, 'bad_slots'],
    ]
    for (const [slots, amountIn, code] of cases) {
      const { result, methods } = await quote(world(), { slots, amountIn: amountIn as bigint })
      expect(result, `${slots} slots, ${String(amountIn)}`).toEqual(refused(code))
      expect(methods).toEqual([])
    }
    // Each limit itself is allowed: $100 for one person, $1,000 for a drop, $1 a person.
    for (const [slots, amountIn] of [
      [1, 100_000_000n],
      [2, 1_000_000_000n],
      [3, 3_000_000n],
    ] as const) {
      expect((await quote(world(), { slots, amountIn })).result.kind, `${slots} slots ${amountIn}`).toBe('quote')
    }
  })

  it('refuses a pool whose quote fails: a revert, nothing out, a pool run dry, or under a unit a slot', async () => {
    const cases: Array<[Quote, string]> = [
      [{ kind: 'revert' }, 'reverted'],
      [{ kind: 'ok', feePpm: 0n, amountOut: 0n }, 'the quote delivers nothing'],
      [{ kind: 'ok', feePpm: 0n, sqrtAfter: USDC_IN_PRICE_FLOOR }, 'the quote ran the pool dry and priced only part of the input'],
      [{ kind: 'ok', feePpm: 0n, amountOut: 3n }, 'the floor 3 is under one raw unit a slot'],
    ]
    for (const [q, detail] of cases) {
      // A pool priced for 3 raw units, so only the floor can refuse the last case.
      const { result, lines } = await quote(world({ sqrtBefore: midFor(4_000_000n, 3n), quote: q }), { slots: 4, amountIn: 4_000_000n })
      expect(result, detail).toEqual(refused('quote_failed'))
      expect(lines[0]?.detail).toContain(detail)
    }
    expect((await quote(world({ sqrtBefore: 0n }))).result).toEqual(refused('quote_failed'))
    // A quoter the network could not reach is the network's failure, not the pool's.
    expect((await quote(world({ quote: { kind: 'down' } }))).result).toEqual(refused('upstream_error'))
  })

  // At sqrtPriceX96 = 2^96 one USDC unit is worth one stock unit, so 51 USDC buying 50e6 units pays 51/50 = 1.02 times
  // the mid price before the trade: exactly 200 bps. One unit less is a hair over, and rounds up to 201.
  it('refuses a purchase that moves the pool more than 200 bps', async () => {
    const { result, lines } = await quote(world({ sqrtBefore: 1n << 96n, quote: { kind: 'ok', feePpm: 0n, amountOut: 49_999_999n } }), {
      amountIn: 51_000_000n,
    })
    expect(priceImpactBps(51_000_000n, 49_999_999n, 1n << 96n)).toBe(201n)
    expect(result).toEqual(refused('impact_too_high'))
    expect(lines).toEqual([{ event: 'buy_quote_refused', code: 'impact_too_high', detail: 'the purchase pays 201 bps over the pool\'s price before it' }])
  })

  it('accepts a purchase exactly on the 200 bps line', async () => {
    const { result } = await quote(world({ sqrtBefore: 1n << 96n, quote: { kind: 'ok', feePpm: 0n, amountOut: 50_000_000n } }), {
      amountIn: 51_000_000n,
    })
    expect(result).toMatchObject({ kind: 'quote', stockOut: 50_000_000n, priceImpactBps: MAX_PRICE_IMPACT_BPS, minStockOut: 49_500_000n })
    expect(MAX_PRICE_IMPACT_BPS).toBe(200n)
  })

  it('refuses a vault that trades the token in another pool than the one Moi pinned', async () => {
    expect((await quote(world({ tickSpacing: 100, route: poolRoute(100) }))).result).toEqual(refused('route_mismatch'))
    expect((await quote(world({ route: keccak256(toHex('another route')) }))).result).toEqual(refused('route_mismatch'))
    expect((await quote(world({ poolTickSpacing: 100 }))).result).toEqual(refused('pool_changed'))
  })

  it('refuses a paused vault, another vault, another chain and a failed read', async () => {
    expect((await quote(world({ paused: true }))).result).toEqual(refused('vault_paused'))
    const old = await quote(world(), { vault: OLD_BASE_VAULT })
    expect(old.result).toEqual(refused('unknown_vault'))
    expect(old.methods).toEqual([])
    expect((await quote(world(), { vault: '0x469CB767C7D82Bd464e44ab65E1B315Bd3bBE265' })).result).toEqual(refused('unknown_vault'))
    expect((await quote(world({ chainId: 84532 }))).result).toEqual(refused('wrong_chain'))
    const down = await quote(world({ vaultDown: true }))
    expect(down.result).toEqual(refused('upstream_error'))
    expect(down.lines[0]?.code).toBe('upstream_error')
  })
})
