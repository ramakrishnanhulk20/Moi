// Not covered here: a real node, Upstash, Chainlink and Base's gas price oracle. Fakes stand in for the gift's
// chain, Base mainnet's price reads, the relayer's client and wallet and the store's Redis, while the real
// keeper.ts, relayer.ts, store.ts and value.ts code runs over them. So this file proves which gifts are
// refunded, skipped and passed, the cursor and the caps, not how the services answer; prove-keeper runs the
// keeper against Base Sepolia and the real store.
import { encodeAbiParameters, encodeEventTopics, getAddress, zeroAddress, type Address, type Hash, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base, baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import type { MainnetReader } from '../src/aero.ts'
import { loadMainnetDeployment } from '../src/deployment.ts'
import { SEPOLIA_TEST_TOKENS } from '../src/gateTokens.ts'
import { KEEPER_MAX_VALUATIONS, runKeeper, type KeeperDeps, type KeeperLogLine } from '../src/keeper.ts'
import { BASE_SEQUENCER_UPTIME_FEED } from '../src/price.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import { SCRIPTS, type StoreRedis } from '../src/store.ts'
import { GiftState, type Gift } from '../src/vault.ts'

const SEPOLIA = 84532
const MAINNET = 8453
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const mainnetRecord = loadMainnetDeployment()
if (mainnetRecord === null) throw new Error('the Base mainnet vault record says the vault is not deployed')
// The relayer signs only for a vault the registry lists on the chain it sends on, so each chain's cases use that
// chain's own vault.
const vaultFor = (chainId: number): Address => (chainId === MAINNET ? mainnetRecord.vault : vault)
const sender: Address = getAddress('0x874068141B2EC5b49215ec532689fe10091DBdf2')
const otherSender: Address = getAddress('0x000000000000000000000000000000000000beef')
const otherVault: Address = getAddress('0x00000000000000000000000000000000000Fa017')
const relayerAccount = privateKeyToAccount(`0x${'66'.repeat(32)}`)
const DEPLOY = 1_000n
const LATEST = 50_000n
const NOW = 1_795_012_265n
const MAINNET_LATEST = 40_000_000n
const MAINNET_TIME = 1_795_012_000n
// The stand-in prices MOISTc as NVDA at $160, so 0.01 MOISTc is $1.60 a slot and 1 raw unit is far below $0.50.
const NVDA_USD8 = 16_000_000_000n
const WORTH = 1_000_000n
const DUST = 1n
const P = 'moi:t:'
const cursorKey = `${P}keeper:{v:${SEPOLIA}:${vault.toLowerCase()}}:cursor`
const floorKey = `${P}keeper:{v:${SEPOLIA}:${vault.toLowerCase()}}:below_floor`
const nonceKey = `${P}relayer:${SEPOLIA}:${relayerAccount.address.toLowerCase()}:nonce`
const markKey = `${P}relayer:${SEPOLIA}:${relayerAccount.address.toLowerCase()}:nonce_unsettled`

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly sets = new Map<string, Set<string>>()
  readonly failing = new Set<string>()

  eval = async (script: string, keys: string[], args: unknown[]) => {
    const name = Object.entries(SCRIPTS).find(([, body]) => body === script)?.[0] ?? '?'
    if (this.failing.has(name)) throw new Error('The operation was aborted due to timeout')
    const [key = ''] = keys
    const argv = args.map(String)
    const [arg = ''] = argv
    switch (name) {
      case 'unlock':
        if (this.strings.get(key) !== arg) return 0
        this.strings.delete(key)
        return 1
      case 'spend':
        this.strings.set(key, (BigInt(this.strings.get(key) ?? '0') + BigInt(arg)).toString())
        return this.strings.get(key)
      case 'cursor': {
        const current = this.strings.get(key)
        if (current === undefined || BigInt(arg) > BigInt(current)) this.strings.set(key, arg)
        return this.strings.get(key)
      }
      case 'floorAdd': {
        const members = this.sets.get(key) ?? new Set<string>()
        for (const id of argv) members.add(id)
        this.sets.set(key, members)
        return 'recorded'
      }
      case 'floorHas':
        return argv.map((id) => (this.sets.get(key)?.has(id) === true ? 1 : 0))
      default:
        throw new Error('ERR unknown script')
    }
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => this.strings.get(key) ?? null

  set = async (key: string, value: string, opts?: { nx?: boolean }) => {
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }
}

type World = {
  redis: FakeRedis
  chainId: typeof SEPOLIA | typeof MAINNET
  gifts: Gift[]
  pending: number
  feedUpdatedAt: bigint
  /** On Base mainnet each gift is priced at its own creation block, so the feed's age there can differ per gift. */
  feedAgeAt?: (blockNumber: bigint) => bigint
  pricedAt: Map<bigint, number>
  rpcChainId?: number
  failMulticall?: boolean
  simulateFails?: boolean
  sent: Array<{ functionName: string; args: readonly unknown[]; nonce: number }>
  logRanges: Array<[bigint, bigint]>
  valuationsByGift: Map<bigint, number>
  logs: KeeperLogLine[]
  onSend?: () => Promise<void>
}

const gift = (more: Partial<Gift> = {}): Gift => ({
  token: SEPOLIA_TEST_TOKENS.moistc,
  sender,
  claimKey: getAddress('0x00000000000000000000000000000000000c1a1e'),
  gateToken: zeroAddress,
  amountPerSlot: WORTH,
  gateMin: 0n,
  opensAt: NOW - 90_000n,
  expiry: NOW - 10n,
  slots: 1,
  claimed: 0,
  state: GiftState.Open,
  sealedNote: '0x',
  ...more,
})

const createdAt = (giftId: bigint) => DEPLOY + giftId * 10n

function world(gifts: Gift[], more: Partial<World> = {}): World {
  return {
    redis: new FakeRedis(),
    chainId: SEPOLIA,
    gifts,
    pending: 5,
    feedUpdatedAt: MAINNET_TIME - 600n,
    pricedAt: new Map(),
    sent: [],
    logRanges: [],
    valuationsByGift: new Map(),
    logs: [],
    ...more,
  }
}

function depsOf(w: World): KeeperDeps {
  const giftAt = (id: bigint) => w.gifts[Number(id) - 1]
  const at = vaultFor(w.chainId)
  const client = {
    chain: { id: w.chainId },
    getChainId: async () => w.rpcChainId ?? w.chainId,
    getBlock: async () => ({ number: LATEST, timestamp: NOW }),
    getBlockNumber: async () => LATEST,
    readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => {
      if (functionName !== 'nextGiftId') throw new Error(`unexpected read ${functionName}`)
      const at = blockNumber ?? LATEST
      return 1n + BigInt(w.gifts.filter((_, i) => createdAt(BigInt(i + 1)) <= at).length)
    },
    getContractEvents: async ({ args, fromBlock, toBlock }: { args: { giftId: bigint }; fromBlock: bigint; toBlock: bigint }) => {
      w.logRanges.push([fromBlock, toBlock])
      w.valuationsByGift.set(args.giftId, (w.valuationsByGift.get(args.giftId) ?? 0) + 1)
      const block = createdAt(args.giftId)
      return block >= fromBlock && block <= toBlock ? [{ address: at, args: { giftId: args.giftId }, blockNumber: block, removed: false }] : []
    },
    multicall: async ({ contracts }: { contracts: Array<{ args: [bigint] }> }) => {
      if (w.failMulticall === true) throw new Error('rpc down')
      return contracts.map((c) => giftAt(c.args[0]) ?? gift({ state: GiftState.None, slots: 0 }))
    },
  }
  const mainnet = {
    getChainId: async () => 8453,
    getBlockNumber: async () => MAINNET_LATEST,
    // Blocks before the vault existed are dated 0, so the valuation's search for the first block at or after a
    // feed answer has an earlier block to stand on, as it does on a real chain.
    getBlock: async (args?: { blockNumber?: bigint }) => {
      const number = args?.blockNumber ?? MAINNET_LATEST
      return { number, timestamp: number < DEPLOY ? 0n : MAINNET_TIME }
    },
    readContract: async () => {
      throw new Error('unexpected mainnet read')
    },
    multicall: async ({ contracts, blockNumber }: { contracts: Array<{ address: string; functionName: string }>; blockNumber: bigint }) => {
      w.pricedAt.set(blockNumber, (w.pricedAt.get(blockNumber) ?? 0) + 1)
      const updatedAt = w.feedAgeAt === undefined ? w.feedUpdatedAt : MAINNET_TIME - w.feedAgeAt(blockNumber)
      return contracts.map((c) => {
        if (c.functionName === 'slot0') return [2n ** 96n, 0, 0, 1, 1, true]
        if (c.functionName === 'uiMultiplier' || c.functionName === 'newUIMultiplier') return 10n ** 18n
        if (c.functionName === 'effectiveAt') return 0n
        if (c.address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, MAINNET_TIME - 1_000_000n, MAINNET_TIME, 1n]
        return [7n, NVDA_USD8, updatedAt, updatedAt, 7n]
      })
    },
  } as unknown as MainnetReader
  let lastSent: bigint | undefined
  const chain = w.chainId === MAINNET ? base : baseSepolia
  const relayerClient = {
    chain,
    getBlock: async () => ({ number: LATEST, timestamp: NOW }),
    getTransactionCount: async () => w.pending,
    simulateContract: async () => {
      if (w.simulateFails === true) throw new Error('execution reverted')
      return {}
    },
    estimateContractGas: async () => 70_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    call: async () => ({ data: encodeAbiParameters([{ type: 'uint256' }], [1_000n]) }),
    waitForTransactionReceipt: async () => {
      const id = lastSent as bigint
      const refunded = giftAt(id) as Gift
      w.gifts[Number(id) - 1] = { ...refunded, state: GiftState.Refunded }
      return {
        status: 'success',
        blockNumber: LATEST + 1n,
        gasUsed: 60_000n,
        effectiveGasPrice: 6_000_000n,
        l1Fee: 1_000n,
        logs: [
          {
            address: at,
            topics: encodeEventTopics({ abi: giftVaultAbi, eventName: 'GiftRefunded', args: { giftId: id, sender: refunded.sender } }),
            data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint32' }], [refunded.amountPerSlot, refunded.slots]),
            logIndex: 0,
          },
        ],
      }
    },
  }
  const walletClient = {
    account: relayerAccount,
    chain,
    writeContract: async (p: { functionName: string; args: readonly [bigint]; nonce: number }) => {
      await w.onSend?.()
      w.sent.push({ functionName: p.functionName, args: p.args, nonce: p.nonce })
      lastSent = p.args[0]
      w.pending += 1
      return `0x${p.args[0].toString(16).padStart(64, '0')}` as Hash
    },
  }
  const store = { redis: w.redis as unknown as StoreRedis, prefix: P }
  return {
    networks: {
      [w.chainId]: {
        vault: at,
        deployBlock: DEPLOY,
        client,
        relayer: {
          client: relayerClient,
          walletClient,
          store,
          limits: { maxFeePerGasWei: 500_000_000n, dailyCapWei: 10_000_000_000_000_000n },
          log: () => undefined,
        },
      },
    } as unknown as KeeperDeps['networks'],
    mainnetClient: mainnet,
    store,
    log: (line) => w.logs.push(line),
  }
}

const hashOf = (giftId: bigint): Hash => `0x${giftId.toString(16).padStart(64, '0')}` as Hex
const keep = (w: World, maxRefunds?: number) =>
  runKeeper(depsOf(w), maxRefunds === undefined ? { chainId: w.chainId } : { chainId: w.chainId, maxRefunds })

describe('runKeeper: refunds', () => {
  it('refunds every expired open gift worth the floor to its sender, and moves the cursor to the first gift still due later', async () => {
    const w = world([
      gift({ state: GiftState.Claimed }),
      gift(),
      gift({ sender: otherSender, slots: 3, claimed: 1 }),
      gift({ expiry: NOW + 3_600n }),
      gift(),
    ])
    const run = await keep(w)
    expect(run).toEqual({
      ran: true,
      nonce: 'settled',
      scanned: 5,
      valuations: 3,
      refunded: [
        { giftId: 2n, hash: hashOf(2n) },
        { giftId: 3n, hash: hashOf(3n) },
        { giftId: 5n, hash: hashOf(5n) },
      ],
      skipped: [],
      cursorBefore: 1n,
      cursorAfter: 4n,
    })
    expect(w.sent.map((s) => [s.functionName, s.args, s.nonce])).toEqual([
      ['refund', [2n], 5],
      ['refund', [3n], 6],
      ['refund', [5n], 7],
    ])
    expect(w.redis.strings.get(cursorKey)).toBe('4')
    expect(w.logs.at(-1)).toMatchObject({ event: 'keeper_run', refunded: 3, cursorBefore: '1', cursorAfter: '4' })
  })

  it('an expiry exactly at chain time is due; one second later is not', async () => {
    const w = world([gift({ expiry: NOW }), gift({ expiry: NOW + 1n })])
    const run = await keep(w)
    expect(run).toMatchObject({ refunded: [{ giftId: 1n }], cursorAfter: 2n })
  })

  it('a second run refunds nothing and starts from the cursor', async () => {
    const w = world([gift(), gift({ expiry: NOW + 3_600n }), gift()])
    await keep(w)
    const again = await keep(w)
    expect(again).toMatchObject({ ran: true, scanned: 2, valuations: 0, refunded: [], cursorBefore: 2n, cursorAfter: 2n })
    expect(w.sent).toHaveLength(2)
  })

  it('busy: two runs at once, and only one works', async () => {
    const w = world([gift(), gift()])
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    w.onSend = () => held
    const first = keep(w)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = await keep(w)
    release()
    expect(second).toEqual({ ran: false, reason: 'busy' })
    expect((await first).ran).toBe(true)
    expect(w.sent.map((s) => s.args[0])).toEqual([1n, 2n])
  })

  it('maxRefunds: stops refunding after the limit, and the cursor waits at the first gift left', async () => {
    const w = world([gift(), gift(), gift(), gift()])
    const run = await keep(w, 2)
    expect(run).toMatchObject({
      refunded: [{ giftId: 1n }, { giftId: 2n }],
      skipped: [
        { giftId: 3n, reason: 'max_refunds' },
        { giftId: 4n, reason: 'max_refunds' },
      ],
      valuations: 2,
      cursorAfter: 3n,
    })
    expect(await keep(w, 2)).toMatchObject({ refunded: [{ giftId: 3n }, { giftId: 4n }], cursorAfter: 5n })
  })

  it('settles a stuck relayer nonce first, so the refunds still go out', async () => {
    const w = world([gift()])
    w.redis.strings.set(nonceKey, '9')
    w.redis.strings.set(markKey, `9:${NOW - 601n}`)
    const run = await keep(w)
    expect(run).toMatchObject({ nonce: 'reset', refunded: [{ giftId: 1n }] })
    expect(w.sent[0]?.nonce).toBe(5)
  })
})

describe('runKeeper: the floor, the below-floor set and the cursor', () => {
  it('below_floor: a dust gift is valued once, recorded, skipped and passed by the cursor', async () => {
    const w = world([gift({ amountPerSlot: DUST }), gift()])
    const run = await keep(w)
    expect(run).toMatchObject({
      valuations: 2,
      refunded: [{ giftId: 2n }],
      skipped: [{ giftId: 1n, reason: 'below_floor' }],
      cursorAfter: 3n,
    })
    expect([...(w.redis.sets.get(floorKey) ?? [])]).toEqual(['1'])
    expect(w.sent.map((s) => s.args[0])).toEqual([2n])
  })

  it('a recorded dust gift is never valued again, and the cursor passes it to an unexpired gift', async () => {
    const w = world([gift({ expiry: NOW + 3_600n }), gift({ amountPerSlot: DUST }), gift({ amountPerSlot: DUST })])
    expect(await keep(w)).toMatchObject({ valuations: 2, cursorAfter: 1n })
    const again = await keep(w)
    expect(again).toMatchObject({ valuations: 0, skipped: [], refunded: [], cursorAfter: 1n })
    w.gifts[0] = { ...(w.gifts[0] as Gift), state: GiftState.Claimed }
    expect(await keep(w)).toMatchObject({ valuations: 0, cursorAfter: 4n })
    expect(w.valuationsByGift.get(2n)).toBe(1)
  })

  it('a gift in a token we cannot price is left to its sender like dust and never pins the cursor', async () => {
    const w = world([gift({ token: getAddress('0x00000000000000000000000000000000000a11ce') })])
    expect(await keep(w)).toMatchObject({ skipped: [{ giftId: 1n, reason: 'not_a_launch_stock' }], cursorAfter: 2n })
    expect(w.sent).toEqual([])
  })

  it('price_unavailable: a stale price skips the gift, keeps the cursor on it, and the next fresh run refunds it', async () => {
    const w = world([gift()], { feedUpdatedAt: MAINNET_TIME - 400_000n })
    expect(await keep(w)).toMatchObject({ skipped: [{ giftId: 1n, reason: 'price_unavailable' }], cursorAfter: 1n })
    w.feedUpdatedAt = MAINNET_TIME - 60n
    expect(await keep(w)).toMatchObject({ refunded: [{ giftId: 1n }], cursorAfter: 2n })
  })

  it(`valuation_cap: at most ${KEEPER_MAX_VALUATIONS} new valuations a run; the rest wait, and the next run carries on`, async () => {
    const w = world(Array.from({ length: KEEPER_MAX_VALUATIONS + 2 }, () => gift({ amountPerSlot: DUST })))
    const first = await keep(w)
    if (!first.ran) throw new Error('did not run')
    expect(first.valuations).toBe(KEEPER_MAX_VALUATIONS)
    expect(first.skipped.filter((s) => s.reason === 'valuation_cap').map((s) => s.giftId)).toEqual([201n, 202n])
    expect(first.cursorAfter).toBe(201n)
    expect(await keep(w)).toMatchObject({ valuations: 2, cursorAfter: 203n })
  })

  it('chain 8453: 201 gifts priced 400,000 s stale at creation are valued once each and passed; the $1 gift behind them is refunded', async () => {
    const nvda = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')?.token as Address
    const DOLLAR = 625_000n
    const stale = Array.from({ length: 201 }, () => gift({ token: nvda }))
    const w = world([...stale, gift({ token: nvda, amountPerSlot: DOLLAR })], {
      chainId: MAINNET,
      feedAgeAt: (blockNumber) => (blockNumber === createdAt(202n) ? 600n : 400_000n),
    })
    const runs = [await keep(w), await keep(w), await keep(w)]
    const reports = runs.map((run) => {
      if (!run.ran) throw new Error('did not run')
      return run
    })
    expect(reports.map((r) => r.refunded.map((x) => x.giftId))).toEqual([[], [202n], []])
    expect(reports.map((r) => [r.valuations, r.cursorAfter])).toEqual([
      [200, 201n],
      [2, 203n],
      [0, 203n],
    ])
    expect(reports[0]?.skipped.filter((s) => s.reason === 'price_refused')).toHaveLength(200)
    expect(reports[0]?.skipped.filter((s) => s.reason === 'valuation_cap').map((s) => s.giftId)).toEqual([201n, 202n])
    for (let id = 1n; id <= 201n; id += 1n) expect(w.pricedAt.get(createdAt(id))).toBe(1)
    expect(w.sent.map((s) => s.args[0])).toEqual([202n])
    const mainnetFloorKey = `${P}keeper:{v:${MAINNET}:${vaultFor(MAINNET).toLowerCase()}}:below_floor`
    expect(w.redis.sets.get(mainnetFloorKey)?.size).toBe(201)
    expect(w.logs.find((l) => l.event === 'keeper_skipped' && l.giftId === '1')).toMatchObject({ reason: 'price_refused', detail: 'stale' })
  })

  it('a relayer refusal keeps the gift and the cursor for the next run', async () => {
    const w = world([gift(), gift()], { simulateFails: true })
    expect(await keep(w)).toMatchObject({
      refunded: [],
      skipped: [
        { giftId: 1n, reason: 'relay_failed:simulation_failed' },
        { giftId: 2n, reason: 'relay_failed:simulation_failed' },
      ],
      cursorAfter: 1n,
    })
  })

  it('a new vault on the same chain starts from gift 1, never from the old vault cursor', async () => {
    const w = world([gift(), gift({ expiry: NOW + 3_600n })])
    expect(await keep(w)).toMatchObject({ cursorBefore: 1n, cursorAfter: 2n })
    const deps = depsOf(w)
    const network = deps.networks[SEPOLIA] as NonNullable<KeeperDeps['networks'][typeof SEPOLIA]>
    const fresh = await runKeeper({ ...deps, networks: { [SEPOLIA]: { ...network, vault: otherVault } } }, { chainId: SEPOLIA })
    expect(fresh).toMatchObject({ cursorBefore: 1n, cursorAfter: 2n })
    expect(w.redis.strings.get(cursorKey)).toBe('2')
    expect(w.redis.strings.get(`${P}keeper:{v:${SEPOLIA}:${otherVault.toLowerCase()}}:cursor`)).toBe('2')
  })

  it('relayer_busy: a claim holding the relayer lock delays the refund to the next run', async () => {
    const w = world([gift()])
    w.redis.strings.set(`${P}lock:relayer:${SEPOLIA}`, 'a-claim')
    expect(await keep(w)).toMatchObject({ skipped: [{ giftId: 1n, reason: 'relayer_busy' }], cursorAfter: 1n })
  })
})

describe('runKeeper: failures and limits', () => {
  it('stops early on a failed gift read, keeping the cursor where it was', async () => {
    const w = world([gift()], { failMulticall: true })
    expect(await keep(w)).toMatchObject({ ran: true, stopped: 'rpc_unavailable', cursorAfter: 1n, refunded: [] })
  })

  it('stops early when the below-floor set cannot be read, with nothing sent', async () => {
    const w = world([gift()])
    w.redis.failing.add('floorHas')
    expect(await keep(w)).toMatchObject({ stopped: 'store_unavailable', cursorAfter: 1n })
    expect(w.sent).toEqual([])
  })

  it('reads logs only one block at a time, never a range', async () => {
    const w = world([gift(), gift({ amountPerSlot: DUST })])
    await keep(w)
    expect(w.logRanges.length).toBeGreaterThan(0)
    expect(w.logRanges.every(([from, to]) => from === to)).toBe(true)
  })

  it('throws when the RPC reports another chain id, before the lock is taken or anything is written or sent', async () => {
    const w = world([gift()], { rpcChainId: MAINNET })
    await expect(keep(w)).rejects.toThrow('chain id')
    expect([w.redis.strings.size, w.redis.sets.size, w.sent.length, w.logs.length]).toEqual([0, 0, 0, 0])
  })

  it('throws for a chain it does not serve or a maxRefunds outside 0 to 1,000, before any read', async () => {
    const w = world([gift()])
    await expect(runKeeper(depsOf(w), { chainId: 8453 })).rejects.toThrow(TypeError)
    await expect(runKeeper(depsOf(w), { chainId: SEPOLIA, maxRefunds: -1 })).rejects.toThrow(TypeError)
    await expect(runKeeper(depsOf(w), { chainId: SEPOLIA, maxRefunds: 1.5 })).rejects.toThrow(TypeError)
    expect(w.redis.strings.size).toBe(0)
  })
})
