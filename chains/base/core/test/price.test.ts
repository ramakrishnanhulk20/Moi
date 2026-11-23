// Not covered here: Base mainnet and Chainlink's real feeds. A fake client answers every read, so this file
// proves the C24 rule at its exact boundaries, the search for the block an answer is dated in, the multiplier
// check at a gift's creation block and the value arithmetic, not what the feeds say today, and not whether a
// feed frozen for a corporate action can be told apart from a merely quiet one (it cannot). A multiplier changed
// through the instant setter is caught only by readCreationPrice, never by readGiftPrice alone.
// prove-quote-mainnet reads all ten live feeds and runs the search on real blocks.
import { describe, expect, it } from 'vitest'
import { BASE_MAINNET_CHAIN_ID, usd8FromSqrtPriceX96, type MainnetReader } from '../src/aero.ts'
import {
  BASE_SEQUENCER_UPTIME_FEED,
  firstBlockAtOrAfter,
  giftValueUsd8,
  poolAgrees,
  poolGapBps,
  readCreationPrice,
  readGiftPrice,
  readPriceInputs,
} from '../src/price.ts'
import { LAUNCH_STOCKS, type Stock } from '../src/stocks.ts'

const stock = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA') as Stock
const BLOCK = 58_300_000n
// Deliberately years away from the machine clock: the rule must use this block time, not Date.now().
const T = 2_000_000_000n
const HUNDRED_DOLLARS = 10_000_000_000n
const WAD = 10n ** 18n

type PriceWorld = {
  chainId: number
  blockNumberReturned: bigint
  blockTimestamp: bigint
  answer: bigint
  updatedAt: bigint
  sequencerAnswer: bigint
  sequencerStartedAt: bigint
  sqrtPriceX96: bigint
  uiMultiplier: bigint
  newUIMultiplier: bigint
  effectiveAt: bigint
  failOn?: 'multicall' | 'getBlock'
}

function priceWorld(overrides: Partial<PriceWorld> = {}): PriceWorld {
  return {
    chainId: BASE_MAINNET_CHAIN_ID,
    blockNumberReturned: BLOCK,
    blockTimestamp: T,
    answer: HUNDRED_DOLLARS,
    updatedAt: T - 600n,
    sequencerAnswer: 0n,
    sequencerStartedAt: T - 1_000_000n,
    // A pool mid price of exactly $100, so the pool agrees with the default answer.
    sqrtPriceX96: 1n << 96n,
    // What every launch token reported on 16 November: nothing ever scheduled.
    uiMultiplier: WAD,
    newUIMultiplier: WAD,
    effectiveAt: 0n,
    ...overrides,
  }
}

type Seen = { kind: string; blockNumber?: bigint; addresses?: string[] }

function priceClient(w: PriceWorld, seen: Seen[] = []): MainnetReader {
  const fake = {
    getChainId: async () => w.chainId,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      seen.push({ kind: 'getBlock', blockNumber })
      if (w.failOn === 'getBlock') throw new Error('The request took too long to respond.')
      return { number: w.blockNumberReturned, timestamp: w.blockTimestamp }
    },
    multicall: async ({
      contracts,
      blockNumber,
      allowFailure,
    }: {
      contracts: Array<{ address: string; functionName: string }>
      blockNumber: bigint
      allowFailure: boolean
    }) => {
      seen.push({ kind: 'multicall', blockNumber, addresses: contracts.map((c) => c.address) })
      if (w.failOn === 'multicall' || allowFailure !== false) throw new Error('HTTP request failed. Status: 429')
      return contracts.map((c) => {
        if (c.functionName === 'slot0') return [w.sqrtPriceX96, 0, 0, 1, 1, true]
        if (c.functionName === 'uiMultiplier') return w.uiMultiplier
        if (c.functionName === 'newUIMultiplier') return w.newUIMultiplier
        if (c.functionName === 'effectiveAt') return w.effectiveAt
        if (c.address === BASE_SEQUENCER_UPTIME_FEED) return [1n, w.sequencerAnswer, w.sequencerStartedAt, T, 1n]
        return [7n, w.answer, w.updatedAt, w.updatedAt, 7n]
      })
    },
  }
  return fake as unknown as MainnetReader
}

const price = (overrides: Partial<PriceWorld> = {}) => readGiftPrice(priceClient(priceWorld(overrides)), stock, BLOCK)
const refusal = (reason: string) => ({ kind: 'refuse', reason })

// Finds a sqrtPriceX96 whose pool mid price is exactly `usd8`, so the gap tests hit 500 and 501 bps on the nose.
function sqrtPriceForUsd8(usd8: bigint): bigint {
  const target = ((10n ** 10n) << 192n) / usd8
  let x = target
  let y = (x + 1n) / 2n
  while (y < x) {
    x = y
    y = (x + target / x) / 2n
  }
  if (usd8FromSqrtPriceX96(x) !== usd8) throw new Error(`no sqrtPriceX96 gives exactly ${usd8}`)
  return x
}

describe('readGiftPrice', () => {
  it('returns a fresh answer with its basis and the block time, every read at the one given block', async () => {
    const seen: Seen[] = []
    const result = await readGiftPrice(priceClient(priceWorld(), seen), stock, BLOCK)
    expect(result).toEqual({
      kind: 'fresh',
      answer: HUNDRED_DOLLARS,
      updatedAt: T - 600n,
      basis: 'within_24h',
      blockTimestamp: T,
    })
    expect(seen.map((s) => s.blockNumber)).toEqual([BLOCK, BLOCK])
    expect(seen.find((s) => s.kind === 'multicall')?.addresses).toEqual([
      stock.feed,
      BASE_SEQUENCER_UPTIME_FEED,
      stock.pool,
      stock.token,
      stock.token,
      stock.token,
    ])
  })

  it('accepts an answer exactly 86,400 s old on the 24 hour basis', async () => {
    expect(await price({ updatedAt: T - 86_400n })).toMatchObject({ kind: 'fresh', basis: 'within_24h' })
  })

  it('moves an answer 86,401 s old to the pool-backed basis, which holds while the pool agrees', async () => {
    expect(await price({ updatedAt: T - 86_401n })).toMatchObject({ kind: 'fresh', basis: 'within_96h_pool_agrees' })
  })

  it('accepts 345,600 s with the pool agreeing and refuses 345,601 s as stale', async () => {
    expect(await price({ updatedAt: T - 345_600n })).toMatchObject({ kind: 'fresh', basis: 'within_96h_pool_agrees' })
    expect(await price({ updatedAt: T - 345_601n })).toEqual(refusal('stale'))
  })

  it('refuses stale even when the pool agrees exactly', async () => {
    expect(await price({ updatedAt: T - 1_000_000n })).toEqual(refusal('stale'))
  })

  it('accepts a pool 500 bps from the answer on either side and refuses 501 bps', async () => {
    const old = T - 100_000n
    const at = (usd8: bigint) => price({ updatedAt: old, sqrtPriceX96: sqrtPriceForUsd8(usd8) })
    expect(await at(10_500_000_000n)).toMatchObject({ kind: 'fresh', basis: 'within_96h_pool_agrees' })
    expect(await at(9_500_000_000n)).toMatchObject({ kind: 'fresh', basis: 'within_96h_pool_agrees' })
    expect(await at(10_501_000_000n)).toEqual(refusal('pool_disagrees'))
    expect(await at(9_499_000_000n)).toEqual(refusal('pool_disagrees'))
  })

  it('ignores the pool entirely while the answer is under 24 hours old', async () => {
    expect(await price({ sqrtPriceX96: sqrtPriceForUsd8(20_000_000_000n) })).toMatchObject({
      kind: 'fresh',
      basis: 'within_24h',
    })
  })

  it('refuses a zero or negative answer', async () => {
    expect(await price({ answer: 0n })).toEqual(refusal('nonpositive'))
    expect(await price({ answer: -1n })).toEqual(refusal('nonpositive'))
  })

  it('refuses an answer dated one second after the block and accepts one dated at the block', async () => {
    expect(await price({ updatedAt: T + 1n })).toEqual(refusal('future'))
    expect(await price({ updatedAt: T })).toMatchObject({ kind: 'fresh', basis: 'within_24h' })
  })

  it('refuses while the sequencer feed says down, whatever its value other than 0', async () => {
    expect(await price({ sequencerAnswer: 1n })).toEqual(refusal('sequencer_down'))
    expect(await price({ sequencerAnswer: 2n })).toEqual(refusal('sequencer_down'))
  })

  it('refuses a sequencer up exactly 3,600 s before the block, as the Chainlink sample does', async () => {
    expect(await price({ sequencerStartedAt: T - 3_600n })).toEqual(refusal('sequencer_grace'))
  })

  it('accepts a sequencer up 3,601 s before the block', async () => {
    expect(await price({ sequencerStartedAt: T - 3_601n })).toMatchObject({ kind: 'fresh' })
  })

  it('refuses a sequencer start time after the block', async () => {
    expect(await price({ sequencerStartedAt: T + 10n })).toEqual(refusal('sequencer_grace'))
  })

  it('checks in the stated order: nonpositive, future, the sequencer, the multiplier, then age', async () => {
    expect(await price({ answer: 0n, updatedAt: T + 1n, sequencerAnswer: 1n })).toEqual(refusal('nonpositive'))
    expect(await price({ updatedAt: T + 1n, sequencerAnswer: 1n })).toEqual(refusal('future'))
    expect(await price({ sequencerAnswer: 1n, sequencerStartedAt: T })).toEqual(refusal('sequencer_down'))
    expect(await price({ sequencerStartedAt: T, updatedAt: T - 1_000_000n })).toEqual(refusal('sequencer_grace'))
    expect(await price({ sequencerStartedAt: T, effectiveAt: T + 1n })).toEqual(refusal('sequencer_grace'))
    expect(await price({ effectiveAt: T + 1n, updatedAt: T - 1_000_000n })).toEqual(refusal('multiplier_change'))
  })

  it('refuses a multiplier change scheduled one second after the block', async () => {
    expect(await price({ newUIMultiplier: 2n * WAD, effectiveAt: T + 1n })).toEqual(refusal('multiplier_change'))
  })

  it('refuses a multiplier change taking effect exactly at the block', async () => {
    // From effectiveAt on, the token already reads the new value on both views.
    const flipped = { uiMultiplier: 2n * WAD, newUIMultiplier: 2n * WAD, effectiveAt: T }
    expect(await price(flipped)).toEqual(refusal('multiplier_change'))
  })

  it('refuses a multiplier change that took effect after the feed last updated', async () => {
    const flipped = { uiMultiplier: 2n * WAD, newUIMultiplier: 2n * WAD, effectiveAt: T - 599n }
    expect(await price({ ...flipped, updatedAt: T - 600n })).toEqual(refusal('multiplier_change'))
  })

  it('refuses a multiplier change that took effect in the same second as the feed last updated', async () => {
    const flipped = { uiMultiplier: 2n * WAD, newUIMultiplier: 2n * WAD, effectiveAt: T - 600n }
    expect(await price({ ...flipped, updatedAt: T - 600n })).toEqual(refusal('multiplier_change'))
  })

  it('accepts a multiplier change that took effect before the feed last updated', async () => {
    const flipped = { uiMultiplier: 2n * WAD, newUIMultiplier: 2n * WAD, effectiveAt: T - 601n }
    expect(await price({ ...flipped, updatedAt: T - 600n })).toMatchObject({ kind: 'fresh', basis: 'within_24h' })
  })

  it('refuses a token whose pending multiplier differs from the current one with nothing scheduled', async () => {
    expect(await price({ newUIMultiplier: 2n * WAD })).toEqual(refusal('multiplier_change'))
  })

  it('refuses with upstream_error on a failed read, a wrong chain, a wrong block or an empty pool', async () => {
    expect(await price({ failOn: 'multicall' })).toEqual(refusal('upstream_error'))
    expect(await price({ failOn: 'getBlock' })).toEqual(refusal('upstream_error'))
    expect(await price({ chainId: 84532 })).toEqual(refusal('upstream_error'))
    expect(await price({ blockNumberReturned: BLOCK + 1n })).toEqual(refusal('upstream_error'))
    expect(await price({ sqrtPriceX96: 0n })).toEqual(refusal('upstream_error'))
  })

  it('refuses a listed token paired with a feed we did not pin', async () => {
    const forged = { ...stock, feed: (LAUNCH_STOCKS[0] as Stock).feed }
    expect(await readGiftPrice(priceClient(priceWorld()), forged, BLOCK)).toEqual(refusal('upstream_error'))
  })

  it('hands the raw inputs to callers that need to show them', async () => {
    const inputs = await readPriceInputs(priceClient(priceWorld({ sqrtPriceX96: 1n << 95n })), stock, BLOCK)
    expect(inputs).toEqual({
      blockNumber: BLOCK,
      blockTimestamp: T,
      answer: HUNDRED_DOLLARS,
      updatedAt: T - 600n,
      sequencerAnswer: 0n,
      sequencerStartedAt: T - 1_000_000n,
      poolMidUsd8: 40_000_000_000n,
      uiMultiplier: WAD,
      newUIMultiplier: WAD,
      effectiveAt: 0n,
    })
  })
})

// A chain whose blocks are dated by `timeOf`, so the search runs on timestamps exactly as it would on Base.
function clockClient(timeOf: (block: bigint) => bigint, reads: bigint[] = [], answerFor = (block: bigint) => block) {
  const fake = {
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      reads.push(blockNumber)
      return { number: answerFor(blockNumber), timestamp: timeOf(blockNumber) }
    },
  }
  return fake as unknown as Pick<MainnetReader, 'getBlock'>
}

describe('firstBlockAtOrAfter', () => {
  // Gaps of 4 and 13 seconds, never Base's 2, so nothing can lean on a block time.
  const uneven = (block: bigint) => 10n * block + 3n * (block % 3n)
  // Five blocks in every second, as Base runs on 19 November: neighbours often share a timestamp.
  const fivePerSecond = (block: bigint) => 1_700_000_000n + block / 5n
  const UP_TO = 60_000_000n

  it.each([
    ['uneven blocks', uneven],
    ['five blocks a second', fivePerSecond],
  ])('matches a block by block scan for every second across the last 400 %s', async (_, timeOf) => {
    const upTo = { number: UP_TO, timestamp: timeOf(UP_TO) }
    for (let time = timeOf(UP_TO - 400n); time <= upTo.timestamp; time += 1n) {
      let expected = UP_TO
      while (timeOf(expected - 1n) >= time) expected -= 1n
      expect(await firstBlockAtOrAfter(clockClient(timeOf), time, upTo)).toBe(expected)
    }
  })

  it('takes about 24 reads for an answer 96 hours old at five blocks a second, and one when the upper block is dated at the time', async () => {
    const reads: bigint[] = []
    const upTo = { number: UP_TO, timestamp: fivePerSecond(UP_TO) }
    expect(await firstBlockAtOrAfter(clockClient(fivePerSecond, reads), upTo.timestamp - 345_600n, upTo)).toBe(UP_TO - 1_728_000n)
    expect(reads.length).toBeLessThanOrEqual(24)
    const once: bigint[] = []
    const first = { number: 5n * 1_000n, timestamp: fivePerSecond(5n * 1_000n) }
    expect(await firstBlockAtOrAfter(clockClient(fivePerSecond, once), first.timestamp, first)).toBe(first.number)
    expect(once).toEqual([first.number - 1n])
  })

  it('throws for an upper block dated before the time, no block dated before it back to block 0, or an answer for another block', async () => {
    const upTo = { number: UP_TO, timestamp: uneven(UP_TO) }
    await expect(firstBlockAtOrAfter(clockClient(uneven), upTo.timestamp + 1n, upTo)).rejects.toThrow(RangeError)
    await expect(firstBlockAtOrAfter(clockClient(uneven), 0n, { number: 5n, timestamp: 50n })).rejects.toThrow('No block is dated before')
    await expect(firstBlockAtOrAfter(clockClient(() => T), T - 600n, { number: UP_TO, timestamp: T })).rejects.toThrow('No block is dated before')
    const shifted = clockClient(uneven, [], (block) => block + 1n)
    await expect(firstBlockAtOrAfter(shifted, upTo.timestamp - 600n, upTo)).rejects.toThrow('different block')
  })
})

describe('readCreationPrice', () => {
  const CREATED = 58_300_000n
  const LATEST = CREATED + 2_000n
  // Base's 2 second blocks, the creation block dated T, the answer dated T - 600 in block CREATED - 300.
  const timeOf = (block: bigint) => T - 2n * (CREATED - block)
  const FEED_BLOCK = CREATED - 300n

  type Timeline = {
    multiplierAt: (block: bigint) => bigint
    updatedAt: bigint
    /** From this block on the feed answers `answer` dated at that block's own time, as a fresh round would. */
    update?: { block: bigint; answer: bigint }
    /** A change scheduled through the standard setter, in force from this time on. */
    scheduled?: { effectiveAt: bigint; to: bigint }
    failOn?: 'search' | 'multiplier'
    /** The node's latest block, when a test needs more time to have passed than LATEST gives. */
    latest?: bigint
    multiplierReads: bigint[]
    feedReads: bigint[]
    getBlocks: bigint[]
  }

  function timelineClient(t: Timeline): MainnetReader {
    const multiplierAt = (block: bigint) =>
      t.scheduled !== undefined && timeOf(block) >= t.scheduled.effectiveAt ? t.scheduled.to : t.multiplierAt(block)
    const round = (block: bigint) =>
      t.update !== undefined && block >= t.update.block
        ? [7n, t.update.answer, timeOf(t.update.block), timeOf(t.update.block), 7n]
        : [7n, HUNDRED_DOLLARS, t.updatedAt, t.updatedAt, 7n]
    const fake = {
      getChainId: async () => BASE_MAINNET_CHAIN_ID,
      getBlockNumber: async () => t.latest ?? LATEST,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
        t.getBlocks.push(blockNumber)
        if (t.failOn === 'search' && blockNumber !== CREATED) throw new Error('missing trie node')
        return { number: blockNumber, timestamp: timeOf(blockNumber) }
      },
      multicall: async ({ contracts, blockNumber }: { contracts: Array<{ address: string; functionName: string }>; blockNumber: bigint }) => {
        if (contracts.length === 1 && contracts[0]?.functionName === 'uiMultiplier') {
          t.multiplierReads.push(blockNumber)
          if (t.failOn === 'multiplier') throw new Error('missing trie node')
          return [multiplierAt(blockNumber)]
        }
        if (contracts.length === 1) {
          t.feedReads.push(blockNumber)
          return [round(blockNumber)]
        }
        const now = multiplierAt(blockNumber)
        return contracts.map((c) => {
          if (c.functionName === 'slot0') return [1n << 96n, 0, 0, 1, 1, true]
          // The instant setter leaves effectiveAt at 0 and the pending view equal to the live one; a scheduled
          // change shows its new value in the pending view and its time in effectiveAt.
          if (c.functionName === 'uiMultiplier') return now
          if (c.functionName === 'newUIMultiplier') return t.scheduled?.to ?? now
          if (c.functionName === 'effectiveAt') return t.scheduled?.effectiveAt ?? 0n
          if (c.address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, T - 1_000_000n, T, 1n]
          return round(blockNumber)
        })
      },
    }
    return fake as unknown as MainnetReader
  }

  const timeline = (more: Partial<Timeline> = {}): Timeline => ({
    multiplierAt: () => WAD,
    updatedAt: T - 600n,
    multiplierReads: [],
    feedReads: [],
    getBlocks: [],
    ...more,
  })
  const splitAt = (block: bigint) => (at: bigint) => (at >= block ? 2n * WAD : WAD)

  it('prices an answer whose multiplier never changed, reading it at the block before the one the answer is dated in', async () => {
    const t = timeline()
    expect(await readCreationPrice(timelineClient(t), stock, CREATED)).toEqual({
      kind: 'fresh',
      answer: HUNDRED_DOLLARS,
      updatedAt: T - 600n,
      basis: 'within_24h',
      blockTimestamp: T,
      feedBlock: FEED_BLOCK,
    })
    expect(t.multiplierReads).toEqual([FEED_BLOCK - 1n])
  })

  it('an instant 2-for-1 after the answer was made: readGiftPrice still prices it, readCreationPrice never uses that answer', async () => {
    const t = timeline({ multiplierAt: splitAt(CREATED - 100n) })
    expect(await readGiftPrice(timelineClient(t), stock, CREATED)).toMatchObject({ kind: 'fresh', answer: HUNDRED_DOLLARS })
    expect(await readCreationPrice(timelineClient(t), stock, CREATED)).toEqual(refusal('price_pending'))
  })

  it('an instant 2-for-1 between the quote and the creation block, the feed updating 3 blocks later: priced at that new answer', async () => {
    const t = timeline({ multiplierAt: splitAt(CREATED - 100n), update: { block: CREATED + 3n, answer: 2n * HUNDRED_DOLLARS } })
    expect(await readCreationPrice(timelineClient(t), stock, CREATED)).toEqual({
      kind: 'fresh',
      answer: 2n * HUNDRED_DOLLARS,
      updatedAt: timeOf(CREATED + 3n),
      basis: 'first_price_after_change',
      blockTimestamp: timeOf(CREATED + 3n),
      feedBlock: CREATED + 3n,
      priceBlock: CREATED + 3n,
    })
    // A halving search over the 2,000 blocks to the latest one, reading only the feed, never guessing a block.
    expect(t.feedReads.length).toBeLessThanOrEqual(1 + 11)
    expect(t.feedReads[0]).toBe(LATEST)
    expect(t.multiplierReads).toEqual([FEED_BLOCK - 1n, CREATED + 2n])
  })

  it('price_pending: the feed has not been updated since the change, up to the latest block', async () => {
    const t = timeline({ multiplierAt: splitAt(CREATED - 100n), update: { block: CREATED - 200n, answer: HUNDRED_DOLLARS } })
    expect(await readCreationPrice(timelineClient(t), stock, CREATED)).toEqual(refusal('price_pending'))
    expect(t.feedReads).toEqual([LATEST])
  })

  it('price_never_came: a feed still silent more than 7 days after an instant change, and price_pending at exactly 7 days', async () => {
    // 2 second blocks: 302,400 blocks after the creation block is exactly 604,800 s later.
    const silent = (latest: bigint) => timeline({ multiplierAt: splitAt(CREATED - 100n), latest })
    expect(await readCreationPrice(timelineClient(silent(CREATED + 302_400n)), stock, CREATED)).toEqual(refusal('price_pending'))
    expect(await readCreationPrice(timelineClient(silent(CREATED + 302_401n)), stock, CREATED)).toEqual(refusal('price_never_came'))
  })

  it('the 7 days count from when a scheduled change took force, not from creation, and never before it has', async () => {
    // In force 1,000 blocks (2,000 s) after creation, with no feed answer since.
    const effectiveAt = timeOf(CREATED + 1_000n)
    const scheduled = (latest: bigint) => timeline({ scheduled: { effectiveAt, to: 2n * WAD }, latest })
    expect(await readCreationPrice(timelineClient(scheduled(CREATED + 302_401n)), stock, CREATED)).toEqual(refusal('price_pending'))
    expect(await readCreationPrice(timelineClient(scheduled(CREATED + 1_000n + 302_401n)), stock, CREATED)).toEqual(
      refusal('price_never_came'),
    )
    // A change scheduled past the latest block has not happened, however long ago the gift was made.
    const farOff = timeline({ scheduled: { effectiveAt: timeOf(CREATED + 900_000n), to: 2n * WAD }, latest: CREATED + 800_000n })
    expect(await readCreationPrice(timelineClient(farOff), stock, CREATED)).toEqual(refusal('price_pending'))
  })

  it('a node behind the creation block can only say price_pending', async () => {
    const t = timeline({ multiplierAt: splitAt(CREATED - 100n), latest: CREATED - 1n })
    expect(await readCreationPrice(timelineClient(t), stock, CREATED)).toEqual(refusal('price_pending'))
  })

  it('a scheduled change in force after creation: an answer in the same second does not count, the next one does', async () => {
    // In force from block CREATED + 10; the feed answers in that very block, then again 2 blocks on.
    const effectiveAt = timeOf(CREATED + 10n)
    const sameSecond = timeline({ scheduled: { effectiveAt, to: 2n * WAD }, update: { block: CREATED + 10n, answer: 2n * HUNDRED_DOLLARS } })
    expect(await readCreationPrice(timelineClient(sameSecond), stock, CREATED)).toEqual(refusal('price_pending'))
    const next = timeline({ scheduled: { effectiveAt, to: 2n * WAD }, update: { block: CREATED + 12n, answer: 2n * HUNDRED_DOLLARS } })
    expect(await readCreationPrice(timelineClient(next), stock, CREATED)).toMatchObject({
      kind: 'fresh',
      answer: 2n * HUNDRED_DOLLARS,
      basis: 'first_price_after_change',
      priceBlock: CREATED + 12n,
    })
    const notYet = timeline({ scheduled: { effectiveAt: timeOf(LATEST + 1n), to: 2n * WAD } })
    expect(await readCreationPrice(timelineClient(notYet), stock, CREATED)).toEqual(refusal('price_pending'))
  })

  it('the block found is judged by every rule: a second change inside the block of that answer is refused there, with the block', async () => {
    const twice = (at: bigint) => (at >= CREATED + 3n ? 4n * WAD : at >= CREATED - 100n ? 2n * WAD : WAD)
    const t = timeline({ multiplierAt: twice, update: { block: CREATED + 3n, answer: 2n * HUNDRED_DOLLARS } })
    expect(await readCreationPrice(timelineClient(t), stock, CREATED)).toEqual({
      kind: 'refuse',
      reason: 'multiplier_change',
      feedBlock: CREATED + 3n,
      priceBlock: CREATED + 3n,
    })
  })

  it('refuses a change inside the very block the answer is dated in, and accepts one in the block before', async () => {
    expect(await readCreationPrice(timelineClient(timeline({ multiplierAt: splitAt(FEED_BLOCK) })), stock, CREATED)).toMatchObject({
      kind: 'refuse',
      reason: 'price_pending',
    })
    expect(await readCreationPrice(timelineClient(timeline({ multiplierAt: splitAt(FEED_BLOCK - 1n) })), stock, CREATED)).toMatchObject({
      kind: 'fresh',
      feedBlock: FEED_BLOCK,
    })
  })

  it('finds the first block after an answer dated between two blocks', async () => {
    const t = timeline({ updatedAt: T - 601n })
    expect(await readCreationPrice(timelineClient(t), stock, CREATED)).toMatchObject({ kind: 'fresh', feedBlock: FEED_BLOCK })
  })

  it("keeps judgeGiftPrice's refusal and searches nothing when the answer is stale", async () => {
    const t = timeline({ updatedAt: T - 345_601n, multiplierAt: splitAt(CREATED - 100n) })
    expect(await readCreationPrice(timelineClient(t), stock, CREATED)).toEqual(refusal('stale'))
    expect([t.getBlocks, t.multiplierReads]).toEqual([[CREATED], []])
  })

  it('refuses with upstream_error when the search or the multiplier read fails', async () => {
    expect(await readCreationPrice(timelineClient(timeline({ failOn: 'search' })), stock, CREATED)).toEqual(refusal('upstream_error'))
    expect(await readCreationPrice(timelineClient(timeline({ failOn: 'multiplier' })), stock, CREATED)).toEqual(refusal('upstream_error'))
  })
})

describe('poolAgrees', () => {
  it('holds C24 at 500 bps by default and any tighter limit it is given', () => {
    expect(poolAgrees(10_500_000_000n, HUNDRED_DOLLARS)).toBe(true)
    expect(poolAgrees(10_500_000_001n, HUNDRED_DOLLARS)).toBe(false)
    expect(poolAgrees(10_475_000_000n, HUNDRED_DOLLARS, 475n)).toBe(true)
    expect(poolAgrees(10_475_000_001n, HUNDRED_DOLLARS, 475n)).toBe(false)
    expect(poolAgrees(9_525_000_000n, HUNDRED_DOLLARS, 475n)).toBe(true)
  })
})

describe('poolGapBps', () => {
  it('rounds the gap up to whole basis points', () => {
    expect(poolGapBps(10_500_000_000n, HUNDRED_DOLLARS)).toBe(500n)
    expect(poolGapBps(10_500_000_001n, HUNDRED_DOLLARS)).toBe(501n)
    expect(poolGapBps(9_999_000_000n, HUNDRED_DOLLARS)).toBe(1n)
    expect(poolGapBps(HUNDRED_DOLLARS, HUNDRED_DOLLARS)).toBe(0n)
    expect(() => poolGapBps(1n, 0n)).toThrow(RangeError)
  })
})

describe('giftValueUsd8', () => {
  it('is raw amount times answer over 1e8, rounded down, with no multiplier applied', () => {
    expect(giftValueUsd8(100_000_000n, 16_055_910_525n)).toBe(16_055_910_525n)
    expect(giftValueUsd8(50_000_000n, 16_055_910_525n)).toBe(8_027_955_262n)
    // 6,197,450 x 16,055,910,525 = 99,505,702,683,161,250; over 1e8 that is $9.95057026 after rounding down.
    expect(giftValueUsd8(6_197_450n, 16_055_910_525n)).toBe(995_057_026n)
    expect(giftValueUsd8(1n, 99_999_999n)).toBe(0n)
    expect(giftValueUsd8(0n, HUNDRED_DOLLARS)).toBe(0n)
  })

  it('refuses a negative amount or a non-positive answer', () => {
    expect(() => giftValueUsd8(-1n, HUNDRED_DOLLARS)).toThrow(RangeError)
    expect(() => giftValueUsd8(1n, 0n)).toThrow(RangeError)
  })
})
