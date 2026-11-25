import { erc20Abi, type Address } from 'viem'
import { b20TokenAbi } from './abi/b20.ts'
import { aggregatorV3Abi } from './abi/chainlink.ts'
import { BASE_MAINNET_CHAIN_ID } from './aero.ts'
import { LAUNCH_STOCKS, type Stock, type Ticker } from './stocks.ts'

/** One launch stock as a page shows it. `priceUsd8` and `updatedAt` are null when the feed gave no usable answer. */
export type ListedStock = Readonly<{
  ticker: Ticker
  /** The company name the token itself reports, such as "NVIDIA Corporation". */
  name: string
  symbol: string
  token: Address
  /**
   * The price of one share in US dollars with 8 decimals, as decimal digits. The feed prices one whole token,
   * and a token stands for more than one share after a split or reinvested dividends, so the feed's latest
   * answer is divided by the token's own multiplier and cut, never rounded up.
   */
  priceUsd8: string | null
  /** When the feed last wrote that answer, in seconds since 1970, as decimal digits. */
  updatedAt: string | null
}>

export type StockList =
  | Readonly<{ kind: 'stocks'; chainId: typeof BASE_MAINNET_CHAIN_ID; blockNumber: bigint; blockTimestamp: bigint; stocks: readonly ListedStock[] }>
  | Readonly<{ kind: 'refused'; code: 'upstream_error' }>

type Call = Readonly<{ address: Address; abi: readonly unknown[]; functionName: string }>
type CallResult = Readonly<{ status: 'success'; result: unknown } | { status: 'failure'; error?: unknown }>

/** What listStocks reads the chain through: the latest block, and one batch of calls pinned to it. */
export type StockListReader = Readonly<{
  getChainId: () => Promise<number>
  getBlock: (args: { blockTag: 'latest' }) => Promise<{ number: bigint; timestamp: bigint }>
  multicall: (args: { contracts: readonly Call[]; blockNumber: bigint; allowFailure: true }) => Promise<readonly CallResult[]>
}>

const FEED_DECIMALS = 8
const MAX_TEXT = 64
// Printable ASCII only: a name or symbol is shown on a page, so nothing that could hide or reorder text.
const SHOWABLE = /^[\x20-\x7e]+$/
const CALLS_PER_STOCK = 5
// The token's multiplier is a fixed-point number with this many decimals: 1e18 means one share a token.
const MULTIPLIER_ONE = 10n ** 18n

function calls(stock: Stock): Call[] {
  return [
    { address: stock.token, abi: erc20Abi, functionName: 'name' },
    { address: stock.token, abi: erc20Abi, functionName: 'symbol' },
    { address: stock.feed, abi: aggregatorV3Abi, functionName: 'latestRoundData' },
    { address: stock.feed, abi: aggregatorV3Abi, functionName: 'decimals' },
    { address: stock.token, abi: b20TokenAbi, functionName: 'uiMultiplier' },
  ]
}

function text(result: CallResult | undefined): string | undefined {
  if (result?.status !== 'success' || typeof result.result !== 'string') return undefined
  const value = result.result.trim()
  return value.length > 0 && value.length <= MAX_TEXT && SHOWABLE.test(value) ? value : undefined
}

// A price a page may show: a feed answer in 8 decimals, above zero and written no later than the block it was
// read at, over a multiplier the token itself reported. Without the multiplier there is no price at all: a
// token's price shown as a share's would be wrong by the size of every split the stock has had.
function price(
  round: CallResult | undefined,
  decimals: CallResult | undefined,
  multiplier: CallResult | undefined,
  blockTimestamp: bigint,
): { priceUsd8: string; updatedAt: string } | undefined {
  if (round?.status !== 'success' || decimals?.status !== 'success' || decimals.result !== FEED_DECIMALS) return undefined
  if (multiplier?.status !== 'success' || typeof multiplier.result !== 'bigint' || multiplier.result <= 0n) return undefined
  if (!Array.isArray(round.result)) return undefined
  const answer: unknown = round.result[1]
  const updatedAt: unknown = round.result[3]
  if (typeof answer !== 'bigint' || typeof updatedAt !== 'bigint') return undefined
  if (answer <= 0n || updatedAt <= 0n || updatedAt > blockTimestamp) return undefined
  const share = (answer * MULTIPLIER_ONE) / multiplier.result
  return share > 0n ? { priceUsd8: share.toString(), updatedAt: updatedAt.toString() } : undefined
}

/**
 * The launch stocks with each token's own name and the latest price of one share on Base mainnet, for pages that
 * show a price (never for deciding a gift's value: the send and claim paths judge prices themselves, by the
 * rules of C24). Everything is read in one batch at one block, after the RPC has reported Base mainnet's chain id.
 * A stock whose name or symbol does not read as short printable text falls back to its ticker; a feed with no
 * usable answer, or a token that does not report its multiplier, leaves that stock's price null, so one bad
 * read never hides the other stocks.
 * 'upstream_error' when the chain cannot be read at all, or reports another chain id.
 * Not covered: how old an answer may be. `updatedAt` is handed over so the page can say when the price is from;
 * US stock feeds stand still outside market hours.
 */
export async function listStocks(deps: Readonly<{ mainnetClient: StockListReader }>): Promise<StockList> {
  const client = deps.mainnetClient
  try {
    if ((await client.getChainId()) !== BASE_MAINNET_CHAIN_ID) return { kind: 'refused', code: 'upstream_error' }
    const block = await client.getBlock({ blockTag: 'latest' })
    const results = await client.multicall({ contracts: LAUNCH_STOCKS.flatMap(calls), blockNumber: block.number, allowFailure: true })
    if (!Array.isArray(results) || results.length !== LAUNCH_STOCKS.length * CALLS_PER_STOCK) return { kind: 'refused', code: 'upstream_error' }
    const stocks = LAUNCH_STOCKS.map((stock, index): ListedStock => {
      const [name, symbol, round, decimals, multiplier] = results.slice(index * CALLS_PER_STOCK, (index + 1) * CALLS_PER_STOCK)
      const quote = price(round, decimals, multiplier, block.timestamp)
      return Object.freeze({
        ticker: stock.ticker,
        name: text(name) ?? stock.ticker,
        symbol: text(symbol) ?? stock.ticker,
        token: stock.token,
        priceUsd8: quote?.priceUsd8 ?? null,
        updatedAt: quote?.updatedAt ?? null,
      })
    })
    return Object.freeze({ kind: 'stocks', chainId: BASE_MAINNET_CHAIN_ID, blockNumber: block.number, blockTimestamp: block.timestamp, stocks: Object.freeze(stocks) })
  } catch {
    return { kind: 'refused', code: 'upstream_error' }
  }
}
