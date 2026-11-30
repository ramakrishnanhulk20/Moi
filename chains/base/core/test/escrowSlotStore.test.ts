// Not covered here: Upstash and the chain. A fake Redis runs store.ts's scripts and this module's epoch script line
// by line, and a fake reader answers hasClaimed, so this file proves which keys the version 3 slot store writes, that
// each approval's epoch is kept and read back with it, and the charge rule, not how Upstash runs Lua or how Base
// answers. escrowGate.test.ts runs this store behind @moi/escrow's gate.
import { keccak256, stringToBytes, type Address, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { vaultsOn } from '@moi/escrow/registry'
import { EPOCH_SCRIPTS, escrowSlotStore, historyMarkerKey } from '../src/escrow/slotStore.ts'
import {
  SCRIPTS,
  readLapses as readOldLapses,
  readSlot as readStoreSlot,
  recordApproval as recordWithoutEpoch,
  reserveSlot as reserveOld,
  type Store,
  type StoreRedis,
} from '../src/store.ts'

const BASE = 8453
const [oldRecord, v3Record] = vaultsOn(BASE)
if (oldRecord === undefined || v3Record === undefined) throw new Error('the registry lost a Base vault')
const VAULT = v3Record.address
const OLD_VAULT = oldRecord.address
const BNB_VAULT = vaultsOn(56)[1]?.address as Address
const GIFT_ID = 5n
const P = 'moi:t:'
const NOW = 1_800_000_000n
const LATEST = 9_000n
const ME = keccak256(stringToBytes('identity:me'))
const OTHER = keccak256(stringToBytes('identity:other'))
const MAILBOX = keccak256(stringToBytes('mailbox:me'))
const WALLET_A: Address = '0x00000000000000000000000000000000000000A1'
const WALLET_B: Address = '0x00000000000000000000000000000000000000b2'
const DECLARATION: Hex = '0x9a1834989d2c6e8eb215541210e47d4ae0157f99ea258d66b34127f8208192fa'
const hashOf = (n: number): Hex => keccak256(stringToBytes(`approval ${n}`))
const nonceOf = (who: string, recipient: Address) => keccak256(stringToBytes(`${who}|${recipient}`)).slice(2)

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly hashes = new Map<string, Map<string, string>>()
  readonly failing = new Set<string>()
  /** Runs the command, then throws, as a reply lost on the way back does. */
  readonly losing = new Set<string>()
  readonly ran: string[] = []
  requests = 0

  private readonly names = new Map<string, string>(
    [...Object.entries(SCRIPTS), ...Object.entries(EPOCH_SCRIPTS)].map(([name, body]) => [body, name]),
  )

  eval = async (script: string, keys: string[], args: unknown[]) => {
    const name = this.names.get(script) ?? '?'
    return this.op(name, () => this.run(name, keys, args.map(String)))
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => this.op('get', () => this.strings.get(key) ?? null)

  set = async (key: string, value: string, opts?: { nx?: boolean }) =>
    this.op('set', () => {
      if (opts?.nx === true && this.strings.has(key)) return null
      this.strings.set(key, value)
      return 'OK'
    })

  /** Every key and its value, to compare before and after. */
  snapshot(): Map<string, string> {
    const all = new Map<string, string>()
    for (const [key, value] of this.strings) all.set(key, value)
    for (const [key, hash] of this.hashes) if (hash.size > 0) all.set(key, JSON.stringify([...hash.entries()].sort()))
    return all
  }

  private async op(name: string, work: () => unknown): Promise<unknown> {
    this.requests += 1
    this.ran.push(name)
    await Promise.resolve()
    if (this.failing.has(name)) throw new Error('The operation was aborted due to timeout')
    const result = work()
    if (this.losing.has(name)) throw new Error('fetch failed')
    return result
  }

  private hash(key: string): Map<string, string> {
    const existing = this.hashes.get(key)
    if (existing !== undefined) return existing
    const created = new Map<string, string>()
    this.hashes.set(key, created)
    return created
  }

  private hget(key: string, field: string): string | false {
    return this.hashes.get(key)?.get(field) ?? false
  }

  // Each branch mirrors its Lua script in store.ts or slotStore.ts, line by line.
  private run(name: string, keys: string[], argv: string[]): unknown {
    const [k1 = '', k2 = '', k3 = '', k4 = ''] = keys
    const [a1 = '', a2 = '', a3 = '', a4 = ''] = argv
    switch (name) {
      case 'reserve': {
        const nonce = this.hget(k1, 'nonce')
        if (nonce !== false) return nonce === a1 && this.hget(k1, 'recipient') === a2 ? 'held' : 'taken_by_identity'
        const mailbox = keys[2]
        if (mailbox !== undefined && this.strings.has(mailbox) && this.strings.get(mailbox) !== a3) return 'taken_by_identity'
        const owner = this.strings.get(k2)
        if (owner !== undefined && owner !== a3) return 'recipient_taken'
        this.hash(k1).set('nonce', a1).set('recipient', a2).set('status', 'pending')
        this.strings.set(k2, a3)
        if (mailbox !== undefined) {
          this.hash(k1).set('email', a4)
          this.strings.set(mailbox, a3)
        }
        return 'reserved'
      }
      case 'read':
        return [k1, k2].map((key) => [...(this.hashes.get(key) ?? new Map<string, string>()).entries()].flat())
      case 'record': {
        if (this.hget(k1, 'nonce') !== a1) return 'not_holder'
        if (this.hashes.get(k2)?.has(a2) === true) return 'recorded'
        const [, , , , now = '', slotsLeft = '', readBlock = ''] = argv
        const live = this.hashes.get(k3) ?? new Map<string, string>()
        let count = 0
        for (const [field, value] of [...live.entries()]) {
          const [deadline = value, seen] = /^(\d+):(\d+)$/.exec(value)?.slice(1) ?? [value]
          if (BigInt(deadline) < BigInt(now)) live.delete(field)
          else if (seen === undefined || BigInt(readBlock) < BigInt(seen)) count += 1
        }
        if (count >= Number(slotsLeft)) return 'gift_full'
        this.hash(k3).set(a2, a4)
        this.hash(k2).set(a2, a3)
        return 'recorded'
      }
      case 'claim': {
        if (this.hget(k1, 'nonce') !== a1) return 'changed'
        this.hash(k1).set('status', 'claimed')
        const live = this.hashes.get(k3)
        for (const [field, value] of live ?? []) {
          if (this.hashes.get(k2)?.has(field) === true && !value.includes(':')) live?.set(field, `${value}:${a2}`)
        }
        return 'claimed'
      }
      case 'release': {
        const freed = argv.slice(4)
        const k5 = keys[4]
        if (this.hget(k1, 'nonce') !== a1 || this.hget(k1, 'status') !== 'pending') return 'changed'
        if ((this.hashes.get(k2)?.size ?? 0) !== Number(a2)) return 'changed'
        for (let i = 0; i < freed.length; i += 3) if (this.hashes.get(k2)?.has(freed[i] ?? '') !== true) return 'changed'
        if ((this.hget(k1, 'email') || '') !== a4) return 'changed'
        for (let i = 0; i < freed.length; i += 3) {
          if (freed[i + 2] === '1') this.hash(k4).set(freed[i] ?? '', freed[i + 1] ?? '')
        }
        this.hashes.delete(k1)
        this.hashes.delete(k2)
        if (this.strings.get(k3) === a3) this.strings.delete(k3)
        if (k5 !== undefined && this.strings.get(k5) === a3) this.strings.delete(k5)
        return 'released'
      }
      case 'lapse':
        if (this.hget(k1, 'nonce') !== a1 || this.hget(k1, 'status') !== 'pending') return 'changed'
        for (let i = 1; i < argv.length; i += 2) {
          if (this.hashes.get(k2)?.has(argv[i] ?? '') === true) this.hash(k3).set(argv[i] ?? '', argv[i + 1] ?? '')
        }
        return 'noted'
      case 'lapses':
        return [...(this.hashes.get(k1) ?? new Map<string, string>()).entries()].flat()
      case 'unrecord': {
        if (this.hget(k1, 'status') === 'claimed') return 'kept'
        const live = this.hashes.get(k3)?.get(a1)
        if (live !== undefined && live !== a2) return 'kept'
        this.hashes.get(k3)?.delete(a1)
        this.hashes.get(k2)?.delete(a1)
        return 'dropped'
      }
      case 'unlock':
        if (this.strings.get(k1) !== a1) return 0
        this.strings.delete(k1)
        return 1
      case 'epoch': {
        const current = this.hget(k1, a1)
        if (current !== false && current !== a2) return 'different'
        this.hash(k1).set(a1, a2)
        return 'written'
      }
      default:
        throw new Error('ERR unknown script')
    }
  }
}

type World = { chainId: number; now: bigint; claimed: Set<string>; reads: string[] }

function setup(more: Partial<World> = {}) {
  const w: World = { chainId: BASE, now: NOW, claimed: new Set(), reads: [], ...more }
  const redis = new FakeRedis()
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: P }
  const reads = {
    chainId: async () => {
      w.reads.push('chainId')
      return w.chainId
    },
    latestBlock: async () => {
      w.reads.push('latestBlock')
      return { number: LATEST, timestamp: w.now }
    },
    hasClaimed: async (vault: Address, giftId: bigint, recipient: Address, blockNumber: bigint) => {
      w.reads.push(`hasClaimed ${vault} ${giftId} ${blockNumber}`)
      return w.claimed.has(recipient.toLowerCase())
    },
  }
  const slots = escrowSlotStore({ store, chainId: BASE, vault: VAULT, reads })
  return { w, redis, store, slots }
}

const ref = (identityHash: Hex = ME, vault: Address = VAULT) => ({ chainId: BASE, vault, giftId: GIFT_ID, identityHash })
const request = (identityHash: Hex = ME, recipient: Address = WALLET_A, vault: Address = VAULT) => ({
  ...ref(identityHash, vault),
  recipient,
  nonce: nonceOf(identityHash, recipient),
})
const approval = (n: number, more: Partial<{ path: 'wallet' | 'relayer'; epoch: bigint; deadline: bigint }> = {}, recipient: Address = WALLET_A) => ({
  ...request(ME, recipient),
  deadline: more.deadline ?? NOW + 300n,
  path: more.path ?? ('wallet' as const),
  approvalHash: hashOf(n),
  declarationHash: DECLARATION,
  country: 'IN',
  at: NOW,
  epoch: more.epoch ?? 3n,
  slotsLeft: 5,
  readBlock: LATEST,
})
const tag = (vault: Address = VAULT) => `${P}{g:${BASE}:${vault.toLowerCase()}:${GIFT_ID}}`

describe('escrowSlotStore: one vault, its own keys', () => {
  it('is built only for a version 3 vault, and a call naming any other vault throws before any request', async () => {
    const { redis, store, slots } = setup()
    const reads = { chainId: async () => BASE, latestBlock: async () => ({ number: 1n, timestamp: 1n }), hasClaimed: async () => false }
    expect(() => escrowSlotStore({ store, chainId: BASE, vault: OLD_VAULT, reads })).toThrow(TypeError)
    expect(() => escrowSlotStore({ store, chainId: BASE, vault: BNB_VAULT, reads })).toThrow(TypeError)
    expect(() => escrowSlotStore({ store, chainId: 56, vault: VAULT, reads })).toThrow(TypeError)
    await expect(slots.reserveSlot(request(ME, WALLET_A, OLD_VAULT))).rejects.toThrow(TypeError)
    await expect(slots.readLapses({ ...ref(), chainId: 84532 })).rejects.toThrow(TypeError)
    await expect(slots.recordApproval({ ...approval(1), vault: OLD_VAULT })).rejects.toThrow(TypeError)
    expect(redis.requests).toBe(0)
  })

  it('gift 5 of this vault and gift 5 of the old vault never share a reservation, an approval or a lapse', async () => {
    const { redis, store, slots, w } = setup()
    expect(await reserveOld(store, request(ME, WALLET_A, OLD_VAULT))).toBe('reserved')
    const oldKeys = redis.snapshot()

    expect(await slots.reserveSlot(request())).toBe('reserved')
    expect(await slots.recordApproval(approval(1))).toBe('recorded')
    w.now = NOW + 301n
    expect(await slots.noteLapses(ref(), w.now, 3n)).toBe('noted')

    const after = redis.snapshot()
    for (const [key, value] of oldKeys) expect(after.get(key)).toBe(value)
    const written = [...after.keys()].filter((key) => !oldKeys.has(key))
    expect(written.length).toBeGreaterThan(0)
    for (const key of written) expect(key.startsWith(tag())).toBe(true)
    expect(await slots.readLapses(ref())).toEqual({ count: 1, lastDeadline: NOW + 300n })
    expect(await readOldLapses(store, ref(ME, OLD_VAULT))).toEqual({ count: 0, lastDeadline: 0n })
    expect((await readStoreSlot(store, ref(ME, OLD_VAULT))) as object).toMatchObject({ approvals: [], status: 'pending' })
  })
})

describe('escrowSlotStore: the epoch of every approval', () => {
  it('writes the epoch in its own key before store.ts records the approval, and readSlot hands it back', async () => {
    const { redis, store, slots } = setup()
    await slots.reserveSlot(request())
    redis.ran.length = 0
    expect(await slots.recordApproval(approval(1, { epoch: 7n }))).toBe('recorded')
    expect(redis.ran).toEqual(['epoch', 'record'])
    expect(redis.hashes.get(`${tag()}:ep:${ME}`)).toEqual(new Map([[hashOf(1), '7']]))
    const held = await slots.readSlot(ref())
    expect(held).toMatchObject({ recipient: WALLET_A, status: 'pending', approvals: [{ approvalHash: hashOf(1), epoch: 7n, path: 'wallet' }] })
    // The same record, read through store.ts itself: the keys are store.ts's own.
    expect(await readStoreSlot(store, ref())).toMatchObject({ approvals: [{ approvalHash: hashOf(1), deadline: NOW + 300n }] })
  })

  it('an epoch write that fails, or finds another epoch for the same approval, records nothing', async () => {
    const { redis, store, slots } = setup()
    await slots.reserveSlot(request())
    redis.failing.add('epoch')
    expect(await slots.recordApproval(approval(1))).toBe('store_unavailable')
    redis.failing.clear()
    redis.hashes.set(`${tag()}:ep:${ME}`, new Map([[hashOf(2), '2']]))
    expect(await slots.recordApproval(approval(2, { epoch: 3n }))).toBe('store_unavailable')
    expect(await readStoreSlot(store, ref())).toMatchObject({ approvals: [] })
  })

  it('a lost reply to the epoch write is settled by reading it back', async () => {
    const { redis, slots } = setup()
    await slots.reserveSlot(request())
    redis.losing.add('epoch')
    expect(await slots.recordApproval(approval(1, { epoch: 4n }))).toBe('recorded')
    expect(await slots.readSlot(ref())).toMatchObject({ approvals: [{ epoch: 4n }] })
  })

  it('an approval with no epoch on record is store_unavailable to readSlot and pending to the release and the lapse check', async () => {
    const { store, slots, w } = setup()
    await slots.reserveSlot(request())
    const { epoch: _, ...withoutEpoch } = approval(1)
    expect(await recordWithoutEpoch(store, withoutEpoch)).toBe('recorded')
    w.now = NOW + 301n
    expect(await slots.readSlot(ref())).toBe('store_unavailable')
    expect(await slots.releaseSlot(ref(), w.now, 3n)).toBe('pending')
    expect(await slots.noteLapses(ref(), w.now, 3n)).toBe('pending')
    expect(w.reads).toEqual([])
  })
})

describe('escrowSlotStore: lapses count only for the epoch now', () => {
  it("noteLapses charges a 'wallet' approval signed for the epoch now, never a relayer one or one from an earlier epoch", async () => {
    const { slots, w } = setup()
    await slots.reserveSlot(request())
    expect(await slots.recordApproval(approval(1, { path: 'wallet', epoch: 3n, deadline: NOW + 100n }))).toBe('recorded')
    expect(await slots.recordApproval(approval(2, { path: 'relayer', epoch: 3n, deadline: NOW + 200n }))).toBe('recorded')
    expect(await slots.recordApproval(approval(3, { path: 'wallet', epoch: 2n, deadline: NOW + 300n }))).toBe('recorded')
    w.now = NOW + 301n
    expect(await slots.noteLapses(ref(), w.now, 3n)).toBe('noted')
    expect(await slots.readLapses(ref())).toEqual({ count: 1, lastDeadline: NOW + 100n })
    expect(w.reads).toContain(`hasClaimed ${VAULT} ${GIFT_ID} ${LATEST}`)
  })

  it('a rotation between the approval and its release costs the person nothing; the same release in the same epoch costs one lapse', async () => {
    for (const [epochNow, lapses] of [
      [4n, 0],
      [3n, 1],
    ] as const) {
      const { slots, w } = setup()
      await slots.reserveSlot(request())
      await slots.recordApproval(approval(1, { epoch: 3n }))
      w.now = NOW + 301n
      expect(await slots.releaseSlot(ref(), w.now, epochNow)).toBe('released')
      expect(await slots.readLapses(ref())).toMatchObject({ count: lapses })
      expect(await slots.readSlot(ref())).toBeUndefined()
      expect(await slots.reserveSlot(request(ME, WALLET_B))).toBe('reserved')
    }
  })

  it('releaseSlot: pending while an approval can land or the chain is another one, claimed for good once the chain shows it', async () => {
    const { slots, w, redis } = setup()
    await slots.reserveSlot({ ...request(), emailHash: MAILBOX })
    await slots.recordApproval(approval(1))
    expect(await slots.releaseSlot(ref(), NOW + 100n, 3n)).toBe('pending')
    w.now = NOW + 301n
    w.chainId = 1
    expect(await slots.releaseSlot(ref(), w.now, 3n)).toBe('pending')
    w.chainId = BASE
    w.claimed.add(WALLET_A.toLowerCase())
    expect(await slots.releaseSlot(ref(), w.now, 3n)).toBe('claimed')
    expect(redis.hashes.get(`${tag()}:id:${ME}`)?.get('status')).toBe('claimed')
    expect(redis.hashes.get(`${tag()}:live`)?.get(hashOf(1))).toBe(`${NOW + 300n}:${LATEST}`)
    w.claimed.clear()
    expect(await slots.releaseSlot(ref(), w.now, 3n)).toBe('claimed')
    expect(await slots.reserveSlot({ ...request(OTHER, WALLET_B), emailHash: MAILBOX })).toBe('taken_by_identity')
  })
})

describe('escrowSlotStore: the history guard and the rest', () => {
  it('historyIntact: intact with the marker, lost without it or with one not in its form, store_unavailable when the read fails', async () => {
    const { redis, store, slots } = setup()
    expect(await slots.historyIntact()).toBe('lost')
    redis.strings.set(historyMarkerKey(store), 'restored by nobody')
    expect(await slots.historyIntact()).toBe('lost')
    redis.strings.set(historyMarkerKey(store), 'since:2026-11-30T00:00:00Z')
    expect(await slots.historyIntact()).toBe('intact')
    redis.failing.add('get')
    expect(await slots.historyIntact()).toBe('store_unavailable')
    expect(historyMarkerKey(store)).toBe(`${P}history`)
  })

  it('throws on a malformed field before any request', async () => {
    const { redis, slots } = setup()
    await expect(slots.recordApproval({ ...approval(1), country: 'in' })).rejects.toThrow(TypeError)
    await expect(slots.recordApproval({ ...approval(1), epoch: -1n })).rejects.toThrow(TypeError)
    await expect(slots.recordApproval({ ...approval(1), at: NOW + 301n })).rejects.toThrow(TypeError)
    await expect(slots.recordApproval({ ...approval(1), slotsLeft: 501 })).rejects.toThrow(TypeError)
    await expect(slots.releaseSlot(ref(), NOW, undefined as unknown as bigint)).rejects.toThrow(TypeError)
    await expect(slots.noteLapses({ ...ref(), identityHash: 'me' }, NOW, 3n)).rejects.toThrow(TypeError)
    expect(redis.requests).toBe(0)
  })

  it("passes the drops and the lock through to store.ts: a bare reservation goes back, a held lock is 'busy'", async () => {
    const { slots } = setup()
    await slots.reserveSlot(request())
    expect(await slots.dropReservation(request())).toBe('dropped')
    await slots.reserveSlot(request())
    await slots.recordApproval(approval(1))
    expect(await slots.dropReservation(request())).toBe('kept')
    expect(await slots.dropApproval({ ...ref(), approvalHash: hashOf(1), deadline: NOW + 300n })).toBe('dropped')
    expect(await slots.dropReservation(request())).toBe('dropped')
    const inner = await slots.withLock('claim:test', 1_000, async () => slots.withLock('claim:test', 1_000, async () => 'never'))
    expect(inner).toEqual({ ran: true, value: { ran: false, reason: 'busy' }, lost: false })
  })
})
