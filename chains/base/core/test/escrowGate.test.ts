// Not covered here: the live services. Fakes stand in for Privy, Base mainnet, the relayer, the store's Redis and the
// rate limiters, while @moi/escrow's real gate and approver and @moi/base's real store.ts, tokenWatch.ts, identity.ts,
// walletProof.ts and stamp.ts code run over them through the Base adapter. So this file proves that the version 3
// gate keeps one slot per person on Base's own store logic, charges lapses by epoch, stops on a lost history and
// never touches the old vault's keys, not how Privy, Base or Upstash answer, and not the Lua scripts themselves.
import { getAddress, keccak256, verifyTypedData, zeroHash, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClaimRelayer } from '@moi/escrow/adapter'
import { LAPSE_COOLDOWN_SECONDS, handleClaimRequest, type GateDeps, type GateLogLine, type GateResult } from '@moi/escrow/gate'
import { vaultsOn } from '@moi/escrow/registry'
import { approvalDigest, claimTypedData, moiDomain, recoverStrict } from '@moi/escrow/typedData'
import { AERO_SWAP_ROUTER, BASE_USDC } from '../src/aero.ts'
import { DECLARATION_V1_HASH } from '../src/declaration.ts'
import { baseEscrowAdapter, type BaseEscrowClient } from '../src/escrow/adapter.ts'
import { baseSharedServices } from '../src/escrow/shared.ts'
import { EPOCH_SCRIPTS, historyMarkerKey } from '../src/escrow/slotStore.ts'
import { escrowWatchKeys } from '../src/escrow/tokenWatch.ts'
import { identityHash } from '../src/identity.ts'
import { PrivyTokenError, type PrivyIdentity } from '../src/privy.ts'
import type { Limiters } from '../src/ratelimit.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import { SCRIPTS, recordApproval as recordOld, reserveSlot as reserveOld, type Store, type StoreRedis } from '../src/store.ts'
import { TOKEN_WATCH_SCRIPTS, holdKey, reviewedKey } from '../src/tokenWatch.ts'

const BASE = 8453
const [oldRecord, v3Record] = vaultsOn(BASE)
if (oldRecord === undefined || v3Record === undefined) throw new Error('the registry lost a Base vault')
const VAULT = v3Record.address
const OLD_VAULT = oldRecord.address
const GIFT_ID = 12n
const CREATED = v3Record.deployBlock + 100n
const LATEST = v3Record.deployBlock + 2_000n
const NOW = 1_800_000_000n
const EPOCH = 3n
const P = 'moi:t:'
const TAG = `${P}{g:${BASE}:${VAULT.toLowerCase()}:${GIFT_ID}}`
const OLD_TAG = `${P}{g:${BASE}:${OLD_VAULT.toLowerCase()}:${GIFT_ID}}`
const NVDA = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')?.token as Address
const TX_HASH: Hex = `0x${'ab'.repeat(32)}`
const hashKey = `0x${'5e'.repeat(32)}` as const
const approver = privateKeyToAccount(`0x${'33'.repeat(32)}`)
const claimKey = privateKeyToAccount(`0x${'44'.repeat(32)}`)
const walletA = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const walletB = getAddress('0x00000000000000000000000000000000000b0b0b')
const otherWallet = getAddress('0x00000000000000000000000000000000000c0ffe')
const SENDER = getAddress('0x874068141b2ec5b49215ec532689fe10091dbdf2')
const USER = 'did:privy:cm3np8xq2000008l4h7k2d9fz'
const OTHER_USER = 'did:privy:cm3np8xq2000108l4c0ffee00'
const ME = identityHash(hashKey, 'email', USER)
const OTHER = identityHash(hashKey, 'email', OTHER_USER)
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (sub: string) => `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ sub })}.${'c2lnbmF0dXJl'.repeat(8)}`
const TOKEN = jwt('one')
const OTHER_TOKEN = jwt('two')
const IN = new Headers({ 'x-vercel-ip-country': 'IN' })
const STATE_NUMBER = { None: 0, Open: 1, Claimed: 2 } as const

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly hashes = new Map<string, Map<string, string>>()
  readonly failingKeys = new Set<string>()
  private readonly names = new Map<string, string>(
    [...Object.entries(SCRIPTS), ...Object.entries(EPOCH_SCRIPTS), ...Object.entries(TOKEN_WATCH_SCRIPTS)].map(([name, body]) => [body, name]),
  )

  eval = async (script: string, keys: string[], args: unknown[]) => {
    await Promise.resolve()
    const name = this.names.get(script) ?? (script.includes("'GETDEL'") ? 'take' : '?')
    return this.run(name, keys, args.map(String))
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => {
    await Promise.resolve()
    if (this.failingKeys.has(key)) throw new Error('The operation was aborted due to timeout')
    return this.strings.get(key) ?? null
  }

  set = async (key: string, value: string, opts?: { nx?: boolean; px?: number; ex?: number }) => {
    await Promise.resolve()
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }

  snapshot(): Map<string, string> {
    const all = new Map<string, string>(this.strings)
    for (const [key, hash] of this.hashes) if (hash.size > 0) all.set(key, JSON.stringify([...hash.entries()].sort()))
    return all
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

  // Each branch mirrors its Lua script in store.ts, slotStore.ts, tokenWatch.ts or walletProof.ts, line by line.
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
      case 'take': {
        const value = this.strings.get(k1) ?? null
        this.strings.delete(k1)
        return value
      }
      default:
        throw new Error('ERR unknown script')
    }
  }
}

type World = {
  redis: FakeRedis
  store: Store
  chainNow: bigint
  epoch: bigint
  stopped: boolean
  slots: number
  claimedBy: Set<string>
  limits: string[]
  logs: GateLogLine[]
  signed: number
  sent: number
  deps?: GateDeps
}

// Chain time and the server's clock move together, as they do on a live server.
function at(w: World, time: bigint) {
  w.chainNow = time
  vi.setSystemTime(Number(time) * 1_000)
}

function giftOf(w: World) {
  return {
    sender: SENDER,
    token: NVDA,
    claimKey: claimKey.address,
    gateToken: '0x0000000000000000000000000000000000000000',
    amountPerSlot: 10_000_000n,
    gateMin: 0n,
    opensAt: NOW - 10n,
    expiry: NOW + 86_400n,
    slots: w.slots,
    claimed: 0,
    state: STATE_NUMBER.Open,
    note: '0x',
  }
}

// Base mainnet as the adapter reads it: NVDA reviewed and owed in full, the gift bought for $16 of USDC.
function chain(w: World): BaseEscrowClient {
  const readContract = async ({ functionName, args = [], blockNumber }: { functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
    switch (functionName) {
      case 'getGift':
        return args[0] === GIFT_ID ? giftOf(w) : { ...giftOf(w), slots: 0, state: STATE_NUMBER.None }
      case 'approver':
        return approver.address
      case 'approvalEpoch':
        return w.epoch
      case 'approverStopped':
        return w.stopped
      case 'hasClaimed':
        return w.claimedBy.has(String(args[1]).toLowerCase())
      case 'USDC':
        return BASE_USDC
      case 'ROUTER':
        return AERO_SWAP_ROUTER
      case 'isB20Initialized':
        return String(args[0]).toLowerCase() === NVDA.toLowerCase()
      case 'policyId':
        return 1n
      case 'isAuthorized':
        return true
      case 'isPaused':
        return false
      case 'balanceOf':
      case 'liabilities':
        return 5_000_000n
      case 'uiMultiplier':
      case 'newUIMultiplier':
        return 10n ** 18n
      case 'effectiveAt':
        return 0n
      case 'nextGiftId':
        return (blockNumber ?? LATEST) >= CREATED ? GIFT_ID + 1n : GIFT_ID
      case 'getAttestationUid':
        return zeroHash
      default:
        throw new Error(`unexpected read ${functionName}`)
    }
  }
  const fake = {
    chain: { id: BASE },
    getChainId: async () => BASE,
    getBlock: async (p?: { blockNumber?: bigint }) => ({ number: p?.blockNumber ?? LATEST, timestamp: w.chainNow }),
    getBlockNumber: async () => LATEST,
    readContract,
    getContractEvents: async ({ eventName, args }: { eventName: string; args: { giftId: bigint } }) => {
      if (args.giftId !== GIFT_ID) return []
      const log = { address: VAULT, blockNumber: CREATED, removed: false }
      if (eventName === 'GiftCreated') return [{ ...log, args: { giftId: GIFT_ID } }]
      const received = 10_000_000n * BigInt(w.slots)
      return [{ ...log, args: { giftId: GIFT_ID, payer: SENDER, amountIn: 16_000_000n * BigInt(w.slots), received, remainder: 0n } }]
    },
    verifyTypedData: async (p: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(p),
  }
  return fake as unknown as BaseEscrowClient
}

function relayerOf(w: World): ClaimRelayer {
  return {
    withRelayerLock: async (fn) => ({ ran: true, value: await fn({ stillHeld: async () => true, release: async () => true }), lost: false }),
    relayClaim: async (_, claim) => {
      w.sent += 1
      w.claimedBy.add(claim.recipient.toLowerCase())
      return { kind: 'sent', hash: TX_HASH, blockNumber: LATEST, claimed: { amount: 10_000_000n } }
    },
    relayDecline: async () => ({ kind: 'refused', code: 'simulation_failed' }),
    refusedBeforeSend: () => false,
  }
}

const emailLogin = (address: string) => ({ type: 'email', address })
const endUser = (userId: string, wallets: Address[], email: string) => ({
  userId,
  linkedAccounts: [emailLogin(email), ...wallets.map((address) => ({ type: 'wallet', address, chain_type: 'ethereum', wallet_client_type: 'privy' }))],
})
const users: Record<string, Pick<PrivyIdentity, 'userId' | 'linkedAccounts'>> = {
  [TOKEN]: endUser(USER, [walletA, walletB], 'ana.lopez@example.com'),
  [OTHER_TOKEN]: endUser(OTHER_USER, [otherWallet], 'bo.chen@example.com'),
}

function limiters(w: World): Limiters {
  const one = (kind: string) => ({
    limit: async (identifier: string) => {
      w.limits.push(`${kind} ${identifier}`)
      return { success: true, limit: 10, remaining: 9, reset: 0, pending: Promise.resolve() }
    },
  })
  const kinds = ['client', 'clientAggregate', 'clientIpv4Aggregate', 'identity', 'gift', 'send'] as const
  return Object.fromEntries(kinds.map((kind) => [kind, one(kind)])) as unknown as Limiters
}

// NVDA reviewed against the version 3 vault as the fake chain answers it, and the store's history marker in place.
function world(more: Partial<Pick<World, 'slots'>> = {}): World {
  const redis = new FakeRedis()
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: P }
  const w: World = { redis, store, chainNow: NOW, epoch: EPOCH, stopped: false, slots: 1, claimedBy: new Set(), limits: [], logs: [], signed: 0, sent: 0, ...more }
  const scopes = <T>(value: T) => ({ sender: value, receiver: value, executor: value, seizeExempt: value })
  const snapshot = {
    v: 2,
    chainId: BASE,
    token: NVDA.toLowerCase(),
    block: '1',
    state: { vault: VAULT.toLowerCase(), policyIds: scopes('1'), paused: false, uiMultiplier: (10n ** 18n).toString(), newUIMultiplier: (10n ** 18n).toString(), effectiveAt: '0', vaultAllowed: scopes(true) },
  }
  redis.strings.set(escrowWatchKeys({ client: chain(w), chainId: BASE, vault: VAULT, store }, NVDA).reviewed, JSON.stringify(snapshot))
  redis.strings.set(historyMarkerKey(store), 'kept-since:2026-11-30')
  return w
}

function depsOf(w: World): GateDeps {
  w.deps ??= {
    ...baseSharedServices({
      privy: {
        verifyIdentityToken: async (token: string) => {
          const user = users[token]
          if (user === undefined) throw new PrivyTokenError('invalid')
          return { ...user, issuedAt: Math.floor(Date.now() / 1000) - 30 }
        },
      },
      limiters: limiters(w),
      identityHashKey: hashKey,
    }),
    adapters: [
      baseEscrowAdapter({
        client: chain(w),
        store: w.store,
        approverAccount: {
          address: approver.address,
          signTypedData: (async (args: Parameters<typeof approver.signTypedData>[0]) => {
            w.signed += 1
            return approver.signTypedData(args)
          }) as typeof approver.signTypedData,
        },
        relayer: relayerOf(w),
      }),
    ],
    log: (line) => {
      w.logs.push(line)
    },
  }
  return w.deps
}

async function claim(w: World, recipient: Address = walletA, more: Record<string, unknown> = {}): Promise<GateResult> {
  const input = {
    chainId: BASE,
    vault: VAULT,
    giftId: String(GIFT_ID),
    recipient,
    keySignature: await claimKey.signTypedData(claimTypedData(moiDomain(BASE, VAULT), GIFT_ID, recipient)),
    identityToken: TOKEN,
    declarationHash: DECLARATION_V1_HASH,
    path: 'wallet',
    ...more,
  }
  return handleClaimRequest(depsOf(w), input, { headers: IN, clientIp: '203.0.113.7' })
}

const refused = (code: string) => ({ kind: 'refused', code })
const lastLog = (w: World) => w.logs.at(-1)
const lapsesOf = (w: World, identity: Hex = ME) => w.redis.hashes.get(`${TAG}:lp:${identity}`)?.size ?? 0
const approved = (result: GateResult) => {
  if (result.kind !== 'approved') throw new Error(`expected an approval, got ${JSON.stringify(result)}`)
  return result
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Number(NOW) * 1_000)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the version 3 gate on the Base adapter', () => {
  it('approved: signed for the epoch read at its block, and recorded with that epoch under the version 3 vault before it leaves', async () => {
    const w = world()
    const result = approved(await claim(w))
    expect([result.deadline, result.epoch]).toEqual([NOW + 300n, EPOCH])
    const digest = approvalDigest(moiDomain(BASE, VAULT), GIFT_ID, walletA, NOW + 300n, EPOCH)
    expect(await recoverStrict(digest, result.approval)).toBe(approver.address)
    expect(w.redis.hashes.get(`${TAG}:ep:${ME}`)).toEqual(new Map([[keccak256(result.approval), '3']]))
    const [entry] = [...(w.redis.hashes.get(`${TAG}:ap:${ME}`)?.values() ?? [])].map((v) => JSON.parse(v) as Record<string, string>)
    expect(entry).toMatchObject({ path: 'wallet', country: 'IN', declarationHash: DECLARATION_V1_HASH, deadline: String(NOW + 300n) })
    expect(lastLog(w)).toMatchObject({ event: 'claim_approved', vault: VAULT, epoch: '3' })
    expect(w.redis.strings.get(`${TAG}:buy`)).toBe('16000000')
  })

  it('relayed: the relayer sends it, and the slot is marked claimed from the chain through the version 3 store', async () => {
    const w = world()
    expect(await claim(w, walletA, { path: 'relayer' })).toMatchObject({ kind: 'relayed', hash: TX_HASH })
    expect(w.sent).toBe(1)
    expect(w.redis.hashes.get(`${TAG}:id:${ME}`)?.get('status')).toBe('claimed')
    expect(lastLog(w)).toMatchObject({ event: 'claim_relayed', slot: 'claimed' })
    expect(await claim(w, walletA, { path: 'relayer' })).toEqual(refused('slot_taken'))
  })

  it("only the person's own wallet: a stranger's is refused, and an outside wallet proven through the adapter's wallet proof is approved once", async () => {
    const w = world()
    const outside = privateKeyToAccount(`0x${'77'.repeat(32)}`)
    expect(await claim(w, otherWallet)).toEqual(refused('recipient_not_own'))
    const adapter = depsOf(w).adapters[0]
    if (adapter === undefined) throw new Error('no adapter')
    const typed = await adapter.walletProof.issueWalletChallenge(
      { chainId: BASE, vault: VAULT, giftId: GIFT_ID, wallet: outside.address, identityHash: ME },
      w.chainNow,
    )
    if (typed === 'store_unavailable') throw new Error('challenge not stored')
    expect([typed.domain.verifyingContract, w.redis.strings.has(`${TAG}:wp:${typed.message.nonce}`)]).toEqual([VAULT, true])
    const walletProof = { nonce: typed.message.nonce, expiresAt: String(typed.message.expiresAt), signature: await outside.signTypedData(typed) }
    expect(approved(await claim(w, outside.address, { walletProof })).epoch).toBe(EPOCH)
    expect(await claim(w, outside.address, { walletProof })).toEqual(refused('recipient_not_own'))
    expect(lastLog(w)?.detail).toBe('unknown_or_used')
  })

  it('one slot per person across two addresses: the second waits while the first approval can land, takes the lapse with it, and never moves once a claim lands', async () => {
    const w = world()
    const first = approved(await claim(w, walletA))
    at(w, NOW + 10n)
    expect(await claim(w, walletB)).toEqual(refused('slot_taken'))
    expect(lastLog(w)?.detail).toBe('release_pending')

    at(w, first.deadline + 1n)
    expect(await claim(w, walletB)).toEqual(refused('cooling_down'))
    expect(lapsesOf(w)).toBe(1)
    expect(w.redis.hashes.get(`${TAG}:id:${ME}`)).toBeUndefined()

    at(w, first.deadline + LAPSE_COOLDOWN_SECONDS + 1n)
    const second = approved(await claim(w, walletB))
    w.claimedBy.add(walletB.toLowerCase())
    at(w, second.deadline + 1n)
    expect(await claim(w, walletA)).toEqual(refused('slot_taken'))
    expect(lastLog(w)?.detail).toBe('release_claimed')
    expect(await claim(w, walletA)).toEqual(refused('slot_taken'))
    expect(w.redis.hashes.get(`${TAG}:id:${ME}`)?.get('status')).toBe('claimed')
  })

  it('lapses carry the epoch: a wallet approval left to lapse in its own epoch costs a cooldown, and two cost the gift', async () => {
    const w = world()
    const first = approved(await claim(w))
    at(w, first.deadline + 1n)
    expect(await claim(w)).toEqual(refused('cooling_down'))
    expect(lapsesOf(w)).toBe(1)

    at(w, first.deadline + LAPSE_COOLDOWN_SECONDS + 1n)
    const second = approved(await claim(w))
    expect(second.epoch).toBe(EPOCH)
    at(w, second.deadline + 1n)
    expect(await claim(w)).toEqual(refused('lapsed_too_often'))
    expect(lapsesOf(w)).toBe(2)
    const signed = w.signed
    at(w, second.deadline + 100_000n)
    expect(await claim(w)).toEqual(refused('lapsed_too_often'))
    expect(w.signed).toBe(signed)
  })

  it('a rotation is not charged to the person: the approval it killed lapses free, and the next is signed for the new epoch at once', async () => {
    const w = world()
    const first = approved(await claim(w))
    w.epoch = EPOCH + 1n
    at(w, first.deadline + 1n)
    const next = approved(await claim(w))
    expect(next.epoch).toBe(EPOCH + 1n)
    expect(lapsesOf(w)).toBe(0)
    const digest = approvalDigest(moiDomain(BASE, VAULT), GIFT_ID, walletA, next.deadline, EPOCH + 1n)
    expect(await recoverStrict(digest, next.approval)).toBe(approver.address)
    expect(w.redis.hashes.get(`${TAG}:ep:${ME}`)?.get(keccak256(next.approval))).toBe('4')
  })

  it('a rotation is not charged on the way to another wallet either: the slot moves with no lapse and no cooldown', async () => {
    const w = world()
    const first = approved(await claim(w, walletA))
    w.epoch = EPOCH + 1n
    at(w, first.deadline + 1n)
    expect(approved(await claim(w, walletB)).epoch).toBe(EPOCH + 1n)
    expect(lapsesOf(w)).toBe(0)
    expect(w.redis.hashes.get(`${TAG}:id:${ME}`)?.get('recipient')).toBe(walletB)
  })

  it('the history guard: a store that cannot show its marker reserves nothing and signs nothing', async () => {
    const w = world()
    w.redis.strings.delete(historyMarkerKey(w.store))
    expect(await claim(w)).toEqual(refused('store_unavailable'))
    expect(lastLog(w)?.detail).toBe('history_lost')
    w.redis.strings.set(historyMarkerKey(w.store), 'kept-since:2026-11-30')
    w.redis.failingKeys.add(historyMarkerKey(w.store))
    expect(await claim(w)).toEqual(refused('store_unavailable'))
    expect(lastLog(w)?.detail).toBe('history_unavailable')
    expect([w.signed, w.redis.hashes.get(`${TAG}:id:${ME}`)]).toEqual([0, undefined])

    w.redis.failingKeys.clear()
    expect(approved(await claim(w)).epoch).toBe(EPOCH)
  })

  it("the old vault's keys are untouched by version 3 traffic on the same gift id, and its token hold never stops the new vault", async () => {
    const w = world()
    const old = { chainId: BASE, vault: OLD_VAULT, giftId: GIFT_ID, identityHash: ME }
    const oldNonce = 'f'.repeat(64)
    expect(await reserveOld(w.store, { ...old, recipient: walletA, nonce: oldNonce })).toBe('reserved')
    const oldApproval = { ...old, nonce: oldNonce, deadline: NOW + 300n, path: 'wallet' as const, approvalHash: keccak256('0x01'), declarationHash: DECLARATION_V1_HASH, country: 'IN', at: NOW, slotsLeft: 1, readBlock: LATEST }
    expect(await recordOld(w.store, oldApproval)).toBe('recorded')
    w.redis.hashes.set(`${OLD_TAG}:lp:${OTHER}`, new Map([[keccak256('0x02'), '1']]))
    w.redis.strings.set(holdKey(w.store, BASE, NVDA), JSON.stringify({ reason: 'changed', block: '5', changed: ['paused'] }))
    w.redis.strings.set(reviewedKey(w.store, BASE, NVDA), 'an old review')
    const before = w.redis.snapshot()

    const first = approved(await claim(w))
    at(w, first.deadline + 1n)
    expect(await claim(w)).toEqual(refused('cooling_down'))
    at(w, first.deadline + LAPSE_COOLDOWN_SECONDS + 1n)
    approved(await claim(w))
    expect(await claim(w, otherWallet, { identityToken: OTHER_TOKEN, path: 'relayer' })).toEqual(refused('gift_full'))

    const after = w.redis.snapshot()
    for (const [key, value] of before) expect(after.get(key)).toBe(value)
    const written = [...after.keys()].filter((key) => before.get(key) !== after.get(key))
    expect(written.length).toBeGreaterThan(0)
    for (const key of written) expect(key.startsWith(TAG) || key.startsWith(`${P}vault:${VAULT.toLowerCase()}:`)).toBe(true)
    expect([...after.keys()].some((key) => key.startsWith(`${P}lock:`))).toBe(false)
    const giftLimits = w.limits.filter((l) => l.startsWith('gift '))
    expect(giftLimits.length).toBeGreaterThan(0)
    expect(new Set(giftLimits)).toEqual(new Set([`gift vault:${VAULT.toLowerCase()}:gift:${BASE}:${GIFT_ID}`]))
  })
})
