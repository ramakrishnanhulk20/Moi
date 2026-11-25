// Not covered here: Base mainnet, the real tokens and the real feeds. A fake reader stands in, so this file proves
// what listStocks asks for and how it reads every answer; the website's route proof reads the live chain.
import { describe, expect, it } from 'vitest'
import { listStocks, type StockListReader } from '../src/stockList.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'

const BLOCK = { number: 61_200_000n, timestamp: 1_795_430_000n }
const ok = (result: unknown) => ({ status: 'success' as const, result })
const failed = { status: 'failure' as const, error: new Error('reverted') }
const round = (answer: bigint, updatedAt: bigint) => ok([1n, answer, updatedAt, updatedAt, 1n])

type Answers = { name: unknown; symbol: unknown; round: unknown; decimals: unknown; multiplier: unknown }
const ONE = 10n ** 18n
const good = (ticker: string): Answers => ({
  name: ok(`${ticker} Corporation`),
  symbol: ok(`${ticker}c`),
  round: round(13_682_356_323n, BLOCK.timestamp - 395n),
  decimals: ok(8),
  multiplier: ok(ONE),
})

function reader(change: (ticker: string, answers: Answers) => Answers = (_t, a) => a, chainId = 8453) {
  const seen: Array<{ count: number; blockNumber: bigint; allowFailure: boolean; first: unknown }> = []
  const client: StockListReader = {
    getChainId: async () => chainId,
    getBlock: async () => BLOCK,
    multicall: async ({ contracts, blockNumber, allowFailure }) => {
      seen.push({ count: contracts.length, blockNumber, allowFailure, first: contracts[0] })
      return LAUNCH_STOCKS.flatMap((stock) => {
        const answers = change(stock.ticker, good(stock.ticker))
        return [answers.name, answers.symbol, answers.round, answers.decimals, answers.multiplier]
      }) as Awaited<ReturnType<StockListReader['multicall']>>
    },
  }
  return { client, seen }
}

const only = (ticker: string, patch: Partial<Answers>) => (t: string, a: Answers) => (t === ticker ? { ...a, ...patch } : a)
const nvda = async (patch: Partial<Answers>) => {
  const result = await listStocks({ mainnetClient: reader(only('NVDA', patch)).client })
  if (result.kind !== 'stocks') throw new Error('refused')
  return result.stocks.find((stock) => stock.ticker === 'NVDA')
}

describe('listStocks', () => {
  it('reads every launch stock in one batch at the latest block, and hands back names, prices and the block', async () => {
    const { client, seen } = reader()
    const result = await listStocks({ mainnetClient: client })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ count: LAUNCH_STOCKS.length * 5, blockNumber: BLOCK.number, allowFailure: true })
    expect(seen[0]?.first).toMatchObject({ address: LAUNCH_STOCKS[0]?.token, functionName: 'name' })
    expect(result).toMatchObject({ kind: 'stocks', chainId: 8453, blockNumber: BLOCK.number, blockTimestamp: BLOCK.timestamp })
    if (result.kind !== 'stocks') throw new Error('refused')
    expect(result.stocks.map((stock) => stock.ticker)).toEqual(LAUNCH_STOCKS.map((stock) => stock.ticker))
    expect(result.stocks.find((stock) => stock.ticker === 'NVDA')).toEqual({
      ticker: 'NVDA',
      name: 'NVDA Corporation',
      symbol: 'NVDAc',
      token: LAUNCH_STOCKS.find((stock) => stock.ticker === 'NVDA')?.token,
      priceUsd8: '13682356323',
      updatedAt: (BLOCK.timestamp - 395n).toString(),
    })
    expect(Object.isFrozen(result) && Object.isFrozen(result.stocks) && Object.isFrozen(result.stocks[0])).toBe(true)
  })

  it.each([
    ['a feed call that failed', { round: failed }],
    ['a zero answer', { round: round(0n, BLOCK.timestamp - 10n) }],
    ['a negative answer', { round: round(-1n, BLOCK.timestamp - 10n) }],
    ['an answer never written', { round: round(100n, 0n) }],
    ['an answer dated after the block it was read at', { round: round(100n, BLOCK.timestamp + 1n) }],
    ['a feed that is not in 8 decimals', { decimals: ok(18) }],
    ['a decimals call that failed', { decimals: failed }],
    ['an answer that is not a number', { round: ok([1n, '13682356323', 1n, BLOCK.timestamp, 1n]) }],
    ['a round that is not a list', { round: ok('13682356323') }],
  ])('leaves the price out for %s, and keeps the stock and every other price', async (_, patch) => {
    const result = await listStocks({ mainnetClient: reader(only('NVDA', patch)).client })
    if (result.kind !== 'stocks') throw new Error('refused')
    const stock = result.stocks.find((entry) => entry.ticker === 'NVDA')
    expect(stock).toMatchObject({ ticker: 'NVDA', name: 'NVDA Corporation', priceUsd8: null, updatedAt: null })
    expect(result.stocks.filter((entry) => entry.priceUsd8 !== null)).toHaveLength(LAUNCH_STOCKS.length - 1)
  })

  it('prices one share, not one token: the feed answer over the token\'s own multiplier, cut and never rounded up', async () => {
    // An 8 for 1 split: one token is eight shares, so a share is an eighth of the token's price.
    expect(await nvda({ round: round(59_752_104_936n, BLOCK.timestamp - 10n), multiplier: ok(8n * ONE) })).toMatchObject({ priceUsd8: '7469013117' })
    // Reinvested dividends: a token is a little more than one share.
    expect(await nvda({ round: round(35_268_831_198n, BLOCK.timestamp - 10n), multiplier: ok(1_000_500_389_301_980_219n) })).toMatchObject({ priceUsd8: '35251191878' })
    expect(await nvda({ round: round(10n, BLOCK.timestamp - 10n), multiplier: ok(3n * ONE) })).toMatchObject({ priceUsd8: '3' })
  })

  it.each([
    ['a multiplier call that failed', { multiplier: failed }],
    ['a multiplier of zero', { multiplier: ok(0n) }],
    ['a multiplier that is not a number', { multiplier: ok('8') }],
    ['a multiplier so large the share price cuts to nothing', { round: round(5n, BLOCK.timestamp - 10n), multiplier: ok(6n * ONE) }],
  ])('shows no price at all for %s', async (_, patch) => {
    expect(await nvda(patch)).toMatchObject({ priceUsd8: null, updatedAt: null })
  })

  it('takes an answer written exactly at the block time', async () => {
    expect(await nvda({ round: round(100n, BLOCK.timestamp) })).toMatchObject({ priceUsd8: '100', updatedAt: BLOCK.timestamp.toString() })
  })

  it.each([
    ['a failed call', failed],
    ['an empty name', ok('   ')],
    ['a name of 65 characters', ok('N'.repeat(65))],
    ['a name with a control character', ok('NVIDIA\u0000Corp')],
    ['a name that reorders text', ok('NVIDIA‮proc')],
    ['a name that is not text', ok(42)],
  ])('falls back to the ticker for %s as the name or the symbol', async (_, bad) => {
    expect(await nvda({ name: bad, symbol: bad })).toMatchObject({ name: 'NVDA', symbol: 'NVDA', priceUsd8: '13682356323' })
  })

  it('trims a name and keeps one of exactly 64 characters', async () => {
    expect(await nvda({ name: ok('  NVIDIA Corporation  ') })).toMatchObject({ name: 'NVIDIA Corporation' })
    expect(await nvda({ name: ok('N'.repeat(64)) })).toMatchObject({ name: 'N'.repeat(64) })
  })

  it("refuses with 'upstream_error' when the RPC reports another chain, before reading anything", async () => {
    const { client, seen } = reader(undefined, 84532)
    expect(await listStocks({ mainnetClient: client })).toEqual({ kind: 'refused', code: 'upstream_error' })
    expect(seen).toHaveLength(0)
  })

  it("refuses with 'upstream_error' when the chain cannot be read or answers with the wrong number of results", async () => {
    const throwing = (which: 'getChainId' | 'getBlock' | 'multicall'): StockListReader => ({
      ...reader().client,
      [which]: async () => {
        throw new Error('socket hang up')
      },
    })
    for (const which of ['getChainId', 'getBlock', 'multicall'] as const) {
      expect(await listStocks({ mainnetClient: throwing(which) })).toEqual({ kind: 'refused', code: 'upstream_error' })
    }
    const short: StockListReader = { ...reader().client, multicall: async () => [ok('only one')] }
    expect(await listStocks({ mainnetClient: short })).toEqual({ kind: 'refused', code: 'upstream_error' })
  })
})
