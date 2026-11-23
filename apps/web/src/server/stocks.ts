import 'server-only'
import { makePublicClient } from '@moi/base/chain'
import { loadMainnetReadEnv } from '@moi/base/env'
import { listStocks, type StockList, type StockListReader } from '@moi/base/stockList'

/** How long one read of the stock list is shared by every visitor of this server instance. */
export const STOCKS_FRESH_MS = 30_000
// A failed read is kept only this long, so a short outage ends soon without every request retrying the chain.
const FAILED_FRESH_MS = 5_000

let reader: StockListReader | undefined
let cached: { at: number; value: Promise<StockList> } | undefined

/**
 * The launch stocks with their live prices, read from Base mainnet at most once every STOCKS_FRESH_MS however
 * many people ask. It needs only the mainnet RPC address: no key, no store and no sign-in, so a price can show
 * even where the rest of the server is not set up. Throws when BASE_MAINNET_RPC is missing or malformed.
 */
export function cachedStocks(now: number = Date.now()): Promise<StockList> {
  if (cached !== undefined && now - cached.at < STOCKS_FRESH_MS) return cached.value
  // viem's client is a superset of the few calls listStocks makes; its generic multicall types do not line up
  // with that narrow shape, so the client is handed over as the reader it is.
  reader ??= makePublicClient('base', loadMainnetReadEnv(process.env).BASE_MAINNET_RPC) as unknown as StockListReader
  const entry = { at: now, value: listStocks({ mainnetClient: reader }) }
  cached = entry
  void entry.value.then((list) => {
    if (list.kind !== 'stocks' && cached === entry) cached = { at: now - STOCKS_FRESH_MS + FAILED_FRESH_MS, value: entry.value }
  })
  return entry.value
}
