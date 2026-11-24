// Not covered here: the pages that show these figures, or the live price list (chains/base/core tests that).
// These tests prove the arithmetic behind a gift's share count, the price text, the certificate's lines, and
// what the page accepts from a stock list reply.
import { describe, expect, it } from 'vitest'
import { giftCertificate, shareCount, usdPrice } from '../src/lib/giftFigures.ts'
import { readStockReply, type StockChoice, type StockSource } from '../src/lib/stockFeed.ts'

const base: StockSource = { chain: 'Base', chainId: 8453, path: '/api/base/stocks' }
const apple: StockChoice = {
  id: 'Base:AAPL',
  chain: 'Base',
  chainId: 8453,
  ticker: 'AAPL',
  symbol: 'AAPLc',
  name: 'Apple Inc.',
  token: '0xb200000000000000000000C2e324d24d7eEcd1fb',
  priceUsd8: 34_790_525_373n,
}

describe('shareCount', () => {
  it.each([
    [25, 13_611_318_129n, '0.1836'],
    [100, 8_468_500_000n, '1.1808'],
    [10, 68_084_000_000n, '0.0146'],
    [50, 2_500_000_000n, '2'],
    [100, 50_000_000n, '200'],
    [3_000, 200_000_000n, '1,500'],
    [1, 123_456_700_000_000n, '0.00000081'],
  ])('an amount of %i at a price of %i is %s shares', (amount, price, text) => {
    expect(shareCount(amount, price)).toBe(text)
  })

  it('cuts and never rounds up', () => {
    // 1 / 3 is 0.33333..., and 2 / 3 is 0.66666..., which rounding would turn into 0.6667.
    expect(shareCount(1, 300_000_000n)).toBe('0.3333')
    expect(shareCount(2, 300_000_000n)).toBe('0.6666')
  })

  it('answers 0 when twelve decimal places hold nothing', () => {
    expect(shareCount(1, 10n ** 30n)).toBe('0')
  })

  it.each([0, -5, 2.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses an amount of %s', (amount) => {
    expect(() => shareCount(amount, 100_000_000n)).toThrow(RangeError)
  })

  it.each([0n, -1n])('refuses a price of %s', (price) => {
    expect(() => shareCount(25, price)).toThrow(RangeError)
  })
})

describe('usdPrice', () => {
  it.each([
    [34_790_525_373n, '$347.91'],
    [13_611_318_129n, '$136.11'],
    [123_450_000_000n, '$1,234.50'],
    [499_999n, '$0.00'],
    [500_000n, '$0.01'],
    [0n, '$0.00'],
  ])('writes %i as %s', (price, text) => {
    expect(usdPrice(price)).toBe(text)
  })

  it('refuses a price below zero', () => {
    expect(() => usdPrice(-1n)).toThrow(RangeError)
  })
})

describe('giftCertificate', () => {
  it('shows the count, the name in capitals, the worth and the chain', () => {
    expect(giftCertificate(apple, 25, false)).toEqual({
      figure: { state: 'ready', text: '0.0718' },
      holding: 'TOKENIZED SHARES OF APPLE INC.',
      worth: 'WORTH $25 TODAY',
      heldOn: 'BASE',
    })
  })

  it('leaves the count and the worth out when the stock has no price', () => {
    expect(giftCertificate({ ...apple, priceUsd8: null }, 25, false)).toEqual({
      figure: { state: 'error' },
      holding: 'TOKENIZED SHARES OF APPLE INC.',
      worth: null,
      heldOn: 'BASE',
    })
  })

  it('names no company and no chain before a list has arrived', () => {
    const waiting = giftCertificate(undefined, 25, true)
    expect(waiting.figure).toEqual({ state: 'loading' })
    expect(waiting.worth).toBeNull()
    expect(giftCertificate(undefined, 25, false).figure).toEqual({ state: 'error' })
    for (const line of [waiting.holding, waiting.heldOn]) expect(line).not.toMatch(/APPLE|BASE|BNB/)
  })
})

describe('readStockReply', () => {
  const entry = { ticker: 'AAPL', name: 'Apple Inc.', symbol: 'AAPLc', token: '0xb200000000000000000000C2e324d24d7eEcd1fb', priceUsd8: '34790525373', updatedAt: '1795424449' }
  const list = (stocks: unknown) => ({ kind: 'stocks', chainId: 8453, blockNumber: '1', blockTimestamp: '2', stocks })

  it('reads a well formed list and tags each stock with its chain', () => {
    expect(readStockReply(list([entry]), base)).toEqual([apple])
  })

  it('turns a missing or malformed price into null', () => {
    for (const priceUsd8 of [null, '0', '-5', '12.5', '0x10', 12, '']) {
      expect(readStockReply(list([{ ...entry, priceUsd8 }]), base)).toEqual([{ ...apple, priceUsd8: null }])
    }
  })

  it('leaves out an entry whose ticker, symbol or name is not well formed', () => {
    const bad = [
      { ...entry, ticker: 'aapl' },
      { ...entry, ticker: '' },
      { ...entry, symbol: 'AAPL c' },
      { ...entry, name: '' },
      { ...entry, name: 'Apple‮Inc.' },
      { ...entry, name: 'x'.repeat(65) },
      { ...entry, name: 7 },
      { ...entry, token: '0x1234' },
      { ...entry, token: undefined },
      null,
      'AAPL',
    ]
    expect(readStockReply(list([...bad, entry]), base)).toEqual([apple])
  })

  it.each([
    ['a refusal', { kind: 'refused', code: 'upstream_error' }],
    ['a list with no array', { kind: 'stocks', stocks: 'AAPL' }],
    ['null', null],
    ['text', 'stocks'],
  ])('answers undefined for %s', (_, reply) => {
    expect(readStockReply(reply, base)).toBeUndefined()
  })
})
