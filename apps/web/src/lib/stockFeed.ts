import type { GiftLinkChainId } from '@moi/base/link'

// The stocks a gift can hold, as the pages show them. Each chain serves its own list from its own route, and
// every stock carries the chain it lives on, so no page has to assume one.

/**
 * BNB Chain's id. Written here and not imported from the BNB chain file, so the landing page's stock list does
 * not pull the chain code into its bundle.
 */
export const BNB_CHAIN = 56

/** The chains a list can be read from. A stock's own `chainId` stays a gift-link id, so BNB Chain's stocks carry `bnb` instead. */
export type StockChainId = GiftLinkChainId | typeof BNB_CHAIN

/** One chain's list: the chain's name as a person reads it, its id, and the route that serves it. */
export type StockSource = Readonly<{ chain: string; chainId: StockChainId; path: string }>

/** Where each chain's list is read from. Adding a chain adds a line here. */
export const STOCK_SOURCES: readonly StockSource[] = Object.freeze([
  { chain: 'Base', chainId: 8453, path: '/api/base/stocks' },
  { chain: 'BNB Chain', chainId: BNB_CHAIN, path: '/api/bnb/stocks' },
])

type StockFields = Readonly<{
  id: string
  chain: string
  ticker: string
  symbol: string
  name: string
  /** The stock token's address on its chain. */
  token: `0x${string}`
  /** The price of one share in US dollars with 8 decimals, splits and reinvested dividends counted, or null when there is none to show. */
  priceUsd8: bigint | null
}>

/**
 * One stock a gift can hold. `id` is unique across chains. A Base stock has the chain id that its gift links use.
 * A BNB Chain stock has none: BNB Chain is outside the gift-link chain ids, its links are `/g/bnb/<id>`, and `bnb`
 * says which kind of stock it is.
 */
export type StockChoice = (StockFields & Readonly<{ chainId: GiftLinkChainId; bnb?: undefined }>) | BnbStock

/** A stock on BNB Chain. */
export type BnbStock = StockFields & Readonly<{ chainId?: undefined; bnb: true }>

const TICKER = /^[A-Z0-9.]{1,12}$/
const SYMBOL = /^[A-Za-z0-9.]{1,16}$/
const PRICE = /^[1-9][0-9]{0,30}$/
const TOKEN = /^0x[0-9a-fA-F]{40}$/
// Printable ASCII, the same rule the server holds a token's name to.
const NAME = /^[\x20-\x7e]{1,64}$/
// BNB Chain's server writes a token's price as plain digits with an optional fraction, and the multiplier as whole digits.
const TOKEN_PRICE = /^([0-9]{1,40})(?:\.([0-9]{1,40}))?$/
const MULTIPLIER = /^[1-9][0-9]{0,39}$/
const MULTIPLIER_ONE = 10n ** 18n

/**
 * The price of one share with 8 decimals, from Binance's price for one token and the token's multiplier (1e18 is
 * one token per share). A token that stands for 1.0007 shares costs 1.0007 times a share's price, so the token's
 * price is divided by its multiplier. Cut, never rounded up. Null when either figure is not a plain number, or the
 * result is not above zero, so a page shows no price rather than a wrong one.
 */
export function pricePerShare8(tokenPrice: unknown, uiMultiplier: unknown): bigint | null {
  if (typeof tokenPrice !== 'string' || typeof uiMultiplier !== 'string') return null
  const match = TOKEN_PRICE.exec(tokenPrice)
  if (match === null || !MULTIPLIER.test(uiMultiplier)) return null
  const [, whole = '0', fraction = ''] = match
  const perShare = (BigInt(whole + fraction) * 10n ** 8n * MULTIPLIER_ONE) / (10n ** BigInt(fraction.length) * BigInt(uiMultiplier))
  return perShare > 0n ? perShare : null
}

const COMPANY_ORDER = new Intl.Collator('en', { sensitivity: 'base' })

/**
 * The stocks in the order the pages show them: by company name, then by chain name, then by ticker. The same
 * company on two chains sits side by side, and neither chain comes first. Returns a new list.
 */
export function sortStocks(stocks: readonly StockChoice[]): StockChoice[] {
  return [...stocks].sort((a, b) => COMPANY_ORDER.compare(a.name, b.name) || COMPANY_ORDER.compare(a.chain, b.chain) || COMPANY_ORDER.compare(a.ticker, b.ticker))
}

function readBaseStocks(reply: unknown, source: Readonly<{ chain: string; chainId: GiftLinkChainId }>): StockChoice[] | undefined {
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

function readBnbStocks(reply: unknown, chain: string): StockChoice[] | undefined {
  if (typeof reply !== 'object' || reply === null) return undefined
  const { stocks } = reply as { stocks?: unknown }
  if (!Array.isArray(stocks)) return undefined
  const choices: StockChoice[] = []
  for (const entry of stocks as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue
    const { address, symbol, name, uiMultiplier, priceUsd, offeredForPurchase } = entry as Record<string, unknown>
    // Moi buys a stock only when it has a second price to check Binance against (SPYB and QQQB have none), and an
    // entry that does not say so plainly is read as not offered, so no stock reaches the page that a send would refuse.
    if (offeredForPurchase !== true) continue
    // BNB Chain's token symbols (NVDAB) are the tickers people see, so one string serves as both.
    if (typeof symbol !== 'string' || !TICKER.test(symbol)) continue
    if (typeof name !== 'string' || !NAME.test(name) || name.trim() === '') continue
    if (typeof address !== 'string' || !TOKEN.test(address)) continue
    choices.push({
      id: `${chain}:${symbol}`,
      chain,
      bnb: true,
      ticker: symbol,
      symbol,
      name: name.trim(),
      token: address as `0x${string}`,
      priceUsd8: pricePerShare8(priceUsd, uiMultiplier),
    })
  }
  return choices
}

/**
 * The stocks in one chain's reply, or undefined when the reply is not a stock list. An entry that is not well
 * formed is left out, and a price that is not above zero becomes null, so a page shows a stock with no price
 * rather than a wrong one. Base's reply already holds a price per share. BNB Chain's holds Binance's price for
 * one token, which pricePerShare8 turns into a price per share, and only the stocks it marks offeredForPurchase.
 */
export function readStockReply(reply: unknown, source: StockSource): StockChoice[] | undefined {
  const chainId = source.chainId
  if (chainId === BNB_CHAIN) return readBnbStocks(reply, source.chain)
  return readBaseStocks(reply, { chain: source.chain, chainId })
}
