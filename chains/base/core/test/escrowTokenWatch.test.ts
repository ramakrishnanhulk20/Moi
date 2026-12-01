// Not covered here: Upstash and a live token. A fake Redis runs tokenWatch.ts's own scripts and a fake client
// answers each token read, so this file proves that the version 3 vault's watch keeps its own keys, that a hold or a
// review on one vault never reaches the other, and that the checks are tokenWatch.ts's own; tokenWatch.test.ts
// covers those checks one by one. A separate live run, not part of this suite, reads the deployed vault and its
// tokens.
import { type Address } from 'viem'
import { describe, expect, it } from 'vitest'
import { vaultsOn } from '@moi/escrow/registry'
import type { ChainReader } from '../src/chain.ts'
import { escrowTokenWatch, escrowWatchDeps, escrowWatchKeys, recordEscrowReview } from '../src/escrow/tokenWatch.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import type { Store, StoreRedis } from '../src/store.ts'
import { TOKEN_WATCH_SCRIPTS, WATCHED_SCOPES, checkToken, holdKey, recordReview, reviewedKey, type WatchedScope } from '../src/tokenWatch.ts'

const BASE = 8453
const [oldRecord, v3Record] = vaultsOn(BASE)
if (oldRecord === undefined || v3Record === undefined) throw new Error('the registry lost a Base vault')
const VAULT = v3Record.address
const OLD_VAULT = oldRecord.address
const BNB_VAULT = vaultsOn(56)[1]?.address as Address
const NVDA = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')?.token as Address
const P = 'moi:t:'
const BLOCK = 7_000n
const at = (number: bigint) => ({ number, timestamp: 1_900_000_000n + number })

class FakeRedis {
  readonly strings = new Map<string, string>()

  eval = async (script: string, keys: string[], args: unknown[]) => {
    const [first = '', second = '', third = ''] = keys
    if (script === TOKEN_WATCH_SCRIPTS.review) {
      const previous = this.strings.get(second)
      this.strings.set(first, String(args[0]))
      this.strings.delete(second)
      this.strings.delete(third)
      return previous ?? ''
    }
    if (script === TOKEN_WATCH_SCRIPTS.lift) {
      if (this.strings.get(first) !== args[0] || this.strings.get(second) !== args[1]) return 'changed'
      this.strings.set(first, String(args[2]))
      this.strings.delete(second)
      return 'lifted'
    }
    throw new Error('ERR unknown script')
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

type World = { blocked: Set<string>; owed: Map<string, bigint>; reads: Array<{ functionName: string; account?: string; blockNumber?: bigint }> }

// Every policy id is its scope's position, every account is authorized unless blocked, and each vault holds 5,000.
function client(w: World): ChainReader {
  const ids = Object.keys(WATCHED_SCOPES) as WatchedScope[]
  const readContract = async ({ address, functionName, args = [], blockNumber }: { address: string; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
    const account = functionName === 'isAuthorized' ? String(args[1]) : functionName === 'liabilities' ? address : undefined
    w.reads.push({ functionName, ...(account === undefined ? {} : { account }), blockNumber })
    switch (functionName) {
      case 'policyId':
        return BigInt(ids.findIndex((scope) => WATCHED_SCOPES[scope] === args[0]) + 1)
      case 'isPaused':
        return false
      case 'uiMultiplier':
      case 'newUIMultiplier':
        return 10n ** 18n
      case 'effectiveAt':
        return 0n
      case 'isAuthorized':
        return !w.blocked.has(String(args[1]).toLowerCase())
      case 'balanceOf':
        return 5_000n
      case 'liabilities':
        return w.owed.get(address.toLowerCase()) ?? 5_000n
      default:
        throw new Error(`unexpected read ${functionName}`)
    }
  }
  return { chain: { id: BASE }, getChainId: async () => BASE, readContract } as unknown as ChainReader
}

function setup() {
  const w: World = { blocked: new Set(), owed: new Map(), reads: [] }
  const redis = new FakeRedis()
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: P }
  const v3 = { client: client(w), chainId: BASE, vault: VAULT, store }
  const old = { client: client(w), chainId: BASE, vault: OLD_VAULT, store }
  return { w, redis, store, v3, old }
}

describe('the version 3 token watch keys', () => {
  it('sit under the store prefix extended with the vault, apart from the old vault keys', () => {
    const { store, v3 } = setup()
    const tag = `${P}vault:${VAULT.toLowerCase()}:token:{t:${BASE}:${NVDA.toLowerCase()}}`
    expect(escrowWatchKeys(v3, NVDA)).toEqual({ reviewed: `${tag}:reviewed`, hold: `${tag}:hold`, pricing: `${tag}:pricing` })
    expect(escrowWatchKeys(v3, NVDA).reviewed).not.toBe(reviewedKey(store, BASE, NVDA))
    expect(escrowWatchDeps(v3).vault).toBe(VAULT)
  })

  it('are built only for a version 3 vault', () => {
    const { old, v3 } = setup()
    expect(() => escrowTokenWatch(old)).toThrow(TypeError)
    expect(() => escrowWatchDeps({ ...v3, vault: BNB_VAULT })).toThrow(TypeError)
    expect(() => recordEscrowReview({ ...v3, chainId: 84532 }, NVDA, BLOCK)).toThrow(TypeError)
  })
})

describe('the version 3 token watch against the old one', () => {
  it('a review made for the old vault never passes for the version 3 vault, and the hold it sets leaves every old key as it was', async () => {
    const { redis, v3, old } = setup()
    expect((await recordReview(old, NVDA, BLOCK - 5n)).kind).toBe('recorded')
    const before = new Map(redis.strings)
    expect(await escrowTokenWatch(v3).checkToken(NVDA, at(BLOCK))).toBe('under_review')
    expect(JSON.parse(redis.strings.get(escrowWatchKeys(v3, NVDA).hold) ?? '{}')).toMatchObject({ reason: 'no_review' })
    for (const [key, value] of before) expect(redis.strings.get(key)).toBe(value)
    expect(await checkToken(old, NVDA, at(BLOCK))).toBe('ok')
  })

  it('ok once reviewed against the version 3 vault, with the vault asked under every scope at the given block', async () => {
    const { w, v3 } = setup()
    const review = await recordEscrowReview(v3, NVDA, BLOCK - 5n)
    expect(review.kind === 'recorded' && review.snapshot.state.vault).toBe(VAULT)
    w.reads = []
    expect(await escrowTokenWatch(v3).checkToken(NVDA, at(BLOCK))).toBe('ok')
    expect(new Set(w.reads.map((r) => r.blockNumber))).toEqual(new Set([BLOCK]))
    const askedFor = w.reads.filter((r) => r.functionName === 'isAuthorized').map((r) => r.account)
    expect(askedFor).toEqual(Array(4).fill(VAULT))
    expect(w.reads.find((r) => r.functionName === 'liabilities')?.account).toBe(VAULT)
  })

  it('a hold on one vault never stops the other: the old vault blocked, then the version 3 vault short', async () => {
    const { w, v3, old } = setup()
    await recordReview(old, NVDA, BLOCK - 5n)
    await recordEscrowReview(v3, NVDA, BLOCK - 5n)
    w.blocked.add(OLD_VAULT.toLowerCase())
    expect(await checkToken(old, NVDA, at(BLOCK))).toBe('under_review')
    expect(await escrowTokenWatch(v3).checkToken(NVDA, at(BLOCK))).toBe('ok')

    const fresh = setup()
    await recordReview(fresh.old, NVDA, BLOCK - 5n)
    await recordEscrowReview(fresh.v3, NVDA, BLOCK - 5n)
    fresh.w.owed.set(VAULT.toLowerCase(), 6_000n)
    expect(await escrowTokenWatch(fresh.v3).checkToken(NVDA, at(BLOCK))).toBe('under_review')
    expect(JSON.parse(fresh.redis.strings.get(escrowWatchKeys(fresh.v3, NVDA).hold) ?? '{}')).toMatchObject({ reason: 'reserve_short' })
    expect(await checkToken(fresh.old, NVDA, at(BLOCK))).toBe('ok')
  })

  it('a review against the version 3 vault lifts its own hold and leaves the old hold in place', async () => {
    const { redis, store, w, v3, old } = setup()
    await recordReview(old, NVDA, BLOCK - 5n)
    w.blocked.add(OLD_VAULT.toLowerCase())
    expect(await checkToken(old, NVDA, at(BLOCK))).toBe('under_review')
    expect(await escrowTokenWatch(v3).checkToken(NVDA, at(BLOCK))).toBe('under_review')
    const oldHold = redis.strings.get(holdKey(store, BASE, NVDA))
    expect(oldHold).toBeDefined()

    const review = await recordEscrowReview(v3, NVDA, BLOCK)
    expect(review.kind === 'recorded' && review.clearedHold?.reason).toBe('no_review')
    expect(await escrowTokenWatch(v3).checkToken(NVDA, at(BLOCK + 1n))).toBe('ok')
    expect(redis.strings.get(holdKey(store, BASE, NVDA))).toBe(oldHold)
    expect(await checkToken(old, NVDA, at(BLOCK + 1n))).toBe('under_review')
  })
})
