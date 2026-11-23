// Not covered here: whether these addresses are the live ones on Base mainnet. A fake client answers every
// read, so this file proves the table's shape, the address matching and each named check, not what Base says.
// prove-quote-mainnet runs verifyStock against the real network for all ten stocks.
import { getAddress, toFunctionSelector, type Address } from 'viem'
import { describe, expect, it } from 'vitest'
import { clFactoryAbi } from '../src/abi/aero.ts'
import {
  AERO_CL_FACTORY,
  AERO_SWAP_ROUTER,
  BASE_MAINNET_CHAIN_ID,
  BASE_USDC,
  poolMidPriceUsd8,
  usd8FromSqrtPriceX96,
  verifyStock,
  type MainnetReader,
} from '../src/aero.ts'
import { B20_FACTORY_ADDRESS } from '../src/b20.ts'
import { LAUNCH_STOCKS, isLaunchStock, stockByToken, type Stock } from '../src/stocks.ts'

const TICKERS = ['AAPL', 'AMZN', 'GOOGL', 'META', 'MSFT', 'MSTR', 'NVDA', 'SNDK', 'SPCX', 'TSLA']

function nvda(): Stock {
  const found = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')
  if (found === undefined) throw new Error('NVDA missing from LAUNCH_STOCKS')
  return found
}

describe('LAUNCH_STOCKS', () => {
  it('lists the ten launch tickers once each, all at tick spacing 10', () => {
    expect(LAUNCH_STOCKS.map((s) => s.ticker)).toEqual(TICKERS)
    expect(LAUNCH_STOCKS.every((s) => s.tickSpacing === 10)).toBe(true)
  })

  it('holds thirty distinct addresses, each in checksummed form', () => {
    const all: Address[] = LAUNCH_STOCKS.flatMap((s) => [s.token, s.feed, s.pool])
    expect(all).toHaveLength(30)
    for (const address of all) expect(address).toBe(getAddress(address))
    expect(new Set(all.map((a) => a.toLowerCase())).size).toBe(30)
  })

  it('cannot be changed at run time', () => {
    expect(Object.isFrozen(LAUNCH_STOCKS)).toBe(true)
    expect(LAUNCH_STOCKS.every((s) => Object.isFrozen(s))).toBe(true)
  })
})

describe('stockByToken', () => {
  it('finds a stock by its token address in checksummed or lower case', () => {
    expect(stockByToken(nvda().token)).toBe(nvda())
    expect(stockByToken(nvda().token.toLowerCase())).toBe(nvda())
  })

  it('never matches by symbol, by feed or pool address, or by an unlisted token', () => {
    expect(stockByToken('NVDA')).toBeUndefined()
    expect(stockByToken('NVDAc')).toBeUndefined()
    expect(stockByToken(nvda().feed)).toBeUndefined()
    expect(stockByToken(nvda().pool)).toBeUndefined()
    expect(stockByToken('0xb2000000000000000000003885BfE5E8e724848a')).toBeUndefined()
  })

  it('refuses a mixed-case address whose checksum is wrong, and anything that is not an address', () => {
    const badChecksum = nvda().token.replace('C', 'c').replace('fE', 'Fe')
    expect(badChecksum).not.toBe(nvda().token)
    expect(stockByToken(badChecksum)).toBeUndefined()
    expect(stockByToken('')).toBeUndefined()
    expect(stockByToken(`${nvda().token}00`)).toBeUndefined()
    expect(stockByToken(undefined as unknown as string)).toBeUndefined()
  })
})

describe('isLaunchStock', () => {
  it('accepts a listed stock and a field-for-field copy of it', () => {
    expect(isLaunchStock(nvda())).toBe(true)
    expect(isLaunchStock({ ...nvda(), pool: getAddress(nvda().pool.toLowerCase()) })).toBe(true)
  })

  it('refuses a listed token paired with another feed, pool or ticker', () => {
    const other = LAUNCH_STOCKS[0] as Stock
    expect(isLaunchStock({ ...nvda(), feed: other.feed })).toBe(false)
    expect(isLaunchStock({ ...nvda(), pool: other.pool })).toBe(false)
    expect(isLaunchStock({ ...nvda(), ticker: 'AAPL' })).toBe(false)
    expect(isLaunchStock(null as unknown as Stock)).toBe(false)
  })
})

const FAKE_BLOCK = 58_200_000n

type PoolWorld = {
  chainId: number
  isPool: boolean
  poolFactory: Address
  token0: Address
  token1: Address
  tickSpacing: number
  routerFactory: Address
  feedDecimals: number
  b20Initialized: boolean
  sqrtPriceX96: bigint
  reverts: string[]
  transportDown: boolean
}

function poolWorld(overrides: Partial<PoolWorld> = {}): PoolWorld {
  return {
    chainId: BASE_MAINNET_CHAIN_ID,
    isPool: true,
    poolFactory: AERO_CL_FACTORY,
    token0: BASE_USDC,
    token1: nvda().token,
    tickSpacing: 10,
    routerFactory: AERO_CL_FACTORY,
    feedDecimals: 8,
    b20Initialized: true,
    sqrtPriceX96: 1n << 96n,
    reverts: [],
    transportDown: false,
    ...overrides,
  }
}

type FakeCall = { address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }

function poolClient(w: PoolWorld, seen: FakeCall[] = []): MainnetReader {
  const answer = (c: FakeCall): unknown => {
    const at = (a: Address) => c.address.toLowerCase() === a.toLowerCase()
    if (c.functionName === 'isPool' && at(AERO_CL_FACTORY)) return w.isPool
    if (c.functionName === 'factory' && at(AERO_SWAP_ROUTER)) return w.routerFactory
    if (c.functionName === 'factory' && at(nvda().pool)) return w.poolFactory
    if (c.functionName === 'token0') return w.token0
    if (c.functionName === 'token1') return w.token1
    if (c.functionName === 'tickSpacing') return w.tickSpacing
    if (c.functionName === 'decimals' && at(nvda().feed)) return w.feedDecimals
    if (c.functionName === 'isB20Initialized' && at(B20_FACTORY_ADDRESS)) return w.b20Initialized
    if (c.functionName === 'slot0') return [w.sqrtPriceX96, 0, 0, 1, 1, true]
    throw new Error(`unexpected read ${c.functionName} on ${c.address}`)
  }
  const fake = {
    getChainId: async () => w.chainId,
    multicall: async ({ contracts, blockNumber }: { contracts: FakeCall[]; blockNumber?: bigint }) => {
      if (w.transportDown) throw new Error('HTTP request failed. Status: 429')
      return contracts.map((c) => {
        seen.push({ ...c, blockNumber })
        return w.reverts.includes(c.functionName)
          ? { status: 'failure', error: new Error('execution reverted') }
          : { status: 'success', result: answer(c) }
      })
    },
    readContract: async (c: FakeCall) => {
      seen.push(c)
      if (w.transportDown) throw new Error('HTTP request failed. Status: 429')
      return answer(c)
    },
  }
  return fake as unknown as MainnetReader
}

describe('verifyStock', () => {
  it('passes a launch stock whose pool, router, feed and token all check out, in one multicall at the block', async () => {
    const seen: FakeCall[] = []
    expect(await verifyStock(poolClient(poolWorld(), seen), nvda(), FAKE_BLOCK)).toEqual({ ok: true })
    expect(seen).toHaveLength(8)
    expect(seen.every((c) => c.blockNumber === FAKE_BLOCK)).toBe(true)
  })

  const elsewhere: Address = '0x000000000000000000000000000000000000dEaD'
  const cases: Array<[string, Partial<PoolWorld>]> = [
    ['is_pool', { isPool: false }],
    ['pool_factory', { poolFactory: elsewhere }],
    ['token0', { token0: nvda().token }],
    ['token1', { token1: BASE_USDC }],
    ['tick_spacing', { tickSpacing: 50 }],
    ['router_factory', { routerFactory: elsewhere }],
    ['feed_decimals', { feedDecimals: 18 }],
    ['b20_initialized', { b20Initialized: false }],
  ]
  for (const [name, change] of cases) {
    it(`names ${name} when only that check fails`, async () => {
      expect(await verifyStock(poolClient(poolWorld(change)), nvda())).toEqual({ ok: false, failed: [name] })
    })
  }

  it('counts a reverting read as a failed check and names every failure together', async () => {
    const w = poolWorld({ reverts: ['isPool', 'decimals'], tickSpacing: 1 })
    expect(await verifyStock(poolClient(w), nvda())).toEqual({
      ok: false,
      failed: ['is_pool', 'tick_spacing', 'feed_decimals'],
    })
  })

  it('refuses a stock that is not a launch stock before reading anything', async () => {
    const seen: FakeCall[] = []
    const forged = { ...nvda(), pool: (LAUNCH_STOCKS[0] as Stock).pool }
    expect(await verifyStock(poolClient(poolWorld(), seen), forged)).toEqual({ ok: false, failed: ['listed'] })
    expect(seen).toHaveLength(0)
  })

  it('refuses any chain but Base mainnet', async () => {
    expect(await verifyStock(poolClient(poolWorld({ chainId: 84532 })), nvda())).toEqual({
      ok: false,
      failed: ['chain_id'],
    })
  })

  it('throws on an RPC failure instead of blaming the stock', async () => {
    await expect(verifyStock(poolClient(poolWorld({ transportDown: true })), nvda())).rejects.toThrow('429')
  })
})

describe('usd8FromSqrtPriceX96 and poolMidPriceUsd8', () => {
  // Worked by hand. sqrtPriceX96 = 2^96 means a pool price of 1 stock base unit per USDC base unit, so one
  // whole token (1e8 units) costs 1e8 USDC units, which is $100. Halving sqrtPriceX96 quarters the price
  // ratio, so a token costs four times as much: $400. Tripling it multiplies the ratio by 9: $100 / 9, which
  // is 11.11111111 after rounding down to 8 decimals. Ten times means a ratio of 100: $1.
  it('turns known sqrtPriceX96 values into dollars with 8 decimals', () => {
    expect(usd8FromSqrtPriceX96(1n << 96n)).toBe(10_000_000_000n)
    expect(usd8FromSqrtPriceX96(1n << 95n)).toBe(40_000_000_000n)
    expect(usd8FromSqrtPriceX96(3n << 96n)).toBe(1_111_111_111n)
    expect(usd8FromSqrtPriceX96(10n << 96n)).toBe(100_000_000n)
  })

  it('agrees with a saved NVDA pool read, about $161.26', () => {
    const usd8 = usd8FromSqrtPriceX96(62_404_673_533_217_958_773_371_339_451n)
    expect(usd8 > 16_100_000_000n && usd8 < 16_150_000_000n).toBe(true)
  })

  it('refuses a zero or negative sqrtPriceX96', () => {
    expect(() => usd8FromSqrtPriceX96(0n)).toThrow(RangeError)
    expect(() => usd8FromSqrtPriceX96(-1n)).toThrow(RangeError)
  })

  it('reads slot0 of the pinned pool at the given block', async () => {
    const seen: FakeCall[] = []
    const client = poolClient(poolWorld({ sqrtPriceX96: 1n << 95n }), seen)
    expect(await poolMidPriceUsd8(client, nvda(), FAKE_BLOCK)).toBe(40_000_000_000n)
    expect(seen).toEqual([
      expect.objectContaining({ address: nvda().pool, functionName: 'slot0', blockNumber: FAKE_BLOCK }),
    ])
  })

  it('throws for a wrong chain or a stock that is not listed', async () => {
    await expect(poolMidPriceUsd8(poolClient(poolWorld({ chainId: 1 })), nvda(), FAKE_BLOCK)).rejects.toThrow()
    const forged = { ...nvda(), pool: (LAUNCH_STOCKS[0] as Stock).pool }
    await expect(poolMidPriceUsd8(poolClient(poolWorld()), forged, FAKE_BLOCK)).rejects.toThrow()
  })
})

describe('pinned Aero fragments', () => {
  it('select the int24 getPool overload checked with cast', () => {
    const getPool = clFactoryAbi.find((f) => f.name === 'getPool')
    if (getPool === undefined) throw new Error('getPool missing')
    expect(toFunctionSelector(getPool)).toBe('0x28af8d0b')
  })
})
