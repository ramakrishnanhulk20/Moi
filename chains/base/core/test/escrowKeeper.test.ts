// Not covered here: a real node, Upstash, Chainlink and Base's gas price oracle. A fake Base client, relayer wallet and
// Redis stand in while the real escrow/keeper.ts, @moi/escrow's keeper, the Base adapter's valueAtCreation,
// relayer.ts and store.ts run over them, so this file proves how the shared keeper is wired to Base's version 3 vault:
// which vault and keys it uses, which gifts it refunds or passes, and what counts as a refund. The shared keeper's
// own rules (batches, caps, the cursor) are proved in chains/escrow/core/test/keeper.test.ts, Chainlink pricing in
// escrowAdapter.test.ts; a separate live dry run, not part of this suite, runs this keeper once against Base
// mainnet with nothing sent.
import { encodeAbiParameters, encodeEventTopics, getAddress, isAddressEqual, zeroAddress, type Address, type Hash, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { vaultsOn } from '@moi/escrow/registry'
import { b20GiftVaultAbi } from '../src/escrow/abi.ts'
import { BASE_ESCROW_VAULT, type BaseEscrowClient } from '../src/escrow/adapter.ts'
import { runBaseEscrowKeeper, type BaseEscrowKeeperDeps, type BaseEscrowKeeperLogLine } from '../src/escrow/keeper.ts'
import type { EscrowGift } from '../src/escrow/vault.ts'
import { runKeeper, type KeeperDeps } from '../src/keeper.ts'
import { utcDay } from '../src/relayer.ts'
import { SCRIPTS, type Store, type StoreRedis } from '../src/store.ts'

const BASE = 8453
const v3Record = vaultsOn(BASE).find((v) => v.generation === 'v3')
const firstRecord = vaultsOn(BASE).find((v) => v.generation === 'v2-base')
if (v3Record === undefined || firstRecord === undefined) throw new Error('the registry lost a Base vault')
const VAULT = v3Record.address
const FIRST_VAULT = firstRecord.address
const DEPLOY = v3Record.deployBlock
const LATEST = DEPLOY + 3_000n
const NOW = 1_800_000_000n
const SENDER = getAddress('0x874068141b2ec5b49215ec532689fe10091dbdf2')
const OTHER_SENDER = getAddress('0x000000000000000000000000000000000000beef')
const NVDA = getAddress('0xb20000000000000000000078ee7ce2fE4908108C')
const relayerAccount = privateKeyToAccount(`0x${'66'.repeat(32)}`)
// USDC spent on a one-slot purchase, 6 decimals: a dollar, and the most that is still under fifty cents.
const DOLLAR = 1_000_000n
const UNDER_FIFTY_CENTS = 499_999n
const P = 'moi:t:'
const keeperTag = `${P}keeper:{v:${BASE}:${VAULT.toLowerCase()}}`
const cursorKey = `${keeperTag}:cursor`
const floorKey = `${keeperTag}:below_floor`
const lockKey = `${P}lock:keeper:${BASE}:${VAULT.toLowerCase()}`
const STATE_NUMBER = { None: 0, Open: 1, Claimed: 2, Declined: 3, TakenBack: 4, Closed: 5, Refunded: 6 } as const

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly sets = new Map<string, Set<string>>()

  eval = async (script: string, keys: string[], args: unknown[]) => {
    const name = Object.entries(SCRIPTS).find(([, body]) => body === script)?.[0] ?? '?'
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

type Log = { address: Address; topics: Hex[]; data: Hex; logIndex: number }
type Read = Readonly<{ address: string; functionName: string; blockNumber?: bigint }>

/** One gift in the version 3 vault, made by a purchase that spent `amountIn` USDC. */
type Made = { gift: EscrowGift; amountIn: bigint }

type World = {
  redis: FakeRedis
  made: Made[]
  pending: number
  reads: Read[]
  sent: Array<{ address: unknown; functionName: string; args: readonly unknown[] }>
  logs: BaseEscrowKeeperLogLine[]
  lastSent?: bigint
  simulateFails?: boolean
  /** The logs a mined refund carries instead of the vault's own GiftRefunded. The gift then stays Open. */
  receipt?: (giftId: bigint, sender: Address) => Log[]
  /** Every receipt waits on this, once set. */
  holdReceipts?: Promise<void>
  receiptsAwaited: number
}

const createdAt = (giftId: bigint) => DEPLOY + 100n * giftId
const hashOf = (giftId: bigint): Hash => `0x${giftId.toString(16).padStart(64, '0')}`

function due(amountIn: bigint, more: Partial<EscrowGift> = {}): Made {
  return {
    gift: {
      sender: SENDER,
      token: NVDA,
      claimKey: getAddress('0x00000000000000000000000000000000000c1a1e'),
      gateToken: zeroAddress,
      amountPerSlot: 6_000_000_000_000_000n,
      gateMin: 0n,
      opensAt: 0n,
      expiry: NOW - 10n,
      slots: 1,
      claimed: 0,
      state: 'Open',
      note: '0x',
      ...more,
    },
    amountIn,
  }
}

function world(made: Made[], more: Partial<World> = {}): World {
  return { redis: new FakeRedis(), made, pending: 5, reads: [], sent: [], logs: [], receiptsAwaited: 0, ...more }
}

function refundedLog(giftId: bigint, sender: Address, emitter: Address = VAULT): Log {
  return {
    address: emitter,
    topics: encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftRefunded', args: { giftId, sender } }) as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint32' }], [6_000_000_000_000_000n, 1]),
    logIndex: 0,
  }
}

// One fake answers as the Base reader and as the relayer's client, as one viem public client does in production.
function clientOf(w: World) {
  return {
    chain: base,
    getChainId: async () => BASE,
    getBlockNumber: async () => LATEST,
    getBlock: async () => ({ number: LATEST, timestamp: NOW }),
    readContract: async ({ address, functionName, blockNumber }: { address: Address; functionName: string; blockNumber?: bigint }) => {
      w.reads.push({ address, functionName, ...(blockNumber === undefined ? {} : { blockNumber }) })
      if (functionName !== 'nextGiftId') throw new Error(`unexpected read ${functionName}`)
      if (!isAddressEqual(address, VAULT)) return 1n
      const at = blockNumber ?? LATEST
      return 1n + BigInt(w.made.filter((_, i) => createdAt(BigInt(i + 1)) <= at).length)
    },
    multicall: async ({ contracts, blockNumber }: { contracts: Array<{ address: Address; functionName: string; args: [bigint] }>; blockNumber: bigint }) =>
      contracts.map((c) => {
        w.reads.push({ address: c.address, functionName: `multicall ${c.functionName}`, blockNumber })
        const gift = w.made[Number(c.args[0]) - 1]?.gift ?? { ...due(0n).gift, sender: zeroAddress, slots: 0, state: 'None' }
        return { ...gift, state: STATE_NUMBER[gift.state] }
      }),
    getContractEvents: async ({ address, eventName, args, fromBlock, toBlock }: { address: Address; eventName: string; args: { giftId: bigint }; fromBlock: bigint; toBlock: bigint }) => {
      w.reads.push({ address, functionName: eventName, blockNumber: fromBlock })
      const made = w.made[Number(args.giftId) - 1]
      const block = createdAt(args.giftId)
      if (made === undefined || !isAddressEqual(address, VAULT) || block < fromBlock || block > toBlock) return []
      const log = { address: VAULT, blockNumber: block, removed: false }
      if (eventName === 'GiftCreated') return [{ ...log, args: { giftId: args.giftId } }]
      if (eventName !== 'GiftBought') return []
      const kept = made.gift.amountPerSlot * BigInt(made.gift.slots)
      return [{ ...log, args: { giftId: args.giftId, payer: made.gift.sender, amountIn: made.amountIn, received: kept, remainder: 0n } }]
    },
    verifyTypedData: async () => false,
    getTransactionCount: async () => w.pending,
    getTransaction: async () => {
      throw new Error('not found')
    },
    simulateContract: async () => {
      if (w.simulateFails === true) throw new Error('execution reverted')
      return {}
    },
    estimateContractGas: async () => 200_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    // viem's estimateL1Fee reads Base's gas price oracle through `call`.
    call: async () => ({ data: encodeAbiParameters([{ type: 'uint256' }], [40_000_000_000n]) }),
    waitForTransactionReceipt: async () => {
      w.receiptsAwaited += 1
      await w.holdReceipts
      const giftId = w.lastSent as bigint
      const made = w.made[Number(giftId) - 1] as Made
      const logs = w.receipt === undefined ? [refundedLog(giftId, made.gift.sender)] : w.receipt(giftId, made.gift.sender)
      if (w.receipt === undefined) made.gift = { ...made.gift, state: 'Refunded' }
      return { status: 'success', blockNumber: LATEST + 1n, gasUsed: 150_000n, effectiveGasPrice: 6_000_000n, l1Fee: 1_000n, logs }
    },
  }
}

const storeOf = (w: World): Store => ({ redis: w.redis as unknown as StoreRedis, prefix: P })

function relayerOf(w: World) {
  const walletClient = {
    account: relayerAccount,
    chain: base,
    writeContract: async (p: { address: unknown; functionName: string; args: readonly [bigint] }) => {
      w.sent.push({ address: p.address, functionName: p.functionName, args: p.args })
      w.lastSent = p.args[0]
      w.pending += 1
      return hashOf(p.args[0])
    },
  }
  return {
    client: clientOf(w),
    walletClient,
    store: storeOf(w),
    limits: { maxFeePerGasWei: 500_000_000n, dailyCapWei: 10_000_000_000_000_000n },
    log: () => undefined,
  }
}

function depsOf(w: World): BaseEscrowKeeperDeps {
  return {
    client: clientOf(w) as unknown as BaseEscrowClient,
    relayer: relayerOf(w) as unknown as BaseEscrowKeeperDeps['relayer'],
    store: storeOf(w),
    log: (line) => w.logs.push(line),
  }
}

const keep = (w: World) => runBaseEscrowKeeper(depsOf(w))

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  if (!done()) throw new Error('the keeper never reached the point the test waits for')
}

describe('runBaseEscrowKeeper', () => {
  it('refunds an expired gift worth a dollar a slot and moves the cursor past it', async () => {
    const w = world([due(DOLLAR)])
    expect(await keep(w)).toEqual({
      ran: true,
      scanned: 1,
      valuations: 1,
      refunded: [{ giftId: 1n, hash: hashOf(1n) }],
      skipped: [],
      cursorBefore: 1n,
      cursorAfter: 2n,
    })
    expect(w.sent).toEqual([{ address: VAULT, functionName: 'refund', args: [1n] }])
    expect(w.redis.strings.get(cursorKey)).toBe('2')
    expect(w.logs).toEqual([
      { event: 'keeper_nonce', chainId: BASE, vault: VAULT, nonce: 'settled' },
      { event: 'keeper_refunded', chainId: BASE, vault: VAULT, giftId: '1', txHash: hashOf(1n) },
      { event: 'keeper_run', chainId: BASE, vault: VAULT, scanned: 1, valuations: 1, refunded: 1, skipped: 0, cursorBefore: '1', cursorAfter: '2' },
    ])
  })

  it('leaves a gift under fifty cents to its sender and passes it', async () => {
    const w = world([due(UNDER_FIFTY_CENTS)])
    expect(await keep(w)).toEqual({
      ran: true,
      scanned: 1,
      valuations: 1,
      refunded: [],
      skipped: [{ giftId: 1n, reason: 'below_floor' }],
      cursorBefore: 1n,
      cursorAfter: 2n,
    })
    expect([...(w.redis.sets.get(floorKey) ?? [])]).toEqual(['1'])
    expect(w.sent).toEqual([])
  })

  it('a relayer refusal keeps the gift and the cursor', async () => {
    const w = world([due(DOLLAR)], { simulateFails: true })
    expect(await keep(w)).toMatchObject({ refunded: [], skipped: [{ giftId: 1n, reason: 'relay_failed:simulation_failed' }], cursorAfter: 1n })
    // A claim holding the chain's one relayer lock is a refusal too.
    w.simulateFails = false
    w.redis.strings.set(`${P}lock:relayer:${BASE}`, 'a-claim')
    expect(await keep(w)).toMatchObject({ refunded: [], skipped: [{ giftId: 1n, reason: 'relay_failed:relayer_busy' }], cursorAfter: 1n })
    expect([w.sent, w.redis.sets.get(floorKey), w.redis.strings.get(cursorKey)]).toEqual([[], undefined, undefined])
    w.redis.strings.delete(`${P}lock:relayer:${BASE}`)
    expect(await keep(w)).toMatchObject({ refunded: [{ giftId: 1n }], cursorAfter: 2n })
  })

  it("the new vault's keeper lock never blocks the first vault's keeper", async () => {
    const w = world([due(DOLLAR)])
    let release: () => void = () => undefined
    w.holdReceipts = new Promise<void>((resolve) => {
      release = resolve
    })
    const running = keep(w)
    await until(() => w.receiptsAwaited === 1)
    expect(w.redis.strings.has(lockKey)).toBe(true)

    const firstDeps = {
      networks: { [BASE]: { vault: FIRST_VAULT, deployBlock: firstRecord.deployBlock, client: clientOf(w), relayer: relayerOf(w) } },
      mainnetClient: clientOf(w),
      store: storeOf(w),
      log: () => undefined,
    } as unknown as KeeperDeps
    expect(await runKeeper(firstDeps, { chainId: BASE })).toMatchObject({ ran: true, scanned: 0, cursorBefore: 1n, cursorAfter: 1n })
    // The new vault's own second run is the one its lock stops.
    expect(await keep(w)).toEqual({ ran: false, reason: 'busy' })
    release()
    expect(await running).toMatchObject({ ran: true, refunded: [{ giftId: 1n }] })

    w.redis.strings.set(`${P}lock:keeper:${BASE}`, 'a-first-vault-run')
    expect(await keep(w)).toMatchObject({ ran: true, cursorBefore: 2n, cursorAfter: 2n })
  })

  it('reads the vault and its deploy block from the record, never from the caller', async () => {
    const w = world([due(DOLLAR)])
    const deps = depsOf(w)
    const misled = {
      ...deps,
      vault: FIRST_VAULT,
      deployBlock: 7n,
      relayer: { ...deps.relayer, chainId: 84532, vault: FIRST_VAULT },
    } as BaseEscrowKeeperDeps
    expect(await runBaseEscrowKeeper(misled)).toMatchObject({ ran: true, refunded: [{ giftId: 1n }], cursorAfter: 2n })

    expect(w.reads.length).toBeGreaterThan(0)
    expect(w.reads.every((r) => isAddressEqual(r.address as Address, VAULT))).toBe(true)
    const searched = w.reads.filter((r) => r.functionName === 'nextGiftId').map((r) => r.blockNumber)
    expect(searched).toContain(DEPLOY)
    expect(searched.every((block) => block !== undefined && block >= DEPLOY)).toBe(true)
    expect(w.sent).toEqual([{ address: VAULT, functionName: 'refund', args: [1n] }])
    expect(w.redis.strings.get(cursorKey)).toBe('2')
    expect(w.redis.strings.get(`${P}{g:${BASE}:${VAULT.toLowerCase()}:1}:cb`)).toBe(createdAt(1n).toString())
    expect(w.redis.strings.has(`${P}relayer:${BASE}:spent:${utcDay(NOW)}`)).toBe(true)
    expect([...w.redis.strings.keys()].some((key) => key.includes(FIRST_VAULT.toLowerCase()) || key.includes(':84532:'))).toBe(false)
  })

  it("a refund is counted only on the vault's GiftRefunded for that gift and sender", async () => {
    const w = world([due(DOLLAR)])
    const refusedEach = { refunded: [], skipped: [{ giftId: 1n, reason: 'relay_failed:no_event' }], cursorAfter: 1n }
    w.receipt = (giftId) => [refundedLog(giftId, OTHER_SENDER)]
    expect(await keep(w)).toMatchObject(refusedEach)
    w.receipt = (giftId, sender) => [refundedLog(giftId + 1n, sender)]
    expect(await keep(w)).toMatchObject(refusedEach)
    // The first vault emits the same event signature, so only the emitting address tells them apart.
    w.receipt = (giftId, sender) => [refundedLog(giftId, sender, FIRST_VAULT)]
    expect(await keep(w)).toMatchObject(refusedEach)
    expect(w.redis.strings.get(cursorKey)).toBeUndefined()

    w.receipt = undefined
    expect(await keep(w)).toMatchObject({ refunded: [{ giftId: 1n, hash: hashOf(1n) }], skipped: [], cursorAfter: 2n })
    expect(w.sent.map((s) => s.args[0])).toEqual([1n, 1n, 1n, 1n])
  })
})
