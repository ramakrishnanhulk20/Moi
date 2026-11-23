import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isAddress,
  isAddressEqual,
  keccak256,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { clPoolAbi, metaquoterAbi, swapRouterAbi } from './abi/aero.ts'
import { erc20Abi } from './abi/erc20.ts'
import {
  AERO_METAQUOTER,
  AERO_SWAP_ROUTER,
  BASE_USDC,
  failedPoolChecks,
  isBaseMainnet,
  type MainnetReader,
} from './aero.ts'
import { tokenAllows, type TokenRefusal } from './b20.ts'
import { withBuilderCode, withoutBuilderCode } from './builderCode.ts'
import type { ChainReader } from './chain.ts'
import { multiplierChanging, readPriceInputs } from './price.ts'
import { isLaunchStock, stockByToken, type Stock } from './stocks.ts'

/** The largest gift C24 allows is a $1,000 drop, so no purchase needs more USDC than this (6 decimals). */
export const MAX_USDC_IN = 1_000_000_000n
/** Ruling C3: the minimum out is the quote less 1 percent, and the deadline is 5 minutes after the block. */
export const MIN_OUT_PERCENT = 99n
export const QUOTE_DEADLINE_SECONDS = 300n
/** Ruling C3: a purchase priced more than 2 percent worse than the pool before the trade is refused. */
export const MAX_PRICE_IMPACT_BPS = 200n
/**
 * TickMath.MIN_SQRT_RATIO + 1. Given no price limit, the Metaquoter lets a USDC-in swap run down to this
 * price, and a quote that ends here ran the pool dry and priced only part of the input (IMetaquoter.sol).
 */
export const USDC_IN_PRICE_FLOOR = 4_295_128_740n
/** C31: the approval's gas limit, and any limit the swap search finds, is 1.2 times the measured figure. */
export const GAS_MARGIN_PERCENT = 120n
/** The swap's first limit is 1.5 times the node's estimate (see the comment in fitPurchaseGas). */
export const SWAP_FIRST_MARGIN_PERCENT = 150n
/** The swap gas search never goes above this limit, and takes at most this many simulations. */
export const SWAP_GAS_CAP = 2_000_000n
export const SWAP_GAS_SEARCH_STEPS = 8
// USDC on Base keeps balances in mapping slot 9 and allowances in slot 10 (checked
// by reading back).
const USDC_BALANCE_SLOT = 9n
const USDC_ALLOWANCE_SLOT = 10n
const Q192 = 1n << 192n

export type QuoteRequest = Readonly<{ stock: Stock; usdcIn: bigint; buyer: Address; recipient: Address }>

/** One call the sender signs, with our own gas limit (C31). */
export type QuoteCall = Readonly<{ to: Address; data: Hex; gas: bigint }>

/** A call as simulateBuy runs it. A call without gas runs with the node's default limit. */
export type PurchaseCall = Readonly<{ to: Address; data: Hex; gas?: bigint }>

/** What simulateBuy reads from a quote. */
export type PurchaseToSimulate = Readonly<{
  kind: 'quote'
  minOut: bigint
  deadline: bigint
  calls: readonly [PurchaseCall, PurchaseCall]
}>

export type QuoteRefusal =
  | 'stock_unverified'
  | 'bad_amount'
  | 'impact_too_high'
  | 'partial_fill'
  | 'zero_recipient'
  | 'recipient_not_buyer'
  | 'token_refuses'
  | 'multiplier_change'
  | 'simulation_failed'
  | 'upstream_error'

/** How the swap's gas limit was set: from the estimate, or by the search after the first limit fell short. */
export type GasPath = 'estimate' | 'searched'

export type BuyQuote = Readonly<{
  kind: 'quote'
  blockNumber: bigint
  amountOut: bigint
  minOut: bigint
  deadline: bigint
  priceImpactBps: bigint
  calls: readonly [QuoteCall, QuoteCall]
  /** The node's estimate for each call at the quote block, before any margin. */
  gasEstimate: Readonly<{ approve: bigint; swap: bigint }>
  /** 'searched' means the hook needed more than 1.5 times the estimate; logged so a hook change is visible. */
  gasPath: GasPath
  /** The final simulation, run with exactly the gas limits in `calls`. A quote exists only when it was ok. */
  simulated: Readonly<{ usdcSpent: bigint; stockReceived: bigint; gasUsed: Readonly<{ approve: bigint; swap: bigint }> }>
}>

/**
 * A refusal, in fixed codes only: 'token_refuses' names the token checks that failed, among sender, executor,
 * receiver and paused. RPC and router text never rides in a refusal (standard 3); it goes to the caller's log.
 */
export type QuoteRefused =
  | Readonly<{ kind: 'refuse'; reason: Exclude<QuoteRefusal, 'token_refuses'> }>
  | Readonly<{ kind: 'refuse'; reason: 'token_refuses'; failed: readonly TokenRefusal[] }>

export type QuoteResult = BuyQuote | QuoteRefused

/** Why a quote was refused, in upstream words, for the server's own log only. Never returned to a caller. */
export type QuoteLogLine = Readonly<{ event: 'quote_refused'; reason: 'simulation_failed' | 'upstream_error'; detail: string }>

/** Where simulateBuy stopped, as a fixed code. The revert or RPC text goes to its `log` option. */
export type BuyFailure =
  | 'not_a_purchase'
  | 'pays_someone_else'
  | 'wrong_chain'
  | 'balance_read_reverted'
  | 'approve_reverted'
  | 'swap_reverted'
  | 'upstream_error'

export type BuySimulation =
  | Readonly<{
      ok: boolean
      usdcSpent: bigint
      stockReceived: bigint
      gasUsed: Readonly<{ approve: bigint; swap: bigint }>
    }>
  | Readonly<{ ok: false; failure: BuyFailure; swapGasTooLow?: true }>

/** The quote's minimum out: 99 percent of the quoted amount, rounded down. */
export function minimumOut(amountOut: bigint): bigint {
  return (amountOut * MIN_OUT_PERCENT) / 100n
}

/** A gas limit from a measured figure: `percent` percent of it, 120 unless given, rounded up. */
export function gasWithMargin(gas: bigint, percent: bigint = GAS_MARGIN_PERCENT): bigint {
  if (gas <= 0n) throw new RangeError('The gas figure must be positive.')
  return (gas * percent + 99n) / 100n
}

/** The quote's deadline in block seconds: the quote block's own timestamp plus 300. */
export function quoteDeadline(blockTimestamp: bigint): bigint {
  return blockTimestamp + QUOTE_DEADLINE_SECONDS
}

/**
 * How much worse than the pool's mid price before the trade the buyer pays, in basis points, fee included.
 * The buyer pays usdcIn / amountOut USDC units per stock unit; the mid price is 2^192 / sqrtPriceX96^2 of
 * the same units. The impact is paid / mid - 1, rounded up so a trade on the 200 bps line cannot slip
 * through on rounding. Negative means better than mid.
 */
export function priceImpactBps(usdcIn: bigint, amountOut: bigint, sqrtPriceX96Before: bigint): bigint {
  if (usdcIn <= 0n || amountOut <= 0n || sqrtPriceX96Before <= 0n) {
    throw new RangeError('The amounts and the pool price must be positive.')
  }
  const numerator = (usdcIn * sqrtPriceX96Before * sqrtPriceX96Before - amountOut * Q192) * 10_000n
  const denominator = amountOut * Q192
  // bigint division truncates toward zero, which already rounds a negative result up.
  return numerator > 0n ? (numerator + denominator - 1n) / denominator : numerator / denominator
}

/**
 * Prices buying `stock` with exactly `usdcIn` USDC on Aero and returns the two calls the sender signs: an
 * approval of exactly `usdcIn` to the pinned SwapRouter, then exactInputSingle through the pinned pool to
 * `recipient`, who must be `buyer`, with our own minimum out, deadline and gas and no ETH value (C31), each
 * call's data ending with Moi's Builder Code (C43), which every estimate and simulation here includes. Every
 * read is at one block: the pool checks of verifyStock, the token's own transfer rules for the swap (the pool
 * as sender and executor, the buyer as receiver, and the pause, C21), the token's multiplier state and the
 * feed's last update (C24, C46), the pool's price before the trade, the block's timestamp and the
 * Metaquoter's quote, called from `buyer` by eth_call. Gas is set by fitPurchaseGas from the node's estimate
 * for each call from `buyer` at that block: 1.2 times it for the approval, 1.5 times it for the swap, searched
 * upward to at most SWAP_GAS_CAP only when that falls short for gas. The calls are handed over only after a
 * simulation on top of the quote block was ok at exactly those limits; `gasPath` says which way the swap's
 * limit was set. Refuses an unlisted or failing
 * stock, an amount that is not a positive integer up to MAX_USDC_IN or too small to protect, a zero or
 * malformed buyer or recipient, a recipient other than the buyer, a token that refuses the swap (naming the
 * failed checks), a stock mid-split by the rule in multiplierChanging, a partial fill, a price impact above
 * 200 bps, any failed read, a gas estimate that fails, a swap that needs more gas than the cap allows, and a
 * final simulation that reverts, under-delivers or cannot run. The refusal is a fixed code; for
 * 'simulation_failed' and 'upstream_error' the upstream reason goes to `log` alone. Nothing here sends a transaction.
 */
export async function quoteBuy(
  client: MainnetReader,
  req: QuoteRequest,
  log: (line: QuoteLogLine) => void = () => undefined,
): Promise<QuoteResult> {
  if (!isLaunchStock(req.stock)) return refuse('stock_unverified')
  // From here on only the pinned record is used, never the caller's copy.
  const stock = stockByToken(req.stock.token) as Stock
  const usdcIn = req.usdcIn
  if (typeof usdcIn !== 'bigint' || usdcIn <= 0n || usdcIn > MAX_USDC_IN) return refuse('bad_amount')
  if (!isUsableAddress(req.recipient) || !isUsableAddress(req.buyer)) return refuse('zero_recipient')
  const recipient = getAddress(req.recipient)
  const buyer = getAddress(req.buyer)
  // C31: the stock goes to the sender, who then gifts it. Any other recipient is a purchase for someone else.
  if (!isAddressEqual(recipient, buyer)) return refuse('recipient_not_buyer')

  let read: QuoteBlock
  try {
    read = await readQuoteBlock(client, stock, usdcIn, buyer)
  } catch (error) {
    log({ event: 'quote_refused', reason: 'upstream_error', detail: reasonOf(error) })
    return refuse('upstream_error')
  }
  if (read.kind === 'unverified') return refuse('stock_unverified')
  if (read.kind === 'token_refuses') return Object.freeze({ kind: 'refuse', reason: 'token_refuses', failed: read.failed })
  if (read.kind === 'multiplier_change') return refuse('multiplier_change')
  if (read.sqrtPriceX96After <= USDC_IN_PRICE_FLOOR) return refuse('partial_fill')

  const minOut = minimumOut(read.amountOut)
  if (minOut === 0n) return refuse('bad_amount')
  const impact = priceImpactBps(usdcIn, read.amountOut, read.sqrtPriceX96Before)
  if (impact > MAX_PRICE_IMPACT_BPS) return refuse('impact_too_high')

  const deadline = quoteDeadline(read.blockTimestamp)
  // C43: the Builder Code goes on after encoding, so the gas estimates and simulations below run the exact
  // bytes the sender signs.
  const approve: PurchaseCall = {
    to: BASE_USDC,
    data: withBuilderCode(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [AERO_SWAP_ROUTER, usdcIn] })),
  }
  const swap: PurchaseCall = {
    to: AERO_SWAP_ROUTER,
    data: withBuilderCode(encodeFunctionData({
      abi: swapRouterAbi,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: BASE_USDC,
          tokenOut: stock.token,
          tickSpacing: stock.tickSpacing,
          recipient,
          deadline,
          amountIn: usdcIn,
          amountOutMinimum: minOut,
          sqrtPriceLimitX96: 0n,
        },
      ],
    })),
  }
  const fitted = await fitPurchaseGas(client, { approve, swap, buyer, usdcIn, minOut, deadline, blockNumber: read.blockNumber })
  if (typeof fitted === 'string') {
    log({ event: 'quote_refused', reason: 'simulation_failed', detail: fitted })
    return refuse('simulation_failed')
  }
  return Object.freeze({
    kind: 'quote',
    blockNumber: read.blockNumber,
    amountOut: read.amountOut,
    minOut,
    deadline,
    priceImpactBps: impact,
    calls: fitted.calls,
    gasEstimate: fitted.gasEstimate,
    gasPath: fitted.gasPath,
    simulated: fitted.simulated,
  })
}

type FittedGas = Readonly<{
  calls: readonly [QuoteCall, QuoteCall]
  gasEstimate: Readonly<{ approve: bigint; swap: bigint }>
  gasPath: GasPath
  simulated: BuyQuote['simulated']
}>

type PurchaseToFit = Readonly<{
  approve: PurchaseCall
  swap: PurchaseCall
  buyer: Address
  usdcIn: bigint
  minOut: bigint
  deadline: bigint
  blockNumber: bigint
}>

/**
 * C31: sets our own gas limits and proves them, or returns why it could not. The sender's transaction lands in
 * a fresh block, so every check is a simulation on top of the quote block, which runs as the next block. The
 * calls come back only from a simulation that was ok at exactly the limits returned.
 */
async function fitPurchaseGas(client: MainnetReader, p: PurchaseToFit): Promise<FittedGas | string> {
  let gasEstimate: { approve: bigint; swap: bigint }
  let approve: QuoteCall
  let firstLimit: bigint
  try {
    gasEstimate = await estimatePurchaseGas(client, p.approve, p.swap, p.buyer, p.usdcIn, p.blockNumber)
    approve = Object.freeze({ ...p.approve, gas: gasWithMargin(gasEstimate.approve) })
    firstLimit = gasWithMargin(gasEstimate.swap, SWAP_FIRST_MARGIN_PERCENT)
  } catch (error) {
    return `gas estimate failed: ${reasonOf(error)}`
  }
  // Each run's own words, kept for this function's reason; simulateBuy's result carries only a fixed code.
  type Verified = Readonly<{ run: BuySimulation; reason: string }>
  const verify = async (swapGas: bigint): Promise<Verified> => {
    let reason = ''
    const run = await simulateBuy(
      client,
      { kind: 'quote', minOut: p.minOut, deadline: p.deadline, calls: [approve, { ...p.swap, gas: swapGas }] },
      p.buyer,
      {
        onTopOf: p.blockNumber,
        log: (detail) => {
          reason = detail
        },
      },
    )
    return { run, reason }
  }
  const whyNot = ({ run, reason }: Verified): string =>
    'failure' in run
      ? reason
      : `the swap delivered ${run.stockReceived} for a minimum of ${p.minOut} and spent ${run.usdcSpent} of ${p.usdcIn}`
  const fitted = (swapGas: bigint, gasPath: GasPath, verified: Verified): FittedGas | string => {
    const { run } = verified
    if ('failure' in run || !run.ok) return whyNot(verified)
    return Object.freeze({
      calls: Object.freeze([approve, Object.freeze({ ...p.swap, gas: swapGas })] as const),
      gasEstimate: Object.freeze(gasEstimate),
      gasPath,
      simulated: Object.freeze({ usdcSpent: run.usdcSpent, stockReceived: run.stockReceived, gasUsed: run.gasUsed }),
    })
  }
  const shortOfGas = ({ run }: Verified) => 'failure' in run && run.swapGasTooLow === true

  // The gas a swap burns is not the limit it needs. Aero's fee hook reverts "IG" unless gasleft() is above its
  // recordCallGasLimit (250,000 on 16 November) just before a call that then uses little of it
  // (DynamicSwapFeeHook.sol line 359). And the estimate can be taken in a block where the hook's per-block fee
  // is already cached by another swap, about 100k gas cheaper than the fresh-block path the sender's
  // transaction takes (blockFee, lines 84 and 530). 1.2 times that estimate fell short on mainnet; 1.5 covers it.
  const first = await verify(firstLimit)
  if (!shortOfGas(first)) return fitted(firstLimit, 'estimate', first)

  // Only a shortfall of gas starts the search: between the limit that failed and the cap, for the lowest that works.
  let failed = firstLimit
  let lowestWorking: bigint | undefined
  let high = SWAP_GAS_CAP
  for (let step = 0; step < SWAP_GAS_SEARCH_STEPS && high - failed > 1n; step += 1) {
    const trial = (failed + high) / 2n
    const verified = await verify(trial)
    if (shortOfGas(verified)) {
      failed = trial
    } else if (!('failure' in verified.run) && verified.run.ok) {
      lowestWorking = trial
      high = trial
    } else {
      return whyNot(verified)
    }
  }
  const firstRevert = first.reason
  if (lowestWorking === undefined) return `${firstRevert}; no swap gas limit up to ${SWAP_GAS_CAP} worked`
  const limit = gasWithMargin(lowestWorking)
  if (limit > SWAP_GAS_CAP) {
    return `${firstRevert}; the swap needs ${lowestWorking} and 1.2 times that is above the ${SWAP_GAS_CAP} cap`
  }
  return fitted(limit, 'searched', await verify(limit))
}

// Each call is estimated from the buyer at the quote block. The swap runs after the approval, so its estimate
// sees the buyer holding, and having approved to the router, exactly usdcIn.
async function estimatePurchaseGas(
  client: MainnetReader,
  approve: PurchaseCall,
  swap: PurchaseCall,
  buyer: Address,
  usdcIn: bigint,
  blockNumber: bigint,
): Promise<{ approve: bigint; swap: bigint }> {
  const exactly = toHex(usdcIn, { size: 32 })
  const [approveGas, swapGas] = await Promise.all([
    client.estimateGas({ account: buyer, to: approve.to, data: approve.data, blockNumber }),
    client.estimateGas({
      account: buyer,
      to: swap.to,
      data: swap.data,
      blockNumber,
      stateOverride: [
        {
          address: BASE_USDC,
          stateDiff: [
            { slot: usdcBalanceSlot(buyer), value: exactly },
            { slot: usdcAllowanceSlot(buyer, AERO_SWAP_ROUTER), value: exactly },
          ],
        },
      ],
    }),
  ])
  return { approve: approveGas, swap: swapGas }
}

type QuoteBlock =
  | { kind: 'unverified' }
  | { kind: 'token_refuses'; failed: readonly TokenRefusal[] }
  | { kind: 'multiplier_change' }
  | {
      kind: 'read'
      blockNumber: bigint
      blockTimestamp: bigint
      sqrtPriceX96Before: bigint
      amountOut: bigint
      sqrtPriceX96After: bigint
    }

async function readQuoteBlock(client: MainnetReader, stock: Stock, usdcIn: bigint, buyer: Address): Promise<QuoteBlock> {
  if (!(await isBaseMainnet(client))) throw new Error('The RPC is not Base mainnet.')
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 })
  const [checks, token, priceInputs, slot0, quoted] = await Promise.allSettled([
    failedPoolChecks(client, stock, blockNumber),
    // On the swap the pool sends the stock, so the pool is both sender and executor and the buyer receives.
    // A refusal there reaches the buyer only as the router's bare "TF".
    tokenAllows(readsAtBlock(client, blockNumber), stock.token, {
      sender: stock.pool,
      executor: stock.pool,
      receiver: buyer,
    }),
    // The block's timestamp and the token's multiplier state, checked by the same rule the gift price uses.
    // It throws unless the timestamp belongs to the block the quote is read at, which the deadline relies on.
    readPriceInputs(client, stock, blockNumber),
    client.readContract({ address: stock.pool, abi: clPoolAbi, functionName: 'slot0', blockNumber }),
    client.simulateContract({
      address: AERO_METAQUOTER,
      abi: metaquoterAbi,
      functionName: 'quoteExactInputSingleV3',
      args: [stock.pool, BASE_USDC, usdcIn, 0n],
      account: buyer,
      blockNumber,
    }),
  ])
  // A pool that fails its checks, or a token that refuses the transfer, can also make the quote revert; the
  // failed check is the truer reason.
  if (unwrap(checks).length > 0) return { kind: 'unverified' }
  const allowed = unwrap(token)
  if (!allowed.ok) return { kind: 'token_refuses', failed: Object.freeze([...allowed.failed]) }
  const inputs = unwrap(priceInputs)
  if (multiplierChanging(inputs)) return { kind: 'multiplier_change' }
  const [amountOut, sqrtPriceX96After] = unwrap(quoted).result
  return {
    kind: 'read',
    blockNumber,
    blockTimestamp: inputs.blockTimestamp,
    sqrtPriceX96Before: unwrap(slot0)[0],
    amountOut,
    sqrtPriceX96After,
  }
}

// tokenAllows reads at the latest block. Pinning its reads here keeps the token's answer at the same block as
// the quote it guards.
function readsAtBlock(client: MainnetReader, blockNumber: bigint): ChainReader {
  return {
    getChainId: () => client.getChainId(),
    readContract: ((args: Parameters<MainnetReader['readContract']>[0]) =>
      client.readContract({ ...args, blockNumber } as typeof args)) as ChainReader['readContract'],
  }
}

/** The storage slot of `account`'s USDC balance: keccak256(abi.encode(account, 9)). */
export function usdcBalanceSlot(account: Address): Hex {
  return keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [account, USDC_BALANCE_SLOT]),
  )
}

/** The storage slot of `owner`'s USDC allowance to `spender`: keccak256(abi.encode(spender, keccak256(abi.encode(owner, 10)))). */
export function usdcAllowanceSlot(owner: Address, spender: Address): Hex {
  const ownerSlot = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, USDC_ALLOWANCE_SLOT]),
  )
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [spender, ownerSlot]))
}

/**
 * Runs the quote's two calls in order from `buyer` in one simulated block on top of block `onTopOf` (the latest
 * Base mainnet block when omitted), with a state override that gives the buyer exactly the quoted USDC and
 * nothing else (the approval is made by the first call itself). The USDC balance of the buyer and the stock balance of the recipient
 * are read before and after inside the same simulation. `ok` is true only when exactly the quoted USDC left
 * and at least the minimum out arrived. Before simulating it decodes the calls and checks they are the ones
 * quoteBuy builds: each call exactly its encoding followed by DATA_SUFFIX (C43), USDC approved to the pinned
 * router for the swap's exact input, a launch stock out at tick
 * spacing 10 to `buyer` itself, no price limit, the quote's own minimum out and deadline, and any gas a call
 * carries is a positive integer. A call that carries gas runs with that as its limit, so simulating a
 * finished quote also proves its gas is enough. A mismatch, a revert or a failed RPC comes back as a fixed
 * `failure` code, with the revert (named by revertName) or the RPC's words passed to `options.log` only, and
 * `swapGasTooLow` is set when the swap failed for want of gas (swapRanShortOfGas). `options.onTopOf` is the
 * block to simulate on top of. Nothing is sent.
 */
export async function simulateBuy(
  client: MainnetReader,
  quote: PurchaseToSimulate,
  buyer: Address,
  options: Readonly<{ onTopOf?: bigint; log?: (detail: string) => void }> = {},
): Promise<BuySimulation> {
  const fail = (failure: BuyFailure, detail: string, swapGasTooLow?: true): BuySimulation => {
    options.log?.(detail)
    return swapGasTooLow === true ? { ok: false, failure, swapGasTooLow } : { ok: false, failure }
  }
  const plan = planOf(quote)
  if (typeof plan === 'string') return fail('not_a_purchase', plan)
  if (!isUsableAddress(buyer)) return fail('not_a_purchase', 'The buyer is not a usable address.')
  const from = getAddress(buyer)
  // C31: the stock goes to the sender. A swap paying anyone else is not a purchase this server hands over.
  if (!isAddressEqual(plan.recipient, from)) return fail('pays_someone_else', 'The swap pays someone other than the buyer.')
  try {
    if (!(await isBaseMainnet(client))) return fail('wrong_chain', 'the RPC is not Base mainnet')
    const usdcBalance = { to: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [from] } as const
    const stockBalance = { to: plan.stock.token, abi: erc20Abi, functionName: 'balanceOf', args: [plan.recipient] } as const
    const { results } = await client.simulateCalls({
      account: from,
      blockNumber: options.onTopOf,
      calls: [usdcBalance, stockBalance, quote.calls[0], quote.calls[1], usdcBalance, stockBalance],
      stateOverrides: [
        {
          address: BASE_USDC,
          stateDiff: [{ slot: usdcBalanceSlot(from), value: toHex(plan.usdcIn, { size: 32 }) }],
        },
      ],
    })
    const labels = ['USDC balance before', 'stock balance before', 'approve', 'swap', 'USDC balance after', 'stock balance after']
    for (const [index, label] of labels.entries()) {
      const result = results[index]
      if (result === undefined) return fail('upstream_error', `no result for ${label}`)
      if (result.status !== 'success') {
        const reason = revertName(result.error)
        const revert = `${label} reverted: ${reason}`
        if (label === 'swap') {
          return fail('swap_reverted', revert, swapRanShortOfGas(reason, result.gasUsed, quote.calls[1].gas) ? true : undefined)
        }
        return fail(label === 'approve' ? 'approve_reverted' : 'balance_read_reverted', revert)
      }
    }
    const [usdcBefore, stockBefore, approved, swapped, usdcAfter, stockAfter] = results
    const usdcSpent = (usdcBefore?.result as bigint) - (usdcAfter?.result as bigint)
    const stockReceived = (stockAfter?.result as bigint) - (stockBefore?.result as bigint)
    return {
      ok: usdcSpent === plan.usdcIn && stockReceived >= plan.minOut,
      usdcSpent,
      stockReceived,
      gasUsed: { approve: approved?.gasUsed ?? 0n, swap: swapped?.gasUsed ?? 0n },
    }
  } catch (error) {
    return fail('upstream_error', `upstream_error: ${reasonOf(error)}`)
  }
}

type BuyPlan = Readonly<{ usdcIn: bigint; stock: Stock; recipient: Address; minOut: bigint }>

function planOf(quote: PurchaseToSimulate): BuyPlan | string {
  const mismatch = 'The calls do not match a purchase quoteBuy builds.'
  if (quote?.kind !== 'quote' || !Array.isArray(quote.calls) || quote.calls.length !== 2) return mismatch
  const [approveCall, swapCall] = quote.calls
  if (!quote.calls.every((call) => call.gas === undefined || (typeof call.gas === 'bigint' && call.gas > 0n))) {
    return mismatch
  }
  if (!isAddress(approveCall.to) || !isAddressEqual(approveCall.to, BASE_USDC)) return mismatch
  if (!isAddress(swapCall.to) || !isAddressEqual(swapCall.to, AERO_SWAP_ROUTER)) return mismatch
  // C43: each call is its encoding followed by our Builder Code and nothing else. The decoder ignores trailing
  // bytes, so the body is re-encoded from what was decoded and must match byte for byte.
  const approveBody = withoutBuilderCode(approveCall.data)
  const swapBody = withoutBuilderCode(swapCall.data)
  if (approveBody === undefined || swapBody === undefined) return mismatch
  try {
    const approval = decodeFunctionData({ abi: erc20Abi, data: approveBody })
    const swap = decodeFunctionData({ abi: swapRouterAbi, data: swapBody })
    if (approval.functionName !== 'approve' || swap.functionName !== 'exactInputSingle') return mismatch
    if (
      encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: approval.args }) !== approveBody ||
      encodeFunctionData({ abi: swapRouterAbi, functionName: 'exactInputSingle', args: swap.args }) !== swapBody
    ) {
      return mismatch
    }
    const [spender, amount] = approval.args
    const [params] = swap.args
    const stock = stockByToken(params.tokenOut)
    const good =
      isAddressEqual(spender, AERO_SWAP_ROUTER) &&
      amount > 0n &&
      amount === params.amountIn &&
      isAddressEqual(params.tokenIn, BASE_USDC) &&
      stock !== undefined &&
      params.tickSpacing === stock.tickSpacing &&
      !isAddressEqual(params.recipient, zeroAddress) &&
      params.sqrtPriceLimitX96 === 0n &&
      params.amountOutMinimum === quote.minOut &&
      params.amountOutMinimum > 0n &&
      params.deadline === quote.deadline
    if (!good || stock === undefined) return mismatch
    return { usdcIn: amount, stock, recipient: params.recipient, minOut: params.amountOutMinimum }
  } catch {
    return mismatch
  }
}

function isUsableAddress(value: unknown): value is Address {
  return typeof value === 'string' && isAddress(value) && !isAddressEqual(value, zeroAddress)
}

/**
 * True when a failed swap failed for want of gas: the fee hook's own "IG" (gasleft below its reserve), or the
 * call running out of its limit. eth_simulateV1 reports an out-of-gas call with no revert data, so it is told
 * apart from a reasonless revert by its gas: an inner call that runs out leaves the outer frame only the 1/64 it
 * held back, so at least 63/64 of the limit is used. A call with no limit of its own cannot run short this way.
 */
function swapRanShortOfGas(reason: string, gasUsed: bigint, limit: bigint | undefined): boolean {
  if (reason === 'IG') return true
  return limit !== undefined && gasUsed * 64n >= limit * 63n
}

/**
 * The revert reason a failed simulated call gave: the Error(string) or Panic text, else the 4-byte selector of
 * a custom error the calls carry no ABI for, else that it gave no reason (the router's expired deadline does
 * this). Anything that is not a revert falls back to the error's own message.
 */
function revertName(error: unknown): string {
  if (error instanceof BaseError) {
    const reverted = error.walk((cause) => cause instanceof ContractFunctionRevertedError)
    if (reverted instanceof ContractFunctionRevertedError) {
      return reverted.reason ?? reverted.signature ?? 'no reason given'
    }
    if (error.walk((cause) => cause instanceof ContractFunctionZeroDataError) !== null) return 'no reason given'
  }
  return reasonOf(error)
}

function reasonOf(error: unknown): string {
  if (error instanceof BaseError) return error.shortMessage
  return error instanceof Error ? error.message : String(error)
}

function refuse(reason: Exclude<QuoteRefusal, 'token_refuses'>): QuoteResult {
  return { kind: 'refuse', reason }
}

function unwrap<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason
  return result.value
}
