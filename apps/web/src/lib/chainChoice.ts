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

/** The page's query string, shaped for useSyncExternalStore. A page's query does not change while it is open, so there is nothing to watch. */
export const readQuery = (): string => window.location.search
export const watchQuery = (): (() => void) => () => undefined
/** What the server and the first paint see, so a link's choices show up only once the page has woken up. */
export const noQuery = (): string => ''

// The same shape stockFeed.ts accepts for a ticker, so a link can only ask for something the lists could hold.
const TICKER_SHAPE = /^[A-Z0-9.]{1,12}$/
// What the amount box takes, cut to four digits: no leading zeros, one or two decimals at most.
const AMOUNT_SHAPE = /^(0|[1-9][0-9]{0,3})(\.[0-9]{1,2})?$/

/** The ticker a link asks for, such as `?stock=AAPL`. A different case, or anything not shaped like a ticker, is null. */
export function stockFromQuery(search: string): string | null {
  const value = new URLSearchParams(search).get('stock')
  return value !== null && TICKER_SHAPE.test(value) ? value : null
}

/** The amount a link asks for, such as `?amount=100` or `?amount=12.5`, as typed. Anything else is null. */
export function amountFromQuery(search: string): string | null {
  const value = new URLSearchParams(search).get('amount')
  return value !== null && AMOUNT_SHAPE.test(value) ? value : null
}

/**
 * The send page link that carries what a visitor has picked. With no chain it is plain `/send`. With a chain it names
 * the chain, and when a stock on that chain is picked it names the stock and the whole-dollar amount too.
 */
export function sendHref(choice: { chain: StockChain | null | undefined; stock: StockChoice | undefined; amountUsd: number }): string {
  const { chain, stock, amountUsd } = choice
  if (chain === null || chain === undefined) return '/send'
  if (stock === undefined || chainOf(stock) !== chain) return `/send?chain=${chain}`
  const whole = Math.trunc(amountUsd)
  // The send page ignores an amount it cannot read, so a figure outside one to four digits is left off the link.
  const amount = whole >= 1 && whole <= 9999 ? `&amount=${whole}` : ''
  return `/send?chain=${chain}&stock=${encodeURIComponent(stock.ticker)}${amount}`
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
  { chain: 'bnb', name: 'BNB Chain', pay: 'Pay in USDT', who: 'One friend or a group', said: 'You pay in USDT. A gift can go to one friend or a group.' },
])
