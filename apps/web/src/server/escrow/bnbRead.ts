import { offeredForPurchase } from '@moi/bnb/escrow/value'
import { escrowVault } from '@moi/bnb/escrow/vault'
import { getGiftableStocks, type GiftStock } from '@moi/bnb/stocks'
import { parseAddress } from '@moi/escrow/registry'
import { bnbReadDeps, type BnbReadDeps } from './bnbDeps.ts'
import { escrowGet, type Handled, type RouteContext } from './frame.ts'

// The stocks a BNB gift can hold on the version 3 vault, for GET /api/bnb/stocks. The list is the vault's own
// listedTokens(), read with the version 3 vault's ABI; names, decimals and prices come the way the first vault's
// /api/stocks gets them (stocks.ts getGiftableStocks: the token contracts and Binance's RWA price), held to that
// list; and each stock says whether Moi signs purchases in it, which only the seven with an independent price get.

/** How long one read of the list is shared by every visitor of this server instance, and how long a browser may keep it. */
export const BNB_STOCKS_FRESH_MS = 30_000
// A failed read is kept only this long, so a short outage ends soon without every request asking the chain again.
const FAILED_FRESH_MS = 5_000

export type BnbStock = GiftStock & Readonly<{ offeredForPurchase: boolean }>
export type BnbStockList = Readonly<{ kind: 'stocks'; stocks: readonly BnbStock[]; asOf: number }>

/**
 * One read of the list: the version 3 vault's listedTokens() and getGiftableStocks at the same time, and the second
 * must name exactly the first's tokens in the same order, so no token reaches the list from anywhere but the vault.
 * Throws when either read fails or the two disagree.
 */
export async function readBnbStocks(deps: BnbReadDeps, now: () => number = Date.now): Promise<BnbStockList> {
  const [listed, stocks] = await Promise.all([
    escrowVault(deps.client, deps.vault).listedTokens(),
    getGiftableStocks({ client: deps.client, vault: deps.vault, api: deps.api }),
  ])
  if (listed.length !== stocks.length || stocks.some((stock, i) => parseAddress(stock.address) !== parseAddress(listed[i]))) {
    throw new Error('The stock list does not match the vault\'s own listedTokens.')
  }
  return Object.freeze({
    kind: 'stocks',
    stocks: Object.freeze(stocks.map((stock) => Object.freeze({ ...stock, offeredForPurchase: offeredForPurchase(stock.address) }))),
    asOf: now(),
  })
}

type Held = { at: number; value: Promise<BnbStockList> }
const held = new WeakMap<BnbReadDeps, Held>()

/**
 * The /api/bnb/stocks handler: readBnbStocks at most once every BNB_STOCKS_FRESH_MS per deps, however many ask at once,
 * a failure kept for 5 seconds. Answers the list, or 'upstream_unavailable' with no chain or API text.
 */
export async function handleBnbStocks(deps: BnbReadDeps, _context: RouteContext, now: () => number = Date.now): Promise<Handled> {
  let entry = held.get(deps)
  if (entry === undefined || now() - entry.at >= BNB_STOCKS_FRESH_MS) {
    const fresh: Held = { at: now(), value: readBnbStocks(deps, now) }
    fresh.value.catch(() => {
      fresh.at = now() - BNB_STOCKS_FRESH_MS + FAILED_FRESH_MS
    })
    held.set(deps, fresh)
    entry = fresh
  }
  try {
    return await entry.value
  } catch (error) {
    console.log(JSON.stringify({ event: 'bnb_stocks_failed', name: error instanceof Error ? error.name : 'unknown' }))
    return { kind: 'refused', code: 'upstream_unavailable' }
  }
}

const serveStocks = escrowGet(bnbReadDeps, handleBnbStocks)

/** GET /api/bnb/stocks: the frame's reply, which a browser or shared cache may keep for BNB_STOCKS_FRESH_MS when it is the list. */
export async function bnbStocksGet(request: Request): Promise<Response> {
  const response = await serveStocks(request)
  if (response.status === 200) response.headers.set('cache-control', `public, max-age=${BNB_STOCKS_FRESH_MS / 1000}`)
  return response
}
