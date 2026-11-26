// Not covered here: real chains. Fake clients answer every read, so this file proves the creation-block
// search at its boundaries, the value arithmetic and the cap boundaries, not that a public RPC keeps old state
// or what a stock costs today. prove-gate-reads finds real Sepolia gifts' blocks and prices made-up gifts on
// mainnet.
import {
  ContractFunctionExecutionError,
  ContractFunctionZeroDataError,
  getAddress,
  type Address,
} from 'viem'
import { describe, expect, it } from 'vitest'
import { BASE_MAINNET_CHAIN_ID, type MainnetReader } from '../src/aero.ts'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { SEPOLIA_TEST_TOKENS } from '../src/gateTokens.ts'
import { BASE_SEQUENCER_UPTIME_FEED } from '../src/price.ts'
import { LAUNCH_STOCKS, type Stock } from '../src/stocks.ts'
import {
  capsDecision,
  DROP_CAP_USD8,
  giftCreationBlock,
  giftValue,
  PERSONAL_GIFT_CAP_USD8,
  SPONSOR_GAS_FLOOR_USD8,
  type CreationBlockReader,
  type PricedGift,
} from '../src/value.ts'

const SEPOLIA = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const DEPLOY = 59_416_027n
const FROM = 59_415_901n
const LATEST = 60_426_857n

type SearchWorld = {
  createdAt: Record<string, bigint>
  logsMissing?: bigint[]
  logAddress?: Address
  failAt?: bigint
  reads: bigint[]
}

// nextGiftId at block B is 1 plus every gift created at or before B, as the vault counts. Before DEPLOY the
// address has no code, so the read fails the way viem reports an empty answer.
function searchClient(w: SearchWorld): CreationBlockReader {
  const nextGiftIdAt = (block: bigint) =>
    1n + BigInt(Object.values(w.createdAt).filter((created) => created <= block).length)
  const fake = {
    getBlockNumber: async () => LATEST,
    readContract: async ({ blockNumber }: { blockNumber: bigint }) => {
      w.reads.push(blockNumber)
      if (blockNumber === w.failAt) throw new Error('missing trie node')
      if (blockNumber < DEPLOY) {
        throw new ContractFunctionExecutionError(new ContractFunctionZeroDataError({ functionName: 'nextGiftId' }), {
          abi: giftVaultAbi,
          functionName: 'nextGiftId',
          contractAddress: vault,
        })
      }
      return nextGiftIdAt(blockNumber)
    },
    getContractEvents: async ({ fromBlock, toBlock, args }: { fromBlock: bigint; toBlock: bigint; args: { giftId: bigint } }) => {
      const created = w.createdAt[String(args.giftId)]
      if (created === undefined || created < fromBlock || created > toBlock) return []
      if (w.logsMissing?.includes(args.giftId) === true) return []
      return [{ address: w.logAddress ?? vault, args: { giftId: args.giftId }, blockNumber: created, removed: false }]
    },
  }
  return fake as unknown as CreationBlockReader
}

const search = (w: SearchWorld, giftId: bigint, fromBlock = FROM) =>
  giftCreationBlock(searchClient(w), vault, giftId, fromBlock)
const searchWorld = (createdAt: Record<string, bigint>, more: Partial<SearchWorld> = {}): SearchWorld => ({
  createdAt,
  reads: [],
  ...more,
})

describe('giftCreationBlock', () => {
  const gifts = { '1': DEPLOY + 10n, '2': 60_000_000n, '3': 60_000_001n, '4': LATEST }

  it('finds the exact block each gift was created in, including two in neighbouring blocks', async () => {
    expect(await search(searchWorld(gifts), 2n)).toBe(60_000_000n)
    expect(await search(searchWorld(gifts), 3n)).toBe(60_000_001n)
    expect(await search(searchWorld(gifts), 1n)).toBe(DEPLOY + 10n)
  })

  it('finds a gift created in the latest block', async () => {
    expect(await search(searchWorld(gifts), 4n)).toBe(LATEST)
  })

  it('reads before the vault existed as "no gift yet", so a record block 126 blocks early still works', async () => {
    const w = searchWorld(gifts)
    expect(await search(w, 1n, FROM)).toBe(DEPLOY + 10n)
    expect(w.reads).toContain(FROM)
  })

  it('takes about log2 of the range in reads', async () => {
    const w = searchWorld(gifts)
    await search(w, 2n)
    // Latest, fromBlock, then a halving search over about a million blocks.
    expect(w.reads.length).toBeLessThanOrEqual(2 + 21)
    expect(w.reads.slice(0, 2)).toEqual([LATEST, FROM])
  })

  it('returns fromBlock for a gift created in the first block searched, without searching', async () => {
    const w = searchWorld({ ...gifts, '2': 60_000_000n })
    expect(await search(w, 2n, 60_000_000n)).toBe(60_000_000n)
    expect(w.reads).toEqual([LATEST, 60_000_000n])
  })

  it('throws when fromBlock is after the gift, because the first block searched has no GiftCreated for it', async () => {
    await expect(search(searchWorld(gifts), 2n, 60_000_005n)).rejects.toThrow('No GiftCreated log for gift 2')
  })

  it('throws when the GiftCreated log is missing from the block the search found', async () => {
    await expect(search(searchWorld(gifts, { logsMissing: [3n] }), 3n)).rejects.toThrow('No GiftCreated log')
  })

  it('throws when the only log in that block comes from another address', async () => {
    const other = getAddress('0x000000000000000000000000000000000000beef')
    await expect(search(searchWorld(gifts, { logAddress: other }), 2n)).rejects.toThrow('No GiftCreated log')
  })

  it('throws for a gift not created by the latest block, and for gift id 0', async () => {
    await expect(search(searchWorld(gifts), 5n)).rejects.toThrow('does not exist')
    await expect(search(searchWorld(gifts), 0n)).rejects.toThrow(RangeError)
  })

  it('throws for a fromBlock after the latest block', async () => {
    await expect(search(searchWorld(gifts), 2n, LATEST + 1n)).rejects.toThrow(RangeError)
  })

  it('throws, rather than guessing, when a read fails for any reason other than no code', async () => {
    await expect(search(searchWorld(gifts, { failAt: FROM }), 2n)).rejects.toThrow('missing trie node')
  })
})

const stock = (ticker: string) => LAUNCH_STOCKS.find((s) => s.ticker === ticker) as Stock
const NVDA = stock('NVDA')
const TSLA = stock('TSLA')
const MAINNET_LATEST = 59_084_777n
const CREATED = 58_000_000n
const T = 2_000_000_000n
const WAD = 10n ** 18n

type PriceWorld = {
  chainId: number
  answers: Record<string, bigint>
  updatedAt: bigint
  uiMultiplier: bigint
  /** From this block on the token reads twice uiMultiplier, as after an instant 2-for-1. */
  splitFrom?: bigint
  /** From this block on every feed answers twice its price, dated at that block's own time. */
  answersDoubleFrom?: bigint
  failLatest?: boolean
  priceBlocks: bigint[]
}

// Mainnet blocks are 2 seconds apart and dated T at both blocks a gift is priced at, the creation block and
// the latest one the stand-ins use.
const mainnetTime = (block: bigint) => (block === MAINNET_LATEST ? T : T - 2n * (CREATED - block))

// Every stock's pool sits at the feed's price, its sequencer has been up for days and nothing is scheduled.
function priceClient(w: PriceWorld): MainnetReader {
  const multiplierAt = (block: bigint) => (w.splitFrom !== undefined && block >= w.splitFrom ? 2n * w.uiMultiplier : w.uiMultiplier)
  const fake = {
    getChainId: async () => w.chainId,
    getBlockNumber: async () => {
      if (w.failLatest === true) throw new Error('The request took too long to respond.')
      return MAINNET_LATEST
    },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: mainnetTime(blockNumber) }),
    multicall: async ({ contracts, blockNumber }: { contracts: Array<{ address: string; functionName: string }>; blockNumber: bigint }) => {
      w.priceBlocks.push(blockNumber)
      const feed = contracts[0]?.address ?? ''
      const doubled = w.answersDoubleFrom !== undefined && blockNumber >= w.answersDoubleFrom
      const answer = (w.answers[feed] ?? 0n) * (doubled ? 2n : 1n)
      const updatedAt = doubled ? mainnetTime(w.answersDoubleFrom ?? 0n) : w.updatedAt
      return contracts.map((c) => {
        if (c.functionName === 'slot0') return [sqrtPriceAt(answer), 0, 0, 1, 1, true]
        if (c.functionName === 'uiMultiplier' || c.functionName === 'newUIMultiplier') return multiplierAt(blockNumber)
        if (c.functionName === 'effectiveAt') return 0n
        if (c.address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, T - 1_000_000n, T, 1n]
        return [7n, answer, updatedAt, updatedAt, 7n]
      })
    },
  }
  return fake as unknown as MainnetReader
}

// Any pool price within 5% of the answer is enough, because these answers are fresh within 24 hours.
function sqrtPriceAt(answer: bigint): bigint {
  if (answer <= 0n) return 1n
  const target = ((10n ** 10n) << 192n) / answer
  let x = target
  let y = (x + 1n) / 2n
  while (y < x) {
    x = y
    y = (x + target / x) / 2n
  }
  return x
}

const NVDA_USD8 = 16_000_000_000n
const TSLA_USD8 = 38_227_500_000n
const priceWorld = (more: Partial<PriceWorld> = {}): PriceWorld => ({
  chainId: BASE_MAINNET_CHAIN_ID,
  answers: { [NVDA.feed]: NVDA_USD8, [TSLA.feed]: TSLA_USD8 },
  updatedAt: T - 600n,
  uiMultiplier: WAD,
  priceBlocks: [],
  ...more,
})
const value = (w: PriceWorld, chainId: number, token: Address, amountPerSlot: bigint, slots = 1) =>
  giftValue({ chainId, mainnetClient: priceClient(w) }, { token, amountPerSlot, slots }, CREATED)

describe('giftValue', () => {
  // The answer is dated T - 600, so on 2 second blocks it falls in block CREATED - 300.
  const FEED_BLOCK = CREATED - 300n

  it("prices a mainnet gift's own stock at its creation block, its multiplier checked where the answer was made", async () => {
    const w = priceWorld()
    expect(await value(w, BASE_MAINNET_CHAIN_ID, NVDA.token, 50_000_000n)).toEqual({
      kind: 'priced',
      perSlotUsd8: 8_000_000_000n,
      totalUsd8: 8_000_000_000n,
      basis: 'within_24h',
      feedBlock: FEED_BLOCK,
    })
    expect(w.priceBlocks).toEqual([CREATED, FEED_BLOCK - 1n])
  })

  it('a $200 personal gift made after an instant 2-for-1, before the feed updates, is pending, never priced at the old answer', async () => {
    // 0.625 NVDA is $100 at the old answer; after the token doubled its multiplier it is worth $200.
    const gift = { token: NVDA.token, amountPerSlot: 62_500_000n, slots: 1 }
    const w = priceWorld({ splitFrom: CREATED - 100n })
    const result = await giftValue({ chainId: BASE_MAINNET_CHAIN_ID, mainnetClient: priceClient(w) }, gift, CREATED)
    expect(result).toEqual({ kind: 'refuse', reason: 'price_refused', detail: 'price_pending' })
    // Without the split the same gift is worth $100, inside the cap, so the old answer would have let it through.
    const unsplit = await giftValue({ chainId: BASE_MAINNET_CHAIN_ID, mainnetClient: priceClient(priceWorld()) }, gift, CREATED)
    expect(unsplit.kind === 'priced' && capsDecision(gift, unsplit)).toEqual({ allowed: true, sponsorGas: true })
  })

  it('the same gift once the feed answers 3 blocks after creation: priced at $200 there, so the personal cap refuses it', async () => {
    const gift = { token: NVDA.token, amountPerSlot: 62_500_000n, slots: 1 }
    const w = priceWorld({ splitFrom: CREATED - 100n, answersDoubleFrom: CREATED + 3n })
    const result = await giftValue({ chainId: BASE_MAINNET_CHAIN_ID, mainnetClient: priceClient(w) }, gift, CREATED)
    expect(result).toEqual({
      kind: 'priced',
      perSlotUsd8: 20_000_000_000n,
      totalUsd8: 20_000_000_000n,
      basis: 'first_price_after_change',
      feedBlock: CREATED + 3n,
      priceBlock: CREATED + 3n,
    })
    expect(result.kind === 'priced' && capsDecision(gift, result)).toEqual({ allowed: false, reason: 'over_personal_cap' })
  })

  it('rounds down, and prices the total from the raw total so it rounds once', async () => {
    const w = priceWorld({ answers: { [NVDA.feed]: 15_991_097_619n } })
    // One raw unit is worth 159.91 of the smallest dollar unit; three are worth 479.73.
    expect(await value(w, BASE_MAINNET_CHAIN_ID, NVDA.token, 1n, 3)).toMatchObject({ perSlotUsd8: 159n, totalUsd8: 479n })
  })

  it("never multiplies by the token's multiplier again", async () => {
    const doubled = await value(priceWorld({ uiMultiplier: 2n * WAD }), BASE_MAINNET_CHAIN_ID, NVDA.token, 100_000_000n)
    expect(doubled).toMatchObject({ perSlotUsd8: NVDA_USD8, totalUsd8: NVDA_USD8 })
  })

  it('not_a_launch_stock: a mainnet token that is not one of the ten', async () => {
    expect(await value(priceWorld(), BASE_MAINNET_CHAIN_ID, SEPOLIA_TEST_TOKENS.moistc, 1n)).toMatchObject({
      kind: 'refuse',
      reason: 'not_a_launch_stock',
    })
  })

  it('price_refused: the feed is stale at the creation block, with the reason as detail', async () => {
    const w = priceWorld({ updatedAt: T - 345_601n })
    expect(await value(w, BASE_MAINNET_CHAIN_ID, NVDA.token, 1n)).toEqual({
      kind: 'refuse',
      reason: 'price_refused',
      detail: 'stale',
    })
  })

  it('price_refused: the price client is not on Base mainnet', async () => {
    expect(await value(priceWorld({ chainId: SEPOLIA }), BASE_MAINNET_CHAIN_ID, NVDA.token, 1n)).toEqual({
      kind: 'refuse',
      reason: 'price_refused',
      detail: 'upstream_error',
    })
  })

  it("testnet_stand_in: Sepolia's MOISTc is priced as NVDA and MOISTBc as TSLA, at the latest mainnet block", async () => {
    const w = priceWorld()
    expect(await value(w, SEPOLIA, SEPOLIA_TEST_TOKENS.moistc, 100_000_000n, 2)).toEqual({
      kind: 'priced',
      perSlotUsd8: NVDA_USD8,
      totalUsd8: 2n * NVDA_USD8,
      basis: 'testnet_stand_in',
    })
    expect(await value(w, SEPOLIA, SEPOLIA_TEST_TOKENS.moistbc, 100_000_000n)).toMatchObject({
      perSlotUsd8: TSLA_USD8,
      basis: 'testnet_stand_in',
    })
    expect(w.priceBlocks).toEqual([MAINNET_LATEST, MAINNET_LATEST])
  })

  it('not_a_launch_stock: any other token on Sepolia, including a mainnet stock address', async () => {
    expect(await value(priceWorld(), SEPOLIA, NVDA.token, 1n)).toMatchObject({ reason: 'not_a_launch_stock' })
  })

  it('not_a_launch_stock: a chain that is neither Base mainnet nor Base Sepolia', async () => {
    expect(await value(priceWorld(), 1, NVDA.token, 1n)).toMatchObject({ reason: 'not_a_launch_stock' })
  })

  it('price_refused: the latest mainnet block cannot be read for a stand-in', async () => {
    expect(await value(priceWorld({ failLatest: true }), SEPOLIA, SEPOLIA_TEST_TOKENS.moistc, 1n)).toEqual({
      kind: 'refuse',
      reason: 'price_refused',
      detail: 'upstream_error',
    })
  })

  it('throws for an amount or slot count the vault never stores', async () => {
    await expect(value(priceWorld(), BASE_MAINNET_CHAIN_ID, NVDA.token, 0n)).rejects.toThrow(RangeError)
    await expect(value(priceWorld(), BASE_MAINNET_CHAIN_ID, NVDA.token, 1n, 0)).rejects.toThrow(RangeError)
    await expect(value(priceWorld(), BASE_MAINNET_CHAIN_ID, NVDA.token, 1n, 501)).rejects.toThrow(RangeError)
  })
})

describe('capsDecision', () => {
  const priced = (totalUsd8: bigint, perSlotUsd8 = totalUsd8): PricedGift => ({
    kind: 'priced',
    perSlotUsd8,
    totalUsd8,
    basis: 'within_24h',
  })

  it('names the caps as decided: $105 personal, $1,050 drop, $0.50 per slot for gas', () => {
    expect(PERSONAL_GIFT_CAP_USD8).toBe(105n * 100_000_000n)
    expect(DROP_CAP_USD8).toBe(1_050n * 100_000_000n)
    expect(SPONSOR_GAS_FLOOR_USD8).toBe(50_000_000n)
  })

  it('a personal gift of exactly $105.00 is allowed; one unit more is over_personal_cap', () => {
    expect(capsDecision({ slots: 1 }, priced(10_500_000_000n))).toEqual({ allowed: true, sponsorGas: true })
    expect(capsDecision({ slots: 1 }, priced(10_500_000_001n))).toEqual({ allowed: false, reason: 'over_personal_cap' })
  })

  it('a drop of exactly $1,050.00 is allowed; one unit more is over_drop_cap', () => {
    expect(capsDecision({ slots: 500 }, priced(105_000_000_000n, 210_000_000n))).toEqual({ allowed: true, sponsorGas: true })
    expect(capsDecision({ slots: 500 }, priced(105_000_000_001n, 210_000_000n))).toEqual({
      allowed: false,
      reason: 'over_drop_cap',
    })
  })

  it('a two-slot drop over $100 is held to the drop cap, not the personal one', () => {
    expect(capsDecision({ slots: 2 }, priced(15_000_000_000n, 7_500_000_000n))).toEqual({ allowed: true, sponsorGas: true })
  })

  it('pays gas for a slot worth exactly $0.50; one unit less does not', () => {
    expect(capsDecision({ slots: 2 }, priced(100_000_000n, 50_000_000n))).toEqual({ allowed: true, sponsorGas: true })
    expect(capsDecision({ slots: 2 }, priced(99_999_998n, 49_999_999n))).toEqual({ allowed: true, sponsorGas: false })
    expect(capsDecision({ slots: 1 }, priced(49_999_999n))).toEqual({ allowed: true, sponsorGas: false })
  })

  it('a 500-slot drop of a tiny amount is allowed with no gas paid', () => {
    expect(capsDecision({ slots: 500 }, priced(500n * 160n, 160n))).toEqual({ allowed: true, sponsorGas: false })
  })

  it('throws for a refused value, so it can never read as allowed', () => {
    const refused = { kind: 'refuse', reason: 'price_refused', detail: 'stale' } as unknown as PricedGift
    expect(() => capsDecision({ slots: 1 }, refused)).toThrow(TypeError)
    expect(() => capsDecision({ slots: 0 }, priced(1n))).toThrow(RangeError)
  })
})
