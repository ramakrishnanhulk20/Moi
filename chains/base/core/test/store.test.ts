// Not covered here: the real Upstash database and its Lua engine. A fake Redis stands in, running each script's
// logic in TypeScript, so this file proves how store.ts reads every reply (including lost, replayed and timed
// out ones), not that the Lua itself behaves on Upstash; prove-store runs the same calls against the real
// database. loadStoreEnv's tests live here because the store is its only user.
import { getAddress, type Address } from 'viem'
import { describe, expect, it } from 'vitest'
import { loadStoreEnv } from '../src/env.ts'
import {
  MAX_FLOOR_BATCH,
  SCRIPTS,
  addDaySpend,
  advanceKeeperCursor,
  clearUnsettledMark,
  dropApproval,
  dropReservation,
  giveBackDaySpend,
  noteLapses,
  readBelowFloor,
  readCreationBlock,
  readDaySpend,
  readKeeperCursor,
  readLapses,
  readRelayerLastSend,
  readRelayerNonce,
  readSlot,
  readUnsettledMark,
  recordApproval,
  recordBelowFloor,
  releaseSlot,
  reserveSlot,
  withLock,
  writeCreationBlock,
  writeRelayerLastSend,
  writeRelayerNonce,
  writeUnsettledMark,
  type ReleaseReader,
  type Store,
  type StoreRedis,
} from '../src/store.ts'

const storeUrl = 'https://example-store.upstash.io'
const storeToken = 'AX-test-token-not-real'

function envMessage(source: Record<string, string | undefined>): string {
  try {
    loadStoreEnv(source)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('loadStoreEnv accepted a bad environment')
}

describe('loadStoreEnv', () => {
  it('returns the two values, frozen', () => {
    const env = loadStoreEnv({ UPSTASH_REDIS_REST_URL: storeUrl, UPSTASH_REDIS_REST_TOKEN: storeToken, OTHER: 'x' })
    expect(env).toEqual({ UPSTASH_REDIS_REST_URL: storeUrl, UPSTASH_REDIS_REST_TOKEN: storeToken })
    expect(Object.isFrozen(env)).toBe(true)
  })

  it('names both when missing, empty counting as missing', () => {
    expect(envMessage({ UPSTASH_REDIS_REST_TOKEN: '' })).toBe(
      'Environment variables missing UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN.',
    )
  })

  it('refuses a plain http URL by name, never printing the URL or the token', () => {
    const plain = 'http://example-store.upstash.io'
    const message = envMessage({ UPSTASH_REDIS_REST_URL: plain, UPSTASH_REDIS_REST_TOKEN: storeToken })
    expect(message).toBe('Environment variables malformed UPSTASH_REDIS_REST_URL.')
    expect(message).not.toContain(plain)
    expect(message).not.toContain(storeToken)
  })
})

// The order the Lua scripts compare decimal strings in: by length, then by text.
const below = (a: string, b: string) => a.length < b.length || (a.length === b.length && a < b)

// The faults a real request can meet: 'timeout' never reached the server; 'drop' ran and the reply was lost;
// 'replay' ran, the reply was lost, and the client sent it again; 'null' ran and came back empty.
type Fault = 'timeout' | 'drop' | 'replay' | 'null'
type Op = 'eval' | 'get' | 'set'
type ScriptName = keyof typeof SCRIPTS

class FakeRedis {
  readonly strings = new Map<string, { value: string; expiresAt: number | undefined }>()
  readonly hashes = new Map<string, Map<string, string>>()
  readonly sets = new Map<string, Set<string>>()
  clock = 0
  requests = 0
  private faults: Array<{ fault: Fault; op: Op | 'any'; script: string | undefined }> = []

  fail(fault: Fault, op: Op | 'any' = 'any', script?: ScriptName): this {
    this.faults.push({ fault, op, script: script === undefined ? undefined : SCRIPTS[script] })
    return this
  }

  advance(ms: number): void {
    this.clock += ms
  }

  eval = async (script: string, keys: string[], args: unknown[]) =>
    this.apply('eval', script, () => this.runScript(script, keys, args.map(String)))

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => this.apply('get', undefined, () => this.getString(key))

  set = async (key: string, value: string, opts?: { nx?: boolean; px?: number }) =>
    this.apply('set', undefined, () => {
      if (opts?.nx === true && this.getString(key) !== null) return null
      this.strings.set(key, { value, expiresAt: opts?.px === undefined ? undefined : this.clock + opts.px })
      return 'OK'
    })

  private async apply(op: Op, script: string | undefined, run: () => unknown): Promise<unknown> {
    this.requests += 1
    const index = this.faults.findIndex(
      (f) => (f.op === 'any' || f.op === op) && (f.script === undefined || f.script === script),
    )
    const fault = index >= 0 ? this.faults.splice(index, 1)[0]?.fault : undefined
    await Promise.resolve()
    switch (fault) {
      case 'timeout':
        throw new Error('The operation was aborted due to timeout')
      case 'drop':
        run()
        throw new Error('fetch failed')
      case 'replay':
        run()
        return run()
      case 'null':
        run()
        return null
      default:
        return run()
    }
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

  hget(key: string, field: string): string | false {
    return this.hashes.get(key)?.get(field) ?? false
  }

  private hash(key: string): Map<string, string> {
    let h = this.hashes.get(key)
    if (h === undefined) {
      h = new Map()
      this.hashes.set(key, h)
    }
    return h
  }

  private flat(key: string): string[] {
    return [...(this.hashes.get(key) ?? new Map<string, string>()).entries()].flat()
  }

  // Each branch mirrors its Lua script line by line, so a change to one must be made to the other.
  private runScript(script: string, keys: string[], argv: string[]): unknown {
    const [k1 = '', k2 = ''] = keys
    const [a1 = '', a2 = '', a3 = '', a4 = ''] = argv
    switch (script) {
      case SCRIPTS.reserve: {
        const nonce = this.hget(k1, 'nonce')
        if (nonce !== false) {
          return nonce === a1 && this.hget(k1, 'recipient') === a2 ? 'held' : 'taken_by_identity'
        }
        const k3 = keys[2]
        if (k3 !== undefined) {
          const holder = this.getString(k3)
          if (holder !== null && holder !== a3) return 'taken_by_identity'
        }
        const owner = this.getString(k2)
        if (owner !== null && owner !== a3) return 'recipient_taken'
        const h = this.hash(k1)
        h.set('nonce', a1).set('recipient', a2).set('status', 'pending')
        this.strings.set(k2, { value: a3, expiresAt: undefined })
        if (k3 !== undefined) {
          h.set('email', a4)
          this.strings.set(k3, { value: a3, expiresAt: undefined })
        }
        return 'reserved'
      }
      case SCRIPTS.read:
        return [this.flat(k1), this.flat(k2)]
      case SCRIPTS.record: {
        if (this.hget(k1, 'nonce') !== a1) return 'not_holder'
        if (this.hashes.get(k2)?.has(a2) === true) return 'recorded'
        const [, , , a4 = '', a5 = '', a6 = '', a7 = ''] = argv
        const live = this.hashes.get(keys[2] ?? '') ?? new Map<string, string>()
        let count = 0
        for (const [field, value] of [...live.entries()]) {
          const [deadline = value, seen] = /^(\d+):(\d+)$/.exec(value)?.slice(1) ?? [value]
          if (below(deadline, a5)) live.delete(field)
          else if (seen === undefined || below(a7, seen)) count += 1
        }
        if (count >= Number(a6)) return 'gift_full'
        this.hash(keys[2] ?? '').set(a2, a4)
        this.hash(k2).set(a2, a3)
        return 'recorded'
      }
      case SCRIPTS.claim: {
        if (this.hget(k1, 'nonce') !== a1) return 'changed'
        this.hash(k1).set('status', 'claimed')
        const live = this.hashes.get(keys[2] ?? '')
        for (const [field, value] of live ?? []) {
          if (this.hashes.get(k2)?.has(field) === true && !value.includes(':')) live?.set(field, `${value}:${a2}`)
        }
        return 'claimed'
      }
      case SCRIPTS.release: {
        const [, , k3 = '', k4 = '', k5] = keys
        const freed = argv.slice(4)
        if (this.hget(k1, 'nonce') !== a1) return 'changed'
        if (this.hget(k1, 'status') !== 'pending') return 'changed'
        if ((this.hashes.get(k2)?.size ?? 0) !== Number(a2)) return 'changed'
        for (let i = 0; i < freed.length; i += 3) if (this.hashes.get(k2)?.has(freed[i] ?? '') !== true) return 'changed'
        if ((this.hget(k1, 'email') || '') !== a4) return 'changed'
        for (let i = 0; i < freed.length; i += 3) {
          if (freed[i + 2] === '1') this.hash(k4).set(freed[i] ?? '', freed[i + 1] ?? '')
        }
        this.hashes.delete(k1)
        this.hashes.delete(k2)
        if (this.getString(k3) === a3) this.strings.delete(k3)
        if (k5 !== undefined && this.getString(k5) === a3) this.strings.delete(k5)
        return 'released'
      }
      case SCRIPTS.lapse: {
        const k3 = keys[2] ?? ''
        if (this.hget(k1, 'nonce') !== a1 || this.hget(k1, 'status') !== 'pending') return 'changed'
        for (let i = 1; i < argv.length; i += 2) {
          if (this.hashes.get(k2)?.has(argv[i] ?? '') === true) this.hash(k3).set(argv[i] ?? '', argv[i + 1] ?? '')
        }
        return 'noted'
      }
      case SCRIPTS.lapses:
        return this.flat(k1)
      case SCRIPTS.unrecord: {
        const k3 = keys[2] ?? ''
        if (this.hget(k1, 'status') === 'claimed') return 'kept'
        const live = this.hashes.get(k3)?.get(a1)
        if (live !== undefined && live !== a2) return 'kept'
        this.hashes.get(k3)?.delete(a1)
        this.hashes.get(k2)?.delete(a1)
        return 'dropped'
      }
      case SCRIPTS.unlock:
        if (this.getString(k1) !== a1) return 0
        this.strings.delete(k1)
        return 1
      case SCRIPTS.spend: {
        const total = BigInt(this.getString(k1) ?? '0') + BigInt(a1)
        this.strings.set(k1, { value: total.toString(), expiresAt: undefined })
        return this.getString(k1)
      }
      case SCRIPTS.cursor: {
        const current = this.getString(k1)
        if (current === null || a1.length > current.length || (a1.length === current.length && a1 > current)) {
          this.strings.set(k1, { value: a1, expiresAt: undefined })
        }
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
}

const CHAIN_ID = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const otherVault: Address = getAddress('0x00000000000000000000000000000000000Fa017')
const giftId = 9n
const alice = `0x${'a1'.repeat(32)}`
const bob = `0x${'b2'.repeat(32)}`
const carol = `0x${'c3'.repeat(32)}`
const aliceWallet: Address = getAddress('0x000000000000000000000000000000000000a11c')
const bobWallet: Address = getAddress('0x000000000000000000000000000000000000b0b0')
const nonceA = 'nonce-aaaaaaaaaaaaaaaa'
const nonceB = 'nonce-bbbbbbbbbbbbbbbb'
const nonceC = 'nonce-cccccccccccccccc'

function setup(): { fake: FakeRedis; store: Store } {
  const fake = new FakeRedis()
  return { fake, store: { redis: fake as unknown as StoreRedis, prefix: 'moi:t:' } }
}

const reserve = (store: Store, identityHash: string, recipient: Address, nonce: string, id = giftId, v = vault) =>
  reserveSlot(store, { chainId: CHAIN_ID, vault: v, giftId: id, identityHash, recipient, nonce })

// Written out by hand, not with the code under test, so a change to the key form fails here.
const tagOf = (id = giftId, v = vault) => `moi:t:{g:${CHAIN_ID}:${v.toLowerCase()}:${id}}`
const idKey = (identity: string, id = giftId, v = vault) => `${tagOf(id, v)}:id:${identity}`
const rcKey = (wallet: Address, id = giftId) => `${tagOf(id)}:rc:${wallet.toLowerCase()}`
const mailbox = `0x${'e1'.repeat(32)}`
const emKey = (id = giftId) => `${tagOf(id)}:em:${mailbox}`
const mailboxSlot = (identityHash: string, recipient: Address, nonce: string) => ({
  chainId: CHAIN_ID,
  vault,
  giftId,
  identityHash,
  recipient,
  nonce,
  emailHash: mailbox,
})

describe('reserveSlot', () => {
  it('reserved: writes the pending record and the recipient pointer under the gift hash tag', async () => {
    const { fake, store } = setup()
    expect(await reserve(store, alice, aliceWallet, nonceA)).toBe('reserved')
    expect(Object.fromEntries(fake.hashes.get(idKey(alice)) ?? [])).toEqual({
      nonce: nonceA,
      recipient: aliceWallet,
      status: 'pending',
    })
    expect(fake.getString(rcKey(aliceWallet))).toBe(alice)
  })

  it('held: the same identity, nonce and recipient again', async () => {
    const { store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await reserve(store, alice, aliceWallet, nonceA)).toBe('held')
  })

  it('taken_by_identity: the same identity with another nonce, or the same nonce for another recipient', async () => {
    const { store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await reserve(store, alice, aliceWallet, nonceB)).toBe('taken_by_identity')
    expect(await reserve(store, alice, bobWallet, nonceA)).toBe('taken_by_identity')
  })

  it("recipient_taken: another identity naming the first one's recipient, in any letter case", async () => {
    const { store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await reserve(store, carol, aliceWallet.toLowerCase() as Address, nonceC)).toBe('recipient_taken')
  })

  it('a second identity gets its own slot, and the same identity is free on another gift', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await reserve(store, bob, bobWallet, nonceB)).toBe('reserved')
    expect(await reserve(store, alice, aliceWallet, nonceC, 10n)).toBe('reserved')
    expect(fake.hashes.has(idKey(alice, 10n))).toBe(true)
  })

  it('the same gift id on another vault is another gift, with the vault in lowercase in the hash tag', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await reserve(store, alice, aliceWallet, nonceB, giftId, otherVault)).toBe('reserved')
    expect(idKey(alice, giftId, otherVault)).toBe(`moi:t:{g:84532:0x00000000000000000000000000000000000fa017:9}:id:${alice}`)
    expect(fake.hashes.has(idKey(alice, giftId, otherVault))).toBe(true)
    expect(fake.hashes.get(idKey(alice))?.get('nonce')).toBe(nonceA)
  })

  it('a lost reply after the write is settled by reading our nonce back', async () => {
    const { fake, store } = setup()
    fake.fail('drop', 'eval', 'reserve')
    expect(await reserve(store, alice, aliceWallet, nonceA)).toBe('reserved')
  })

  it('a replayed command finds our own nonce and answers held, never taken', async () => {
    const { fake, store } = setup()
    fake.fail('replay', 'eval', 'reserve')
    expect(await reserve(store, alice, aliceWallet, nonceA)).toBe('held')
  })

  it('a null reply is never read as success: only the read-back decides', async () => {
    const { fake, store } = setup()
    fake.fail('null', 'eval', 'reserve')
    expect(await reserve(store, alice, aliceWallet, nonceA)).toBe('reserved')
    fake.fail('null', 'eval', 'reserve')
    expect(await reserve(store, alice, aliceWallet, nonceB)).toBe('store_unavailable')
  })

  it('store_unavailable: a timeout before the write, with nothing written', async () => {
    const { fake, store } = setup()
    fake.fail('timeout', 'eval', 'reserve')
    expect(await reserve(store, alice, aliceWallet, nonceA)).toBe('store_unavailable')
    expect(fake.hashes.size).toBe(0)
  })

  it('store_unavailable: the write landed but its reply and the read-back both failed', async () => {
    const { fake, store } = setup()
    fake.fail('drop', 'eval', 'reserve').fail('timeout', 'eval', 'read')
    expect(await reserve(store, alice, aliceWallet, nonceA)).toBe('store_unavailable')
  })

  it('store_unavailable: a lost refusal reads back another nonce, which is doubt, not success', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    fake.fail('drop', 'eval', 'reserve')
    expect(await reserve(store, alice, aliceWallet, nonceB)).toBe('store_unavailable')
  })

  it('a mailbox: another identity reserving under the same email hash is taken_by_identity, whatever its recipient', async () => {
    const { fake, store } = setup()
    expect(await reserveSlot(store, mailboxSlot(alice, aliceWallet, nonceA))).toBe('reserved')
    expect(fake.hget(idKey(alice), 'email')).toBe(mailbox)
    expect(fake.getString(emKey())).toBe(alice)
    expect(await reserveSlot(store, mailboxSlot(bob, bobWallet, nonceB))).toBe('taken_by_identity')
    expect(fake.hashes.has(idKey(bob))).toBe(false)
    expect(await reserveSlot(store, mailboxSlot(alice, aliceWallet, nonceA))).toBe('held')
    expect(await reserve(store, bob, bobWallet, nonceB)).toBe('reserved')
  })

  it.each([
    ['an email as identity', { identityHash: 'alice@example.com' }],
    ['a raw address as the email hash', { emailHash: 'alice@example.com' }],
    ['a short identity hash', { identityHash: `0x${'a1'.repeat(31)}` }],
    ['chain id 0', { chainId: 0 }],
    ['a vault that is not an address', { vault: '0x1234' as Address }],
    ['a vault with a bad checksum', { vault: '0x955859177b4Ef1229EB53Ad3D0398d3773eEA0fa' as Address }],
    ['a negative gift id', { giftId: -1n }],
    ['a gift id as a number', { giftId: 9 as unknown as bigint }],
    ['a recipient that is not an address', { recipient: 'bob' as Address }],
    ['a short nonce', { nonce: 'abc' }],
    ['a nonce with a brace', { nonce: 'nonce-{aaaaaaaaaaaaaa}' }],
  ])('throws before any request on %s', async (_, bad) => {
    const { fake, store } = setup()
    const r = { chainId: CHAIN_ID, vault, giftId, identityHash: alice, recipient: aliceWallet, nonce: nonceA, ...bad }
    await expect(reserveSlot(store, r)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

const chainNow = 1_800_000_000n
const approvalHash = `0x${'e5'.repeat(32)}`
const declarationHash = `0x${'d4'.repeat(32)}`

const approval = (overrides: Partial<Parameters<typeof recordApproval>[1]> = {}) => ({
  chainId: CHAIN_ID,
  vault,
  giftId,
  identityHash: alice,
  nonce: nonceA,
  deadline: chainNow - 10n,
  path: 'relayer' as const,
  approvalHash,
  declarationHash,
  country: 'DE',
  at: chainNow - 310n,
  slotsLeft: 1,
  readBlock: 777n,
  ...overrides,
})

const apKey = (identity: string) => `${tagOf()}:ap:${identity}`
const lpKey = (identity: string) => `${tagOf()}:lp:${identity}`
const liveKey = `${tagOf()}:live`

describe('recordApproval', () => {
  it('recorded: appends the entry with chain time, keyed by the identity hash, never an email', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await recordApproval(store, approval())).toBe('recorded')
    const stored = fake.hashes.get(apKey(alice))?.get(approvalHash)
    expect(JSON.parse(stored ?? '{}')).toEqual({
      deadline: String(chainNow - 10n),
      path: 'relayer',
      approvalHash,
      declarationHash,
      country: 'DE',
      at: String(chainNow - 310n),
    })
    const everything = JSON.stringify([...fake.hashes.entries()].map(([k, v]) => [k, [...v.entries()]]))
    expect(everything).not.toContain('@')
  })

  it('not_holder: a wrong nonce, or no slot at all', async () => {
    const { store } = setup()
    expect(await recordApproval(store, approval())).toBe('not_holder')
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await recordApproval(store, approval({ nonce: nonceB }))).toBe('not_holder')
  })

  it('a replayed command records the approval once', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    fake.fail('replay', 'eval', 'record')
    expect(await recordApproval(store, approval())).toBe('recorded')
    expect(fake.hashes.get(apKey(alice))?.size).toBe(1)
  })

  it('a lost reply is settled by reading the entry back', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    fake.fail('drop', 'eval', 'record')
    expect(await recordApproval(store, approval())).toBe('recorded')
  })

  it('store_unavailable: a timeout before the write, or a lost reply whose read-back fails', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    fake.fail('timeout', 'eval', 'record')
    expect(await recordApproval(store, approval())).toBe('store_unavailable')
    fake.fail('drop', 'eval', 'record').fail('timeout', 'eval', 'read')
    expect(await recordApproval(store, approval({ approvalHash: `0x${'f6'.repeat(32)}` }))).toBe('store_unavailable')
  })

  it.each([
    ['a lowercase country', { country: 'de' }],
    ['a three-letter country', { country: 'DEU' }],
    ['a short approval hash', { approvalHash: '0x1234' }],
    ['a raw declaration', { declarationHash: 'I am not in the US' }],
    ['another path', { path: 'email' as 'wallet' }],
    ['a negative deadline', { deadline: -1n }],
    ['a deadline past uint64', { deadline: 2n ** 64n }],
    ['at after the deadline', { at: chainNow }],
    ['negative slots left', { slotsLeft: -1 }],
    ['more slots left than a gift has', { slotsLeft: 501 }],
    ['fractional slots left', { slotsLeft: 1.5 }],
    ['a negative read block', { readBlock: -1n }],
  ])('throws before any request on %s', async (_, bad) => {
    const { fake, store } = setup()
    await expect(recordApproval(store, approval(bad))).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

describe('recordApproval: never more live approvals than slots left', () => {
  const live = (deadline: bigint, at = chainNow) => ({ deadline, at, slotsLeft: 2 })
  const holders = async (store: Store) => {
    for (const [who, wallet, nonce] of [[alice, aliceWallet, nonceA], [bob, bobWallet, nonceB], [carol, getAddress('0x000000000000000000000000000000000000ca01'), nonceC]] as const) {
      expect(await reserve(store, who, wallet, nonce)).toBe('reserved')
    }
  }
  const hash = (n: number) => `0x${n.toString(16).padStart(2, '0').repeat(32)}`

  it('gift_full: a third approval while two can still land on a gift with two slots left; nothing is written for it', async () => {
    const { fake, store } = setup()
    await holders(store)
    expect(await recordApproval(store, approval({ ...live(chainNow + 300n), approvalHash: hash(1) }))).toBe('recorded')
    expect(await recordApproval(store, approval({ ...live(chainNow + 300n), identityHash: bob, nonce: nonceB, approvalHash: hash(2) }))).toBe('recorded')
    const third = approval({ ...live(chainNow + 300n), identityHash: carol, nonce: nonceC, approvalHash: hash(3) })
    expect(await recordApproval(store, third)).toBe('gift_full')
    expect(fake.hashes.get(apKey(carol))?.size ?? 0).toBe(0)
    expect([...(fake.hashes.get(liveKey)?.keys() ?? [])]).toEqual([hash(1), hash(2)])
  })

  it('a deadline before chain time no longer counts and is dropped; one equal to it still counts', async () => {
    const { fake, store } = setup()
    await holders(store)
    await recordApproval(store, approval({ ...live(chainNow - 1n, chainNow - 300n), approvalHash: hash(1) }))
    await recordApproval(store, approval({ ...live(chainNow), identityHash: bob, nonce: nonceB, approvalHash: hash(2) }))
    const third = approval({ ...live(chainNow + 300n), identityHash: carol, nonce: nonceC, approvalHash: hash(3) })
    expect(await recordApproval(store, third)).toBe('recorded')
    expect([...(fake.hashes.get(liveKey)?.keys() ?? [])]).toEqual([hash(2), hash(3)])
  })

  it('a replay of an approval already recorded answers recorded even when the gift is now full', async () => {
    const { store } = setup()
    await holders(store)
    const first = approval({ ...live(chainNow + 300n), slotsLeft: 1, approvalHash: hash(1) })
    expect(await recordApproval(store, first)).toBe('recorded')
    expect(await recordApproval(store, first)).toBe('recorded')
  })

  it('a claim seen at or before the block the slots were read at stops counting; one seen after it still counts', async () => {
    const { store } = setup()
    await holders(store)
    await recordApproval(store, approval({ ...live(chainNow + 300n), slotsLeft: 1, approvalHash: hash(1) }))
    expect(await release(store, fakeChain({ claimed: true, number: 900n }).client)).toBe('claimed')
    const bobs = approval({ ...live(chainNow + 300n), identityHash: bob, nonce: nonceB, approvalHash: hash(2), slotsLeft: 1 })
    expect(await recordApproval(store, { ...bobs, readBlock: 899n })).toBe('gift_full')
    expect(await recordApproval(store, { ...bobs, readBlock: 900n })).toBe('recorded')
  })
})

type ChainWorld = {
  chainId?: number
  number?: bigint
  timestamp?: bigint
  claimed?: boolean
  failOn?: 'getChainId' | 'getBlock' | 'hasClaimed'
  during?: () => Promise<unknown>
}

function fakeChain(w: ChainWorld = {}) {
  const reads: Array<{ functionName: string; args: readonly unknown[]; blockNumber: unknown }> = []
  const client = {
    getChainId: async () => {
      if (w.failOn === 'getChainId') throw new Error('rpc down')
      return w.chainId ?? CHAIN_ID
    },
    getBlock: async () => {
      if (w.failOn === 'getBlock') throw new Error('rpc down')
      return { number: w.number ?? 777n, timestamp: w.timestamp ?? chainNow }
    },
    readContract: async (p: { functionName: string; args: readonly unknown[]; blockNumber?: bigint }) => {
      reads.push({ functionName: p.functionName, args: p.args, blockNumber: p.blockNumber })
      if (w.failOn === 'hasClaimed') throw new Error('rpc down')
      await w.during?.()
      return w.claimed ?? false
    },
  }
  return { client: client as unknown as ReleaseReader, reads }
}

const release = (store: Store, client: ReleaseReader, now = chainNow, identityHash = alice) =>
  releaseSlot(store, client, { chainId: CHAIN_ID, vault, giftId, identityHash }, now)

async function heldWithApproval(store: Store, overrides: Partial<Parameters<typeof recordApproval>[1]> = {}) {
  await reserve(store, alice, aliceWallet, nonceA)
  expect(await recordApproval(store, approval(overrides))).toBe('recorded')
}

describe('releaseSlot', () => {
  it('released: every deadline has passed and the chain shows no claim; identity and recipient are free', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    const { client, reads } = fakeChain()
    expect(await release(store, client)).toBe('released')
    expect(reads).toEqual([{ functionName: 'hasClaimed', args: [giftId, aliceWallet], blockNumber: 777n }])
    expect(fake.hashes.has(idKey(alice))).toBe(false)
    expect(fake.hashes.has(apKey(alice))).toBe(false)
    expect(fake.getString(rcKey(aliceWallet))).toBeNull()
    expect(await reserve(store, carol, aliceWallet, nonceC)).toBe('reserved')
  })

  it('released: the mailbox pointer goes with the slot, so another account on that mailbox may reserve', async () => {
    const { fake, store } = setup()
    await reserveSlot(store, mailboxSlot(alice, aliceWallet, nonceA))
    expect(await recordApproval(store, approval())).toBe('recorded')
    expect(await release(store, fakeChain().client)).toBe('released')
    expect(fake.getString(emKey())).toBeNull()
    expect(await reserveSlot(store, mailboxSlot(bob, bobWallet, nonceB))).toBe('reserved')
  })

  it('released: a slot reserved but never approved, and a slot with no record at all', async () => {
    const { store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await release(store, fakeChain().client)).toBe('released')
    expect(await release(store, fakeChain().client)).toBe('released')
  })

  it('pending: a deadline equal to chain time; released once chain time passes it', async () => {
    const { store } = setup()
    await heldWithApproval(store, { deadline: chainNow, at: chainNow - 300n })
    expect(await release(store, fakeChain().client)).toBe('pending')
    expect(await release(store, fakeChain({ timestamp: chainNow + 1n }).client, chainNow + 1n)).toBe('released')
  })

  it('pending: chain time is past the deadline but the block hasClaimed was read at is not', async () => {
    const { store } = setup()
    await heldWithApproval(store)
    expect(await release(store, fakeChain({ timestamp: chainNow - 10n }).client)).toBe('pending')
  })

  it('claimed: the vault shows the claim, even before the deadline; the record is kept for good', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store, { deadline: chainNow + 300n, at: chainNow })
    expect(await release(store, fakeChain({ claimed: true }).client)).toBe('claimed')
    expect(fake.hget(idKey(alice), 'status')).toBe('claimed')
    const { client, reads } = fakeChain({ failOn: 'getChainId' })
    expect(await release(store, client, chainNow + 10_000n)).toBe('claimed')
    expect(reads).toEqual([])
    expect(await reserve(store, alice, aliceWallet, nonceB)).toBe('taken_by_identity')
  })

  it.each(['getChainId', 'getBlock', 'hasClaimed'] as const)('pending: the %s read fails', async (failOn) => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    expect(await release(store, fakeChain({ failOn }).client)).toBe('pending')
    expect(fake.hashes.has(idKey(alice))).toBe(true)
  })

  it('pending: the RPC answers for another chain', async () => {
    const { store } = setup()
    await heldWithApproval(store)
    expect(await release(store, fakeChain({ chainId: 8453 }).client)).toBe('pending')
  })

  it('pending: the store read times out', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    fake.fail('timeout', 'eval', 'read')
    expect(await release(store, fakeChain().client)).toBe('pending')
  })

  it('pending: an approval recorded while the chain was being read keeps the slot', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    const late = () =>
      recordApproval(store, approval({ approvalHash: `0x${'f6'.repeat(32)}`, deadline: chainNow + 300n, at: chainNow }))
    expect(await release(store, fakeChain({ during: late }).client)).toBe('pending')
    expect(fake.hashes.get(apKey(alice))?.size).toBe(2)
  })

  it('pending on a lost release reply; the next call finds the slot free', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    fake.fail('drop', 'eval', 'release')
    expect(await release(store, fakeChain().client)).toBe('pending')
    expect(await release(store, fakeChain().client)).toBe('released')
  })

  it('pending: a record that does not parse', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    fake.hashes.get(apKey(alice))?.set(approvalHash, '{"deadline":"1"}')
    expect(await release(store, fakeChain().client)).toBe('pending')
    fake.hashes.get(apKey(alice))?.delete(approvalHash)
    fake.hashes.get(idKey(alice))?.set('status', 'unknown')
    expect(await release(store, fakeChain().client)).toBe('pending')
  })

  it('throws before any request on a malformed vault or chain time', async () => {
    const { fake, store } = setup()
    const { client } = fakeChain()
    await expect(
      releaseSlot(store, client, { chainId: CHAIN_ID, vault: 'vault' as Address, giftId, identityHash: alice }, chainNow),
    ).rejects.toThrow(TypeError)
    await expect(release(store, client, -1n)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })

  it('released: each wallet approval it frees is kept in the lapse record, which outlives the slot', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store, { path: 'wallet' })
    expect(await release(store, fakeChain().client)).toBe('released')
    expect(Object.fromEntries(fake.hashes.get(lpKey(alice)) ?? [])).toEqual({ [approvalHash]: String(chainNow - 10n) })
    expect(await readLapses(store, { ...giftRef, identityHash: alice })).toEqual({ count: 1, lastDeadline: chainNow - 10n })
  })

  it('released: a relayer approval that never landed frees the slot with no lapse; beside a wallet one, only that one is kept', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    expect(await release(store, fakeChain().client)).toBe('released')
    expect(fake.hashes.has(lpKey(alice))).toBe(false)
    expect(await readLapses(store, { ...giftRef, identityHash: alice })).toEqual({ count: 0, lastDeadline: 0n })
    const mixed = setup()
    const walletHash = `0x${'f6'.repeat(32)}`
    await heldWithApproval(mixed.store, { slotsLeft: 2 })
    const walletApproval = approval({ path: 'wallet', approvalHash: walletHash, deadline: chainNow - 5n, at: chainNow - 305n, slotsLeft: 2 })
    expect(await recordApproval(mixed.store, walletApproval)).toBe('recorded')
    expect(await release(mixed.store, fakeChain().client)).toBe('released')
    expect(Object.fromEntries(mixed.fake.hashes.get(lpKey(alice)) ?? [])).toEqual({ [walletHash]: String(chainNow - 5n) })
  })

  it('pending: an approval deleted and another recorded since the read, the count unchanged, keeps the slot', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    const swap = async () => {
      fake.hashes.get(apKey(alice))?.delete(approvalHash)
      fake.hashes.get(apKey(alice))?.set(`0x${'f6'.repeat(32)}`, '{}')
    }
    expect(await release(store, fakeChain({ during: swap }).client)).toBe('pending')
    expect(fake.hashes.has(idKey(alice))).toBe(true)
    expect(fake.hashes.has(lpKey(alice))).toBe(false)
  })
})

describe('noteLapses', () => {
  const note = (store: Store, client: ReleaseReader, now = chainNow) =>
    noteLapses(store, client, { ...giftRef, identityHash: alice }, now)

  it('noted: a wallet approval past its deadline with no claim on chain joins the lapse record; the slot stays', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store, { path: 'wallet' })
    expect(await note(store, fakeChain().client)).toBe('noted')
    expect(Object.fromEntries(fake.hashes.get(lpKey(alice)) ?? [])).toEqual({ [approvalHash]: String(chainNow - 10n) })
    expect(fake.hget(idKey(alice), 'status')).toBe('pending')
    expect(fake.hashes.get(apKey(alice))?.size).toBe(1)
    expect(await note(store, fakeChain().client)).toBe('noted')
    expect(fake.hashes.get(lpKey(alice))?.size).toBe(1)
  })

  it('noted with nothing written: no record, or no approval past its deadline yet', async () => {
    const { fake, store } = setup()
    expect(await note(store, fakeChain().client)).toBe('noted')
    await heldWithApproval(store, { deadline: chainNow, at: chainNow - 300n })
    const { client, reads } = fakeChain()
    expect(await note(store, client)).toBe('noted')
    expect(reads).toEqual([])
    expect(fake.hashes.has(lpKey(alice))).toBe(false)
  })

  it('noted with no lapse: a relayer approval that ended unclaimed was ours to deliver, though the chain is still read', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    const { client, reads } = fakeChain()
    expect(await note(store, client)).toBe('noted')
    expect(reads.map((r) => r.functionName)).toEqual(['hasClaimed'])
    expect(fake.hashes.has(lpKey(alice))).toBe(false)
    expect(await readLapses(store, { ...giftRef, identityHash: alice })).toEqual({ count: 0, lastDeadline: 0n })
    expect(await note(store, fakeChain({ claimed: true }).client)).toBe('claimed')
    expect(fake.hget(idKey(alice), 'status')).toBe('claimed')
  })

  it('claimed: the chain shows the claim, so nothing lapsed and the slot is marked claimed', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store, { path: 'wallet' })
    expect(await note(store, fakeChain({ claimed: true }).client)).toBe('claimed')
    expect(fake.hget(idKey(alice), 'status')).toBe('claimed')
    expect(fake.hashes.has(lpKey(alice))).toBe(false)
  })

  it.each([
    ['the hasClaimed read fails', { failOn: 'hasClaimed' as const }],
    ['the RPC answers for another chain', { chainId: 8453 }],
    ['the block hasClaimed was read at is not past the deadline', { timestamp: chainNow - 10n }],
  ])('pending, with nothing recorded: %s', async (_, chain) => {
    const { fake, store } = setup()
    await heldWithApproval(store, { path: 'wallet' })
    expect(await note(store, fakeChain(chain).client)).toBe('pending')
    expect(fake.hashes.has(lpKey(alice))).toBe(false)
  })

  it('pending on a lost reply; the next call records the lapse once', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store, { path: 'wallet' })
    fake.fail('timeout', 'eval', 'lapse')
    expect(await note(store, fakeChain().client)).toBe('pending')
    expect(await note(store, fakeChain().client)).toBe('noted')
    expect(fake.hashes.get(lpKey(alice))?.size).toBe(1)
  })
})

describe('readLapses', () => {
  it('none before anything lapsed; then the count and the latest deadline', async () => {
    const { fake, store } = setup()
    const ref = { ...giftRef, identityHash: alice }
    expect(await readLapses(store, ref)).toEqual({ count: 0, lastDeadline: 0n })
    fake.hashes.set(lpKey(alice), new Map([[`0x${'01'.repeat(32)}`, '1800000300'], [`0x${'02'.repeat(32)}`, '1800001500']]))
    expect(await readLapses(store, ref)).toEqual({ count: 2, lastDeadline: 1_800_001_500n })
  })

  it('store_unavailable: a failed read, or an entry that is not a hash and a deadline', async () => {
    const { fake, store } = setup()
    const ref = { ...giftRef, identityHash: alice }
    fake.fail('timeout', 'eval', 'lapses')
    expect(await readLapses(store, ref)).toBe('store_unavailable')
    fake.hashes.set(lpKey(alice), new Map([[`0x${'01'.repeat(32)}`, 'soon']]))
    expect(await readLapses(store, ref)).toBe('store_unavailable')
  })
})

describe('dropApproval', () => {
  const live = { deadline: chainNow + 300n, at: chainNow, slotsLeft: 1 }
  const drop = (store: Store, deadline = chainNow + 300n) =>
    dropApproval(store, { ...giftRef, identityHash: alice, approvalHash, deadline })

  it('dropped: the live entry and the record go, so the gift has its slot back; a second drop is a no-op', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store, live)
    expect(await drop(store)).toBe('dropped')
    expect(fake.hashes.get(liveKey)?.size ?? 0).toBe(0)
    expect(fake.hashes.get(apKey(alice))?.size ?? 0).toBe(0)
    expect(await drop(store)).toBe('dropped')
    await reserve(store, bob, bobWallet, nonceB)
    expect(await recordApproval(store, approval({ ...live, identityHash: bob, nonce: nonceB, approvalHash: `0x${'f6'.repeat(32)}` }))).toBe('recorded')
  })

  it('kept: a claimed slot, or a live entry that carries a claim mark', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store, live)
    fake.hashes.get(liveKey)?.set(approvalHash, `${chainNow + 300n}:777`)
    expect(await drop(store)).toBe('kept')
    expect(fake.hashes.get(apKey(alice))?.size).toBe(1)
    const other = setup()
    await heldWithApproval(other.store, live)
    other.fake.hashes.get(idKey(alice))?.set('status', 'claimed')
    expect(await drop(other.store)).toBe('kept')
  })

  it('a lost reply is settled by running the compare-and-delete again; two failures are store_unavailable', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store, live)
    fake.fail('drop', 'eval', 'unrecord')
    expect(await drop(store)).toBe('dropped')
    fake.fail('timeout', 'eval', 'unrecord').fail('timeout', 'eval', 'unrecord')
    expect(await drop(store)).toBe('store_unavailable')
  })

  it('throws before any request on a malformed approval hash or deadline', async () => {
    const { fake, store } = setup()
    await expect(dropApproval(store, { ...giftRef, identityHash: alice, approvalHash: '0x1234', deadline: 1n })).rejects.toThrow(TypeError)
    await expect(drop(store, -1n)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

describe('readSlot', () => {
  it('reads the record and its approvals without changing anything', async () => {
    const { fake, store } = setup()
    expect(await readSlot(store, { ...giftRef, identityHash: alice })).toBeUndefined()
    await heldWithApproval(store)
    const before = JSON.stringify([...fake.hashes.entries()].map(([k, v]) => [k, [...v.entries()]]))
    expect(await readSlot(store, { ...giftRef, identityHash: alice })).toEqual({
      nonce: nonceA,
      recipient: aliceWallet,
      status: 'pending',
      approvals: [
        { deadline: chainNow - 10n, path: 'relayer', approvalHash, declarationHash, country: 'DE', at: chainNow - 310n },
      ],
    })
    expect(JSON.stringify([...fake.hashes.entries()].map(([k, v]) => [k, [...v.entries()]]))).toBe(before)
  })

  it('store_unavailable: the read fails or the record does not parse', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    fake.fail('timeout', 'eval', 'read')
    expect(await readSlot(store, { ...giftRef, identityHash: alice })).toBe('store_unavailable')
    fake.hashes.get(idKey(alice))?.set('status', 'unknown')
    expect(await readSlot(store, { ...giftRef, identityHash: alice })).toBe('store_unavailable')
  })

  it('throws before any request on a malformed identity', async () => {
    const { fake, store } = setup()
    await expect(readSlot(store, { ...giftRef, identityHash: 'alice@example.com' })).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

describe('dropReservation', () => {
  const drop = (store: Store, nonce = nonceA) =>
    dropReservation(store, { ...giftRef, identityHash: alice, recipient: aliceWallet, nonce })

  it('dropped: a reservation with no approval goes, recipient pointer included, and the wallet is free again', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    expect(await drop(store)).toBe('dropped')
    expect(fake.hashes.has(idKey(alice))).toBe(false)
    expect(fake.getString(rcKey(aliceWallet))).toBeNull()
    expect(await reserve(store, alice, bobWallet, nonceB)).toBe('reserved')
  })

  it('kept: a reservation that holds an approval, another nonce, or a claim', async () => {
    const { fake, store } = setup()
    await heldWithApproval(store)
    expect(await drop(store)).toBe('kept')
    expect(fake.hashes.get(apKey(alice))?.size).toBe(1)
    const other = setup()
    await reserve(other.store, alice, aliceWallet, nonceA)
    expect(await drop(other.store, nonceB)).toBe('kept')
    other.fake.hashes.get(idKey(alice))?.set('status', 'claimed')
    expect(await drop(other.store)).toBe('kept')
    expect(other.fake.hashes.has(idKey(alice))).toBe(true)
  })

  it('a lost reply after the delete is settled by reading that the record is gone', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    fake.fail('drop', 'eval', 'release')
    expect(await drop(store)).toBe('dropped')
  })

  it('a reservation under a mailbox goes with its pointer only when that mailbox is named; otherwise it is kept', async () => {
    const { fake, store } = setup()
    await reserveSlot(store, mailboxSlot(alice, aliceWallet, nonceA))
    expect(await drop(store)).toBe('kept')
    expect(await dropReservation(store, { ...mailboxSlot(alice, aliceWallet, nonceA), emailHash: `0x${'e2'.repeat(32)}` })).toBe('kept')
    expect(fake.getString(emKey())).toBe(alice)
    expect(await dropReservation(store, mailboxSlot(alice, aliceWallet, nonceA))).toBe('dropped')
    expect([fake.hashes.has(idKey(alice)), fake.getString(emKey()), fake.getString(rcKey(aliceWallet))]).toEqual([false, null, null])
  })

  it('store_unavailable: the delete never ran and the record is still ours, or the read-back fails', async () => {
    const { fake, store } = setup()
    await reserve(store, alice, aliceWallet, nonceA)
    fake.fail('timeout', 'eval', 'release')
    expect(await drop(store)).toBe('store_unavailable')
    expect(fake.hashes.has(idKey(alice))).toBe(true)
    fake.fail('timeout', 'eval', 'release').fail('timeout', 'eval', 'read')
    expect(await drop(store)).toBe('store_unavailable')
  })

  it('throws before any request on a malformed nonce or recipient', async () => {
    const { fake, store } = setup()
    await expect(drop(store, 'abc')).rejects.toThrow(TypeError)
    await expect(
      dropReservation(store, { ...giftRef, identityHash: alice, recipient: 'bob' as Address, nonce: nonceA }),
    ).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

const giftRef = { chainId: CHAIN_ID, vault, giftId }
const cbKey = (id = giftId) => `${tagOf(id)}:cb`

describe('creation block cache', () => {
  it('reads nothing until written, then the block, stored as decimal text under the gift hash tag with no expiry', async () => {
    const { fake, store } = setup()
    expect(await readCreationBlock(store, giftRef)).toBeUndefined()
    expect(await writeCreationBlock(store, giftRef, 59_415_901n)).toBe('written')
    expect(fake.strings.get(cbKey())).toEqual({ value: '59415901', expiresAt: undefined })
    expect(await readCreationBlock(store, giftRef)).toBe(59_415_901n)
    expect(await readCreationBlock(store, { ...giftRef, giftId: giftId + 1n })).toBeUndefined()
  })

  it('never overwrites: another block is refused as different, the same block again is written', async () => {
    const { fake, store } = setup()
    await writeCreationBlock(store, giftRef, 100n)
    expect(await writeCreationBlock(store, giftRef, 101n)).toBe('different')
    expect(fake.getString(cbKey())).toBe('100')
    expect(await writeCreationBlock(store, giftRef, 100n)).toBe('written')
  })

  it('a lost or replayed SET reply is settled by reading the value back', async () => {
    const { fake, store } = setup()
    fake.fail('drop', 'set')
    expect(await writeCreationBlock(store, giftRef, 100n)).toBe('written')
    fake.fail('replay', 'set')
    expect(await writeCreationBlock(store, { ...giftRef, giftId: 10n }, 200n)).toBe('written')
    expect(fake.getString(cbKey(10n))).toBe('200')
  })

  it('store_unavailable: a write whose reply and read-back both fail, or a read that fails', async () => {
    const { fake, store } = setup()
    fake.fail('timeout', 'set').fail('timeout', 'get')
    expect(await writeCreationBlock(store, giftRef, 100n)).toBe('store_unavailable')
    fake.fail('timeout', 'get')
    expect(await readCreationBlock(store, giftRef)).toBe('store_unavailable')
  })

  it.each(['0x10', '-1', '05', ' 5', '1.5', '18446744073709551616', ''])(
    'store_unavailable: a stored %j that is not a uint64 in decimal digits',
    async (stored) => {
      const { fake, store } = setup()
      fake.strings.set(cbKey(), { value: stored, expiresAt: undefined })
      expect(await readCreationBlock(store, giftRef)).toBe('store_unavailable')
      expect(await writeCreationBlock(store, giftRef, 100n)).toBe('store_unavailable')
      expect(fake.getString(cbKey())).toBe(stored)
    },
  )

  it('throws before any request on a malformed vault, gift id or block', async () => {
    const { fake, store } = setup()
    await expect(readCreationBlock(store, { ...giftRef, vault: '0x1234' as Address })).rejects.toThrow(TypeError)
    await expect(readCreationBlock(store, { ...giftRef, giftId: -1n })).rejects.toThrow(TypeError)
    await expect(writeCreationBlock(store, giftRef, -1n)).rejects.toThrow(TypeError)
    await expect(writeCreationBlock(store, giftRef, 2n ** 64n)).rejects.toThrow(TypeError)
    await expect(writeCreationBlock(store, giftRef, 100 as unknown as bigint)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

const lockKey = 'moi:t:lock:relayer-nonce'

describe('withLock', () => {
  it('runs fn while holding the lock and releases it after', async () => {
    const { fake, store } = setup()
    const result = await withLock(store, 'relayer-nonce', 5_000, async (stillHeld) => {
      expect(fake.getString(lockKey)).not.toBeNull()
      return stillHeld()
    })
    expect(result).toEqual({ ran: true, value: true, lost: false })
    expect(fake.getString(lockKey)).toBeNull()
  })

  it('busy: two takers at once, exactly one runs', async () => {
    const { store } = setup()
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const first = withLock(store, 'relayer-nonce', 5_000, async () => {
      await gate
      return 'first'
    })
    const second = withLock(store, 'relayer-nonce', 5_000, async () => 'second')
    const secondResult = await second
    open()
    expect([await first, secondResult]).toEqual([
      { ran: true, value: 'first', lost: false },
      { ran: false, reason: 'busy' },
    ])
  })

  it('release() gives the lock up inside fn, once: a second taker gets it at once, and the end releases nothing more', async () => {
    const { fake, store } = setup()
    const result = await withLock(store, 'relayer-nonce', 5_000, async (stillHeld, release) => {
      const first = await release()
      const after = [await stillHeld(), await release(), fake.getString(lockKey)]
      const second = await withLock(store, 'relayer-nonce', 5_000, async () => 'second')
      return { first, after, second }
    })
    expect(result).toEqual({
      ran: true,
      value: { first: true, after: [false, true, null], second: { ran: true, value: 'second', lost: false } },
      lost: false,
    })
  })

  it('an early release that finds the lock expired and taken is reported lost, and never frees the next holder', async () => {
    const { fake, store } = setup()
    const result = await withLock(store, 'relayer-nonce', 1_000, async (_, release) => {
      fake.advance(1_001)
      await fake.set(lockKey, 'next-holder-token', { nx: true, px: 60_000 })
      return release()
    })
    expect(result).toEqual({ ran: true, value: false, lost: true })
    expect(fake.getString(lockKey)).toBe('next-holder-token')
  })

  it('a lock that expires inside fn: stillHeld turns false and the result reports it lost', async () => {
    const { fake, store } = setup()
    const result = await withLock(store, 'relayer-nonce', 1_000, async (stillHeld) => {
      const before = await stillHeld()
      fake.advance(1_001)
      return [before, await stillHeld()]
    })
    expect(result).toEqual({ ran: true, value: [true, false], lost: true })
  })

  it("never releases the next holder's lock after its own expired", async () => {
    const { fake, store } = setup()
    const result = await withLock(store, 'relayer-nonce', 1_000, async () => {
      fake.advance(1_001)
      expect(await fake.set(lockKey, 'next-holder-token', { nx: true, px: 60_000 })).toBe('OK')
      return 'done'
    })
    expect(result).toEqual({ ran: true, value: 'done', lost: true })
    expect(fake.getString(lockKey)).toBe('next-holder-token')
  })

  it('a lost or replayed SET reply is settled by reading the token back', async () => {
    const { fake, store } = setup()
    fake.fail('drop', 'set')
    expect(await withLock(store, 'keeper', 5_000, async () => 'ran')).toEqual({ ran: true, value: 'ran', lost: false })
    fake.fail('replay', 'set')
    expect(await withLock(store, 'keeper', 5_000, async () => 'ran')).toEqual({ ran: true, value: 'ran', lost: false })
  })

  it('store_unavailable: the SET timed out and nothing is there, or the read-back failed; fn never runs', async () => {
    const { fake, store } = setup()
    let calls = 0
    const fn = async () => {
      calls += 1
    }
    fake.fail('timeout', 'set')
    expect(await withLock(store, 'keeper', 5_000, fn)).toEqual({ ran: false, reason: 'store_unavailable' })
    fake.fail('drop', 'set').fail('timeout', 'get')
    expect(await withLock(store, 'keeper', 5_000, fn)).toEqual({ ran: false, reason: 'store_unavailable' })
    expect(calls).toBe(0)
  })

  it('a release whose reply is lost is reported as lost, never assumed fine', async () => {
    const { fake, store } = setup()
    fake.fail('timeout', 'eval', 'unlock')
    expect(await withLock(store, 'keeper', 5_000, async () => 1)).toEqual({ ran: true, value: 1, lost: true })
  })

  it('releases the lock and passes the error on when fn throws', async () => {
    const { fake, store } = setup()
    await expect(
      withLock(store, 'relayer-nonce', 5_000, async () => {
        throw new Error('send failed')
      }),
    ).rejects.toThrow('send failed')
    expect(fake.getString(lockKey)).toBeNull()
  })

  it.each([
    ['a name with a brace', '{g:1:2}', 1_000],
    ['an uppercase name', 'Keeper', 1_000],
    ['a zero ttl', 'keeper', 0],
    ['a ttl over 15 minutes', 'keeper', 900_001],
    ['a fractional ttl', 'keeper', 1.5],
  ])('throws before any request on %s', async (_, name, ttl) => {
    const { fake, store } = setup()
    await expect(withLock(store, name, ttl, async () => 1)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

const relayerAddress: Address = getAddress('0xFb8Cc5a2a22DF3a9e11a810f04a39Ecb673333BB')
const nonceKey = `moi:t:relayer:${CHAIN_ID}:${relayerAddress.toLowerCase()}:nonce`
const markKey = `moi:t:relayer:${CHAIN_ID}:${relayerAddress.toLowerCase()}:nonce_unsettled`

describe('relayer nonce and its unsettled mark', () => {
  it('reads nothing until written, then the nonce as decimal text under the relayer key, overwritten each time', async () => {
    const { fake, store } = setup()
    expect(await readRelayerNonce(store, CHAIN_ID, relayerAddress)).toBeUndefined()
    expect(await writeRelayerNonce(store, CHAIN_ID, relayerAddress, 13n)).toBe('written')
    expect(fake.getString(nonceKey)).toBe('13')
    expect(await writeRelayerNonce(store, CHAIN_ID, relayerAddress, 12n)).toBe('written')
    expect(await readRelayerNonce(store, CHAIN_ID, relayerAddress.toLowerCase() as Address)).toBe(12n)
  })

  it('a lost SET reply is settled by reading the value back; a failed read-back is store_unavailable', async () => {
    const { fake, store } = setup()
    fake.fail('drop', 'set')
    expect(await writeRelayerNonce(store, CHAIN_ID, relayerAddress, 7n)).toBe('written')
    fake.fail('timeout', 'set').fail('timeout', 'get')
    expect(await writeRelayerNonce(store, CHAIN_ID, relayerAddress, 8n)).toBe('store_unavailable')
  })

  it.each(['-1', '0x0d', '13 ', '18446744073709551616'])('store_unavailable: a stored nonce %j', async (stored) => {
    const { fake, store } = setup()
    fake.strings.set(nonceKey, { value: stored, expiresAt: undefined })
    expect(await readRelayerNonce(store, CHAIN_ID, relayerAddress)).toBe('store_unavailable')
  })

  it('the mark names its nonce and first chain time, and is cleared only while it still holds that value', async () => {
    const { fake, store } = setup()
    const mark = { nonce: 14n, since: 1_795_012_265n }
    expect(await readUnsettledMark(store, CHAIN_ID, relayerAddress)).toBeUndefined()
    expect(await writeUnsettledMark(store, CHAIN_ID, relayerAddress, mark)).toBe('written')
    expect(fake.getString(markKey)).toBe('14:1795012265')
    expect(await readUnsettledMark(store, CHAIN_ID, relayerAddress)).toEqual(mark)
    expect(await clearUnsettledMark(store, CHAIN_ID, relayerAddress, { nonce: 15n, since: mark.since })).toBe('cleared')
    expect(fake.getString(markKey)).toBe('14:1795012265')
    expect(await clearUnsettledMark(store, CHAIN_ID, relayerAddress, mark)).toBe('cleared')
    expect(fake.getString(markKey)).toBeNull()
  })

  it('store_unavailable: a mark that does not parse, or a clear whose reply and read-back fail', async () => {
    const { fake, store } = setup()
    fake.strings.set(markKey, { value: '14', expiresAt: undefined })
    expect(await readUnsettledMark(store, CHAIN_ID, relayerAddress)).toBe('store_unavailable')
    fake.strings.set(markKey, { value: '14:5', expiresAt: undefined })
    fake.fail('timeout', 'eval', 'unlock').fail('timeout', 'get')
    expect(await clearUnsettledMark(store, CHAIN_ID, relayerAddress, { nonce: 14n, since: 5n })).toBe('store_unavailable')
  })

  it('throws before any request on a malformed chain id, address, nonce or mark', async () => {
    const { fake, store } = setup()
    await expect(readRelayerNonce(store, 0, relayerAddress)).rejects.toThrow(TypeError)
    await expect(readRelayerNonce(store, CHAIN_ID, '0x1234' as Address)).rejects.toThrow(TypeError)
    await expect(writeRelayerNonce(store, CHAIN_ID, relayerAddress, -1n)).rejects.toThrow(TypeError)
    await expect(writeRelayerNonce(store, CHAIN_ID, relayerAddress, 2n ** 64n)).rejects.toThrow(TypeError)
    await expect(writeUnsettledMark(store, CHAIN_ID, relayerAddress, { nonce: 1n, since: -1n })).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

const lastSendKey = `moi:t:relayer:${CHAIN_ID}:${relayerAddress.toLowerCase()}:last_send`
const sendHash = `0x${'AB'.repeat(32)}` as const

describe('relayer last send', () => {
  it('reads nothing until written, then the nonce and the hash in lowercase, replaced by the next send', async () => {
    const { fake, store } = setup()
    expect(await readRelayerLastSend(store, CHAIN_ID, relayerAddress)).toBeUndefined()
    expect(await writeRelayerLastSend(store, CHAIN_ID, relayerAddress, { nonce: 13n, hash: sendHash })).toBe('written')
    expect(fake.getString(lastSendKey)).toBe(`13:${sendHash.toLowerCase()}`)
    expect(await readRelayerLastSend(store, CHAIN_ID, relayerAddress)).toEqual({ nonce: 13n, hash: sendHash.toLowerCase() })
    fake.fail('drop', 'set')
    expect(await writeRelayerLastSend(store, CHAIN_ID, relayerAddress, { nonce: 14n, hash: `0x${'cd'.repeat(32)}` })).toBe('written')
    expect(await readRelayerLastSend(store, CHAIN_ID, relayerAddress)).toEqual({ nonce: 14n, hash: `0x${'cd'.repeat(32)}` })
  })

  it.each(['13', `13:${sendHash}`, `-1:0x${'ab'.repeat(32)}`, `18446744073709551616:0x${'ab'.repeat(32)}`, `13:0x${'ab'.repeat(31)}`])(
    'store_unavailable: a stored last send %j',
    async (stored) => {
      const { fake, store } = setup()
      fake.strings.set(lastSendKey, { value: stored, expiresAt: undefined })
      expect(await readRelayerLastSend(store, CHAIN_ID, relayerAddress)).toBe('store_unavailable')
    },
  )

  it('store_unavailable on a failed read; throws before any request on a malformed nonce or hash', async () => {
    const { fake, store } = setup()
    fake.fail('timeout', 'get')
    expect(await readRelayerLastSend(store, CHAIN_ID, relayerAddress)).toBe('store_unavailable')
    const before = fake.requests
    await expect(writeRelayerLastSend(store, CHAIN_ID, relayerAddress, { nonce: -1n, hash: sendHash })).rejects.toThrow(TypeError)
    await expect(writeRelayerLastSend(store, CHAIN_ID, relayerAddress, { nonce: 1n, hash: '0x1234' })).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(before)
  })
})

const spendKey = (day: string) => `moi:t:relayer:${CHAIN_ID}:spent:${day}`

describe('day spend', () => {
  it('0 before anything is spent, then the exact total under the day key, past 2^53 wei without rounding', async () => {
    const { fake, store } = setup()
    expect(await readDaySpend(store, CHAIN_ID, '2026-11-18')).toBe(0n)
    expect(await addDaySpend(store, CHAIN_ID, '2026-11-18', 9_007_199_254_740_993n)).toBe(9_007_199_254_740_993n)
    expect(await addDaySpend(store, CHAIN_ID, '2026-11-18', 1n)).toBe(9_007_199_254_740_994n)
    expect(fake.getString(spendKey('2026-11-18'))).toBe('9007199254740994')
    expect(await readDaySpend(store, CHAIN_ID, '2026-11-18')).toBe(9_007_199_254_740_994n)
    expect(await readDaySpend(store, CHAIN_ID, '2026-11-19')).toBe(0n)
  })

  it('a replayed INCRBY counts the cost twice, which only brings the cap closer', async () => {
    const { fake, store } = setup()
    fake.fail('replay', 'eval', 'spend')
    expect(await addDaySpend(store, CHAIN_ID, '2026-11-18', 100n)).toBe(200n)
  })

  it('giveBackDaySpend takes wei off the same counter and returns the exact total', async () => {
    const { fake, store } = setup()
    await addDaySpend(store, CHAIN_ID, '2026-11-18', 9_007_199_254_740_993n)
    expect(await giveBackDaySpend(store, CHAIN_ID, '2026-11-18', 9_007_199_254_740_990n)).toBe(3n)
    expect(await giveBackDaySpend(store, CHAIN_ID, '2026-11-18', 0n)).toBe(3n)
    expect(fake.getString(spendKey('2026-11-18'))).toBe('3')
    fake.fail('timeout', 'eval', 'spend')
    expect(await giveBackDaySpend(store, CHAIN_ID, '2026-11-18', 1n)).toBe('store_unavailable')
    const before = fake.requests
    await expect(giveBackDaySpend(store, CHAIN_ID, '2026-11-18', -1n)).rejects.toThrow(TypeError)
    await expect(giveBackDaySpend(store, CHAIN_ID, '2026-11-18', 2n ** 63n)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(before)
  })

  it('store_unavailable: a failed add or read, or a stored total that is not a 64-bit count', async () => {
    const { fake, store } = setup()
    fake.fail('timeout', 'eval', 'spend')
    expect(await addDaySpend(store, CHAIN_ID, '2026-11-18', 1n)).toBe('store_unavailable')
    fake.fail('timeout', 'get')
    expect(await readDaySpend(store, CHAIN_ID, '2026-11-18')).toBe('store_unavailable')
    for (const stored of ['-5', '9223372036854775808']) {
      fake.strings.set(spendKey('2026-11-18'), { value: stored, expiresAt: undefined })
      expect(await readDaySpend(store, CHAIN_ID, '2026-11-18')).toBe('store_unavailable')
    }
  })

  it.each(['2026-11-18T00:00', '2026-13-01', '18-11-2026', ''])('throws before any request on the day %j', async (day) => {
    const { fake, store } = setup()
    await expect(readDaySpend(store, CHAIN_ID, day)).rejects.toThrow(TypeError)
    await expect(addDaySpend(store, CHAIN_ID, day, 1n)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })

  it('throws before any request on a negative cost or one past the counter', async () => {
    const { fake, store } = setup()
    await expect(addDaySpend(store, CHAIN_ID, '2026-11-18', -1n)).rejects.toThrow(TypeError)
    await expect(addDaySpend(store, CHAIN_ID, '2026-11-18', 2n ** 63n)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

const keeperRef = { chainId: CHAIN_ID, vault }
// Written out by hand, so a change to the key form fails here.
const cursorKey = `moi:t:keeper:{v:${CHAIN_ID}:${vault.toLowerCase()}}:cursor`

describe('keeper cursor', () => {
  it('1 before the first run; moves forward only, comparing as numbers, not as text', async () => {
    const { fake, store } = setup()
    expect(await readKeeperCursor(store, keeperRef)).toBe(1n)
    expect(await advanceKeeperCursor(store, keeperRef, 9n)).toBe(9n)
    expect(await advanceKeeperCursor(store, keeperRef, 10n)).toBe(10n)
    expect(await advanceKeeperCursor(store, keeperRef, 9n)).toBe(10n)
    expect(fake.getString(cursorKey)).toBe('10')
    expect(await readKeeperCursor(store, keeperRef)).toBe(10n)
  })

  it('store_unavailable: a failed move, or a stored cursor of 0 or text', async () => {
    const { fake, store } = setup()
    fake.fail('timeout', 'eval', 'cursor')
    expect(await advanceKeeperCursor(store, keeperRef, 5n)).toBe('store_unavailable')
    for (const stored of ['0', 'five']) {
      fake.strings.set(cursorKey, { value: stored, expiresAt: undefined })
      expect(await readKeeperCursor(store, keeperRef)).toBe('store_unavailable')
    }
  })

  it('two vaults on one chain keep separate cursors and below-floor sets', async () => {
    const { store } = setup()
    const otherRef = { chainId: CHAIN_ID, vault: otherVault }
    expect(await advanceKeeperCursor(store, keeperRef, 77n)).toBe(77n)
    expect(await recordBelowFloor(store, keeperRef, [3n])).toBe('recorded')
    expect(await readKeeperCursor(store, otherRef)).toBe(1n)
    expect(await readBelowFloor(store, otherRef, [3n])).toEqual([false])
    expect(await advanceKeeperCursor(store, otherRef, 2n)).toBe(2n)
    expect(await readKeeperCursor(store, keeperRef)).toBe(77n)
  })

  it('throws before any request on a cursor below 1 or a malformed vault', async () => {
    const { fake, store } = setup()
    await expect(advanceKeeperCursor(store, keeperRef, 0n)).rejects.toThrow(TypeError)
    await expect(readKeeperCursor(store, { chainId: CHAIN_ID, vault: '0x1234' as Address })).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

describe('below-floor set', () => {
  it('records gifts once and answers membership in the order asked', async () => {
    const { fake, store } = setup()
    expect(await readBelowFloor(store, keeperRef, [6n, 7n])).toEqual([false, false])
    expect(await recordBelowFloor(store, keeperRef, [7n, 7n])).toBe('recorded')
    expect(await readBelowFloor(store, keeperRef, [6n, 7n, 8n])).toEqual([false, true, false])
    expect([...(fake.sets.get(`moi:t:keeper:{v:${CHAIN_ID}:${vault.toLowerCase()}}:below_floor`) ?? [])]).toEqual(['7'])
    expect(await readBelowFloor(store, keeperRef, [])).toEqual([])
    expect(await recordBelowFloor(store, keeperRef, [])).toBe('recorded')
  })

  it('store_unavailable: a failed write or read', async () => {
    const { fake, store } = setup()
    fake.fail('timeout', 'eval', 'floorAdd')
    expect(await recordBelowFloor(store, keeperRef, [7n])).toBe('store_unavailable')
    fake.fail('timeout', 'eval', 'floorHas')
    expect(await readBelowFloor(store, keeperRef, [7n])).toBe('store_unavailable')
  })

  it('throws before any request on gift id 0 or more ids than one batch', async () => {
    const { fake, store } = setup()
    await expect(recordBelowFloor(store, keeperRef, [0n])).rejects.toThrow(TypeError)
    const tooMany = Array.from({ length: MAX_FLOOR_BATCH + 1 }, (_, i) => BigInt(i + 1))
    await expect(readBelowFloor(store, keeperRef, tooMany)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})
