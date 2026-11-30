// Not covered here: the pickers on the pages, or a real browser's storage events. These tests prove the saved choice
// of chain survives junk and a blocked store, how a link names a chain, and which stock each chain's list gives.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHAIN_CARDS,
  CHAIN_KEY,
  amountFromQuery,
  chainFromQuery,
  chainOf,
  chainStocks,
  chooseStock,
  sampleStock,
  sendHref,
  stockCountText,
  stockFromQuery,
} from '../src/lib/chainChoice.ts'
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

describe('a stock asked for in a link', () => {
  it('reads a ticker as listed', () => {
    expect(stockFromQuery('?stock=AAPL')).toBe('AAPL')
    expect(stockFromQuery('?chain=bnb&stock=NVDAB&amount=100')).toBe('NVDAB')
    expect(stockFromQuery('?stock=BRK.B')).toBe('BRK.B')
    expect(stockFromQuery('?stock=A')).toBe('A')
    expect(stockFromQuery('?stock=ABCDEFGHIJKL')).toBe('ABCDEFGHIJKL')
  })

  it('reads anything that is not shaped like a listed ticker as none', () => {
    for (const search of ['', '?stock=', '?stock', '?stock=aapl', '?stock=Aapl', '?stock=ABCDEFGHIJKLM', '?stock=AA%20PL', '?stock=AA-PL', '?stock=%3Cb%3E', '?other=AAPL']) {
      expect(stockFromQuery(search)).toBeNull()
    }
  })
})

describe('an amount asked for in a link', () => {
  it('reads one to four digits with up to two decimals, as typed', () => {
    for (const value of ['1', '9', '25', '100', '1000', '9999', '0.5', '12.5', '12.50', '100.05']) {
      expect(amountFromQuery(`?amount=${value}`)).toBe(value)
    }
    expect(amountFromQuery('?chain=base&stock=AAPL&amount=100')).toBe('100')
  })

  it('reads anything else as none', () => {
    for (const value of ['', 'abc', '10000', '12.345', '12.', '.5', '-5', '+5', '1e3', '0100', '00', '1,000', '1 0', '25usd']) {
      expect(amountFromQuery(`?amount=${value}`)).toBeNull()
    }
    expect(amountFromQuery('?amount')).toBeNull()
    expect(amountFromQuery('')).toBeNull()
    expect(amountFromQuery('?other=100')).toBeNull()
  })
})

describe('the send link', () => {
  it('is plain /send until a chain is chosen', () => {
    expect(sendHref({ chain: null, stock: undefined, amountUsd: 25 })).toBe('/send')
    expect(sendHref({ chain: undefined, stock: undefined, amountUsd: 25 })).toBe('/send')
    expect(sendHref({ chain: null, stock: base('AAPL'), amountUsd: 25 })).toBe('/send')
  })

  it('names only the chain when no stock is picked on it', () => {
    expect(sendHref({ chain: 'bnb', stock: undefined, amountUsd: 25 })).toBe('/send?chain=bnb')
    expect(sendHref({ chain: 'base', stock: undefined, amountUsd: 25 })).toBe('/send?chain=base')
    // A pick left over from the other chain is not carried over.
    expect(sendHref({ chain: 'bnb', stock: base('AAPL'), amountUsd: 25 })).toBe('/send?chain=bnb')
    expect(sendHref({ chain: 'base', stock: bnb('AAPLB'), amountUsd: 25 })).toBe('/send?chain=base')
  })

  it('names the chain, the stock and the whole dollars when a stock is picked on the chain', () => {
    expect(sendHref({ chain: 'bnb', stock: bnb('AAPLB'), amountUsd: 100 })).toBe('/send?chain=bnb&stock=AAPLB&amount=100')
    expect(sendHref({ chain: 'base', stock: base('NVDA'), amountUsd: 10 })).toBe('/send?chain=base&stock=NVDA&amount=10')
    expect(sendHref({ chain: 'base', stock: base('BRK.B'), amountUsd: 25 })).toBe('/send?chain=base&stock=BRK.B&amount=25')
  })

  it('cuts cents to whole dollars and leaves out an amount the send page could not read', () => {
    expect(sendHref({ chain: 'base', stock: base('AAPL'), amountUsd: 25.9 })).toBe('/send?chain=base&stock=AAPL&amount=25')
    expect(sendHref({ chain: 'base', stock: base('AAPL'), amountUsd: 0.4 })).toBe('/send?chain=base&stock=AAPL')
    expect(sendHref({ chain: 'base', stock: base('AAPL'), amountUsd: 12_000 })).toBe('/send?chain=base&stock=AAPL')
    expect(sendHref({ chain: 'base', stock: base('AAPL'), amountUsd: Number.NaN })).toBe('/send?chain=base&stock=AAPL')
  })

  it('makes a link the send page reads back as the same chain, stock and amount', () => {
    const link = sendHref({ chain: 'bnb', stock: bnb('MSFTB'), amountUsd: 50 })
    const search = link.slice(link.indexOf('?'))
    expect(chainFromQuery(search)).toBe('bnb')
    expect(stockFromQuery(search)).toBe('MSFTB')
    expect(amountFromQuery(search)).toBe('50')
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
      { chain: 'bnb', name: 'BNB Chain', pay: 'Pay in USDT', who: 'One friend or a group', said: 'You pay in USDT. A gift can go to one friend or a group.' },
    ])
  })

  it('has no em-dash in any word', () => {
    for (const card of CHAIN_CARDS) for (const text of Object.values(card)) expect(text).not.toContain(EM_DASH)
  })
})
