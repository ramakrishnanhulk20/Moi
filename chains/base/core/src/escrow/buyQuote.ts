import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, type Address, type Hex } from 'viem'
import { vaultByAddress } from '@moi/escrow/registry'
import { buyBoundsDecision, minStockOutFloor, type TradeQuote } from '@moi/escrow/serverOk'
import { poolRoute } from '@moi/escrow/typedData'
import { clPoolAbi, metaquoterAbi } from '../abi/aero.ts'
import { AERO_METAQUOTER, BASE_MAINNET_CHAIN_ID, BASE_USDC, failedPoolChecks, type MainnetReader } from '../aero.ts'
import type { ChainReader } from '../chain.ts'
import { MAX_PRICE_IMPACT_BPS, priceImpactBps, USDC_IN_PRICE_FLOOR } from '../quote.ts'
import { stockByToken } from '../stocks.ts'
import { b20GiftVaultAbi } from './abi.ts'
import { escrowVault } from './vault.ts'

// The price of one purchase on Base's version 3 vault. The vault swaps the payer's USDC on Aero itself, in the pool
// its owner listed for the token, so the quote has to be for that pool and the route has to be the one the vault
// will check: both are read from the vault at the quote block, and both must match the pool Moi pinned for the
// stock, or there is no quote. Nothing here signs or sends anything.

const MAX_SLOTS = 500

/** The reads quoteBuy makes. Narrow so a test can stand in a client over a fake transport. */
export type BuyQuoteReader = Pick<MainnetReader, 'getChainId' | 'getBlockNumber' | 'readContract' | 'multicall' | 'simulateContract'> &
  Readonly<{ chain?: Readonly<{ id: number }> | undefined }>

export type BuyQuoteLogLine = Readonly<{ event: 'buy_quote_refused'; code: BuyQuoteRefusal; detail: string }>

export type BuyQuoteRequest = Readonly<{
  client: BuyQuoteReader
  vault: Address
  token: Address
  slots: number
  /** USDC to spend, in its 6-decimal units. */
  amountIn: bigint
  /** The block every read is pinned to. The latest block when omitted; decideServerOk's quoteTrade passes its own. */
  blockNumber?: bigint
  /** Where the upstream words behind a refusal go. They never ride in the refusal itself. */
  log?: (line: BuyQuoteLogLine) => void
}>

export type BuyQuoteRefusal =
  | 'unknown_vault'
  | 'wrong_chain'
  | 'unlisted_token'
  | 'bad_slots'
  | 'bad_amount'
  | 'over_cap'
  | 'too_little_each'
  | 'route_mismatch'
  | 'pool_changed'
  | 'vault_paused'
  | 'quote_failed'
  | 'impact_too_high'
  | 'upstream_error'

export type BuyQuote = Readonly<{
  kind: 'quote'
  chainId: number
  vault: Address
  token: Address
  slots: number
  amountIn: bigint
  blockNumber: bigint
  /** Aero's MetaQuoter answer for amountIn through the listed pool at blockNumber, pool fee included. */
  stockOut: bigint
  /** How much worse than the pool's mid price before the trade the payer pays, fee included, rounded up (quote.ts). */
  priceImpactBps: bigint
  /** The least stock the purchase accepts: 99 percent of stockOut, rounded up, by the rule decideServerOk holds it to. */
  minStockOut: bigint
  /** poolRoute(token) as the vault answered it at blockNumber, lowercased. */
  route: Hex
  /** The quote in the shape decideServerOk's quoteTrade answers with (V3-C22). */
  basis: TradeQuote
}>

export type BuyQuoteResult = BuyQuote | Readonly<{ kind: 'refused'; code: BuyQuoteRefusal }>

function pinnedReader(client: BuyQuoteReader, blockNumber: bigint): ChainReader {
  const readContract = ((parameters: Parameters<BuyQuoteReader['readContract']>[0]) =>
    client.readContract({ ...parameters, blockNumber } as typeof parameters)) as ChainReader['readContract']
  return { chain: client.chain, getChainId: () => client.getChainId(), readContract }
}

function reasonOf(error: unknown): string {
  if (error instanceof BaseError) return error.shortMessage
  return error instanceof Error ? error.message : String(error)
}

// A revert from the quoter is the pool's answer; anything else (a timeout, a rate limit) is the network's.
function isRevert(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    error.walk((cause) => cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError) !== null
  )
}

/**
 * Prices buying `token` with exactly `amountIn` USDC through Moi's version 3 vault on Base, for a gift of `slots`
 * slots. Every chain read is pinned to one block: `blockNumber`, or the latest. Refuses, before any request: a vault
 * the registry does not list as Base's version 3 vault ('unknown_vault'), a token that is not one of Moi's launch
 * stocks ('unlisted_token'), slots that are not a whole number from 1 to 500 ('bad_slots'), and an amount outside
 * the send bounds decideServerOk holds a purchase to: not a positive integer ('bad_amount'), over $100 for a
 * personal gift or $1,000 for a drop ('over_cap'), under $1 a slot in a drop ('too_little_each'). Then at the block
 * it refuses a client or RPC that is not Base mainnet ('wrong_chain'); a token the vault does not list
 * ('unlisted_token'); a vault whose tick spacing or poolRoute for the token differs from the pool Moi pinned
 * ('route_mismatch', the owner re-listed it elsewhere); a pool that fails aero.ts's pool checks ('pool_changed');
 * a paused vault ('vault_paused'); a quote that reverts, delivers nothing, ran the pool dry, meets a pool with no
 * price before the trade, or buys less than one raw unit a slot ('quote_failed'); a purchase priced more than
 * MAX_PRICE_IMPACT_BPS (200) worse than the pool's mid price before the trade, read from slot0 at the same block, the
 * shipped send path's own rule ('impact_too_high'); and any failed read, slot0 included ('upstream_error'). The
 * refusal is a fixed code; the reason
 * goes to `log`. On success minStockOut is minStockOutFloor of the quote, the very rule decideServerOk applies, so
 * the floor handed to the payer can never be one the approver refuses as too loose at the same quote.
 */
export async function quoteBuy(request: BuyQuoteRequest): Promise<BuyQuoteResult> {
  const log = request.log ?? (() => undefined)
  const refuse = (code: BuyQuoteRefusal, detail?: string): BuyQuoteResult => {
    if (detail !== undefined) log({ event: 'buy_quote_refused', code, detail })
    return Object.freeze({ kind: 'refused', code })
  }

  const record = vaultByAddress(BASE_MAINNET_CHAIN_ID, request.vault)
  if (record === null || record.generation !== 'v3') return refuse('unknown_vault')
  const vault = record.address
  const stock = typeof request.token === 'string' ? stockByToken(request.token) : undefined
  if (stock === undefined) return refuse('unlisted_token')
  const { slots, amountIn } = request
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS) return refuse('bad_slots')
  const bounds = buyBoundsDecision(BASE_MAINNET_CHAIN_ID, slots, amountIn)
  if (!bounds.allowed) {
    if (bounds.reason === 'over_personal_cap' || bounds.reason === 'over_drop_cap') return refuse('over_cap')
    if (bounds.reason === 'too_little_each') return refuse('too_little_each')
    return refuse('bad_amount')
  }
  if (request.blockNumber !== undefined && (typeof request.blockNumber !== 'bigint' || request.blockNumber <= 0n)) {
    throw new RangeError('The block number must be a positive bigint.')
  }

  const { client } = request
  if (client?.chain?.id !== BASE_MAINNET_CHAIN_ID) return refuse('wrong_chain', 'the client names another chain')
  let blockNumber: bigint
  try {
    if ((await client.getChainId()) !== BASE_MAINNET_CHAIN_ID) return refuse('wrong_chain', 'the RPC is not Base mainnet')
    blockNumber = request.blockNumber ?? (await client.getBlockNumber({ cacheTime: 0 }))
  } catch (error) {
    return refuse('upstream_error', reasonOf(error))
  }

  const at = escrowVault(pinnedReader(client, blockNumber), vault)
  const [listed, spacing, route, paused, poolFailures, slot0, quoted] = await Promise.allSettled([
    client.readContract({ address: vault, abi: b20GiftVaultAbi, functionName: 'isListed', args: [stock.token], blockNumber }),
    at.tickSpacingOf(stock.token),
    at.poolRoute(stock.token),
    at.paused(),
    failedPoolChecks(client, stock, blockNumber),
    // The pool's price before the trade, read as quote.ts reads it, at the same block as the quote it is held against.
    client.readContract({ address: stock.pool, abi: clPoolAbi, functionName: 'slot0', blockNumber }),
    // The quoter runs the pool's own swap math with the fee hook in place, so the fee is the one at this block.
    client.simulateContract({
      address: AERO_METAQUOTER,
      abi: metaquoterAbi,
      functionName: 'quoteExactInputSingleV3',
      args: [stock.pool, BASE_USDC, amountIn, 0n],
      blockNumber,
    }),
  ])
  for (const read of [listed, spacing, route, paused, poolFailures, slot0]) {
    if (read.status === 'rejected') return refuse('upstream_error', reasonOf(read.reason))
  }
  const value = <T>(read: PromiseSettledResult<T>) => (read as PromiseFulfilledResult<T>).value

  if (value(listed) !== true) return refuse('unlisted_token', 'the vault does not list the token')
  const vaultRoute = value(route).toLowerCase() as Hex
  if (value(spacing) !== stock.tickSpacing || vaultRoute !== poolRoute(stock.tickSpacing)) {
    return refuse('route_mismatch', `the vault trades at tick spacing ${value(spacing)}, route ${vaultRoute}`)
  }
  const failed = value(poolFailures)
  if (failed.length > 0) return refuse('pool_changed', failed.join(', '))
  if (value(paused) !== false) return refuse('vault_paused', 'new gifts are paused')

  if (quoted.status === 'rejected') {
    return refuse(isRevert(quoted.reason) ? 'quote_failed' : 'upstream_error', reasonOf(quoted.reason))
  }
  const [stockOut, sqrtPriceX96After] = quoted.value.result
  if (stockOut <= 0n) return refuse('quote_failed', 'the quote delivers nothing')
  if (sqrtPriceX96After <= USDC_IN_PRICE_FLOOR) return refuse('quote_failed', 'the quote ran the pool dry and priced only part of the input')
  const [sqrtPriceX96Before] = value(slot0)
  // priceImpactBps throws on a zero price, which no live pool has; a pool reporting one has no price to hold against.
  if (sqrtPriceX96Before <= 0n) return refuse('quote_failed', 'the pool reports no price before the trade')
  const impact = priceImpactBps(amountIn, stockOut, sqrtPriceX96Before)
  if (impact > MAX_PRICE_IMPACT_BPS) return refuse('impact_too_high', `the purchase pays ${impact} bps over the pool's price before it`)
  const minStockOut = minStockOutFloor(stockOut)
  // The vault splits what arrives into equal slots and refuses a slot of zero (ZeroAmount).
  if (minStockOut < BigInt(slots)) return refuse('quote_failed', `the floor ${minStockOut} is under one raw unit a slot`)

  return Object.freeze({
    kind: 'quote',
    chainId: BASE_MAINNET_CHAIN_ID,
    vault,
    token: stock.token,
    slots,
    amountIn,
    blockNumber,
    stockOut,
    priceImpactBps: impact,
    minStockOut,
    route: vaultRoute,
    basis: Object.freeze({ provider: 'aero', token: stock.token, amountIn, route: vaultRoute, stockOut }),
  })
}
