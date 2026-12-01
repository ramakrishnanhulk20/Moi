// Not covered here: a real BSC node, an archive node, Upstash and the relayer's own signing and sending. A fake
// EIP-1193 node answers the tip, getGift and the creation logs, a fake relayer answers each refund, and a fake Redis
// runs the Base store's keeper scripts in TypeScript (copied from chains/base/core/test/store.test.ts, which this
// package cannot import), while the real keeper.ts, vault.ts, value.ts, @moi/base store.ts and @moi/escrow keeper.ts
// run over them. So this proves the wiring, the cursor and the lock, not how BSC or Upstash answer;
// a separate dry run, not part of this suite, runs the keeper once against BSC mainnet.
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  numberToHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { advanceKeeperCursor, SCRIPTS, type Store, type StoreRedis } from '@moi/base/store'
import type { EscrowKeeperLogLine } from '@moi/escrow/keeper'
import { currentVault, vaultsOn } from '@moi/escrow/registry'
import { bStockGiftVaultAbi } from '../src/escrow/abi.ts'
import { runBnbEscrowKeeper, type BnbEscrowKeeperDeps } from '../src/escrow/keeper.ts'
import type { EscrowRelayer, RefundRelayResult } from '../src/escrow/relayer.ts'

const record = currentVault(56)
const OLD_VAULT = vaultsOn(56).find((vault) => vault.generation === 'v1-bnb')?.address
if (record === null || OLD_VAULT === undefined) throw new Error('the registry lost a BNB vault')
const VAULT = record.address
const DEPLOY = record.deployBlock
const LATEST = DEPLOY + 100_000n
const NOW = 1_800_000_000n
const SENDER = getAddress('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266')
const NVDAB = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const DOLLAR = 10n ** 18n
const HASH = `0x${'ab'.repeat(32)}` as Hex
const P = 'moi:t:'
const tag = `{v:56:${VAULT.toLowerCase()}}`
const cursorKey = `${P}keeper:${tag}:cursor`
const floorKey = `${P}keeper:${tag}:below_floor`
const lockKey = `${P}lock:keeper:56:${VAULT.toLowerCase()}`

// The order the Lua scripts compare decimal strings in: by length, then by text.
const below = (a: string, b: string) => a.length < b.length || (a.length === b.length && a < b)

// The keeper's share of the Base store tests' fake: each branch mirrors its Lua script in store.ts.
class FakeRedis {
  readonly strings = new Map<string, { value: string; expiresAt: number | undefined }>()
  readonly sets = new Map<string, Set<string>>()
  clock = 0

  eval = async (script: string, keys: string[], args: unknown[]) => {
    await Promise.resolve()
    const [k1 = ''] = keys
    const argv = args.map(String)
    const [a1 = ''] = argv
    switch (script) {
      case SCRIPTS.unlock:
        if (this.getString(k1) !== a1) return 0
        this.strings.delete(k1)
        return 1
      case SCRIPTS.cursor: {
        const current = this.getString(k1)
        if (current === null || below(current, a1)) this.strings.set(k1, { value: a1, expiresAt: undefined })
        return this.getString(k1)
      }
      case SCRIPTS.floorAdd: {
        const members = this.sets.get(k1) ?? new Set<string>()
        for (const id of argv) members.add(id)
        this.sets.set(k1, members)
        return 'recorded'
      }
      case SCRIPTS.floorHas:
        return argv.map((id) => (this.sets.get(k1)?.has(id) === true ? 1 : 0))
      default:
        throw new Error('ERR unknown script')
    }
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => {
    await Promise.resolve()
    return this.getString(key)
  }

  set = async (key: string, value: string, opts?: { nx?: boolean; px?: number }) => {
    await Promise.resolve()
    if (opts?.nx === true && this.getString(key) !== null) return null
    this.strings.set(key, { value, expiresAt: opts?.px === undefined ? undefined : this.clock + opts.px })
    return 'OK'
  }

  getString(key: string): string | null {
    const entry = this.strings.get(key)
    if (entry === undefined) return null
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.clock) {
      this.strings.delete(key)
      return null
    }
    return entry.value
  }
}

/** A gift on the fake chain: what getGift answers once it exists, the block that made it, and what it spent. */
type Planted = Readonly<{ expiry: bigint; state?: number; slots?: number; amountIn?: bigint }>

const claimKeyOf = (giftId: bigint) => getAddress(`0x${giftId.toString(16).padStart(40, '0')}`)
const createdAt = (giftId: bigint) => DEPLOY + giftId * 10n

function chainOf(planted: readonly Planted[]) {
  const calls: Array<{ method: string; to?: Address; functionName?: string }> = []
  const nextIdAt = (block: bigint) => 1n + BigInt(planted.filter((_, i) => createdAt(BigInt(i + 1)) <= block).length)
  const logsIn = (block: bigint) =>
    planted.flatMap((p, i) => {
      const giftId = BigInt(i + 1)
      if (createdAt(giftId) !== block) return []
      const tx = `0x${giftId.toString(16).padStart(64, '0')}` as Hex
      const created = {
        topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftCreated', args: { giftId, token: NVDAB, sender: SENDER } }) as Hex[],
        data: encodeAbiParameters(
          [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }],
          [claimKeyOf(giftId), 1_000n, p.slots ?? 1, 0n, p.expiry, zeroAddress, 0n],
        ),
      }
      const bought =
        p.amountIn === undefined
          ? []
          : [
              {
                topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftBought', args: { giftId, payer: SENDER } }) as Hex[],
                data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [p.amountIn, 1_000n, 1n]),
              },
            ]
      return [created, ...bought].map((log, n) => ({
        address: VAULT.toLowerCase(),
        blockHash: `0x${'cc'.repeat(32)}`,
        blockNumber: numberToHex(block),
        data: log.data,
        logIndex: numberToHex(n),
        transactionHash: tx,
        transactionIndex: '0x0',
        topics: log.topics,
        removed: false,
      }))
    })

  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method === 'eth_chainId') {
          calls.push({ method })
          return numberToHex(56)
        }
        if (method === 'eth_blockNumber') {
          calls.push({ method })
          return numberToHex(LATEST)
        }
        if (method === 'eth_getBlockByNumber') {
          calls.push({ method })
          return { number: numberToHex(LATEST), timestamp: numberToHex(NOW), hash: `0x${'dd'.repeat(32)}`, parentHash: `0x${'ee'.repeat(32)}`, transactions: [] }
        }
        if (method === 'eth_getLogs') {
          const [filter] = params as [{ address: string; fromBlock: Hex; toBlock: Hex }]
          calls.push({ method, to: getAddress(filter.address) })
          if (filter.fromBlock !== filter.toBlock) throw new Error('the value reads one block of logs')
          return getAddress(filter.address) === VAULT ? logsIn(BigInt(filter.fromBlock)) : []
        }
        if (method === 'eth_call') {
          const [tx, blockTag] = params as [{ to: string; data: Hex }, Hex]
          const to = getAddress(tx.to)
          const call = decodeFunctionData({ abi: bStockGiftVaultAbi, data: tx.data })
          calls.push({ method, to, functionName: call.functionName })
          if (to !== VAULT) throw new Error(`unexpected call to ${to}`)
          const block = BigInt(blockTag)
          if (call.functionName === 'nextGiftId') {
            return encodeFunctionResult({ abi: bStockGiftVaultAbi, functionName: 'nextGiftId', result: nextIdAt(block) })
          }
          if (call.functionName === 'getGift') {
            const giftId = call.args[0] as bigint
            const p = giftId < nextIdAt(block) ? planted[Number(giftId) - 1] : undefined
            return encodeFunctionResult({
              abi: bStockGiftVaultAbi,
              functionName: 'getGift',
              result: {
                sender: p === undefined ? zeroAddress : SENDER,
                token: p === undefined ? zeroAddress : NVDAB,
                claimKey: p === undefined ? zeroAddress : claimKeyOf(giftId),
                gateToken: zeroAddress,
                amountPerSlot: p === undefined ? 0n : 1_000n,
                gateMin: 0n,
                opensAt: 0n,
                expiry: p?.expiry ?? 0n,
                slots: p === undefined ? 0 : (p.slots ?? 1),
                claimed: 0,
                state: p === undefined ? 0 : (p.state ?? 1),
                note: '0x',
              },
            })
          }
          throw new Error(`unexpected ${call.functionName}`)
        }
        throw new Error(`unexpected ${method}`)
      },
    },
    { retryCount: 0 },
  )
  return { client: createPublicClient({ chain: bsc, transport }) as PublicClient, calls }
}

function relayerOf(answer: (giftId: bigint) => RefundRelayResult | Promise<RefundRelayResult>) {
  const refunds: Array<{ giftId: bigint; sender: Address }> = []
  let busy = false
  const unexpected = async (): Promise<never> => {
    throw new Error('the keeper only refunds')
  }
  const relayer: EscrowRelayer = {
    async withRelayerLock<T>(fn: (lock: { stillHeld: () => Promise<boolean>; release: () => Promise<boolean> }) => Promise<T>) {
      if (busy) return { ran: false, reason: 'busy' } as const
      busy = true
      try {
        return { ran: true, value: await fn({ stillHeld: async () => true, release: async () => true }), lost: false } as const
      } finally {
        busy = false
      }
    },
    relayRefund: async (_lock, refund) => {
      refunds.push(refund)
      return answer(refund.giftId)
    },
    relayClaim: unexpected,
    relayDecline: unexpected,
    relayBuy: unexpected,
    refusedBeforeSend: () => false,
  }
  return {
    relayer,
    refunds,
    holdLock: () => {
      busy = true
    },
  }
}

const landed = (): RefundRelayResult => ({ kind: 'sent', hash: HASH, blockNumber: LATEST + 1n, refunded: { amount: 1_000n } })

function setup(planted: readonly Planted[], answer: (giftId: bigint) => RefundRelayResult | Promise<RefundRelayResult> = landed) {
  const chain = chainOf(planted)
  const redis = new FakeRedis()
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: P }
  const relay = relayerOf(answer)
  const logs: EscrowKeeperLogLine[] = []
  const deps: BnbEscrowKeeperDeps = { client: chain.client, history: chain.client, relayer: relay.relayer, store, log: (line) => logs.push(line) }
  return { ...chain, ...relay, redis, store, logs, deps }
}

const expired = NOW - 10n
const later = NOW + 86_400n

describe('the BNB refund keeper on the version 3 vault', () => {
  it('refunds an expired bought gift worth a dollar a slot and moves the cursor past it', async () => {
    const w = setup([{ expiry: expired, amountIn: DOLLAR }, { expiry: later, amountIn: DOLLAR }])
    const run = await runBnbEscrowKeeper(w.deps)
    expect(run).toMatchObject({ ran: true, scanned: 2, valuations: 1, refunded: [{ giftId: 1n, hash: HASH }], skipped: [], cursorBefore: 1n, cursorAfter: 2n })
    expect(w.refunds).toEqual([{ giftId: 1n, sender: SENDER }])
    expect(w.redis.getString(cursorKey)).toBe('2')
    expect(w.redis.getString(lockKey)).toBeNull()
    expect(w.logs).toContainEqual({ event: 'keeper_refunded', chainId: 56, vault: VAULT, giftId: '1', txHash: HASH })
  })

  it('a gift made without a purchase passes to its sender and is never valued again', async () => {
    const w = setup([{ expiry: later, amountIn: DOLLAR }, { expiry: expired }])
    const first = await runBnbEscrowKeeper(w.deps)
    expect(first).toMatchObject({ ran: true, valuations: 1, refunded: [], skipped: [{ giftId: 2n, reason: 'price_refused' }], cursorAfter: 1n })
    expect(w.logs).toContainEqual(expect.objectContaining({ event: 'keeper_skipped', giftId: '2', reason: 'price_refused', detail: 'created_without_purchase' }))
    expect([...(w.redis.sets.get(floorKey) ?? [])]).toEqual(['2'])
    const logReads = w.calls.filter((c) => c.method === 'eth_getLogs').length

    // The unexpired gift 1 holds the cursor, so the second run scans gift 2 again and finds it in the set.
    const second = await runBnbEscrowKeeper(w.deps)
    expect(second).toMatchObject({ ran: true, scanned: 2, valuations: 0, refunded: [], skipped: [], cursorAfter: 1n })
    expect(w.calls.filter((c) => c.method === 'eth_getLogs').length).toBe(logReads)
    expect(w.refunds).toEqual([])
  })

  it('a relayer refusal keeps the gift and the cursor', async () => {
    const w = setup([{ expiry: expired, amountIn: DOLLAR }], () => ({ kind: 'refused', code: 'not_sponsored', detail: 'a slot was worth less than 0.50' }))
    const refused = await runBnbEscrowKeeper(w.deps)
    expect(refused).toMatchObject({ ran: true, refunded: [], skipped: [{ giftId: 1n, reason: 'relay_failed:not_sponsored' }], cursorBefore: 1n, cursorAfter: 1n })

    w.holdLock()
    const busy = await runBnbEscrowKeeper(w.deps)
    expect(busy).toMatchObject({ ran: true, refunded: [], skipped: [{ giftId: 1n, reason: 'relay_failed:relayer_busy' }], cursorAfter: 1n })
    expect(w.redis.getString(cursorKey)).toBeNull()
  })

  it('two runs at once: the second is busy', async () => {
    let open = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    let reached = (): void => undefined
    const atRelay = new Promise<void>((resolve) => {
      reached = resolve
    })
    const w = setup([{ expiry: expired, amountIn: DOLLAR }], async () => {
      reached()
      await gate
      return landed()
    })
    const first = runBnbEscrowKeeper(w.deps)
    await atRelay
    expect(w.redis.getString(lockKey)).not.toBeNull()
    expect(await runBnbEscrowKeeper(w.deps)).toEqual({ ran: false, reason: 'busy' })
    open()
    expect(await first).toMatchObject({ ran: true, refunded: [{ giftId: 1n, hash: HASH }], cursorAfter: 2n })
    expect(w.refunds).toHaveLength(1)
  })

  it('the cursor never moves backwards in the store', async () => {
    const ref = { chainId: 56, vault: VAULT }
    let store: Store | undefined
    const w = setup([{ expiry: expired, amountIn: DOLLAR }], async () => {
      // Another keeper, which took the lock after this run's had lapsed, has already moved the cursor on to 5.
      if (store === undefined) throw new Error('no store')
      expect(await advanceKeeperCursor(store, ref, 5n)).toBe(5n)
      return landed()
    })
    store = w.store
    const run = await runBnbEscrowKeeper(w.deps)
    expect(run).toMatchObject({ ran: true, refunded: [{ giftId: 1n, hash: HASH }], cursorBefore: 1n, cursorAfter: 5n })
    expect(w.redis.getString(cursorKey)).toBe('5')
    expect(await advanceKeeperCursor(w.store, ref, 3n)).toBe(5n)
    expect(w.redis.getString(cursorKey)).toBe('5')
  })

  it('reads the vault from the registry, never from the caller', async () => {
    const w = setup([{ expiry: expired, amountIn: DOLLAR }])
    const named = { ...w.deps, vault: OLD_VAULT, ref: { chainId: 56, vault: OLD_VAULT } } as BnbEscrowKeeperDeps
    const run = await runBnbEscrowKeeper(named)
    expect(run).toMatchObject({ ran: true, refunded: [{ giftId: 1n, hash: HASH }] })
    const reached = w.calls.filter((c) => c.to !== undefined).map((c) => c.to)
    expect(reached.length).toBeGreaterThan(0)
    expect(new Set(reached)).toEqual(new Set([VAULT]))
    expect(w.logs.every((line) => line.vault === VAULT)).toBe(true)
    expect([...w.redis.strings.keys()].every((key) => !key.includes(OLD_VAULT.toLowerCase()))).toBe(true)
    expect(w.redis.getString(cursorKey)).toBe('2')
  })
})
