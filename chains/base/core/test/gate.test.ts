// Not covered here: the live services. Fakes stand in for Coinbase's sign-in check, both chains, the relayer's
// wallet, the store's Redis and the rate limiters, while the real store.ts, approver.ts, value.ts, stamp.ts and
// walletProof.ts code runs over them. So this file proves the order of the checks, every refusal code, what is
// recorded before an approval leaves and what is logged, not how Coinbase, Base or Upstash answer, and not the
// Lua scripts themselves; prove-gate runs the same function against all of them on Base Sepolia.
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  HttpRequestError,
  keccak256,
  verifyTypedData,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { describe, expect, it, vi } from 'vitest'
import type { MainnetReader } from '../src/aero.ts'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { DECLARATION_V1_HASH, declarationHash } from '../src/declaration.ts'
import { approvalDigest, moiDomain, moiTypes, recoverStrict } from '../src/eip712.ts'
import {
  handleClaimRequest,
  isPublicCode,
  reservationNonce,
  type GateChainReader,
  type GateDeps,
  type GateLogLine,
  type GateNetwork,
  type GateResult,
} from '../src/gate.ts'
import { SEPOLIA_TEST_TOKENS } from '../src/gateTokens.ts'
import { identityHash } from '../src/identity.ts'
import { PrivyTokenError, type PrivyIdentity } from '../src/privy.ts'
import type { Limiters } from '../src/ratelimit.ts'
import { BASE_SEQUENCER_UPTIME_FEED } from '../src/price.ts'
import { COINBASE_ATTESTER, VERIFIED_COUNTRY_SCHEMA } from '../src/stamp.ts'
import { SCRIPTS, type Store, type StoreRedis } from '../src/store.ts'
import { reviewedKey } from '../src/tokenWatch.ts'
import { GiftState, type Gift } from '../src/vault.ts'
import { issueWalletChallenge } from '../src/walletProof.ts'

const SEPOLIA = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const domain = moiDomain(SEPOLIA, vault)
const GIFT_ID = 12n
const DEPLOY = 1_000n
const CREATED = 1_500n
const LATEST = 2_000n
const NOW = 1_800_000_000n
const MAINNET_LATEST = 40_000_000n
const MAINNET_TIME = 1_799_999_000n
const NVDA_USD8 = 16_000_000_000n
const TX_HASH: Hash = `0x${'ab'.repeat(32)}`
const STAMP_UID: Hex = `0x${'93'.repeat(32)}`
const hashKey = `0x${'5e'.repeat(32)}` as const
const approver = privateKeyToAccount(`0x${'33'.repeat(32)}`)
const claimKey = privateKeyToAccount(`0x${'44'.repeat(32)}`)
const wrongKey = privateKeyToAccount(`0x${'55'.repeat(32)}`)
const relayerAccount = privateKeyToAccount(`0x${'66'.repeat(32)}`)
const outside = privateKeyToAccount(`0x${'77'.repeat(32)}`)
const smartWallet = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const otherSmartWallet = getAddress('0x00000000000000000000000000000000000c0ffe')
const stranger = getAddress('0x000000000000000000000000000000000000beef')
const USER = 'did:privy:cm3np8xq2000008l4h7k2d9fz'
const OTHER_USER = 'did:privy:cm3np8xq2000108l4c0ffee00'
const EMAIL = 'ana.lopez@example.com'
// Shaped like an identity token, a compact JWT, and signed by nobody; the fake sign-in knows it or not.
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (sub: string) => `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ sub })}.${'c2lnbmF0dXJl'.repeat(8)}`
const TOKEN = jwt('one')
const OTHER_TOKEN = jwt('two')
const LINKED_TOKEN = jwt('link')
const UNKNOWN_TOKEN = jwt('nobody')
const CLIENT_IP = '203.0.113.7'
const CLIENT_NET = '203.0.113.0/24'
const ME = identityHash(hashKey, 'email', USER)
const OTHER = identityHash(hashKey, 'email', OTHER_USER)
const IN = new Headers({ 'x-vercel-ip-country': 'IN' })

const tag = `moi:t:{g:${SEPOLIA}:${vault.toLowerCase()}:${GIFT_ID}}`
const idKey = (identity: string) => `${tag}:id:${identity}`
const apKey = (identity: string) => `${tag}:ap:${identity}`
const lpKey = (identity: string) => `${tag}:lp:${identity}`
const LIVE_KEY = `${tag}:live`
const RELAYER_LOCK_KEY = `moi:t:lock:relayer:${SEPOLIA}`
const DAY_SPEND_KEY = `moi:t:relayer:${SEPOLIA}:spent:${new Date(Number(NOW) * 1000).toISOString().slice(0, 10)}`

class FakeRedis {
  readonly strings = new Map<string, { value: string; expiresAt: number | undefined }>()
  readonly hashes = new Map<string, Map<string, string>>()
  readonly failing = new Set<string>()
  readonly claimMarks: boolean[] = []
  requests = 0

  eval = async (script: string, keys: string[], args: unknown[]) => {
    const name = Object.entries(SCRIPTS).find(([, body]) => body === script)?.[0] ?? (script.includes("'GETDEL'") ? 'take' : '?')
    return this.op(name, () => this.run(name, keys, args.map(String)))
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => this.op('get', () => this.read(key))

  set = async (key: string, value: string, opts?: { nx?: boolean; px?: number; ex?: number }) =>
    this.op('set', () => {
      if (opts?.nx === true && this.read(key) !== null) return null
      this.strings.set(key, { value, expiresAt: opts?.px ?? opts?.ex })
      return 'OK'
    })

  private async op(name: string, work: () => unknown): Promise<unknown> {
    this.requests += 1
    await Promise.resolve()
    if (this.failing.has(name)) throw new Error('The operation was aborted due to timeout')
    return work()
  }

  read(key: string): string | null {
    return this.strings.get(key)?.value ?? null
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

  // Each branch mirrors its Lua script in store.ts, or walletProof.ts's GETDEL, line by line.
  private run(name: string, keys: string[], argv: string[]): unknown {
    const [k1 = '', k2 = '', k3 = '', k4] = keys
    const [a1 = '', a2 = '', a3 = '', a4 = ''] = argv
    switch (name) {
      case 'reserve': {
        const nonce = this.hget(k1, 'nonce')
        if (nonce !== false) return nonce === a1 && this.hget(k1, 'recipient') === a2 ? 'held' : 'taken_by_identity'
        const mailbox = keys[2]
        if (mailbox !== undefined && this.read(mailbox) !== null && this.read(mailbox) !== a3) return 'taken_by_identity'
        const owner = this.read(k2)
        if (owner !== null && owner !== a3) return 'recipient_taken'
        this.hash(k1).set('nonce', a1).set('recipient', a2).set('status', 'pending')
        this.strings.set(k2, { value: a3, expiresAt: undefined })
        if (mailbox !== undefined) {
          this.hash(k1).set('email', a4)
          this.strings.set(mailbox, { value: a3, expiresAt: undefined })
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
        this.claimMarks.push(this.read(RELAYER_LOCK_KEY) !== null)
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
          if (freed[i + 2] === '1') this.hash(k4 ?? '').set(freed[i] ?? '', freed[i + 1] ?? '')
        }
        this.hashes.delete(k1)
        this.hashes.delete(k2)
        if (this.read(k3) === a3) this.strings.delete(k3)
        if (k5 !== undefined && this.read(k5) === a3) this.strings.delete(k5)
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
        if (this.read(k1) !== a1) return 0
        this.strings.delete(k1)
        return 1
      case 'take': {
        const value = this.read(k1)
        this.strings.delete(k1)
        return value
      }
      case 'spend':
        this.strings.set(k1, { value: (BigInt(this.read(k1) ?? '0') + BigInt(a1)).toString(), expiresAt: undefined })
        return this.read(k1)
      default:
        throw new Error('ERR unknown script')
    }
  }
}

type LimitKind = 'client' | 'clientAggregate' | 'clientIpv4Aggregate' | 'identity' | 'gift'

type World = {
  redis: FakeRedis
  gift: Gift
  claimedBy: Set<string>
  chainNow: bigint
  nodeBehindClaim?: boolean
  feedUpdatedAt: bigint
  stamped?: { address: Address; country: string }
  blockedLimit?: LimitKind
  failingLimit?: 'client'
  /** Counts each identifier and refuses past the ceiling, the way the real limiters do within one window. */
  ceilings?: Partial<Record<LimitKind, number>>
  users: Record<string, Account>
  /** The wallets holding the gift's gate token; anyone else holds none of it. */
  holders?: Set<string>
  simulateFails?: boolean
  simulateError?: Error
  receiptFails?: boolean
  /** Whether the relayer lock key was present at each receipt wait. */
  lockAtReceipt: boolean[]
  dailyCapWei?: bigint
  limits: string[]
  privyCalls: number
  chainCalls: string[]
  mainnetCalls: string[]
  relayCalls: string[]
  signed: number
  approvalsSeenAtSend: number[]
  logs: GateLogLine[]
  deps?: GateDeps
}

// C46: the approver refuses a token nobody reviewed, so every world starts with MOISTc reviewed as the fake chain
// answers it: every policy id 1, every authorization true, no pause and a multiplier of exactly 1.
function seedTokenReview(redis: FakeRedis): void {
  const store = { redis: redis as unknown as StoreRedis, prefix: 'moi:t:' } satisfies Store
  const scopes = <T>(value: T) => ({ sender: value, receiver: value, executor: value, seizeExempt: value })
  const snapshot = {
    v: 2,
    chainId: SEPOLIA,
    token: SEPOLIA_TEST_TOKENS.moistc.toLowerCase(),
    block: '1',
    state: {
      vault: vault.toLowerCase(),
      policyIds: scopes('1'),
      paused: false,
      uiMultiplier: (10n ** 18n).toString(),
      newUIMultiplier: (10n ** 18n).toString(),
      effectiveAt: '0',
      vaultAllowed: scopes(true),
    },
  }
  redis.strings.set(reviewedKey(store, SEPOLIA, SEPOLIA_TEST_TOKENS.moistc), { value: JSON.stringify(snapshot), expiresAt: undefined })
}

function world(gift: Partial<Gift> = {}, more: Partial<World> = {}): World {
  const w: World = {
    redis: new FakeRedis(),
    gift: {
      token: SEPOLIA_TEST_TOKENS.moistc,
      sender: '0x874068141B2EC5b49215ec532689fe10091DBdf2',
      claimKey: claimKey.address,
      gateToken: zeroAddress,
      amountPerSlot: 1_000_000n,
      gateMin: 0n,
      opensAt: NOW - 10n,
      expiry: NOW + 7_200n,
      slots: 1,
      claimed: 0,
      state: GiftState.Open,
      sealedNote: '0x',
      ...gift,
    },
    claimedBy: new Set(),
    chainNow: NOW,
    feedUpdatedAt: MAINNET_TIME - 600n,
    users: { ...users },
    limits: [],
    privyCalls: 0,
    chainCalls: [],
    mainnetCalls: [],
    relayCalls: [],
    lockAtReceipt: [],
    signed: 0,
    approvalsSeenAtSend: [],
    logs: [],
    ...more,
  }
  seedTokenReview(w.redis)
  return w
}

// What a verified Privy identity token says about one account: its sign-in methods, then its embedded wallets.
type Account = Pick<PrivyIdentity, 'userId' | 'linkedAccounts'>
const emailLogin = (address: string) => ({ type: 'email', address })
const googleLogin = (subject: string, email: string) => ({ type: 'google_oauth', subject, email, name: null })
const endUser = (userId: string, wallets: Address[], methods: unknown[] = [emailLogin(EMAIL)]): Account => ({
  userId,
  linkedAccounts: [...methods, ...wallets.map((address) => ({ type: 'wallet', address, chain_type: 'ethereum', wallet_client_type: 'privy' }))],
})

const users: Record<string, Account> = {
  [TOKEN]: endUser(USER, [smartWallet]),
  [OTHER_TOKEN]: endUser(OTHER_USER, [otherSmartWallet], [emailLogin('bo.chen@example.com')]),
  [LINKED_TOKEN]: endUser(USER, [smartWallet], [emailLogin(EMAIL), googleLogin('108234567890123456789', EMAIL)]),
}

function giftChain(w: World): GateChainReader {
  const readContract = async ({
    address,
    functionName,
    args = [],
    blockNumber,
  }: { address?: string; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
    w.chainCalls.push(functionName)
    if (functionName === 'balanceOf' && w.holders !== undefined && String(address).toLowerCase() === w.gift.gateToken.toLowerCase()) {
      return w.holders.has(String(args[0]).toLowerCase()) ? 1_000_000n : 0n
    }
    switch (functionName) {
      case 'nextGiftId':
        return (blockNumber ?? LATEST) >= CREATED ? GIFT_ID + 1n : GIFT_ID
      case 'getGift':
        return args[0] === GIFT_ID ? w.gift : { ...w.gift, amountPerSlot: 0n, slots: 0, state: GiftState.None }
      case 'isB20Initialized':
        return false
      case 'hasClaimed':
        return w.claimedBy.has(String(args[1]).toLowerCase())
      case 'approver':
        return approver.address
      case 'policyId':
        return 1n
      case 'isAuthorized':
        return true
      case 'isPaused':
        return false
      // The vault's pause and reserve, and the token watch's multiplier reads (C46).
      case 'paused':
        return false
      case 'liabilities':
      case 'balanceOf':
        return 5_000_000n
      case 'uiMultiplier':
      case 'newUIMultiplier':
        return 10n ** 18n
      case 'effectiveAt':
        return 0n
      default:
        throw new Error(`unexpected read ${functionName}`)
    }
  }
  const fake = {
    chain: { id: SEPOLIA },
    getChainId: async () => {
      w.chainCalls.push('getChainId')
      return SEPOLIA
    },
    getBlock: async () => {
      w.chainCalls.push('getBlock')
      return { number: LATEST, timestamp: w.chainNow }
    },
    getBlockNumber: async () => {
      w.chainCalls.push('getBlockNumber')
      return LATEST
    },
    readContract,
    getContractEvents: async ({ args, fromBlock, toBlock }: { args: { giftId: bigint }; fromBlock: bigint; toBlock: bigint }) => {
      w.chainCalls.push('getContractEvents')
      if (CREATED < fromBlock || CREATED > toBlock) return []
      return [{ address: vault, args: { giftId: args.giftId }, blockNumber: CREATED, removed: false }]
    },
    verifyTypedData: async (p: Parameters<typeof verifyTypedData>[0]) => {
      w.chainCalls.push('verifyTypedData')
      return verifyTypedData(p)
    },
  }
  return fake as unknown as GateChainReader
}

// The stand-in prices MOISTc as NVDA at $160, fresh within the hour; no stamp unless the world names one.
function mainnet(w: World): MainnetReader {
  const fake = {
    getChainId: async () => {
      w.mainnetCalls.push('getChainId')
      return 8453
    },
    getBlockNumber: async () => {
      w.mainnetCalls.push('getBlockNumber')
      return MAINNET_LATEST
    },
    getBlock: async (args?: { blockNumber?: bigint }) => {
      w.mainnetCalls.push('getBlock')
      return { number: args?.blockNumber ?? MAINNET_LATEST, timestamp: MAINNET_TIME }
    },
    readContract: async ({ functionName, args = [] }: { functionName: string; args?: readonly unknown[] }) => {
      w.mainnetCalls.push(functionName)
      const stamped = w.stamped !== undefined && String(args[0]).toLowerCase() === w.stamped.address.toLowerCase()
      if (functionName === 'getAttestationUid') return stamped ? STAMP_UID : zeroHash
      if (functionName === 'getAttestation' && w.stamped !== undefined) {
        return {
          uid: STAMP_UID,
          schema: VERIFIED_COUNTRY_SCHEMA,
          time: MAINNET_TIME - 10n,
          expirationTime: 0n,
          revocationTime: 0n,
          refUID: zeroHash,
          recipient: w.stamped.address,
          attester: COINBASE_ATTESTER,
          revocable: true,
          data: encodeAbiParameters([{ type: 'string' }], [w.stamped.country]),
        }
      }
      throw new Error(`unexpected mainnet read ${functionName}`)
    },
    multicall: async ({ contracts }: { contracts: Array<{ address: string; functionName: string }> }) => {
      w.mainnetCalls.push('multicall')
      return contracts.map((c) => {
        if (c.functionName === 'slot0') return [2n ** 96n, 0, 0, 1, 1, true]
        if (c.functionName === 'uiMultiplier' || c.functionName === 'newUIMultiplier') return 10n ** 18n
        if (c.functionName === 'effectiveAt') return 0n
        if (c.address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, MAINNET_TIME - 1_000_000n, MAINNET_TIME, 1n]
        return [7n, NVDA_USD8, w.feedUpdatedAt, w.feedUpdatedAt, 7n]
      })
    },
  }
  return fake as unknown as MainnetReader
}

// The relayer's own reads (block, nonce, L1 fee) answer without being counted, so relayCalls shows only the
// simulation, the estimates, the send and the receipt the gate's tests look at.
function relayer(w: World): GateNetwork['relayer'] {
  let sent: readonly unknown[] = []
  let nonce = 7
  const client = {
    chain: baseSepolia,
    getBlock: async () => ({ number: LATEST, timestamp: w.chainNow }),
    getTransactionCount: async () => nonce,
    call: async () => ({ data: encodeAbiParameters([{ type: 'uint256' }], [1_000n]) }),
    simulateContract: async () => {
      w.relayCalls.push('simulateContract')
      if (w.simulateError !== undefined) throw w.simulateError
      if (w.simulateFails === true) throw new Error('execution reverted')
      return {}
    },
    estimateContractGas: async () => {
      w.relayCalls.push('estimateContractGas')
      return 100_000n
    },
    estimateFeesPerGas: async () => {
      w.relayCalls.push('estimateFeesPerGas')
      return { maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 1_000_000n }
    },
    waitForTransactionReceipt: async () => {
      w.relayCalls.push('waitForTransactionReceipt')
      w.lockAtReceipt.push(w.redis.read(RELAYER_LOCK_KEY) !== null)
      if (w.receiptFails === true) throw new Error('timed out waiting for the receipt')
      const [giftId, recipient] = sent as [bigint, Address]
      w.claimedBy.add(recipient.toLowerCase())
      const claimed = w.gift.claimed + 1
      w.gift = { ...w.gift, claimed, state: claimed >= w.gift.slots ? GiftState.Claimed : GiftState.Open }
      const topics = encodeEventTopics({ abi: giftVaultAbi, eventName: 'GiftClaimed', args: { giftId, recipient } })
      const data = encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }],
        [relayerAccount.address, w.gift.amountPerSlot, 1],
      )
      const blockNumber = w.nodeBehindClaim === true ? LATEST + 1n : LATEST
      return {
        status: 'success',
        blockNumber,
        gasUsed: 90_000n,
        effectiveGasPrice: 2_000_000n,
        l1Fee: 1_000n,
        logs: [{ address: vault, topics, data, logIndex: 0 }],
      }
    },
  }
  const walletClient = {
    account: relayerAccount,
    chain: baseSepolia,
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      w.relayCalls.push('writeContract')
      w.approvalsSeenAtSend.push(w.redis.hashes.get(apKey(ME))?.size ?? 0)
      sent = args
      nonce += 1
      return TX_HASH
    },
  }
  return {
    client,
    walletClient,
    store: { redis: w.redis as unknown as StoreRedis, prefix: 'moi:t:' } satisfies Store,
    limits: { maxFeePerGasWei: 500_000_000n, dailyCapWei: w.dailyCapWei ?? 10_000_000_000_000_000n },
    log: () => undefined,
  } as unknown as GateNetwork['relayer']
}

function limiters(w: World): Limiters {
  const counts = new Map<string, number>()
  const one = (kind: LimitKind) => ({
    limit: async (identifier: string) => {
      w.limits.push(`${kind} ${identifier}`)
      if (w.failingLimit === kind) throw new Error('fetch failed')
      const used = (counts.get(`${kind} ${identifier}`) ?? 0) + 1
      counts.set(`${kind} ${identifier}`, used)
      const ceiling = w.ceilings?.[kind]
      const success = w.blockedLimit !== kind && (ceiling === undefined || used <= ceiling)
      return { success, limit: 10, remaining: 0, reset: 0, pending: Promise.resolve() }
    },
  })
  return { client: one('client'), clientAggregate: one('clientAggregate'), clientIpv4Aggregate: one('clientIpv4Aggregate'), identity: one('identity'), gift: one('gift') } as unknown as Limiters
}

function depsOf(w: World): GateDeps {
  w.deps ??= {
    networks: {
      [SEPOLIA]: {
        vault,
        deployBlock: DEPLOY,
        client: giftChain(w),
        approverAccount: {
          address: approver.address,
          signTypedData: (async (args: Parameters<typeof approver.signTypedData>[0]) => {
            w.signed += 1
            return approver.signTypedData(args)
          }) as typeof approver.signTypedData,
        },
        relayer: relayer(w),
      },
    },
    mainnetClient: mainnet(w),
    store: { redis: w.redis as unknown as StoreRedis, prefix: 'moi:t:' } satisfies Store,
    limiters: limiters(w),
    privy: {
      verifyIdentityToken: async (identityToken: string) => {
        w.privyCalls += 1
        const user = w.users[identityToken]
        if (user === undefined) throw new PrivyTokenError('invalid')
        return { ...user, issuedAt: Math.floor(Date.now() / 1000) - 30 }
      },
    },
    identityHashKey: hashKey,
    log: (line) => {
      w.logs.push(line)
    },
  }
  return w.deps
}

const signClaim = (recipient: Address, key = claimKey, giftId = GIFT_ID) =>
  key.signTypedData({ domain, types: moiTypes, primaryType: 'Claim', message: { giftId, recipient } })

// One more signed-in person for this world: their own user id, email, smart wallet, sign-in token and address.
function person(w: World, n: number, email = `person${n}@example.com`) {
  const userId = `did:privy:cmd0d0${String(n).padStart(12, '0')}`
  const wallet = getAddress(`0x${(0xd00n + BigInt(n)).toString(16).padStart(40, '0')}`)
  const token = jwt(`person-${n}`)
  w.users[token] = endUser(userId, [wallet], [emailLogin(email)])
  return { token, wallet, ip: `203.0.113.${100 + n}`, identity: identityHash(hashKey, 'email', userId) }
}

async function claimRequest(overrides: Record<string, unknown> = {}, recipient: Address = smartWallet) {
  return {
    chainId: SEPOLIA,
    giftId: String(GIFT_ID),
    recipient,
    keySignature: await signClaim(recipient),
    identityToken: TOKEN,
    declarationHash: DECLARATION_V1_HASH,
    path: 'relayer',
    ...overrides,
  }
}

const run = (w: World, input: unknown, headers: Headers = IN, clientIp = CLIENT_IP) =>
  handleClaimRequest(depsOf(w), input, { headers, clientIp })

const refusedWith = (code: string): GateResult => ({ kind: 'refused', code }) as GateResult

// Everything after the cheap local checks, so a refusal can show which later dependencies were never touched.
const touched = (w: World) => ({
  limits: w.limits.length,
  privy: w.privyCalls,
  chain: w.chainCalls.length,
  mainnet: w.mainnetCalls.length,
  store: w.redis.requests,
  signed: w.signed,
  relay: w.relayCalls.length,
})
const UNTOUCHED = { limits: 0, privy: 0, chain: 0, mainnet: 0, store: 0, signed: 0, relay: 0 }

async function outsideProof(w: World, identity: Hex) {
  const typed = await issueWalletChallenge(
    depsOf(w).store,
    { chainId: SEPOLIA, vault, giftId: GIFT_ID, wallet: outside.address, identityHash: identity },
    NOW,
  )
  if (typed === 'store_unavailable') throw new Error('challenge not stored')
  return { nonce: typed.message.nonce, expiresAt: String(typed.message.expiresAt), signature: await outside.signTypedData(typed) }
}

const approvalsOf = (w: World, identity = ME) =>
  [...(w.redis.hashes.get(apKey(identity))?.values() ?? [])].map((entry) => JSON.parse(entry) as Record<string, string>)

describe('handleClaimRequest: claims that pass', () => {
  it('relayed: the relayer sends the claim, and the approval was recorded before it was sent', async () => {
    const w = world()
    const result = await run(w, await claimRequest())
    expect(result).toEqual({ kind: 'relayed', hash: TX_HASH, blockNumber: LATEST, amount: 1_000_000n })
    expect(w.approvalsSeenAtSend).toEqual([1])
    const [entry] = approvalsOf(w)
    expect(entry).toMatchObject({
      path: 'relayer',
      country: 'IN',
      declarationHash: DECLARATION_V1_HASH,
      at: String(NOW),
      deadline: String(NOW + 300n),
    })
    expect(w.redis.hashes.get(idKey(ME))?.get('nonce')).toBe(
      reservationNonce(hashKey, { identityHash: ME, chainId: SEPOLIA, vault, giftId: GIFT_ID, recipient: smartWallet }),
    )
    expect(w.logs).toEqual([
      {
        event: 'claim_relayed',
        slot: 'claimed',
        identityHash: ME,
        chainId: SEPOLIA,
        giftId: '12',
        txHash: TX_HASH,
      },
    ])
  })

  it('a relayed claim marks the slot claimed at once, from the chain, after the relayer gave its lock up', async () => {
    const w = world()
    expect((await run(w, await claimRequest())).kind).toBe('relayed')
    expect(w.redis.hashes.get(idKey(ME))?.get('status')).toBe('claimed')
    expect(w.lockAtReceipt).toEqual([false])
    expect(w.redis.claimMarks).toEqual([false])
  })

  it('claim_not_marked: the node never reaches the claim block, so the slot stays pending for releaseSlot', async () => {
    const w = world({}, { nodeBehindClaim: true })
    expect((await run(w, await claimRequest())).kind).toBe('relayed')
    expect(w.redis.hashes.get(idKey(ME))?.get('status')).toBe('pending')
    expect(w.logs[0]).toMatchObject({ event: 'claim_relayed', slot: 'claim_not_marked' })
    expect(w.chainCalls.filter((c) => c === 'getBlockNumber').length).toBeGreaterThanOrEqual(5)
  })

  it('approved: the wallet path hands back the approval for the sign-in wallet, recorded first, relaying nothing', async () => {
    const w = world()
    const result = await run(w, await claimRequest({ path: 'wallet' }))
    expect(result.kind).toBe('approved')
    if (result.kind !== 'approved') return
    expect(result.deadline).toBe(NOW + 300n)
    const signer = await recoverStrict(approvalDigest(domain, GIFT_ID, smartWallet, result.deadline), result.approval)
    expect(signer).toBe(approver.address)
    expect(approvalsOf(w)).toEqual([
      {
        deadline: String(NOW + 300n),
        path: 'wallet',
        approvalHash: keccak256(result.approval),
        declarationHash: DECLARATION_V1_HASH,
        country: 'IN',
        at: String(NOW),
      },
    ])
    expect(w.relayCalls).toEqual([])
  })

  it('an outside wallet proven with a wallet proof for this gift is the person own', async () => {
    const w = world()
    const walletProof = await outsideProof(w, ME)
    const result = await run(w, await claimRequest({ walletProof }, outside.address))
    expect(result).toMatchObject({ kind: 'relayed' })
    expect(w.redis.hashes.get(idKey(ME))?.get('recipient')).toBe(outside.address)
  })

  it('finds the creation block once and reads it from the store on the next request', async () => {
    const w = world({ slots: 2 })
    expect((await run(w, await claimRequest({ path: 'wallet' }))).kind).toBe('approved')
    expect(w.chainCalls.filter((c) => c === 'getContractEvents')).toHaveLength(1)
    expect(w.redis.read(`${tag}:cb`)).toBe(String(CREATED))
    const before = w.chainCalls.length
    const second = await run(w, await claimRequest({ path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))
    expect(second.kind).toBe('approved')
    const later = w.chainCalls.slice(before)
    expect(later).not.toContain('getContractEvents')
    expect(later).not.toContain('nextGiftId')
  })
})

describe('handleClaimRequest: the order of the checks', () => {
  it.each([
    ['null', null],
    ['an array', []],
    ['an extra field', { extra: 1 }],
    ['an unserved chain id', { chainId: 1 }],
    ['the chain id as text', { chainId: '84532' }],
    ['gift id 0', { giftId: '0' }],
    ['a gift id with a leading zero', { giftId: '012' }],
    ['a gift id as a number', { giftId: 12 }],
    ['a gift id past uint256', { giftId: (2n ** 256n).toString() }],
    ['a recipient with a bad checksum', { recipient: '0x4D2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b' }],
    ['a short key signature', { keySignature: '0x1234' }],
    ['a token of 4,097 characters', { identityToken: 'a'.repeat(4_097) }],
    ['a declaration that is not a hash', { declarationHash: 'I agree' }],
    ['another path', { path: 'paymaster' }],
    ['a wallet proof with an extra field', { walletProof: { nonce: zeroHash, expiresAt: '1', signature: '0x00', more: 1 } }],
    ['a wallet proof expiry past uint64', { walletProof: { nonce: zeroHash, expiresAt: '18446744073709551616', signature: '0x00' } }],
  ])("bad_request: %s, before anything else is touched", async (_, change) => {
    const w = world()
    const input = change === null || Array.isArray(change) ? change : await claimRequest(change)
    expect(await run(w, input)).toEqual(refusedWith('bad_request'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('bad_request: Base mainnet, which this server does not serve yet', async () => {
    const w = world()
    expect(await run(w, await claimRequest({ chainId: 8453 }))).toEqual(refusedWith('bad_request'))
    expect(touched(w)).toEqual(UNTOUCHED)
    expect(w.logs[0]).toMatchObject({ code: 'bad_request', detail: 'network_not_served' })
  })

  it.each([
    ['the United States', { 'x-vercel-ip-country': 'US' }],
    ['Puerto Rico', { 'x-vercel-ip-country': 'PR' }],
    ['no platform country, only a client-set header', { 'cf-ipcountry': 'IN' }],
    ['Crimea', { 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' }],
  ])('blocked_place: %s, with no limit, sign-in, chain or store call', async (_, headers) => {
    const w = world()
    expect(await run(w, await claimRequest(), new Headers(headers))).toEqual(refusedWith('blocked_place'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('declaration_required: the hash of any other wording, before the rate limit', async () => {
    const w = world()
    const other = declarationHash('I am not in the United States.')
    expect(await run(w, await claimRequest({ declarationHash: other }))).toEqual(refusedWith('declaration_required'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('rate_limited: the client address is over its limit, and Coinbase is never asked', async () => {
    const w = world({}, { blockedLimit: 'client' })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('rate_limited'))
    expect(w.limits).toEqual([`client ip:${CLIENT_IP}`])
    expect(touched(w)).toEqual({ ...UNTOUCHED, limits: 1 })
  })

  it('rate_limited: a client address the platform did not give as one IP cannot be counted', async () => {
    const w = world()
    expect(await run(w, await claimRequest(), IN, '203.0.113.7, 10.0.0.1')).toEqual(refusedWith('rate_limited'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('store_unavailable: the client limit cannot be read', async () => {
    const w = world({}, { failingLimit: 'client' })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('store_unavailable'))
    expect(touched(w)).toEqual({ ...UNTOUCHED, limits: 1 })
  })

  it('sign_in_required: Coinbase refuses the token, and nothing after is read', async () => {
    const w = world()
    expect(await run(w, await claimRequest({ identityToken: UNKNOWN_TOKEN }))).toEqual(refusedWith('sign_in_required'))
    expect(touched(w)).toEqual({ ...UNTOUCHED, limits: 2, privy: 1 })
  })

  it.each([
    ['no token', ''],
    ['a space', `${TOKEN} `],
    ['a character outside the JWT alphabet', 'eyJ.töken.x'],
    ['64 characters of the JWT alphabet that are no JWT', `${'a'.repeat(30)}.${'b'.repeat(30)}.ccc`],
    ['a JWT with an unsigned header', `${part({ alg: 'none' })}.${part({ sub: 'one' })}.${'c2lnbmF0dXJl'.repeat(8)}`],
    ['a JWT that expired 61 s ago by the server clock', `${part({ alg: 'ES256' })}.${part({ sub: 'one', exp: Math.floor(Date.now() / 1000) - 61 })}.${'c2lnbmF0dXJl'.repeat(8)}`],
  ])('sign_in_required: %s, before any rate limit, store command or signature check', async (_, identityToken) => {
    const w = world()
    expect(await run(w, await claimRequest({ identityToken }))).toEqual(refusedWith('sign_in_required'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('an IPv6 caller is counted on its /64 and on its /48; a /48 over its ceiling is refused before Coinbase', async () => {
    const w = world({}, { ceilings: { clientAggregate: 1 } })
    const ip = (n: number) => `2001:db8:abcd:${n}::7`
    expect(await run(w, await claimRequest({ identityToken: UNKNOWN_TOKEN }), IN, ip(1))).toEqual(refusedWith('sign_in_required'))
    expect(w.limits).toEqual(['client ip:2001:db8:abcd:1::/64', 'clientAggregate net:2001:db8:abcd::/48'])
    expect(await run(w, await claimRequest(), IN, ip(2))).toEqual(refusedWith('rate_limited'))
    expect(w.logs[1]).toMatchObject({ code: 'rate_limited', detail: 'client_address' })
    expect(w.privyCalls).toBe(1)
  })

  it('an IPv4 caller is counted on its address and on its /24; a /24 over its ceiling is refused before Coinbase', async () => {
    const w = world({}, { ceilings: { clientIpv4Aggregate: 1 } })
    expect(await run(w, await claimRequest({ identityToken: UNKNOWN_TOKEN }), IN, '203.0.113.7')).toEqual(refusedWith('sign_in_required'))
    expect(w.limits).toEqual(['client ip:203.0.113.7', `clientIpv4Aggregate net:${CLIENT_NET}`])
    expect(await run(w, await claimRequest(), IN, '203.0.113.200')).toEqual(refusedWith('rate_limited'))
    expect(w.logs[1]).toMatchObject({ code: 'rate_limited', detail: 'client_address' })
    expect((await run(w, await claimRequest({ path: 'wallet' }), IN, '203.0.114.7')).kind).toBe('approved')
    expect(w.privyCalls).toBe(2)
  })

  it('linked_account_unsupported: an account with two sign-in methods', async () => {
    const w = world()
    expect(await run(w, await claimRequest({ identityToken: LINKED_TOKEN }))).toEqual(refusedWith('linked_account_unsupported'))
    expect(touched(w)).toEqual({ ...UNTOUCHED, limits: 2, privy: 1 })
  })

  it('rate_limited: the identity limit, with the client address counted only once, before any chain or store read', async () => {
    const w = world({}, { blockedLimit: 'identity' })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('rate_limited'))
    expect(w.limits).toEqual([`client ip:${CLIENT_IP}`, `clientIpv4Aggregate net:${CLIENT_NET}`, `identity id:${ME}`])
    expect(touched(w)).toMatchObject({ chain: 0, mainnet: 0, store: 0, signed: 0 })
  })

  it('rate_limited: the gift ceiling is counted only once the approver said yes, and that approval is never recorded or handed out', async () => {
    const w = world({}, { blockedLimit: 'gift' })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('rate_limited'))
    expect(w.limits).toEqual([
      `client ip:${CLIENT_IP}`,
      `clientIpv4Aggregate net:${CLIENT_NET}`,
      `identity id:${ME}`,
      `gift gift:${SEPOLIA}:${GIFT_ID}`,
    ])
    expect(w.signed).toBe(1)
    expect(w.redis.hashes.get(LIVE_KEY)?.size ?? 0).toBe(0)
    expect(w.redis.hashes.has(idKey(ME))).toBe(false)
    expect(w.relayCalls).toEqual([])
    expect(w.logs[0]).toMatchObject({ code: 'rate_limited', detail: 'gift', slot: 'dropped' })
  })

  it('a holders-only drop: 60 requests from 6 non-holders spend none of its ceiling, then a holder is approved', async () => {
    const w = world(
      { slots: 10, gateToken: SEPOLIA_TEST_TOKENS.moistbc, gateMin: 1n },
      { ceilings: { client: 30, clientIpv4Aggregate: 600, identity: 10, gift: 60 } },
    )
    const people = Array.from({ length: 7 }, (_, n) => person(w, n))
    const holder = people[6] as (typeof people)[number]
    w.holders = new Set([holder.wallet.toLowerCase()])
    for (const p of people.slice(0, 6)) {
      for (let i = 0; i < 10; i += 1) {
        const ask = await claimRequest({ identityToken: p.token, path: 'wallet', keySignature: await signClaim(p.wallet) }, p.wallet)
        expect(await run(w, ask, IN, p.ip)).toEqual(refusedWith('chain_refused:not_a_holder'))
      }
    }
    expect(w.limits.filter((l) => l.startsWith('gift'))).toEqual([])
    expect(w.redis.hashes.get(LIVE_KEY)?.size ?? 0).toBe(0)
    const approved = await run(w, await claimRequest({ identityToken: holder.token, path: 'wallet', keySignature: await signClaim(holder.wallet) }, holder.wallet), IN, holder.ip)
    expect(approved.kind).toBe('approved')
    expect(w.limits.filter((l) => l.startsWith('gift'))).toEqual([`gift gift:${SEPOLIA}:${GIFT_ID}`])
  })

  it('recipient_not_own: neither a sign-in wallet nor proven, before any chain read', async () => {
    const w = world()
    expect(await run(w, await claimRequest({}, stranger))).toEqual(refusedWith('recipient_not_own'))
    expect(touched(w)).toMatchObject({ chain: 0, mainnet: 0, store: 0, signed: 0 })
  })

  it('recipient_not_own: a wallet proof answered for another person, or used twice', async () => {
    const w = world()
    const theirs = await outsideProof(w, OTHER)
    expect(await run(w, await claimRequest({ walletProof: theirs }, outside.address))).toEqual(refusedWith('recipient_not_own'))
    expect(w.logs.at(-1)).toMatchObject({ detail: 'wrong_identity' })
    const mine = await outsideProof(w, ME)
    expect((await run(w, await claimRequest({ walletProof: mine, path: 'wallet' }, outside.address))).kind).toBe('approved')
    const again = await run(w, await claimRequest({ walletProof: mine, path: 'wallet' }, outside.address))
    expect(again).toEqual(refusedWith('recipient_not_own'))
    expect(w.signed).toBe(1)
  })

  it('blocked_place: a Coinbase stamp naming the United States, before the gift is valued', async () => {
    const w = world({}, { stamped: { address: smartWallet, country: 'US' } })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('blocked_place'))
    expect(w.logs[0]).toMatchObject({ detail: 'stamp_blocked_country' })
    expect(touched(w)).toMatchObject({ chain: 0, store: 0, signed: 0 })
    expect(w.mainnetCalls).toContain('getAttestation')
  })

  it('price_unavailable: a stale price or a gift that does not exist, with no slot reserved', async () => {
    const stale = world({}, { feedUpdatedAt: MAINNET_TIME - 400_000n })
    expect(await run(stale, await claimRequest())).toEqual(refusedWith('price_unavailable'))
    expect(stale.redis.hashes.size).toBe(0)
    expect(stale.signed).toBe(0)
    const missing = world()
    const input = await claimRequest({ giftId: '99', keySignature: await signClaim(smartWallet, claimKey, 99n) })
    expect(await run(missing, input)).toEqual(refusedWith('price_unavailable'))
    expect(missing.signed).toBe(0)
  })

  it('over_cap: a 0.7 MOISTc personal gift is worth $112 at $160, with no slot reserved', async () => {
    const w = world({ amountPerSlot: 70_000_000n })
    expect(await run(w, await claimRequest({ path: 'wallet' }))).toEqual(refusedWith('over_cap'))
    expect(w.redis.hashes.size).toBe(0)
    expect(w.logs[0]).toMatchObject({ detail: 'over_personal_cap' })
  })

  it('gas_not_sponsored: a 1 raw unit drop on the relayer path; the same drop on the wallet path is approved', async () => {
    const w = world({ amountPerSlot: 1n, slots: 2 })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('gas_not_sponsored'))
    expect(w.redis.hashes.size).toBe(0)
    expect((await run(w, await claimRequest({ path: 'wallet' }))).kind).toBe('approved')
  })

  it('bad_key_signature: a wrong key, or a signature for another recipient, before any valuation, slot or gift count', async () => {
    const w = world()
    for (const keySignature of [await signClaim(smartWallet, wrongKey), await signClaim(otherSmartWallet)]) {
      expect(await run(w, await claimRequest({ keySignature }))).toEqual(refusedWith('bad_key_signature'))
    }
    expect(w.chainCalls).toEqual(['getGift', 'getGift'])
    expect(w.mainnetCalls).not.toContain('multicall')
    expect(w.limits.filter((l) => l.startsWith('gift'))).toEqual([])
    expect(touched(w)).toMatchObject({ store: 0, signed: 0, relay: 0 })
    expect(w.logs[0]).toEqual({
      event: 'claim_refused',
      code: 'bad_key_signature',
      identityHash: ME,
      chainId: SEPOLIA,
      giftId: '12',
    })
  })

  it('60 junk requests from 6 identities on one gift spend none of its ceiling, and a valid seventh request is approved', async () => {
    const w = world({ slots: 10 }, { ceilings: { client: 30, identity: 10, gift: 60 } })
    const people = Array.from({ length: 7 }, (_, n) => person(w, n))
    for (const p of people.slice(0, 6)) {
      for (let i = 0; i < 10; i += 1) {
        const junk = await claimRequest({ identityToken: p.token, path: 'wallet', keySignature: await signClaim(p.wallet, wrongKey) }, p.wallet)
        expect(await run(w, junk, IN, p.ip)).toEqual(refusedWith('bad_key_signature'))
      }
    }
    expect(w.limits.filter((l) => l.startsWith('gift'))).toEqual([])
    const seventh = people[6] as (typeof people)[number]
    const valid = await run(w, await claimRequest({ identityToken: seventh.token, path: 'wallet' }, seventh.wallet), IN, seventh.ip)
    expect(valid.kind).toBe('approved')
    expect(w.limits.filter((l) => l.startsWith('gift'))).toEqual([`gift gift:${SEPOLIA}:${GIFT_ID}`])
  })
})

describe('handleClaimRequest: one mailbox, one slot', () => {
  it('slot_taken: a second email sign-in on the same address in other letters with a +tag, on the same drop', async () => {
    const w = world({ slots: 5 })
    expect((await run(w, await claimRequest({ path: 'wallet' }))).kind).toBe('approved')
    const twin = person(w, 1, 'Ana.Lopez+drops@EXAMPLE.com')
    const second = await run(w, await claimRequest({ identityToken: twin.token, path: 'wallet' }, twin.wallet))
    expect(second).toEqual(refusedWith('slot_taken'))
    expect(w.logs[1]).toMatchObject({ detail: 'taken_by_identity' })
    expect(w.signed).toBe(1)
    expect(w.redis.read(`${tag}:rc:${twin.wallet.toLowerCase()}`)).toBeNull()
  })

  it("a Google sign-in naming someone's address takes no mailbox: it can never block that mailbox's own email sign-in", async () => {
    const w = world({ slots: 5 })
    const squatter = person(w, 1)
    const googleUser = 'did:privy:cme0e0000000000001'
    w.users[squatter.token] = endUser(googleUser, [squatter.wallet], [googleLogin('1082345', EMAIL)])
    expect((await run(w, await claimRequest({ identityToken: squatter.token, path: 'wallet' }, squatter.wallet))).kind).toBe('approved')
    expect(w.redis.hashes.get(idKey(identityHash(hashKey, 'google', googleUser)))?.has('email')).toBe(false)
    expect((await run(w, await claimRequest({ path: 'wallet' }))).kind).toBe('approved')
  })

  it('a different mailbox on the same drop is another person, and a refused reservation frees its mailbox at once', async () => {
    const w = world({ slots: 5, opensAt: NOW + 60n })
    expect(await run(w, await claimRequest({ path: 'wallet' }))).toEqual(refusedWith('chain_refused:not_open_yet'))
    w.gift = { ...w.gift, opensAt: NOW - 10n }
    const twin = person(w, 1, 'Ana.Lopez@example.com')
    expect((await run(w, await claimRequest({ identityToken: twin.token, path: 'wallet' }, twin.wallet))).kind).toBe('approved')
    const other = person(w, 2, 'ana.lopez2@example.com')
    expect((await run(w, await claimRequest({ identityToken: other.token, path: 'wallet' }, other.wallet))).kind).toBe('approved')
  })
})

describe('handleClaimRequest: one slot, one live approval', () => {
  it('slot_taken: a second person proving the same outside wallet on the same gift', async () => {
    const w = world({ slots: 2 })
    const mine = await outsideProof(w, ME)
    expect((await run(w, await claimRequest({ walletProof: mine, path: 'wallet' }, outside.address))).kind).toBe('approved')
    const theirs = await outsideProof(w, OTHER)
    const input = await claimRequest({ walletProof: theirs, path: 'wallet', identityToken: OTHER_TOKEN }, outside.address)
    expect(await run(w, input)).toEqual(refusedWith('slot_taken'))
    expect(w.signed).toBe(1)
  })

  it("approval_pending while the first approval can land; once it lapsed, cooling_down for 900 s of chain time, then 'held' under the same nonce", async () => {
    const w = world()
    const input = await claimRequest({ path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    expect(await run(w, input)).toEqual(refusedWith('approval_pending'))
    expect(w.signed).toBe(1)
    const nonce = w.redis.hashes.get(idKey(ME))?.get('nonce')
    w.chainNow = NOW + 301n
    expect(await run(w, input)).toEqual(refusedWith('cooling_down'))
    expect(w.logs.at(-1)).toMatchObject({ code: 'cooling_down', slot: 'kept' })
    expect(Object.fromEntries(w.redis.hashes.get(lpKey(ME)) ?? [])).toEqual({ [approvalsOf(w)[0]?.approvalHash ?? '']: String(NOW + 300n) })
    w.chainNow = NOW + 300n + 900n
    expect(await run(w, input)).toEqual(refusedWith('cooling_down'))
    w.chainNow = NOW + 300n + 901n
    const retry = await run(w, input)
    expect(retry).toMatchObject({ kind: 'approved', deadline: NOW + 1_201n + 300n })
    expect(w.redis.hashes.get(idKey(ME))?.get('nonce')).toBe(nonce)
    expect(approvalsOf(w).map((e) => e.deadline).sort()).toEqual([String(NOW + 300n), String(NOW + 1_501n)])
    expect(w.signed).toBe(2)
  })

  it('lapsed_too_often: a person whose approvals lapsed twice on a gift gets no more on it, even long after', async () => {
    const w = world()
    const input = await claimRequest({ path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    w.chainNow = NOW + 1_201n
    expect((await run(w, input)).kind).toBe('approved')
    w.chainNow = NOW + 5_000n
    expect(await run(w, input)).toEqual(refusedWith('lapsed_too_often'))
    expect(w.redis.hashes.get(lpKey(ME))?.size).toBe(2)
    expect(w.signed).toBe(2)
  })

  it('a 3-slot drop: three people re-asking after each deadline without claiming cool down, and a fourth is approved', async () => {
    const w = world({ slots: 3 })
    const [one, two, three, fourth] = [1, 2, 3, 4].map((n) => person(w, n)) as [ReturnType<typeof person>, ReturnType<typeof person>, ReturnType<typeof person>, ReturnType<typeof person>]
    const ask = async (p: ReturnType<typeof person>) => run(w, await claimRequest({ identityToken: p.token, path: 'wallet' }, p.wallet), IN, p.ip)
    for (const p of [one, two, three]) expect((await ask(p)).kind).toBe('approved')
    expect(await ask(fourth)).toEqual(refusedWith('gift_full'))
    w.chainNow = NOW + 301n
    for (const p of [one, two, three]) expect(await ask(p)).toEqual(refusedWith('cooling_down'))
    w.chainNow = NOW + 302n
    expect((await ask(fourth)).kind).toBe('approved')
    for (const p of [one, two, three]) expect(w.redis.hashes.get(lpKey(p.identity))?.size).toBe(1)
    expect(w.signed).toBe(5)
  })

  it('a lapse is not recorded while the chain shows the claim: the slot is marked claimed instead', async () => {
    const w = world({ slots: 2 })
    const input = await claimRequest({ path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    w.claimedBy.add(smartWallet.toLowerCase())
    w.chainNow = NOW + 301n
    expect(await run(w, input)).toEqual(refusedWith('slot_taken'))
    expect(w.redis.hashes.get(idKey(ME))?.get('status')).toBe('claimed')
    expect(w.redis.hashes.has(lpKey(ME))).toBe(false)
  })

  it('approval_pending reads the record and changes nothing: no chain claim read, the record as it was', async () => {
    const w = world()
    const input = await claimRequest({ path: 'wallet' })
    await run(w, input)
    const before = JSON.stringify([...(w.redis.hashes.get(apKey(ME)) ?? [])])
    const calls = w.chainCalls.length
    expect(await run(w, input)).toEqual(refusedWith('approval_pending'))
    expect(w.chainCalls.slice(calls)).not.toContain('hasClaimed')
    expect(JSON.stringify([...(w.redis.hashes.get(apKey(ME)) ?? [])])).toBe(before)
  })

  it('a refused request gives its reservation back at once, so the person can name another wallet', async () => {
    const w = world({ opensAt: NOW + 60n })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('chain_refused:not_open_yet'))
    expect(w.logs[0]).toMatchObject({ slot: 'dropped' })
    expect(w.redis.read(`${tag}:rc:${smartWallet.toLowerCase()}`)).toBeNull()
    w.gift = { ...w.gift, opensAt: NOW - 10n }
    const walletProof = await outsideProof(w, ME)
    const second = await run(w, await claimRequest({ walletProof, path: 'wallet' }, outside.address))
    expect(second.kind).toBe('approved')
    expect(w.redis.hashes.get(idKey(ME))?.get('recipient')).toBe(outside.address)
  })

  it('another wallet: refused while the first approval can land; once it lapsed the slot is released, the lapse kept, and the new wallet waits out the cooldown', async () => {
    const w = world()
    const second = getAddress('0x000000000000000000000000000000000000d0d1')
    w.users[TOKEN] = endUser(USER, [smartWallet, second])
    expect((await run(w, await claimRequest({ path: 'wallet' }))).kind).toBe('approved')
    const moveTo = async () => run(w, await claimRequest({ path: 'wallet' }, second))
    expect(await moveTo()).toEqual(refusedWith('slot_taken'))
    expect(w.logs[1]).toMatchObject({ detail: 'release_pending' })
    w.chainNow = NOW + 301n
    expect(await moveTo()).toEqual(refusedWith('cooling_down'))
    expect(w.logs[2]).toMatchObject({ slot: 'dropped' })
    expect(w.redis.hashes.has(idKey(ME))).toBe(false)
    expect(w.redis.read(`${tag}:rc:${smartWallet.toLowerCase()}`)).toBeNull()
    expect(w.redis.hashes.get(lpKey(ME))?.size).toBe(1)
    expect(w.chainCalls).toContain('hasClaimed')
    w.chainNow = NOW + 1_201n
    expect((await moveTo()).kind).toBe('approved')
    expect(w.redis.hashes.get(idKey(ME))?.get('recipient')).toBe(second)
    expect(approvalsOf(w)).toHaveLength(1)
  })

  it('another wallet after a claim landed: never released, slot_taken', async () => {
    const w = world({ slots: 2 })
    const second = getAddress('0x000000000000000000000000000000000000d0d1')
    w.users[TOKEN] = endUser(USER, [smartWallet, second])
    expect((await run(w, await claimRequest())).kind).toBe('relayed')
    w.chainNow = NOW + 301n
    expect(await run(w, await claimRequest({ path: 'wallet' }, second))).toEqual(refusedWith('slot_taken'))
    expect(w.redis.hashes.get(idKey(ME))?.get('status')).toBe('claimed')
    expect(w.signed).toBe(1)
  })

  it('a reservation that holds an approval is never given back, even when the next request is refused', async () => {
    const w = world()
    const input = await claimRequest({ path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    w.chainNow = NOW + 7_150n
    expect(await run(w, input)).toEqual(refusedWith('chain_refused:too_close_to_expiry'))
    expect(w.logs[1]).toMatchObject({ slot: 'kept' })
    expect(approvalsOf(w)).toHaveLength(1)
    expect(w.redis.hashes.get(idKey(ME))?.get('status')).toBe('pending')
  })

  it('approval_pending: two requests from one person at once, and only one is signed', async () => {
    const w = world()
    const input = await claimRequest({ path: 'wallet' })
    const results = await Promise.all([run(w, input), run(w, input)])
    expect(results.map((r) => r.kind).sort()).toEqual(['approved', 'refused'])
    expect(results.find((r) => r.kind === 'refused')).toEqual(refusedWith('approval_pending'))
    expect(w.signed).toBe(1)
  })

  it('gift_full: a 2-slot drop with three people, the third refused while two approvals are live, then approved once they lapse', async () => {
    const w = world({ slots: 2 })
    const third = person(w, 3)
    expect((await run(w, await claimRequest({ path: 'wallet' }))).kind).toBe('approved')
    expect((await run(w, await claimRequest({ path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))).kind).toBe('approved')
    const ask = async () => run(w, await claimRequest({ path: 'wallet', identityToken: third.token }, third.wallet))
    expect(await ask()).toEqual(refusedWith('gift_full'))
    expect(w.logs[2]).toMatchObject({ code: 'gift_full', slot: 'dropped' })
    expect(w.redis.hashes.has(idKey(third.identity))).toBe(false)
    expect(w.signed).toBe(3)
    w.chainNow = NOW + 301n
    expect((await ask()).kind).toBe('approved')
  })

  it('a relayed claim the store marked no longer counts: on a 2-slot drop one more approval fits, and the next is gift_full', async () => {
    const w = world({ slots: 2 })
    expect((await run(w, await claimRequest())).kind).toBe('relayed')
    expect(w.gift.claimed).toBe(1)
    expect((await run(w, await claimRequest({ path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))).kind).toBe('approved')
    const third = person(w, 3)
    expect(await run(w, await claimRequest({ path: 'wallet', identityToken: third.token }, third.wallet))).toEqual(refusedWith('gift_full'))
  })

  it('slot_taken: the same request again once the claim landed', async () => {
    const w = world()
    const input = await claimRequest()
    expect((await run(w, input)).kind).toBe('relayed')
    expect(await run(w, input)).toEqual(refusedWith('slot_taken'))
    expect(w.logs[1]).toMatchObject({ detail: 'claimed' })
    expect(w.relayCalls.filter((c) => c === 'writeContract')).toHaveLength(1)
  })
})

describe('handleClaimRequest: the store and the relayer', () => {
  it('store_unavailable: the record fails, so the signed approval is dropped and never returned or sent', async () => {
    const w = world()
    w.redis.failing.add('record').add('read')
    const result = await run(w, await claimRequest())
    expect(result).toEqual(refusedWith('store_unavailable'))
    expect(w.signed).toBe(1)
    expect(w.relayCalls).toEqual([])
    expect(JSON.stringify(w.logs)).not.toMatch(/0x[0-9a-f]{130}/)
    expect(w.redis.hashes.has(idKey(ME))).toBe(false)
    expect(w.logs[0]).toMatchObject({ detail: 'record_store_unavailable', slot: 'dropped' })
    w.redis.failing.clear()
    expect((await run(w, await claimRequest())).kind).toBe('relayed')
  })

  it('store_unavailable: the reservation fails, and nothing is signed', async () => {
    const w = world()
    w.redis.failing.add('reserve').add('read')
    expect(await run(w, await claimRequest())).toEqual(refusedWith('store_unavailable'))
    expect(w.signed).toBe(0)
  })

  it('store_unavailable: a cached creation block that does not parse, with no search and no price read', async () => {
    const w = world()
    w.redis.strings.set(`${tag}:cb`, { value: 'soon', expiresAt: undefined })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('store_unavailable'))
    expect(w.chainCalls).toEqual(['getGift', 'getChainId'])
    expect(w.mainnetCalls).not.toContain('multicall')
  })

  it('a stored verdict decides the value with no valuation at all, and no slot is reserved', async () => {
    const w = world()
    const verdict = `{"kind":"refuse","reason":"not_a_launch_stock","detail":"token ${w.gift.token} on chain ${SEPOLIA}"}`
    w.redis.strings.set(`${tag}:val`, { value: verdict, expiresAt: undefined })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('price_unavailable'))
    expect(w.chainCalls).toEqual(['getGift'])
    expect(w.mainnetCalls).not.toContain('multicall')
    expect(w.redis.hashes.size).toBe(0)
  })

  it('relayer_busy after 10 s of waiting: the unsent approval leaves no live entry, record or reservation, and the next person is approved', async () => {
    const w = world()
    const input = await claimRequest()
    w.redis.strings.set(RELAYER_LOCK_KEY, { value: 'another-holder', expiresAt: undefined })
    vi.useFakeTimers()
    try {
      const pending = run(w, input)
      await vi.advanceTimersByTimeAsync(9_900)
      expect(w.logs).toEqual([])
      await vi.advanceTimersByTimeAsync(200)
      expect(await pending).toEqual(refusedWith('relayer_busy'))
    } finally {
      vi.useRealTimers()
    }
    expect(w.signed).toBe(1)
    expect(w.relayCalls).toEqual([])
    expect(w.logs[0]).toMatchObject({ code: 'relayer_busy', slot: 'dropped' })
    expect(w.redis.hashes.get(LIVE_KEY)?.size ?? 0).toBe(0)
    expect(w.redis.hashes.has(apKey(ME))).toBe(false)
    expect(w.redis.hashes.has(idKey(ME))).toBe(false)
    const next = await run(w, await claimRequest({ path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))
    expect(next.kind).toBe('approved')
  })

  it('a busy relayer lock that frees up inside the wait is taken, and the claim is relayed', async () => {
    const w = world()
    w.redis.strings.set(RELAYER_LOCK_KEY, { value: 'another-holder', expiresAt: undefined })
    vi.useFakeTimers()
    try {
      const pending = run(w, await claimRequest())
      setTimeout(() => w.redis.strings.delete(RELAYER_LOCK_KEY), 1_000)
      await vi.advanceTimersByTimeAsync(1_500)
      expect((await pending).kind).toBe('relayed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('relay_failed: the relayer simulation reverts, nothing is sent, and the approval holds no slot', async () => {
    const w = world({}, { simulateFails: true })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('relay_failed:simulation_failed'))
    expect(w.relayCalls).toEqual(['simulateContract'])
    expect(w.redis.read(RELAYER_LOCK_KEY)).toBeNull()
    expect(w.redis.hashes.get(LIVE_KEY)?.size ?? 0).toBe(0)
    expect(w.logs[0]).toMatchObject({ slot: 'dropped' })
    w.simulateFails = false
    expect((await run(w, await claimRequest())).kind).toBe('relayed')
  })

  it('relay_failed:timeout after the send keeps the live entry and the record, since the claim may still land', async () => {
    const w = world({}, { receiptFails: true })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('relay_failed:timeout'))
    expect(w.relayCalls).toContain('writeContract')
    expect(w.redis.hashes.get(LIVE_KEY)?.size).toBe(1)
    expect(approvalsOf(w)).toMatchObject([{ path: 'relayer' }])
    expect(w.logs[0]).not.toHaveProperty('slot')
  })

  it('our relayer timing out twice for one person on one gift costs them nothing: no lapse, no cooldown, and a third request is approved', async () => {
    const w = world({}, { receiptFails: true })
    const input = await claimRequest()
    expect(await run(w, input)).toEqual(refusedWith('relay_failed:timeout'))
    w.chainNow = NOW + 301n
    expect(await run(w, input)).toEqual(refusedWith('relay_failed:timeout'))
    w.chainNow = NOW + 602n
    const third = await run(w, await claimRequest({ path: 'wallet' }))
    expect(third.kind).toBe('approved')
    expect(w.logs.map((l) => l.code)).not.toContain('lapsed_too_often')
    expect(w.logs.map((l) => l.code)).not.toContain('cooling_down')
    expect(w.redis.hashes.has(lpKey(ME))).toBe(false)
    expect(approvalsOf(w).map((e) => e.path)).toEqual(['relayer', 'relayer', 'wallet'])
  })

  it("relay_failed: the network relayer's daily cap is reached, and nothing is sent", async () => {
    const w = world({}, { dailyCapWei: 1n })
    expect(await run(w, await claimRequest())).toEqual(refusedWith('relay_failed:daily_cap'))
    expect(w.relayCalls).not.toContain('writeContract')
    expect(w.redis.read(DAY_SPEND_KEY)).toBeNull()
  })

  it("a relayed claim adds the receipt's real cost to the relayer's day spend", async () => {
    const w = world()
    expect((await run(w, await claimRequest())).kind).toBe('relayed')
    expect(w.redis.read(DAY_SPEND_KEY)).toBe(String(90_000n * 2_000_000n + 1_000n))
  })

  it('an unexpected failure refuses with the code of the step it happened in', async () => {
    const w = world()
    const result = await handleClaimRequest(depsOf(w), await claimRequest(), {
      headers: {} as Headers,
      clientIp: CLIENT_IP,
    })
    expect(result).toEqual(refusedWith('blocked_place'))
    expect(w.logs).toEqual([
      { event: 'claim_refused', code: 'blocked_place', detail: 'unexpected_failure: TypeError', chainId: SEPOLIA, giftId: '12' },
    ])
  })
})

describe('handleClaimRequest: what a reply may carry', () => {
  it('isPublicCode passes our codes and refuses anything that could carry RPC or router text', () => {
    for (const code of ['bad_request', 'gift_full', 'chain_refused:bad_key_signature', 'relay_failed:simulation_failed']) {
      expect(isPublicCode(code)).toBe(true)
    }
    const leaks = [
      'relay_failed:execution reverted',
      'chain_refused:https://rpc.example/v2/KEY',
      'relay_failed:0xdeadbeef',
      'store_unavailable ',
      'Rate_limited',
      'a:b:c',
      'gas_not_sponsored:42',
      `${'a'.repeat(65)}`,
      '',
      undefined,
    ]
    for (const leak of leaks) expect(isPublicCode(leak)).toBe(false)
  })

  it('an RPC failure whose message holds a URL and a key reaches neither the reply nor the log', async () => {
    const secret = 'K3Y-1b2c3d4e5f60718293a4'
    const w = world({}, { simulateError: new HttpRequestError({ url: `https://base-sepolia.example/v2/${secret}`, details: `bad gateway ${secret}` }) })
    const result = await run(w, await claimRequest())
    expect(result).toStrictEqual({ kind: 'refused', code: 'relay_failed:simulation_failed' })
    expect(JSON.stringify(w.logs)).not.toContain(secret)
    expect(w.logs[0]).toMatchObject({ code: 'relay_failed:simulation_failed', detail: 'rpc error' })
  })

  it('an approval and a relayed claim come back with only their own fields', async () => {
    const w = world({ slots: 2 })
    expect(Object.keys(await run(w, await claimRequest())).sort()).toEqual(['amount', 'blockNumber', 'hash', 'kind'])
    const approved = await run(w, await claimRequest({ path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))
    expect(Object.keys(approved).sort()).toEqual(['approval', 'deadline', 'kind'])
  })
})

describe('handleClaimRequest: the log', () => {
  it('never logs the client address, IPv4 or IPv6, while the rate limiter still counts on it', async () => {
    for (const [ip, counted] of [
      ['203.0.113.7', 'client ip:203.0.113.7'],
      ['2001:db8::1', 'client ip:2001:db8::/64'],
    ] as const) {
      const w = world()
      expect((await run(w, await claimRequest(), IN, ip)).kind).toBe('relayed')
      expect(await run(w, await claimRequest({ keySignature: await signClaim(smartWallet, wrongKey) }), IN, ip)).toEqual(refusedWith('bad_key_signature'))
      expect(w.logs.map((l) => l.event)).toEqual(['claim_relayed', 'claim_refused'])
      const written = JSON.stringify(w.logs)
      for (const leak of ['203.0.113', '2001:db8', 'clientKey']) expect(written, ip).not.toContain(leak)
      expect(w.limits, ip).toContain(counted)
    }
  })

  it('logs every request once, with its code and identity hash, and never a token, email, signature or client address', async () => {
    const w = world({ slots: 2 })
    const relayed = await claimRequest()
    const walletProof = await outsideProof(w, OTHER)
    const proven = await claimRequest({ walletProof, path: 'wallet', identityToken: OTHER_TOKEN }, outside.address)
    const inputs: unknown[] = [
      await claimRequest({ keySignature: await signClaim(smartWallet, wrongKey) }),
      relayed,
      relayed,
      proven,
      await claimRequest({ identityToken: LINKED_TOKEN }),
      await claimRequest({ identityToken: UNKNOWN_TOKEN }),
      await claimRequest({}, stranger),
      { ...relayed, extra: TOKEN },
    ]
    const results: GateResult[] = []
    for (const input of inputs) results.push(await run(w, input))
    expect(w.logs).toHaveLength(inputs.length)
    const approval = results.find((r) => r.kind === 'approved')
    const secrets = [
      TOKEN,
      OTHER_TOKEN,
      LINKED_TOKEN,
      EMAIL,
      USER,
      OTHER_USER,
      hashKey.slice(2),
      relayed.keySignature.slice(2),
      walletProof.signature.slice(2),
      approval?.kind === 'approved' ? approval.approval.slice(2) : 'missing approval',
    ]
    const written = JSON.stringify(w.logs).toLowerCase()
    for (const secret of secrets) expect(written).not.toContain(secret.toLowerCase())
    expect(written).not.toContain(CLIENT_IP)
    expect(results.map((r) => r.kind)).toEqual(['refused', 'relayed', 'refused', 'approved', 'refused', 'refused', 'refused', 'refused'])
    expect(w.logs[0]).toMatchObject({ code: 'bad_key_signature', identityHash: ME })
    expect(w.logs[2]).toMatchObject({ code: 'slot_taken', detail: 'claimed', identityHash: ME })
    expect(w.logs[4]).toMatchObject({ code: 'linked_account_unsupported', detail: 'linked_account' })
    expect(w.logs[5]).toMatchObject({ code: 'sign_in_required' })
    expect(w.logs[5]).not.toHaveProperty('identityHash')
  })
})
