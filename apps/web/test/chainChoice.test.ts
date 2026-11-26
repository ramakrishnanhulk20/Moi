// Not covered here: the pickers on the pages, or a real browser's storage events. These tests prove the saved choice
// of chain survives junk and a blocked store, how a link names a chain, and which stock each chain's list gives.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAIN_CARDS, CHAIN_KEY, chainFromQuery, chainOf, chainStocks, chooseStock, sampleStock, stockCountText } from '../src/lib/chainChoice.ts'
import type { StockChoice } from '../src/lib/stockFeed.ts'

const EM_DASH = String.fromCodePoint(8212)

function fakeStorage() {
  const held = new Map<string, string>()
  return {
    held,
    getItem: (name: string) => held.get(name) ?? null,
    setItem: (name: string, value: string) => void held.set(name, value),
    removeItem: (name: string) => void held.delete(name),
  }
}

const base = (ticker: string, priceUsd8: bigint | null = 1n): StockChoice => ({
  id: `Base:${ticker}`,
  chain: 'Base',
  chainId: 8453,
  ticker,
  symbol: ticker,
  name: ticker,
  token: '0xb200000000000000000000C2e324d24d7eEcd1fb',
  priceUsd8,
})

const bnb = (ticker: string, priceUsd8: bigint | null = 1n): StockChoice => ({
  id: `BNB Chain:${ticker}`,
  chain: 'BNB Chain',
  bnb: true,
  ticker,
  symbol: ticker,
  name: ticker,
  token: '0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A',
  priceUsd8,
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the saved chain', () => {
  // The module holds a pick in memory when the browser refuses to save, so each test starts from a fresh copy.
  let chains: typeof import('../src/lib/chainChoice.ts')
  beforeEach(async () => {
    vi.resetModules()
    chains = await import('../src/lib/chainChoice.ts')
  })

  it('writes a chain and reads it back', () => {
    const store = fakeStorage()
    vi.stubGlobal('localStorage', store)
    expect(chains.readChain()).toBeNull()
    chains.writeChain('bnb')
    expect(store.held.get(CHAIN_KEY)).toBe('bnb')
    expect(chains.readChain()).toBe('bnb')
    chains.writeChain('base')
    expect(chains.readChain()).toBe('base')
  })

  it.each(['', 'BASE', 'eth', 'base ', '{"chain":"base"}', 'null', 'undefined'])('reads the saved value %j as no chain', (value) => {
    const store = fakeStorage()
    store.held.set(CHAIN_KEY, value)
    vi.stubGlobal('localStorage', store)
    expect(chains.readChain()).toBeNull()
  })

  it('reads no chain, and does not throw, when storage is missing or throws on a read', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(chains.readChain()).toBeNull()
    const blocked = () => {
      throw new Error('blocked')
    }
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked })
    expect(chains.readChain()).toBeNull()
  })

  it('keeps a pick in memory when there is no storage', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(() => chains.writeChain('bnb')).not.toThrow()
    expect(chains.readChain()).toBe('bnb')
    chains.writeChain('base')
    expect(chains.readChain()).toBe('base')
  })

  it('keeps a pick in memory when saving throws', () => {
    const blocked = () => {
      throw new Error('blocked')
    }
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: blocked, removeItem: blocked })
    expect(() => chains.writeChain('bnb')).not.toThrow()
    expect(chains.readChain()).toBe('bnb')
  })

  it('goes back to the saved value once saving works again', () => {
    vi.stubGlobal('localStorage', undefined)
    chains.writeChain('bnb')
    const store = fakeStorage()
    vi.stubGlobal('localStorage', store)
    chains.writeChain('base')
    expect(store.held.get(CHAIN_KEY)).toBe('base')
    store.held.set(CHAIN_KEY, 'bnb')
    expect(chains.readChain()).toBe('bnb')
  })

  it('tells a watcher when a chain is written, saved or not, and stops once it is removed', () => {
    const added: string[] = []
    const removed: string[] = []
    vi.stubGlobal('localStorage', fakeStorage())
    vi.stubGlobal('window', {
      addEventListener: (name: string) => added.push(name),
      removeEventListener: (name: string) => removed.push(name),
    })
    const listener = vi.fn()
    const stop = chains.watchChain(listener)
    expect(added).toEqual(['storage'])
    chains.writeChain('base')
    expect(listener).toHaveBeenCalledTimes(1)
    vi.stubGlobal('localStorage', undefined)
    chains.writeChain('bnb')
    expect(listener).toHaveBeenCalledTimes(2)
    stop()
    expect(removed).toEqual(['storage'])
    chains.writeChain('base')
    expect(listener).toHaveBeenCalledTimes(2)
  })
})

describe('what a chain card says about its list', () => {
  it('says the list is not loading for none, and counts the rest', () => {
    expect(stockCountText(0)).toBe('List not loading')
    expect(stockCountText(1)).toBe('1 stock')
    expect(stockCountText(2)).toBe('2 stocks')
    expect(stockCountText(10)).toBe('10 stocks')
  })
})

describe('a chain asked for in a link', () => {
  it('reads base and bnb', () => {
    expect(chainFromQuery('?chain=base')).toBe('base')
    expect(chainFromQuery('?chain=bnb')).toBe('bnb')
    expect(chainFromQuery('?utm=x&chain=bnb')).toBe('bnb')
  })

  it('reads anything else as no chain', () => {
    expect(chainFromQuery('?chain=BASE')).toBeNull()
    expect(chainFromQuery('?chain=eth')).toBeNull()
    expect(chainFromQuery('?chain=')).toBeNull()
    expect(chainFromQuery('?chain')).toBeNull()
    expect(chainFromQuery('?other=base')).toBeNull()
    expect(chainFromQuery('')).toBeNull()
  })
})

describe('the stocks of one chain', () => {
  const mixed = [base('AAPL'), bnb('AAPLB'), base('MSFT'), bnb('MSFTB'), base('NVDA')]

  it('names the chain a stock lives on', () => {
    expect(chainOf(base('AAPL'))).toBe('base')
    expect(chainOf(bnb('AAPLB'))).toBe('bnb')
  })

  it('keeps the order it was given', () => {
    expect(chainStocks(mixed, 'base').map((entry) => entry.ticker)).toEqual(['AAPL', 'MSFT', 'NVDA'])
    expect(chainStocks(mixed, 'bnb').map((entry) => entry.ticker)).toEqual(['AAPLB', 'MSFTB'])
    expect(chainStocks([], 'base')).toEqual([])
    expect(chainStocks([base('AAPL')], 'bnb')).toEqual([])
  })

  it('chooses no stock until a chain is chosen', () => {
    expect(chooseStock(mixed, null, null)).toBeUndefined()
    expect(chooseStock(mixed, undefined, 'Base:AAPL')).toBeUndefined()
  })

  it('chooses the picked stock when it is on the chosen chain', () => {
    expect(chooseStock(mixed, 'base', 'Base:MSFT')?.id).toBe('Base:MSFT')
    expect(chooseStock(mixed, 'bnb', 'BNB Chain:MSFTB')?.id).toBe('BNB Chain:MSFTB')
  })

  it("falls to the chosen chain's first priced stock when the picked one is on the other chain, or is not picked", () => {
    const list = [base('AAPL', null), base('MSFT'), bnb('AAPLB', null), bnb('MSFTB'), bnb('NVDAB')]
    expect(chooseStock(list, 'bnb', 'Base:MSFT')?.id).toBe('BNB Chain:MSFTB')
    expect(chooseStock(list, 'base', 'BNB Chain:NVDAB')?.id).toBe('Base:MSFT')
    expect(chooseStock(list, 'base', null)?.id).toBe('Base:MSFT')
    expect(chooseStock(list, 'bnb', 'Gone:XX')?.id).toBe('BNB Chain:MSFTB')
  })

  it('falls to the chain first stock when none there has a price, and to nothing when the chain has none', () => {
    const list = [base('AAPL', null), base('MSFT', null), bnb('AAPLB')]
    expect(chooseStock(list, 'base', null)?.id).toBe('Base:AAPL')
    expect(chooseStock([base('AAPL')], 'bnb', null)).toBeUndefined()
  })

  it('samples the first stock with a price, else the first, else nothing', () => {
    expect(sampleStock([base('AAPL', null), bnb('AAPLB'), base('MSFT')])?.id).toBe('BNB Chain:AAPLB')
    expect(sampleStock([base('AAPL', null), bnb('AAPLB', null)])?.id).toBe('Base:AAPL')
    expect(sampleStock([])).toBeUndefined()
  })
})

describe('the chain cards', () => {
  it('lists Base first and BNB Chain second, in the words the pages show', () => {
    expect(CHAIN_CARDS).toEqual([
      { chain: 'base', name: 'Base', pay: 'Pay in USDC', who: 'One friend or a group', said: 'You pay in USDC. A gift can go to one friend or a group.' },
      { chain: 'bnb', name: 'BNB Chain', pay: 'Pay in USDT', who: 'One friend', said: 'You pay in USDT. A gift goes to one friend.' },
    ])
  })

  it('has no em-dash in any word', () => {
    for (const card of CHAIN_CARDS) for (const text of Object.values(card)) expect(text).not.toContain(EM_DASH)
  })
})
