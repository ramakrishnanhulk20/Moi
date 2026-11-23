import type { Address } from 'viem'
import { clPoolAbi } from './abi/aero.ts'
import { b20TokenAbi } from './abi/b20.ts'
import { aggregatorV3Abi } from './abi/chainlink.ts'
import { isBaseMainnet, usd8FromSqrtPriceX96, type MainnetReader } from './aero.ts'
import { isLaunchStock, type Stock } from './stocks.ts'

/** Chainlink's L2 sequencer uptime feed for Base, from Chainlink's list of L2 sequencer feeds. 0 means up. */
export const BASE_SEQUENCER_UPTIME_FEED: Address = '0xBCF85224fc0756B9Fa45aA7892530B47e10b6433'

// The C24 rule as decided on 16 November. Stock feeds publish nothing while US markets are shut, so over a
// weekend or a holiday weekend an answer can be days old; the 96 hour window accepts that only when the pool
// agrees.
export const SEQUENCER_GRACE_SECONDS = 3_600n
export const FRESH_WITHIN_SECONDS = 86_400n
export const POOL_BACKED_WITHIN_SECONDS = 345_600n
export const POOL_GAP_LIMIT_BPS = 500n

const ONE_TOKEN = 100_000_000n

export type PriceBasis = 'within_24h' | 'within_96h_pool_agrees'

export type PriceRefusal =
  | 'nonpositive'
  | 'future'
  | 'sequencer_down'
  | 'sequencer_grace'
  | 'multiplier_change'
  | 'stale'
  | 'pool_disagrees'
  | 'upstream_error'

export type GiftPrice =
  | { kind: 'fresh'; answer: bigint; updatedAt: bigint; basis: PriceBasis; blockTimestamp: bigint }
  | { kind: 'refuse'; reason: PriceRefusal }

/** Everything the C24 rule looks at, all read at one block. */
export type PriceInputs = Readonly<{
  blockNumber: bigint
  blockTimestamp: bigint
  answer: bigint
  updatedAt: bigint
  sequencerAnswer: bigint
  sequencerStartedAt: bigint
  poolMidUsd8: bigint
  uiMultiplier: bigint
  newUIMultiplier: bigint
  effectiveAt: bigint
}>

/**
 * Reads the stock's feed, the Base sequencer feed, the stock's Aero pool and the token's multiplier state
 * (uiMultiplier, newUIMultiplier, effectiveAt from ERC-8056) in one multicall at `blockNumber`, plus that
 * block's own timestamp. Throws for a stock that is not a launch stock (its feed and pool would not be ones
 * we pinned), for any RPC other than Base mainnet, and on any failed read.
 */
export async function readPriceInputs(client: MainnetReader, stock: Stock, blockNumber: bigint): Promise<PriceInputs> {
  if (!isLaunchStock(stock)) throw new Error('Not a launch stock.')
  if (!(await isBaseMainnet(client))) throw new Error('The RPC is not Base mainnet.')
  const [block, [feedRound, sequencerRound, slot0, uiMultiplier, newUIMultiplier, effectiveAt]] = await Promise.all([
    client.getBlock({ blockNumber }),
    client.multicall({
      allowFailure: false,
      blockNumber,
      contracts: [
        { address: stock.feed, abi: aggregatorV3Abi, functionName: 'latestRoundData' },
        { address: BASE_SEQUENCER_UPTIME_FEED, abi: aggregatorV3Abi, functionName: 'latestRoundData' },
        { address: stock.pool, abi: clPoolAbi, functionName: 'slot0' },
        { address: stock.token, abi: b20TokenAbi, functionName: 'uiMultiplier' },
        { address: stock.token, abi: b20TokenAbi, functionName: 'newUIMultiplier' },
        { address: stock.token, abi: b20TokenAbi, functionName: 'effectiveAt' },
      ],
    }),
  ])
  // The timestamp is only the block's time if it came from the block we asked about.
  if (block.number !== blockNumber) throw new Error('The RPC returned a different block.')
  const [, answer, , updatedAt] = feedRound
  const [, sequencerAnswer, sequencerStartedAt] = sequencerRound
  return {
    blockNumber,
    blockTimestamp: block.timestamp,
    answer,
    updatedAt,
    sequencerAnswer,
    sequencerStartedAt,
    poolMidUsd8: usd8FromSqrtPriceX96(slot0[0]),
    uiMultiplier,
    newUIMultiplier,
    effectiveAt,
  }
}

/**
 * True while a share split or other multiplier change makes the feed's answer unsafe to use (C24, C46): a
 * change is scheduled (effectiveAt after the block), or a scheduled change took effect at or after the feed's
 * last update, so the answer may still carry the old multiplier. The token reports effectiveAt 0 when nothing was
 * ever scheduled or the last schedule was cancelled, and keeps the past time once a change has taken effect
 * (base-std docs/b20/concepts/multipliers.md), so 0 is not a change. Once nothing is pending the token
 * reports newUIMultiplier equal to uiMultiplier; any other reading is not a state the standard describes, so
 * it counts as a change. Not covered: the deprecated instant setter clears effectiveAt, so a change made that
 * way is invisible here; the token watch (C46) catches it before a send, and readCreationPrice at a gift's
 * creation block.
 */
export function multiplierChanging(
  inputs: Pick<PriceInputs, 'blockTimestamp' | 'updatedAt' | 'uiMultiplier' | 'newUIMultiplier' | 'effectiveAt'>,
): boolean {
  const { blockTimestamp, updatedAt, effectiveAt } = inputs
  if (effectiveAt > blockTimestamp) return true
  if (inputs.newUIMultiplier !== inputs.uiMultiplier) return true
  // A feed answer is observed off chain before it lands, so one dated the second a change took effect may still
  // carry the old multiplier.
  return effectiveAt !== 0n && effectiveAt >= updatedAt
}

/**
 * Applies threat model C24 (decided 16 November) to inputs read at one block. Time is the block's timestamp,
 * never the server clock. Checks run in this order and the first failure is the reason: the answer is
 * positive; it is not dated after the block; the sequencer feed answers 0 (up) and came up more than 3,600 s
 * before the block; no multiplier change is scheduled or has taken effect at or after the feed's last update
 * (multiplierChanging); then the answer is fresh if at most 86,400 s old, or at most 345,600 s old while the
 * pool's mid price is within 500 bps of it. Anything older is stale.
 */
export function judgeGiftPrice(inputs: PriceInputs): GiftPrice {
  const { answer, updatedAt, blockTimestamp } = inputs
  if (answer <= 0n) return refuse('nonpositive')
  if (updatedAt > blockTimestamp) return refuse('future')
  if (inputs.sequencerAnswer !== 0n) return refuse('sequencer_down')
  // Chainlink's own sample treats a sequencer up for exactly the grace period as still in grace.
  if (blockTimestamp - inputs.sequencerStartedAt <= SEQUENCER_GRACE_SECONDS) return refuse('sequencer_grace')
  if (multiplierChanging(inputs)) return refuse('multiplier_change')
  const age = blockTimestamp - updatedAt
  if (age <= FRESH_WITHIN_SECONDS) return { kind: 'fresh', answer, updatedAt, basis: 'within_24h', blockTimestamp }
  if (age > POOL_BACKED_WITHIN_SECONDS) return refuse('stale')
  if (!poolAgrees(inputs.poolMidUsd8, answer)) return refuse('pool_disagrees')
  return { kind: 'fresh', answer, updatedAt, basis: 'within_96h_pool_agrees', blockTimestamp }
}

/**
 * The value rule's price for `stock` at `blockNumber` (C24). Any failed read, a wrong chain or a stock that
 * is not a launch stock refuses with 'upstream_error'. Nothing here sends a transaction.
 */
export async function readGiftPrice(client: MainnetReader, stock: Stock, blockNumber: bigint): Promise<GiftPrice> {
  let inputs: PriceInputs
  try {
    inputs = await readPriceInputs(client, stock, blockNumber)
  } catch {
    return refuse('upstream_error')
  }
  return judgeGiftPrice(inputs)
}

/**
 * 'first_price_after_change' marks a gift whose creation-block answer predated a multiplier change, priced instead
 * at `priceBlock`, the first block whose answer was updated after that change.
 */
export type CreationBasis = PriceBasis | 'first_price_after_change'

/**
 * How long a gift waits for the feed's first answer after a multiplier change before the wait is given up. The
 * feeds are silent over weekends and market holidays, at most about 80 hours, so a week of silence after a change
 * means the feed is not coming back for this token.
 */
export const PRICE_PENDING_LIMIT_SECONDS = 604_800n

/**
 * 'price_pending': the feed has not yet answered after a multiplier change, so a later valuation may price it.
 * 'price_never_came': it still had not answered more than PRICE_PENDING_LIMIT_SECONDS after the change, which no
 * later valuation can undo, so the gift is never priced (its sender can always refund it from the chain).
 */
export type CreationRefusal = PriceRefusal | 'price_pending' | 'price_never_came'

/** A gift's price, with `feedBlock` wherever the multiplier the answer saw was compared. */
export type CreationPrice =
  | Readonly<{
      kind: 'fresh'
      answer: bigint
      updatedAt: bigint
      basis: CreationBasis
      blockTimestamp: bigint
      feedBlock: bigint
      priceBlock?: bigint
    }>
  | Readonly<{ kind: 'refuse'; reason: CreationRefusal; feedBlock?: bigint; priceBlock?: bigint }>

/** A forward search over 2^64 blocks takes 64 halvings, so more than this means the reads are inconsistent. */
const MAX_FORWARD_STEPS = 64

/**
 * The value rule's price for a gift created in `creationBlock` (C24, C46). The rules run on the inputs read
 * there (judgedAt): judgeGiftPrice first, and its refusal stands; then a fresh answer is held to the multiplier
 * it was made with: firstBlockAtOrAfter finds `feedBlock`, the first block dated at or after the answer's
 * updatedAt, and the token's uiMultiplier is read at the block before it, the last state the answer can have
 * seen. If that differs from uiMultiplier at the valued block, the token changed its multiplier after the answer
 * was made, through any setter, the instant one included, and the answer is refused 'multiplier_change'. A change
 * in any block dated at or after updatedAt counts, `feedBlock` itself included, as multiplierChanging counts one
 * in the same second and the token watch lifts a pricing hold only for an answer dated after the change.
 * A 'multiplier_change' at the creation block is not the end (C24, C39): the gift was made as the token changed,
 * so it is priced at the first fair price after the change instead (firstPriceAfterChange), with basis
 * 'first_price_after_change' and `priceBlock`, or 'price_pending' while the feed has not answered since, or
 * 'price_never_came' once it has stayed silent for more than a week after the change.
 * Any failed read, a wrong chain or a stock that is not a launch stock is 'upstream_error'. Nothing here sends a
 * transaction.
 */
export async function readCreationPrice(client: MainnetReader, stock: Stock, creationBlock: bigint): Promise<CreationPrice> {
  let inputs: PriceInputs
  try {
    inputs = await readPriceInputs(client, stock, creationBlock)
  } catch {
    return refuse('upstream_error')
  }
  const atCreation = await judgedAt(client, stock, inputs)
  if (atCreation.kind === 'fresh' || atCreation.reason !== 'multiplier_change') return atCreation
  return firstPriceAfterChange(client, stock, inputs)
}

// The C24 rule and the multiplier check, on inputs read at one block.
async function judgedAt(client: MainnetReader, stock: Stock, inputs: PriceInputs): Promise<CreationPrice> {
  const judged = judgeGiftPrice(inputs)
  if (judged.kind === 'refuse') return judged
  let feedBlock: bigint
  let multiplierThen: bigint
  try {
    feedBlock = await firstBlockAtOrAfter(client, inputs.updatedAt, { number: inputs.blockNumber, timestamp: inputs.blockTimestamp })
    const [then] = await client.multicall({
      allowFailure: false,
      blockNumber: feedBlock - 1n,
      contracts: [{ address: stock.token, abi: b20TokenAbi, functionName: 'uiMultiplier' }],
    })
    multiplierThen = then
  } catch {
    return refuse('upstream_error')
  }
  if (multiplierThen !== inputs.uiMultiplier) return { kind: 'refuse', reason: 'multiplier_change', feedBlock }
  return { ...judged, feedBlock }
}

/**
 * Prices a gift whose creation-block answer was refused 'multiplier_change' at the first block after the change
 * whose feed answer was updated after it (C24, C39), judged there by judgedAt with every rule unchanged.
 * The change's moment is the time of the first block the scheduled change is in force (firstBlockAtOrAfter on
 * the token's effectiveAt) when the creation block shows one at or after the answer's updatedAt; otherwise, for an
 * instant change, which leaves no time on chain, or a state the standard does not describe, the creation block's
 * own time, by which the change had happened. The feed's updatedAt never decreases from block to block, so the
 * first block after the creation block whose updatedAt is past that moment is found by halving the gap to the
 * latest block, every block read and none assumed from a block time. The rules run again at the block found, so a
 * feed that broke that order could only cost a later price or a refusal, never an unfair one.
 * - fresh, with basis 'first_price_after_change' and `priceBlock`, when the answer there passes;
 * - judgedAt's refusal there, with `priceBlock`, when it does not;
 * - 'price_pending' when the change is not in force by the latest block, or the feed has not been updated after it;
 * - 'price_never_came' when the feed has still not been updated and the latest block is dated more than
 *   PRICE_PENDING_LIMIT_SECONDS after the change, so a retired feed cannot keep a gift waiting for ever (C30);
 * - 'upstream_error' on any failed read, or a search that does not settle.
 */
async function firstPriceAfterChange(client: MainnetReader, stock: Stock, creation: PriceInputs): Promise<CreationPrice> {
  let priceBlock: bigint
  let inputs: PriceInputs
  try {
    const latest = await client.getBlockNumber()
    const dateOf = async (blockNumber: bigint) => {
      const block = await client.getBlock({ blockNumber })
      if (block.number !== blockNumber) throw new Error('The RPC returned a different block.')
      return block.timestamp
    }
    let changedAt = creation.blockTimestamp
    const { effectiveAt } = creation
    if (effectiveAt !== 0n && effectiveAt >= creation.updatedAt) {
      const upTo = effectiveAt <= creation.blockTimestamp ? creation.blockNumber : latest
      const upToTime = upTo === creation.blockNumber ? creation.blockTimestamp : await dateOf(latest)
      if (upToTime < effectiveAt) return refuse('price_pending')
      changedAt = await dateOf(await firstBlockAtOrAfter(client, effectiveAt, { number: upTo, timestamp: upToTime }))
    }
    const updatedAfter = async (blockNumber: bigint) => (await feedUpdatedAt(client, stock, blockNumber)) > changedAt
    if (latest <= creation.blockNumber || !(await updatedAfter(latest))) {
      // A node behind the creation block has seen no time pass, so it can only say "pending".
      const latestTime = latest <= creation.blockNumber ? creation.blockTimestamp : await dateOf(latest)
      return refuse(latestTime - changedAt > PRICE_PENDING_LIMIT_SECONDS ? 'price_never_came' : 'price_pending')
    }
    let before = creation.blockNumber
    let after = latest
    for (let step = 0; after - before > 1n; step += 1) {
      if (step >= MAX_FORWARD_STEPS) throw new Error('The search for the first answer after the change did not settle.')
      const middle = before + (after - before) / 2n
      if (await updatedAfter(middle)) after = middle
      else before = middle
    }
    priceBlock = after
    inputs = await readPriceInputs(client, stock, priceBlock)
  } catch {
    return refuse('upstream_error')
  }
  const judged = await judgedAt(client, stock, inputs)
  if (judged.kind === 'refuse') return { ...judged, priceBlock }
  return { ...judged, basis: 'first_price_after_change', priceBlock }
}

async function feedUpdatedAt(client: Pick<MainnetReader, 'multicall'>, stock: Stock, blockNumber: bigint): Promise<bigint> {
  const [[, , , updatedAt]] = await client.multicall({
    allowFailure: false,
    blockNumber,
    contracts: [{ address: stock.feed, abi: aggregatorV3Abi, functionName: 'latestRoundData' }],
  })
  return updatedAt
}

/**
 * The first block dated at or after `timestamp`, at or below `upTo`, which must be dated at or after it. Base puts
 * several blocks in one second, so blocks can share a timestamp and no block time is assumed: both ends of the
 * search are blocks actually read. It steps back from `upTo` by (upTo.timestamp - timestamp + 1) blocks, doubling
 * the step until it reads a block dated before `timestamp`, then halves the gap between the two (a binary search
 * on block timestamps, which never decrease). About 24 reads for an answer 96 hours old at five blocks a second.
 * Throws when `upTo` is dated before `timestamp`, when no block back to block 0 is dated before it, on a failed
 * read, and when the RPC answers for another block.
 */
export async function firstBlockAtOrAfter(
  client: Pick<MainnetReader, 'getBlock'>,
  timestamp: bigint,
  upTo: Readonly<{ number: bigint; timestamp: bigint }>,
): Promise<bigint> {
  if (upTo.timestamp < timestamp) throw new RangeError('The upper block is dated before the time searched for.')
  const dateOf = async (blockNumber: bigint) => {
    const block = await client.getBlock({ blockNumber })
    if (block.number !== blockNumber) throw new Error('The RPC returned a different block.')
    return block.timestamp
  }
  let atOrAfter = upTo.number
  let step = upTo.timestamp - timestamp + 1n
  // -1 until a block dated before `timestamp` has been read.
  let before = -1n
  while (before < 0n) {
    if (atOrAfter === 0n) throw new RangeError('No block is dated before the time searched for.')
    const candidate = atOrAfter > step ? atOrAfter - step : 0n
    if ((await dateOf(candidate)) < timestamp) before = candidate
    else atOrAfter = candidate
    step *= 2n
  }
  while (atOrAfter - before > 1n) {
    const middle = before + (atOrAfter - before) / 2n
    if ((await dateOf(middle)) >= timestamp) atOrAfter = middle
    else before = middle
  }
  return atOrAfter
}

/**
 * |poolMid - answer| * 10,000 <= answer * limitBps, in integers, exactly as C24 states it with its 500 bps. The
 * send path passes a tighter limit to keep headroom for the pool's drift before a gift is created.
 */
export function poolAgrees(poolMidUsd8: bigint, answer: bigint, limitBps: bigint = POOL_GAP_LIMIT_BPS): boolean {
  const gap = poolMidUsd8 > answer ? poolMidUsd8 - answer : answer - poolMidUsd8
  return gap * 10_000n <= answer * limitBps
}

/** The pool's gap from the feed in basis points, rounded up, for display. The rule itself uses poolAgrees. */
export function poolGapBps(poolMidUsd8: bigint, answer: bigint): bigint {
  if (answer <= 0n) throw new RangeError('The feed answer must be positive.')
  const gap = poolMidUsd8 > answer ? poolMidUsd8 - answer : answer - poolMidUsd8
  return (gap * 10_000n + answer - 1n) / answer
}

/**
 * Dollars with 8 decimals for `rawAmount` base units of a stock token (8 decimals) at feed `answer`. The
 * answer is already the total-return price of one whole token, multiplier included, so it is never multiplied
 * by the token's uiMultiplier again (C24). Rounds down.
 */
export function giftValueUsd8(rawAmount: bigint, answer: bigint): bigint {
  if (rawAmount < 0n) throw new RangeError('The amount cannot be negative.')
  if (answer <= 0n) throw new RangeError('The feed answer must be positive.')
  return (rawAmount * answer) / ONE_TOKEN
}

function refuse<R extends CreationRefusal>(reason: R): Readonly<{ kind: 'refuse'; reason: R }> {
  return { kind: 'refuse', reason }
}
