import type { StockChoice } from '@/lib/stockFeed.ts'

/** The two chains a sender can pay from. */
export type StockChain = 'base' | 'bnb'

/** Which chain a stock lives on. */
export function chainOf(stock: StockChoice): StockChain {
  return stock.bnb === true ? 'bnb' : 'base'
}

/** Where the sender's chain is kept on this device, so the pick survives a reload. */
export const CHAIN_KEY = 'moi:chain'

const watchers = new Set<() => void>()
// Set when this browser refused to save the pick: the pick then lives here for as long as the page is open.
let unsaved: StockChain | null = null

function area(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** The chain this device chose last, or null when none was chosen or the saved value is not a chain. */
export function readChain(): StockChain | null {
  if (unsaved !== null) return unsaved
  try {
    const value = area()?.getItem(CHAIN_KEY)
    return value === 'base' || value === 'bnb' ? value : null
  } catch {
    return null
  }
}

/**
 * Saves the chain this device chose, then tells every page part that is watching. When the browser refuses to save,
 * the pick is held in memory instead, so a click always works for as long as the page is open.
 */
export function writeChain(chain: StockChain): void {
  try {
    const storage = area()
    if (storage === null) throw new Error('no storage')
    storage.setItem(CHAIN_KEY, chain)
    unsaved = null
  } catch {
    unsaved = chain
  }
  for (const notify of watchers) notify()
}

/** Calls `listener` whenever the chain changes, in this tab or another. Returns the way to stop. */
export function watchChain(listener: () => void): () => void {
  watchers.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === CHAIN_KEY || event.key === null) listener()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    watchers.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

/** The chain a link asks for, such as `?chain=base`. Anything else, including a different case, is null. */
export function chainFromQuery(search: string): StockChain | null {
  const value = new URLSearchParams(search).get('chain')
  return value === 'base' || value === 'bnb' ? value : null
}

/** What a chain card says about its list: how many stocks, or that the list is not loading when there are none. */
export function stockCountText(count: number): string {
  if (count === 0) return 'List not loading'
  return count === 1 ? '1 stock' : `${count} stocks`
}

/** The stocks that live on one chain, in the order they were given. */
export function chainStocks(stocks: readonly StockChoice[], chain: StockChain): StockChoice[] {
  return stocks.filter((stock) => chainOf(stock) === chain)
}

/**
 * The stock the gift holds. With no chain chosen there is none. Otherwise it is the picked stock if that stock is on
 * the chosen chain, else the first stock there with a price, else the first stock there.
 */
export function chooseStock(stocks: readonly StockChoice[], chain: StockChain | null | undefined, pickedId: string | null): StockChoice | undefined {
  if (chain === null || chain === undefined) return undefined
  const there = chainStocks(stocks, chain)
  return there.find((entry) => entry.id === pickedId) ?? there.find((entry) => entry.priceUsd8 !== null) ?? there[0]
}

/** The stock the gift on the stage shows before a chain is picked: the first with a price, else the first. */
export function sampleStock(stocks: readonly StockChoice[]): StockChoice | undefined {
  return stocks.find((entry) => entry.priceUsd8 !== null) ?? stocks[0]
}

/**
 * The two chains as the picker offers them. Alphabetical, so neither is the default. `said` is the line the send page
 * puts under the switch once a chain is picked.
 */
export const CHAIN_CARDS: readonly Readonly<{ chain: StockChain; name: string; pay: string; who: string; said: string }>[] = Object.freeze([
  { chain: 'base', name: 'Base', pay: 'Pay in USDC', who: 'One friend or a group', said: 'You pay in USDC. A gift can go to one friend or a group.' },
  { chain: 'bnb', name: 'BNB Chain', pay: 'Pay in USDT', who: 'One friend', said: 'You pay in USDT. A gift goes to one friend.' },
])
