import { parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from 'viem'
import { z } from 'zod'
import { BASE_SEQUENCER_UPTIME_FEED, multiplierChanging, SEQUENCER_GRACE_SECONDS } from '@moi/base/price'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import {
  BUY_LIFETIME_SECONDS,
  DROP_BUY_CAP_USD8,
  minStockOutFloor,
  NO_INDEPENDENT_PRICE,
  quoteAgrees,
  secondPriceBasis,
  type SecondPrice,
  type SecondPriceBasis,
  type TradeQuote,
} from '@moi/escrow/serverOk'
import { routeHash } from '@moi/escrow/typedData'
import { SLIPPAGE_PERCENT } from '../buy.ts'
import { CHAIN_ID, USDT } from '../chain.ts'
import { EXPECTED_ROUTER } from '../checks.ts'
import { Web3ApiError, type Web3Api } from '../web3api.ts'
import { checkRoute, MAX_ROUTE_BYTES, type CheckedRoute } from './routeCheck.ts'
import { bStockByToken, BSC_USD_DECIMALS, FEED_CHAIN_ID, priceSourceFor } from './value.ts'

// The BNB purchase quote for a version 3 vault (requirement R3): router call data from Binance's Web3 API that the
// vault runs itself, checked from its own bytes (routeCheck.ts), and priced against Chainlink's feed for the same
// stock on Base, never against Binance (V3-C22, V3-C84). The vault's address is asked for first, because then the
// bytes are what Binance built for the caller that will run them; the bytes name no caller, so the payer's address
// is the fallback only when Binance answers the vault's request with a refusal.

const CHAIN = String(CHAIN_ID)
const USD8 = 100_000_000n
const BPS = 10_000n
const FEED_DECIMALS = 8
const MAX_TOKEN_DECIMALS = 36
const PAY_UNIT = 10n ** BigInt(BSC_USD_DECIMALS)
const BSC_USD = parseAddress(USDT) as Address
// The biggest purchase any ServerOk can allow (a $1,000 drop), so no larger amount is ever quoted.
const MAX_AMOUNT_IN = (DROP_BUY_CAP_USD8 * PAY_UNIT) / USD8

const uint = z.string().regex(/^\d{1,78}$/)
const addressString = z.string().regex(/^0x[0-9a-fA-F]{40}$/)
const label = z.string().max(80)
const tokenMeta = z.object({ tokenContractAddress: addressString })

const routeSchema = z.object({
  quoteId: z.string().regex(/^[A-Za-z0-9]{8,64}$/),
  vendorName: label,
  executionMode: label,
  binanceChainId: label,
  fromTokenAmount: uint,
  toTokenAmount: uint,
  fromToken: tokenMeta,
  toToken: tokenMeta,
})
const quoteSchema = z.array(routeSchema).min(1).max(50)

const swapSchema = z.object({
  executionMode: label,
  // Present and null on an on-chain route; an RFQ route carries the order to sign here.
  rfq: z.unknown().optional(),
  routerResult: z.object({
    binanceChainId: label,
    vendorName: label,
    fromTokenAmount: uint,
    toTokenAmount: uint,
    fromToken: tokenMeta,
    toToken: tokenMeta,
  }),
  tx: z
    .object({
      from: addressString,
      to: addressString,
      data: z
        .string()
        .max(2 + 2 * MAX_ROUTE_BYTES)
        .regex(/^0x(?:[0-9a-fA-F]{2})+$/),
      value: label,
      minReceiveAmount: uint,
    })
    .nullable(),
})

const feedAbi = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function decimals() view returns (uint8)',
])
const multiplierAbi = parseAbi([
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
  'function decimals() view returns (uint8)',
])

export type VaultBuyRequest = Readonly<{ token: unknown; amountIn: bigint; payer: unknown; vault: unknown }>

export type RouteQuoteDeps = Readonly<{
  /** Binance's signed Web3 API client. */
  api: Web3Api
  /** A BNB Chain node: the latest block and the bStock's own multiplier. */
  client: PublicClient
  /** A Base mainnet node: the Chainlink feed, the sequencer feed and the Base token's multiplier. */
  feedClient: PublicClient
}>

/** What Binance said when it refused a request: its HTTP status, its code and its message, scrubbed of credentials. */
export type ApiAnswer = Readonly<{ httpStatus: number; code: string | null; message: string | null }>

export type FeedReading = Readonly<{
  feed: Address
  answer: bigint
  updatedAt: bigint
  baseToken: Address
  baseMultiplier: bigint
  bnbMultiplier: bigint
  baseBlock: Readonly<{ number: bigint; timestamp: bigint }>
}>

export type PriceBasis = Readonly<{
  /** Binance's quote, as the ServerOk check takes it. */
  quote: TradeQuote
  /** Chainlink's price for one whole bStock, both tokens' multipliers applied, as the ServerOk check takes it. */
  secondPrice: Extract<SecondPrice, { kind: 'price' }>
  /** Binance's price for one whole bStock in dollars with 8 decimals, rounded down, for the log. */
  binanceUsd8PerToken: bigint
  /** How far Binance's quote sits from the second price, in basis points of what is paid, rounded up. */
  gapBps: bigint
  basis: SecondPriceBasis
  reading: FeedReading
}>

export type VaultBuyQuote = Readonly<{
  token: Address
  amountIn: bigint
  vault: Address
  payer: Address
  /** Whose address Binance built the bytes for. */
  builtFor: 'vault' | 'payer'
  /** Binance's answer to the vault's address, when it refused it. */
  vaultRefusal: ApiAnswer | null
  block: Readonly<{ number: bigint; timestamp: bigint }>
  /** The latest a ServerOk taken at this block can run (block time plus BUY_LIFETIME_SECONDS); the route outlives it. */
  serverOkDeadline: bigint
  routerCallData: Hex
  routeHash: Hex
  route: CheckedRoute
  /** The stock the route is quoted to deliver, raw units: the bytes and Binance's answer agree on it. */
  stockOut: bigint
  /** 99 percent of stockOut, rounded up: minStockOutFloor, the loosest minimum the ServerOk check accepts. */
  minStockOut: bigint
  /** The route's own last second. */
  routeDeadline: bigint
  priceBasis: PriceBasis
}>

export type VaultBuyRefusal =
  | 'bad_request'
  | 'bad_token'
  | 'no_independent_price'
  | 'bad_amount'
  | 'bad_payer'
  | 'unknown_vault'
  | 'wrong_chain'
  | 'chain_unavailable'
  | 'upstream_unavailable'
  | 'rfq_route'
  | 'quote_refused'
  | 'route_refused'
  | 'second_price_unavailable'
  | 'second_price_stale'
  | 'price_off'

/**
 * A refusal. `detail` is Moi's own word for the cause (a routeCheck reason, a field name); `vaultRefusal` is
 * Binance's own answer and is for the server log and the operator only, never for a reply to a browser.
 */
export type VaultBuyResult =
  | Readonly<{ kind: 'quoted'; quote: VaultBuyQuote }>
  | Readonly<{ kind: 'refused'; code: VaultBuyRefusal; detail: string | null; vaultRefusal: ApiAnswer | null }>

class Refused extends Error {
  readonly code: VaultBuyRefusal
  readonly detail: string | null
  constructor(code: VaultBuyRefusal, detail: string | null = null) {
    super(code)
    this.code = code
    this.detail = detail
  }
}

const same = (a: unknown, b: unknown): boolean => {
  const left = parseAddress(a)
  return left !== null && left === parseAddress(b)
}

function answerOf(error: Web3ApiError): ApiAnswer {
  return Object.freeze({ httpStatus: error.httpStatus, code: error.code, message: error.upstreamMsg })
}

// A status from 200 to 499 is Binance answering the request it was given, so it may be answering the address. A
// timeout, a network error or a 5xx says nothing about the address, and asking again for another wallet would
// only hide the outage.
const refusedTheRequest = (error: unknown): error is Web3ApiError =>
  error instanceof Web3ApiError && error.httpStatus >= 200 && error.httpStatus < 500

type BuiltSwap = Readonly<{ data: Hex; minReceive: bigint; quotedOut: bigint }>

async function askBinance(api: Web3Api, stock: Address, amountIn: bigint, wallet: Address): Promise<BuiltSwap> {
  const amount = amountIn.toString()
  const params = { binanceChainId: CHAIN, amount, fromTokenAddress: BSC_USD, toTokenAddress: stock, userWalletAddress: wallet }
  const routes = quoteSchema.safeParse(await api.get('/api/v1/dex/aggregator/quote', params))
  if (!routes.success) throw new Refused('quote_refused', 'quote_shape')
  const best = routes.data[0]
  if (best === undefined) throw new Refused('quote_refused', 'quote_shape')
  if (best.executionMode === 'RFQ') throw new Refused('rfq_route', 'quote')
  if (best.executionMode !== 'SWAP') throw new Refused('quote_refused', 'quote_mode')
  if (best.binanceChainId !== CHAIN || best.fromTokenAmount !== amount) throw new Refused('quote_refused', 'quote_terms')
  if (!same(best.fromToken.tokenContractAddress, BSC_USD) || !same(best.toToken.tokenContractAddress, stock)) throw new Refused('quote_refused', 'quote_tokens')

  const swap = swapSchema.safeParse(
    await api.get('/api/v1/dex/aggregator/swap', { ...params, quoteId: best.quoteId, slippagePercent: SLIPPAGE_PERCENT }),
  )
  if (!swap.success) throw new Refused('quote_refused', 'swap_shape')
  const { executionMode, rfq, routerResult: result, tx } = swap.data
  if (executionMode === 'RFQ' || (rfq !== undefined && rfq !== null)) throw new Refused('rfq_route', 'swap')
  if (executionMode !== 'SWAP' || tx === null) throw new Refused('quote_refused', 'swap_mode')
  if (result.binanceChainId !== CHAIN || result.fromTokenAmount !== amount) throw new Refused('quote_refused', 'swap_terms')
  if (!same(result.fromToken.tokenContractAddress, BSC_USD) || !same(result.toToken.tokenContractAddress, stock)) throw new Refused('quote_refused', 'swap_tokens')
  if (!same(tx.from, wallet)) throw new Refused('quote_refused', 'swap_wallet')
  if (!same(tx.to, EXPECTED_ROUTER)) throw new Refused('quote_refused', 'not_trading_contract')
  if (tx.value !== '0') throw new Refused('quote_refused', 'swap_value')
  return { data: tx.data.toLowerCase() as Hex, minReceive: BigInt(tx.minReceiveAmount), quotedOut: BigInt(result.toTokenAmount) }
}

type Reading = Readonly<{ price: SecondPrice; reading: FeedReading | null }>

const none = (detail: string): Reading => ({ price: { kind: 'none', detail }, reading: null })

async function readPrice(deps: Pick<RouteQuoteDeps, 'client' | 'feedClient'>, token: Address, bnbBlock: Readonly<{ number: bigint; timestamp: bigint }>): Promise<Reading> {
  const source = priceSourceFor(token)
  if (source === null || source.chainId !== FEED_CHAIN_ID) return none('no_source')
  const baseStock = LAUNCH_STOCKS.find((stock) => stock.ticker === source.ticker)
  if (baseStock === undefined || !same(baseStock.feed, source.feed)) return none('no_source')
  const { client, feedClient } = deps
  if ((await feedClient.getChainId()) !== FEED_CHAIN_ID) throw new Error('The feed node is not on Base mainnet.')
  const baseBlock = await feedClient.getBlock({ blockTag: 'latest' })
  if (typeof baseBlock.number !== 'bigint') throw new Error('The feed node returned a block without a number.')
  const atBase = { blockNumber: baseBlock.number }
  const atBnb = { blockNumber: bnbBlock.number }
  const [round, feedDecimals, sequencer, baseUi, baseNext, baseAt, bnbUi, bnbNext, bnbAt, decimals] = await Promise.all([
    feedClient.readContract({ address: source.feed, abi: feedAbi, functionName: 'latestRoundData', ...atBase }),
    feedClient.readContract({ address: source.feed, abi: feedAbi, functionName: 'decimals', ...atBase }),
    feedClient.readContract({ address: BASE_SEQUENCER_UPTIME_FEED, abi: feedAbi, functionName: 'latestRoundData', ...atBase }),
    feedClient.readContract({ address: baseStock.token, abi: multiplierAbi, functionName: 'uiMultiplier', ...atBase }),
    feedClient.readContract({ address: baseStock.token, abi: multiplierAbi, functionName: 'newUIMultiplier', ...atBase }),
    feedClient.readContract({ address: baseStock.token, abi: multiplierAbi, functionName: 'effectiveAt', ...atBase }),
    client.readContract({ address: token, abi: multiplierAbi, functionName: 'uiMultiplier', ...atBnb }),
    client.readContract({ address: token, abi: multiplierAbi, functionName: 'newUIMultiplier', ...atBnb }),
    client.readContract({ address: token, abi: multiplierAbi, functionName: 'effectiveAt', ...atBnb }),
    client.readContract({ address: token, abi: multiplierAbi, functionName: 'decimals', ...atBnb }),
  ])
  const [, answer, , updatedAt] = round
  const [, sequencerAnswer, sequencerStartedAt] = sequencer
  if (answer <= 0n) return none('nonpositive')
  if (feedDecimals !== FEED_DECIMALS) return none('feed_decimals')
  if (updatedAt > baseBlock.timestamp) return none('future')
  if (sequencerAnswer !== 0n) return none('sequencer_down')
  if (baseBlock.timestamp - sequencerStartedAt <= SEQUENCER_GRACE_SECONDS) return none('sequencer_grace')
  // The feed answers for one Base token, which carries its own share multiplier; a change in flight on either token
  // would make the conversion below wrong for this purchase, so either one stops it (as a change on Base stops a
  // Base gift's value).
  if (multiplierChanging({ blockTimestamp: baseBlock.timestamp, updatedAt, uiMultiplier: baseUi, newUIMultiplier: baseNext, effectiveAt: baseAt })) {
    return none('base_multiplier_change')
  }
  if (bnbAt > bnbBlock.timestamp || bnbNext !== bnbUi) return none('bnb_multiplier_change')
  if (baseUi <= 0n || bnbUi <= 0n) return none('multiplier_zero')
  if (decimals > MAX_TOKEN_DECIMALS) return none('token_decimals')
  // Chainlink's answer is the total-return price of one Base token, so the price of one share is answer / baseUi
  // and one bStock, which is bnbUi shares, is worth answer * bnbUi / baseUi.
  const usd8PerToken = (answer * bnbUi) / baseUi
  if (usd8PerToken <= 0n) return none('nonpositive')
  return {
    price: { kind: 'price', provider: 'chainlink', token, usd8PerToken, tokenDecimals: decimals, updatedAt },
    reading: Object.freeze({
      feed: source.feed,
      answer,
      updatedAt,
      baseToken: baseStock.token,
      baseMultiplier: baseUi,
      bnbMultiplier: bnbUi,
      baseBlock: Object.freeze({ number: baseBlock.number, timestamp: baseBlock.timestamp }),
    }),
  }
}

/**
 * The second price for a purchase in bStock `token` at BNB Chain block `bnbBlock`, as the ServerOk check takes it
 * (V3-C22, V3-C84): Chainlink's feed for the same stock on Base mainnet, read at Base's latest block, converted to
 * one whole bStock with both tokens' share multipliers. Answers 'none' for a token with no pinned feed (SPYB, QQQB,
 * anything else), a feed answer that is not positive or is dated after Base's block, a feed not quoting 8 decimals,
 * a Base sequencer that is down or inside its grace hour, or a multiplier change in flight on either token. Throws
 * on a failed read or a feed node that is not Base mainnet. Freshness is not judged here: secondPriceBasis judges it
 * against the purchase deadline.
 */
export async function readBnbSecondPrice(
  deps: Pick<RouteQuoteDeps, 'client' | 'feedClient'>,
  token: Address,
  bnbBlock: Readonly<{ number: bigint; timestamp: bigint }>,
): Promise<SecondPrice> {
  return (await readPrice(deps, token, bnbBlock)).price
}

function checkedRequest(request: VaultBuyRequest): Readonly<{ token: Address; amountIn: bigint; payer: Address; vault: Address }> {
  if (typeof request !== 'object' || request === null) throw new Refused('bad_request')
  const vaultRecord = vaultByAddress(CHAIN_ID, request.vault)
  if (vaultRecord === null || vaultRecord.generation !== 'v3') throw new Refused('unknown_vault')
  const stock = bStockByToken(request.token)
  if (stock === undefined) throw new Refused('bad_token')
  if (NO_INDEPENDENT_PRICE.get(CHAIN_ID)?.has(stock.token) === true || priceSourceFor(stock.token) === null) throw new Refused('no_independent_price')
  const { amountIn } = request
  if (typeof amountIn !== 'bigint' || amountIn <= 0n || amountIn > MAX_AMOUNT_IN) throw new Refused('bad_amount')
  const payer = parseAddress(request.payer)
  if (payer === null || payer === zeroAddress || payer === vaultRecord.address) throw new Refused('bad_payer')
  return { token: stock.token, amountIn, payer, vault: vaultRecord.address }
}

/**
 * Router call data for one purchase of `token` with exactly `amountIn` BSC-USD, which the version 3 BNB vault at
 * `vault` can run itself, with everything the ServerOk check needs. In order:
 * 1. the request: `vault` is a version 3 vault on BNB Chain ('unknown_vault'); `token` is one of its nine bStocks
 *    ('bad_token') with an independent price ('no_independent_price' for SPYB and QQQB); `amountIn` is positive
 *    and no more than the largest purchase a ServerOk allows ('bad_amount'); `payer` is an address other than zero
 *    and the vault ('bad_payer');
 * 2. the node is BNB Chain ('wrong_chain') and its latest block reads; the ServerOk deadline is that block's time
 *    plus BUY_LIFETIME_SECONDS;
 * 3. Binance's /quote and /swap for the vault's address; when Binance answers that request with a refusal, the same
 *    for the payer's address, with the vault's refusal kept in `vaultRefusal`. The best route must be an on-chain
 *    SWAP ('rfq_route' for an RFQ order or an RFQ field on the swap), for exactly this chain, amount and pair, built
 *    for the address asked, sent to the pinned trading contract with no value ('quote_refused');
 * 4. checkRoute on the bytes, against the ServerOk deadline ('route_refused', the reason in `detail`), and the bytes
 *    agree with Binance's answer on the quote and the minimum ('quote_refused');
 * 5. the second price (readBnbSecondPrice, read while Binance answers): available ('second_price_unavailable'),
 *    fresh by secondPriceBasis at the ServerOk deadline ('second_price_stale'), and within the ServerOk check's own
 *    quoteAgrees bound of Binance's quote ('price_off').
 * Then the quote: the bytes and their routeHash, the stock quoted, minStockOut = minStockOutFloor of it (99 percent,
 * rounded up), the route's deadline, and the price basis. Never throws. A failed API call is 'upstream_unavailable',
 * a failed chain read 'chain_unavailable' or 'second_price_unavailable'. Sends nothing.
 * Not covered: the ServerOk is signed later at a later block, so its own deadline can be a few seconds past the one
 * here, and its signer must hold the route to that one (checkRoute again); whether the route still trades, which a
 * simulation of the whole buyAndGift proves.
 */
export async function quoteVaultBuy(request: VaultBuyRequest, deps: RouteQuoteDeps): Promise<VaultBuyResult> {
  let vaultRefusal: ApiAnswer | null = null
  try {
    const { token, amountIn, payer, vault } = checkedRequest(request)
    let chainId: number
    try {
      chainId = await deps.client.getChainId()
    } catch {
      throw new Refused('chain_unavailable', 'chain_id')
    }
    if (chainId !== CHAIN_ID) throw new Refused('wrong_chain')
    const latest = await deps.client.getBlock({ blockTag: 'latest' })
    if (typeof latest.number !== 'bigint') throw new Refused('chain_unavailable', 'latest_block')
    const block = Object.freeze({ number: latest.number, timestamp: latest.timestamp })
    const serverOkDeadline = block.timestamp + BUY_LIFETIME_SECONDS

    const binance = (async () => {
      try {
        return { swap: await askBinance(deps.api, token, amountIn, vault), builtFor: 'vault' as const }
      } catch (error) {
        if (!refusedTheRequest(error)) throw error
        vaultRefusal = answerOf(error)
        return { swap: await askBinance(deps.api, token, amountIn, payer), builtFor: 'payer' as const }
      }
    })()
    const [built, priced] = await Promise.allSettled([binance, readPrice(deps, token, block)])
    if (built.status === 'rejected') throw built.reason
    const { swap, builtFor } = built.value

    const checked = checkRoute(swap.data, { stock: token, amountIn, serverOkDeadline })
    if (!checked.ok) throw new Refused('route_refused', checked.reason)
    const route = checked.route
    if (route.quotedOut !== swap.quotedOut || route.minReturn !== swap.minReceive) throw new Refused('quote_refused', 'bytes_disagree')
    const stockOut = route.quotedOut
    const hash = routeHash(swap.data)

    if (priced.status === 'rejected') throw new Refused('second_price_unavailable', 'read_failed')
    const { price, reading } = priced.value
    if (price.kind !== 'price' || reading === null) throw new Refused('second_price_unavailable', price.kind === 'none' ? price.detail : 'malformed')
    const basis = secondPriceBasis(price.updatedAt, block.timestamp, serverOkDeadline)
    if (basis === 'future') throw new Refused('second_price_unavailable', 'future')
    if (basis === 'stale') throw new Refused('second_price_stale')
    const agreement = { amountIn, payDecimals: BSC_USD_DECIMALS, stockOut, usd8PerToken: price.usd8PerToken, tokenDecimals: price.tokenDecimals }
    if (!quoteAgrees(agreement)) throw new Refused('price_off')

    const paid = amountIn * USD8 * 10n ** BigInt(price.tokenDecimals)
    const bought = stockOut * price.usd8PerToken * PAY_UNIT
    const gap = bought > paid ? bought - paid : paid - bought
    const priceBasis: PriceBasis = Object.freeze({
      quote: Object.freeze({ provider: 'binance', token, amountIn, route: hash, stockOut }),
      secondPrice: price,
      binanceUsd8PerToken: (amountIn * USD8 * 10n ** BigInt(price.tokenDecimals)) / (stockOut * PAY_UNIT),
      gapBps: (gap * BPS + paid - 1n) / paid,
      basis,
      reading,
    })
    return {
      kind: 'quoted',
      quote: Object.freeze({
        token,
        amountIn,
        vault,
        payer,
        builtFor,
        vaultRefusal,
        block,
        serverOkDeadline,
        routerCallData: swap.data,
        routeHash: hash,
        route,
        stockOut,
        minStockOut: minStockOutFloor(stockOut),
        routeDeadline: route.deadline,
        priceBasis,
      }),
    }
  } catch (error) {
    if (error instanceof Refused) return { kind: 'refused', code: error.code, detail: error.detail, vaultRefusal }
    if (error instanceof Web3ApiError) return { kind: 'refused', code: 'upstream_unavailable', detail: error.path, vaultRefusal }
    return { kind: 'refused', code: 'chain_unavailable', detail: null, vaultRefusal }
  }
}
