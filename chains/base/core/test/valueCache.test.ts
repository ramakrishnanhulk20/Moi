// Not covered here: a real archive node, Chainlink or Upstash. Fakes stand in for the gift's network, Base
// mainnet's price reads and the store's Redis, while the real valueCache.ts, value.ts, price.ts and store.ts code
// runs over them. So this file proves which verdicts are stored, which are not, how a stored one is read back,
// and that the keeper refunds a gift priced after a multiplier change, not that a production RPC serves state
// from the creation block or from the block a feed answer is dated in; that is a launch check.
import { encodeAbiParameters, encodeEventTopics, getAddress, zeroAddress, type Address, type Hash } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base as baseChain } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import type { MainnetReader } from '../src/aero.ts'
import { loadMainnetDeployment } from '../src/deployment.ts'
import { SEPOLIA_TEST_TOKENS } from '../src/gateTokens.ts'
import { runKeeper, type KeeperDeps } from '../src/keeper.ts'
import { BASE_SEQUENCER_UPTIME_FEED } from '../src/price.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import { SCRIPTS, type Store, type StoreRedis } from '../src/store.ts'
import { cachedGiftValue, type ValueCacheDeps } from '../src/valueCache.ts'
import { GiftState, type Gift } from '../src/vault.ts'

const MAINNET = 8453
const SEPOLIA = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const mainnetRecord = loadMainnetDeployment()
if (mainnetRecord === null) throw new Error('the Base mainnet vault record says the vault is not deployed')
// The keeper's relayer signs only for a vault the registry lists on the chain it sends on, so each chain's cases
// use that chain's own vault.
const vaultFor = (chainId: number): Address => (chainId === MAINNET ? mainnetRecord.vault : vault)
const GIFT_ID = 7n
const DEPLOY = 1_000n
const CREATED = 1_500n
const LATEST = 2_000n
const MAINNET_LATEST = 40_000_000n
const MAINNET_TIME = 1_799_999_000n
const NVDA_USD8 = 16_000_000_000n
const nvda = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')?.token as Address
const unlisted = getAddress('0x00000000000000000000000000000000000a11ce')
const tagOf = (chainId: number) => `moi:t:{g:${chainId}:${vaultFor(chainId).toLowerCase()}:${GIFT_ID}}`

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly sets = new Map<string, Set<string>>()
  failing?: (op: 'get' | 'set', key: string) => boolean
  beforeSet?: (key: string) => void

  get = async (key: string) => {
    if (this.failing?.('get', key) === true) throw new Error('The operation was aborted due to timeout')
    return this.strings.get(key) ?? null
  }

  set = async (key: string, value: string, opts?: { nx?: boolean }) => {
    if (this.failing?.('set', key) === true) throw new Error('The operation was aborted due to timeout')
    this.beforeSet?.(key)
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }

  // Only the scripts the keeper's run needs: its lock, the relayer's day spend, its cursor and below-floor set.
  eval = async (script: string, keys: string[], args: unknown[]) => {
    const [key = ''] = keys
    const argv = args.map(String)
    const [arg = ''] = argv
    switch (script) {
      case SCRIPTS.unlock:
        if (this.strings.get(key) !== arg) return 0
        this.strings.delete(key)
        return 1
      case SCRIPTS.spend:
        this.strings.set(key, (BigInt(this.strings.get(key) ?? '0') + BigInt(arg)).toString())
        return this.strings.get(key)
      case SCRIPTS.cursor:
        if (!this.strings.has(key) || BigInt(arg) > BigInt(this.strings.get(key) ?? '0')) this.strings.set(key, arg)
        return this.strings.get(key)
      case SCRIPTS.floorAdd:
        this.sets.set(key, new Set([...(this.sets.get(key) ?? []), ...argv]))
        return 'recorded'
      case SCRIPTS.floorHas:
        return argv.map((id) => (this.sets.get(key)?.has(id) === true ? 1 : 0))
      default:
        throw new Error('ERR unknown script')
    }
  }

  evalsha = this.eval
}

type World = {
  redis: FakeRedis
  chainId: number
  feedAge: bigint
  /** From this mainnet block on, NVDA reads twice the multiplier, as after an instant 2-for-1. */
  splitFrom?: bigint
  /** From this mainnet block on, NVDA's feed answers twice its price, dated at that block's own time. */
  answersDoubleFrom?: bigint
  priceFails?: boolean
  /** How far the latest mainnet block is dated after the creation block, in seconds. */
  latestAhead?: bigint
  rpcChainId?: number
  priceReads: number
  searches: number
  /** The gift ids the keeper's relayer sent refunds for. */
  refundsSent: bigint[]
}

function world(chainId: number, more: Partial<World> = {}): World {
  return { redis: new FakeRedis(), chainId, feedAge: 600n, priceReads: 0, searches: 0, refundsSent: [], ...more }
}

function depsOf(w: World): ValueCacheDeps {
  const client = {
    getChainId: async () => w.rpcChainId ?? w.chainId,
    getBlockNumber: async () => LATEST,
    readContract: async ({ blockNumber }: { blockNumber?: bigint }) => ((blockNumber ?? LATEST) >= CREATED ? GIFT_ID + 1n : GIFT_ID),
    getContractEvents: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      w.searches += 1
      return CREATED >= fromBlock && CREATED <= toBlock
        ? [{ address: vaultFor(w.chainId), args: { giftId: GIFT_ID }, blockNumber: CREATED, removed: false }]
        : []
    },
  }
  // A mainnet gift is priced at CREATED and a stand-in at MAINNET_LATEST, both dated MAINNET_TIME; the blocks
  // before CREATED are Base's 2 seconds apart.
  const timeOf = (block: bigint) =>
    block === MAINNET_LATEST ? MAINNET_TIME + (w.latestAhead ?? 0n) : MAINNET_TIME - 2n * (CREATED - block)
  const multiplierAt = (block: bigint) => (w.splitFrom !== undefined && block >= w.splitFrom ? 2n * 10n ** 18n : 10n ** 18n)
  const mainnet = {
    getChainId: async () => MAINNET,
    getBlockNumber: async () => MAINNET_LATEST,
    getBlock: async (args?: { blockNumber?: bigint }) => {
      const number = args?.blockNumber ?? MAINNET_LATEST
      return { number, timestamp: timeOf(number) }
    },
    multicall: async ({ contracts, blockNumber }: { contracts: Array<{ address: string; functionName: string }>; blockNumber: bigint }) => {
      w.priceReads += 1
      if (w.priceFails === true) throw new Error('rpc down')
      const doubled = w.answersDoubleFrom !== undefined && blockNumber >= w.answersDoubleFrom
      const updatedAt = doubled ? timeOf(w.answersDoubleFrom ?? 0n) : MAINNET_TIME - w.feedAge
      return contracts.map((c) => {
        if (c.functionName === 'slot0') return [2n ** 96n, 0, 0, 1, 1, true]
        if (c.functionName === 'uiMultiplier' || c.functionName === 'newUIMultiplier') return multiplierAt(blockNumber)
        if (c.functionName === 'effectiveAt') return 0n
        if (c.address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, MAINNET_TIME - 1_000_000n, MAINNET_TIME, 1n]
        return [7n, doubled ? 2n * NVDA_USD8 : NVDA_USD8, updatedAt, updatedAt, 7n]
      })
    },
  } as unknown as MainnetReader
  const store: Store = { redis: w.redis as unknown as StoreRedis, prefix: 'moi:t:' }
  return { store, mainnetClient: mainnet, client: client as unknown as ValueCacheDeps['client'], deployBlock: DEPLOY }
}

const REFUND_HASH: Hash = `0x${'7e'.repeat(32)}`
const GIFT_NOW = 1_800_000_000n
const sender = getAddress('0x874068141B2EC5b49215ec532689fe10091DBdf2')

// One keeper run on Base mainnet over gift 7, expired and open, with the real keeper, relayer and valuation code
// over the same fakes; every other gift id reads as never made. The relayer's sends land at once.
async function keeperRun(w: World) {
  const base = depsOf(w)
  const expired: Gift = {
    token: nvda,
    sender,
    claimKey: getAddress('0x00000000000000000000000000000000000c1a1e'),
    gateToken: zeroAddress,
    amountPerSlot: 1_000_000n,
    gateMin: 0n,
    opensAt: GIFT_NOW - 90_000n,
    expiry: GIFT_NOW - 10n,
    slots: 1,
    claimed: 0,
    state: w.refundsSent.length > 0 ? GiftState.Refunded : GiftState.Open,
    sealedNote: '0x',
  }
  const giftChain = {
    ...base.client,
    chain: { id: MAINNET },
    getBlock: async () => ({ number: LATEST, timestamp: GIFT_NOW }),
    multicall: async ({ contracts }: { contracts: Array<{ args: [bigint] }> }) =>
      contracts.map((c) => (c.args[0] === GIFT_ID ? expired : { ...expired, slots: 0, state: GiftState.None })),
  }
  let pending = 3
  const relayerAccount = privateKeyToAccount(`0x${'66'.repeat(32)}`)
  const relayerClient = {
    chain: baseChain,
    getBlock: async () => ({ number: LATEST, timestamp: GIFT_NOW }),
    getTransactionCount: async () => pending,
    simulateContract: async () => ({}),
    estimateContractGas: async () => 70_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    call: async () => ({ data: encodeAbiParameters([{ type: 'uint256' }], [1_000n]) }),
    waitForTransactionReceipt: async () => ({
      status: 'success',
      blockNumber: LATEST + 1n,
      gasUsed: 60_000n,
      effectiveGasPrice: 6_000_000n,
      l1Fee: 1_000n,
      logs: [
        {
          address: vaultFor(MAINNET),
          topics: encodeEventTopics({ abi: giftVaultAbi, eventName: 'GiftRefunded', args: { giftId: GIFT_ID, sender } }),
          data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint32' }], [expired.amountPerSlot, expired.slots]),
          logIndex: 0,
        },
      ],
    }),
  }
  const walletClient = {
    account: relayerAccount,
    chain: baseChain,
    writeContract: async (p: { args: readonly [bigint] }) => {
      w.refundsSent.push(p.args[0])
      pending += 1
      return REFUND_HASH
    },
  }
  const deps = {
    networks: {
      [MAINNET]: {
        vault: vaultFor(MAINNET),
        deployBlock: DEPLOY,
        client: giftChain,
        relayer: {
          client: relayerClient,
          walletClient,
          store: base.store,
          limits: { maxFeePerGasWei: 500_000_000n, dailyCapWei: 10_000_000_000_000_000n },
          log: () => undefined,
        },
      },
    },
    mainnetClient: base.mainnetClient,
    store: base.store,
    log: () => undefined,
  } as unknown as KeeperDeps
  return runKeeper(deps, { chainId: MAINNET })
}

const giftOf = (token: Address, amountPerSlot = 1_000_000n, slots = 1) => ({ token, amountPerSlot, slots })
const value = (w: World, token: Address, amountPerSlot?: bigint) =>
  cachedGiftValue(depsOf(w), giftOf(token, amountPerSlot), { chainId: w.chainId, vault: vaultFor(w.chainId), giftId: GIFT_ID })

// The answer is dated 600 s before the creation block, so on 2 second blocks it falls in block CREATED - 300.
const FEED_BLOCK = CREATED - 300n

describe('cachedGiftValue on Base mainnet', () => {
  it('values a gift once at its creation block and stores the price with its feed block; the next ask reads no chain', async () => {
    const w = world(MAINNET)
    const first = await value(w, nvda)
    expect(first).toEqual({ kind: 'priced', perSlotUsd8: 160_000_000n, totalUsd8: 160_000_000n, basis: 'within_24h', feedBlock: FEED_BLOCK })
    expect(JSON.parse(w.redis.strings.get(`${tagOf(MAINNET)}:val`) ?? '{}')).toEqual({
      kind: 'priced',
      perSlotUsd8: '160000000',
      totalUsd8: '160000000',
      basis: 'within_24h',
      feedBlock: FEED_BLOCK.toString(),
    })
    w.feedAge = 400_000n
    expect(await value(w, nvda)).toEqual(first)
    // The creation block's reads, then the multiplier at the block before the feed block.
    expect([w.priceReads, w.searches]).toEqual([2, 1])
  })

  it('an instant 2-for-1 between quote and creation: price_pending with nothing stored until the feed answers, then that price for good', async () => {
    const w = world(MAINNET, { splitFrom: CREATED - 100n })
    expect(await value(w, nvda)).toEqual({ kind: 'refuse', reason: 'price_refused', detail: 'price_pending', permanent: false })
    expect(w.redis.strings.has(`${tagOf(MAINNET)}:val`)).toBe(false)
    w.answersDoubleFrom = CREATED + 3n
    const priced = {
      kind: 'priced',
      perSlotUsd8: 320_000_000n,
      totalUsd8: 320_000_000n,
      basis: 'first_price_after_change',
      feedBlock: CREATED + 3n,
      priceBlock: CREATED + 3n,
    }
    expect(await value(w, nvda)).toEqual(priced)
    expect(JSON.parse(w.redis.strings.get(`${tagOf(MAINNET)}:val`) ?? '{}')).toEqual({
      kind: 'priced',
      perSlotUsd8: '320000000',
      totalUsd8: '320000000',
      basis: 'first_price_after_change',
      feedBlock: String(CREATED + 3n),
      priceBlock: String(CREATED + 3n),
    })
    const reads = w.priceReads
    expect(await value(w, nvda)).toEqual(priced)
    expect(w.priceReads).toBe(reads)
  })

  it('the keeper refunds an expired gift priced at the first fair price after a change, at or above the floor', async () => {
    const w = world(MAINNET, { splitFrom: CREATED - 100n })
    const run = await keeperRun(w)
    expect(run).toMatchObject({ ran: true, refunded: [], skipped: [{ giftId: GIFT_ID, reason: 'price_unavailable' }] })
    expect(w.refundsSent).toEqual([])
    w.answersDoubleFrom = CREATED + 3n
    expect(await keeperRun(w)).toMatchObject({ ran: true, refunded: [{ giftId: GIFT_ID, hash: REFUND_HASH }], skipped: [] })
    expect(w.refundsSent).toEqual([GIFT_ID])
    expect(JSON.parse(w.redis.strings.get(`${tagOf(MAINNET)}:val`) ?? '{}')).toMatchObject({ basis: 'first_price_after_change' })
  })

  it('a feed silent 7 days after the change is still pending; a second longer and the gift is never priced, for good', async () => {
    const w = world(MAINNET, { splitFrom: CREATED - 100n, latestAhead: 604_800n })
    expect(await value(w, nvda)).toEqual({ kind: 'refuse', reason: 'price_refused', detail: 'price_pending', permanent: false })
    expect(w.redis.strings.has(`${tagOf(MAINNET)}:val`)).toBe(false)
    w.latestAhead = 604_801n
    const never = { kind: 'refuse', reason: 'price_refused', detail: 'price_never_came', permanent: true }
    expect(await value(w, nvda)).toEqual(never)
    expect(JSON.parse(w.redis.strings.get(`${tagOf(MAINNET)}:val`) ?? '{}')).toEqual({
      kind: 'refuse',
      reason: 'price_refused',
      detail: 'price_never_came',
    })
    // A feed that comes back after the wait was given up changes nothing, and nothing is read again.
    w.answersDoubleFrom = CREATED + 3n
    const reads = w.priceReads
    expect(await value(w, nvda)).toEqual(never)
    expect(w.priceReads).toBe(reads)
  })

  it('the keeper leaves a never-priced gift to its sender and stops valuing it', async () => {
    const w = world(MAINNET, { splitFrom: CREATED - 100n, latestAhead: 604_801n })
    expect(await keeperRun(w)).toMatchObject({ ran: true, refunded: [], skipped: [{ giftId: GIFT_ID, reason: 'price_refused' }] })
    const reads = w.priceReads
    expect(await keeperRun(w)).toMatchObject({ ran: true, refunded: [], skipped: [] })
    expect(w.priceReads).toBe(reads)
    expect(w.refundsSent).toEqual([])
  })

  it('a feed 400,000 s old at creation is a permanent refusal, stored and never valued again', async () => {
    const w = world(MAINNET, { feedAge: 400_000n })
    const refusal = { kind: 'refuse', reason: 'price_refused', detail: 'stale', permanent: true }
    expect(await value(w, nvda)).toEqual(refusal)
    w.feedAge = 60n
    expect(await value(w, nvda)).toEqual(refusal)
    expect(w.priceReads).toBe(1)
  })

  it('a token we do not price is a permanent refusal', async () => {
    const w = world(MAINNET)
    expect(await value(w, unlisted)).toMatchObject({ kind: 'refuse', reason: 'not_a_launch_stock', permanent: true })
    expect(w.redis.strings.has(`${tagOf(MAINNET)}:val`)).toBe(true)
  })

  it('a failed price read is not permanent and is stored nowhere, so the next ask prices the gift', async () => {
    const w = world(MAINNET, { priceFails: true })
    expect(await value(w, nvda)).toEqual({ kind: 'refuse', reason: 'price_refused', detail: 'upstream_error', permanent: false })
    expect(w.redis.strings.has(`${tagOf(MAINNET)}:val`)).toBe(false)
    w.priceFails = false
    expect((await value(w, nvda)).kind).toBe('priced')
    expect(w.searches).toBe(1)
  })
})

describe('cachedGiftValue on Base Sepolia', () => {
  it('a stand-in price and a stand-in price refusal are never stored, because the latest mainnet block moves', async () => {
    const w = world(SEPOLIA)
    expect(await value(w, SEPOLIA_TEST_TOKENS.moistc)).toMatchObject({ kind: 'priced', basis: 'testnet_stand_in' })
    w.feedAge = 400_000n
    expect(await value(w, SEPOLIA_TEST_TOKENS.moistc)).toMatchObject({ kind: 'refuse', detail: 'stale', permanent: false })
    expect(w.redis.strings.has(`${tagOf(SEPOLIA)}:val`)).toBe(false)
    expect(w.priceReads).toBe(2)
  })

  it('a token that is not a stand-in is stored as a permanent refusal', async () => {
    const w = world(SEPOLIA)
    expect(await value(w, unlisted)).toMatchObject({ kind: 'refuse', reason: 'not_a_launch_stock', permanent: true })
    expect(await value(w, unlisted)).toMatchObject({ kind: 'refuse', reason: 'not_a_launch_stock', permanent: true })
    expect(w.searches).toBe(1)
  })
})

describe('cachedGiftValue: the store and the chain', () => {
  it.each([
    ['text that is not JSON', MAINNET, 'soon'],
    ['an extra field', MAINNET, '{"kind":"priced","perSlotUsd8":"1","totalUsd8":"1","basis":"within_24h","feedBlock":"1200","x":1}'],
    ['a price without its feed block', MAINNET, '{"kind":"priced","perSlotUsd8":"1","totalUsd8":"1","basis":"within_24h"}'],
    ['a stored upstream_error', MAINNET, '{"kind":"refuse","reason":"price_refused","detail":"upstream_error"}'],
    ['a stored price_pending', MAINNET, '{"kind":"refuse","reason":"price_refused","detail":"price_pending"}'],
    ['a price after a change without the block it was valued at', MAINNET, '{"kind":"priced","perSlotUsd8":"1","totalUsd8":"1","basis":"first_price_after_change","feedBlock":"1503"}'],
    ['a slot worth more than the gift', MAINNET, '{"kind":"priced","perSlotUsd8":"2","totalUsd8":"1","basis":"within_24h","feedBlock":"1200"}'],
    ['a price stored on Sepolia', SEPOLIA, '{"kind":"priced","perSlotUsd8":"1","totalUsd8":"1","basis":"within_24h","feedBlock":"1200"}'],
    ['a price refusal stored on Sepolia', SEPOLIA, '{"kind":"refuse","reason":"price_refused","detail":"stale"}'],
  ])('store_unavailable: %s, which is left as it is and never priced', async (_, chainId, stored) => {
    const w = world(chainId)
    w.redis.strings.set(`${tagOf(chainId)}:val`, stored)
    expect(await value(w, nvda)).toEqual({ kind: 'store_unavailable', detail: 'verdict_malformed' })
    expect(w.redis.strings.get(`${tagOf(chainId)}:val`)).toBe(stored)
    expect(w.priceReads).toBe(0)
  })

  it('store_unavailable when the verdict cannot be read or written', async () => {
    const w = world(MAINNET)
    w.redis.failing = (op) => op === 'get'
    expect(await value(w, nvda)).toEqual({ kind: 'store_unavailable', detail: 'verdict_read' })
    // The verdict's SET fails, and so does every read of it after that, so the write can never be confirmed.
    let attempted = false
    w.redis.failing = (op, key) => {
      if (!key.endsWith(':val')) return false
      if (op === 'set') attempted = true
      return attempted
    }
    expect(await value(w, nvda)).toEqual({ kind: 'store_unavailable', detail: 'verdict_write' })
  })

  it('two valuations at once: the verdict stored first is the one both callers get', async () => {
    const w = world(MAINNET)
    const first = '{"kind":"refuse","reason":"price_refused","detail":"stale"}'
    w.redis.beforeSet = (key) => {
      if (key.endsWith(':val') && !w.redis.strings.has(key)) w.redis.strings.set(key, first)
    }
    expect(await value(w, nvda)).toEqual({ kind: 'refuse', reason: 'price_refused', detail: 'stale', permanent: true })
    expect(w.redis.strings.get(`${tagOf(MAINNET)}:val`)).toBe(first)
  })

  it('throws, storing nothing, when the gift network reports another chain id', async () => {
    const w = world(MAINNET, { rpcChainId: SEPOLIA })
    await expect(value(w, nvda)).rejects.toThrow('chain id')
    expect([w.redis.strings.size, w.searches, w.priceReads]).toEqual([0, 0, 0])
  })
})
