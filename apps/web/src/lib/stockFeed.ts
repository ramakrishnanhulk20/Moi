import type { GiftLinkChainId } from '@moi/base/link'

// The stocks a gift can hold, as the pages show them. Each chain serves its own list from its own route, and
// every stock carries the chain it lives on, so no page has to assume one.

/** One chain's list: the chain's name as a person reads it, its id in gift links, and the route that serves it. */
export type StockSource = Readonly<{ chain: string; chainId: GiftLinkChainId; path: string }>

/** Where each chain's list is read from. Adding a chain adds a line here. */
export const STOCK_SOURCES: readonly StockSource[] = Object.freeze([{ chain: 'Base', chainId: 8453, path: '/api/base/stocks' }])

/** One stock a gift can hold. `id` is unique across chains. */
export type StockChoice = Readonly<{
  id: string
  chain: string
  chainId: GiftLinkChainId
  ticker: string
  symbol: string
  name: string
  /** The stock token's address on its chain. */
  token: `0x${string}`
  /** The price of one share in US dollars with 8 decimals, splits and reinvested dividends counted, or null when there is none to show. */
  priceUsd8: bigint | null
}>

const TICKER = /^[A-Z0-9.]{1,12}$/
const SYMBOL = /^[A-Za-z0-9.]{1,16}$/
const PRICE = /^[1-9][0-9]{0,30}$/
const TOKEN = /^0x[0-9a-fA-F]{40}$/
// Printable ASCII, the same rule the server holds a token's name to.
const NAME = /^[\x20-\x7e]{1,64}$/

/**
 * The stocks in one chain's reply, or undefined when the reply is not a stock list. An entry that is not well
 * formed is left out, and a price that is not a whole number above zero becomes null, so a page shows a stock
 * with no price rather than a wrong one.
 */
export function readStockReply(reply: unknown, source: StockSource): StockChoice[] | undefined {
  if (typeof reply !== 'object' || reply === null) return undefined
  const { kind, stocks } = reply as { kind?: unknown; stocks?: unknown }
  if (kind !== 'stocks' || !Array.isArray(stocks)) return undefined
  const choices: StockChoice[] = []
  for (const entry of stocks as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue
    const { ticker, symbol, name, token, priceUsd8 } = entry as Record<string, unknown>
    if (typeof ticker !== 'string' || !TICKER.test(ticker)) continue
    if (typeof symbol !== 'string' || !SYMBOL.test(symbol)) continue
    if (typeof name !== 'string' || !NAME.test(name)) continue
    if (typeof token !== 'string' || !TOKEN.test(token)) continue
    const price = typeof priceUsd8 === 'string' && PRICE.test(priceUsd8) ? BigInt(priceUsd8) : null
    choices.push({ id: `${source.chain}:${ticker}`, chain: source.chain, chainId: source.chainId, ticker, symbol, name, token: token as `0x${string}`, priceUsd8: price })
  }
  return choices
}
