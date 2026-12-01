// Not covered here: a real node, Upstash and Privy. A fake client answers each read by function name, a fake Redis
// holds strings, and fakes stand in for Privy and the limiters, so this file proves which reads the Base adapter
// makes, at which block and for which vault, how it values a gift, and what the shared services count, not how Base,
// Upstash or Privy answer. escrowGate.test.ts runs this adapter behind the gate; a separate live run, not part of
// this suite, reads the deployed vault.
import { getAddress, keccak256, stringToBytes, zeroAddress, zeroHash, encodeAbiParameters, type Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import type { ClaimRelayer, EscrowGift } from '@moi/escrow/adapter'
import { regionDecision } from '@moi/escrow/gate'
import { vaultsOn } from '@moi/escrow/registry'
import { AERO_SWAP_ROUTER, BASE_USDC } from '../src/aero.ts'
import { countryDecision } from '../src/country.ts'
import { DECLARATION_V1_HASH } from '../src/declaration.ts'
import { BASE_ESCROW_VAULT, BASE_REGION_RULES, baseEscrowAdapter, type BaseEscrowClient } from '../src/escrow/adapter.ts'
import { baseSharedServices } from '../src/escrow/shared.ts'
import { BASE_SEQUENCER_UPTIME_FEED } from '../src/price.ts'
import { PrivyTokenError } from '../src/privy.ts'
import type { Limiters } from '../src/ratelimit.ts'
import { COINBASE_ATTESTER, VERIFIED_COUNTRY_SCHEMA } from '../src/stamp.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import type { Store, StoreRedis } from '../src/store.ts'

const BASE = 8453
const [oldRecord, v3Record] = vaultsOn(BASE)
if (oldRecord === undefined || v3Record === undefined) throw new Error('the registry lost a Base vault')
const VAULT = v3Record.address
const OLD_VAULT = oldRecord.address
const DEPLOY = v3Record.deployBlock
const CREATED = DEPLOY + 1_500n
const LATEST = DEPLOY + 3_000n
const NOW = 1_800_000_000n
const GIFT_ID = 9n
const nvda = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')
if (nvda === undefined) throw new Error('NVDA is a launch stock')
const NVDA = nvda.token
const NVDA_USD8 = 16_000_000_000n
const SENDER = getAddress('0x874068141b2ec5b49215ec532689fe10091dbdf2')
const RECIPIENT = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const GATE_LISTED = getAddress('0xb200000000000000000000C2e324d24d7eEcd1fb')
const approver = privateKeyToAccount(`0x${'33'.repeat(32)}`)
const POLICY = { sender: 11n, receiver: 12n, executor: 13n, seizeExempt: 14n }
const SCOPE_IDS: Record<string, bigint> = {
  '0xb81736c875ab819dd97f59f2a6542cfb731ad52b4ae15a6f24df2fb02b0327f5': POLICY.sender,
  '0x8a4b3fa2d8b921852bc0089c6ef0958aa6961897be36fd731330fe2cd23f8363': POLICY.receiver,
  '0x10be5173aff2a44e748bd9acd8b19fe34689581398a9db7ba2fb671e786ff7d8': POLICY.executor,
}
// Block n is dated so the latest block is NOW, one second a block.
const timeOf = (n: bigint) => NOW - (LATEST - n)

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly failing = new Set<string>()
  requests = 0

  private async op<T>(name: string, work: () => T): Promise<T> {
    this.requests += 1
    await Promise.resolve()
    if (this.failing.has(name)) throw new Error('The operation was aborted due to timeout')
    return work()
  }

  eval = async () => {
    throw new Error('ERR unknown script')
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = (key: string) => this.op('get', () => this.strings.get(key) ?? null)

  set = (key: string, value: string, opts?: { nx?: boolean }) =>
    this.op('set', () => {
      if (opts?.nx === true && this.strings.has(key)) return null
      this.strings.set(key, value)
      return 'OK'
    })
}

type Call = Readonly<{ address: string; functionName: string; args: readonly unknown[]; blockNumber?: bigint }>

type World = {
  gift: EscrowGift
  bought?: { amountIn: bigint; remainder: bigint; payer?: Address }
  epoch: bigint
  stopped: boolean
  paused: boolean
  refused: Set<string>
  liveB20: Set<string>
  holders: Set<string>
  stamped?: string
  failRead?: string
  calls: Call[]
  events: string[]
}

function world(more: Partial<World> = {}): World {
  return {
    gift: {
      sender: SENDER,
      token: NVDA,
      claimKey: getAddress('0x00000000000000000000000000000000000c1a1e'),
      gateToken: zeroAddress,
      amountPerSlot: 10_000_000n,
      gateMin: 0n,
      opensAt: 0n,
      expiry: NOW + 86_400n,
      slots: 1,
      claimed: 0,
      state: 'Open',
      note: '0x',
    },
    epoch: 6n,
    stopped: false,
    paused: false,
    refused: new Set(),
    liveB20: new Set([NVDA.toLowerCase()]),
    holders: new Set(),
    calls: [],
    events: [],
    ...more,
  }
}

const STATE_NUMBER = { None: 0, Open: 1, Claimed: 2, Declined: 3, TakenBack: 4, Closed: 5, Refunded: 6 } as const

function client(w: World): BaseEscrowClient {
  const readContract = async ({ address, functionName, args = [], blockNumber }: { address: string; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
    w.calls.push({ address, functionName, args, ...(blockNumber === undefined ? {} : { blockNumber }) })
    if (w.failRead === functionName) throw new Error('HTTP request failed. URL: https://rpc.example/key-123')
    switch (functionName) {
      case 'getGift':
        return args[0] === GIFT_ID ? { ...w.gift, state: STATE_NUMBER[w.gift.state] } : { ...w.gift, slots: 0, state: 0 }
      case 'approver':
        return approver.address
      case 'approvalEpoch':
        return w.epoch
      case 'approverStopped':
        return w.stopped
      case 'hasClaimed':
        return false
      case 'USDC':
        return BASE_USDC
      case 'ROUTER':
        return AERO_SWAP_ROUTER
      case 'isB20Initialized':
        return w.liveB20.has(String(args[0]).toLowerCase())
      case 'policyId':
        return SCOPE_IDS[String(args[0])] ?? POLICY.seizeExempt
      case 'isAuthorized':
        return !w.refused.has(`${args[0]} ${String(args[1]).toLowerCase()}`)
      case 'isPaused':
        return w.paused
      case 'balanceOf':
        return String(address).toLowerCase() === w.gift.gateToken.toLowerCase()
          ? w.holders.has(String(args[0]).toLowerCase()) ? 1_000n : 0n
          : 7_000_000n
      case 'liabilities':
        return 6_000_000n
      case 'nextGiftId':
        return (blockNumber ?? LATEST) >= CREATED ? GIFT_ID + 1n : GIFT_ID
      case 'getAttestationUid':
        return w.stamped === undefined ? zeroHash : `0x${'93'.repeat(32)}`
      case 'getAttestation':
        return {
          uid: `0x${'93'.repeat(32)}`,
          schema: VERIFIED_COUNTRY_SCHEMA,
          time: NOW - 10n,
          expirationTime: 0n,
          revocationTime: 0n,
          refUID: zeroHash,
          recipient: RECIPIENT,
          attester: COINBASE_ATTESTER,
          revocable: true,
          data: encodeAbiParameters([{ type: 'string' }], [w.stamped ?? '']),
        }
      default:
        throw new Error(`unexpected read ${functionName}`)
    }
  }
  const fake = {
    chain: { id: BASE },
    getChainId: async () => BASE,
    getBlockNumber: async () => LATEST,
    getBlock: async (p?: { blockNumber?: bigint }) => ({ number: p?.blockNumber ?? LATEST, timestamp: timeOf(p?.blockNumber ?? LATEST) }),
    readContract,
    multicall: async ({ contracts }: { contracts: Array<{ address: string; functionName: string }> }) => {
      w.calls.push({ address: 'multicall', functionName: 'multicall', args: [] })
      return contracts.map((c) => {
        if (c.functionName === 'slot0') return [2n ** 96n, 0, 0, 1, 1, true]
        if (c.functionName === 'uiMultiplier' || c.functionName === 'newUIMultiplier') return 10n ** 18n
        if (c.functionName === 'effectiveAt') return 0n
        if (c.address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, NOW - 1_000_000n, NOW, 1n]
        return [7n, NVDA_USD8, timeOf(CREATED) - 600n, timeOf(CREATED) - 600n, 7n]
      })
    },
    getContractEvents: async ({ eventName, args, fromBlock, toBlock }: { eventName: string; args: { giftId: bigint }; fromBlock: bigint; toBlock: bigint }) => {
      w.events.push(eventName)
      if (CREATED < fromBlock || CREATED > toBlock || args.giftId !== GIFT_ID) return []
      const log = { address: VAULT, blockNumber: CREATED, removed: false }
      if (eventName === 'GiftCreated') return [{ ...log, args: { giftId: GIFT_ID } }]
      if (eventName !== 'GiftBought' || w.bought === undefined) return []
      const kept = w.gift.amountPerSlot * BigInt(w.gift.slots)
      const { amountIn, remainder, payer = SENDER } = w.bought
      return [{ ...log, args: { giftId: GIFT_ID, payer, amountIn, received: kept + remainder, remainder } }]
    },
    verifyTypedData: async () => true,
  }
  return fake as unknown as BaseEscrowClient
}

const relayer: ClaimRelayer = {
  withRelayerLock: async () => ({ ran: false, reason: 'busy' }),
  relayClaim: async () => ({ kind: 'refused', code: 'simulation_failed' }),
  relayDecline: async () => ({ kind: 'refused', code: 'simulation_failed' }),
  refusedBeforeSend: () => true,
}

function setup(more: Partial<World> = {}) {
  const w = world(more)
  const redis = new FakeRedis()
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: 'moi:t:' }
  const adapter = baseEscrowAdapter({ client: client(w), store, approverAccount: approver, relayer })
  return { w, redis, store, adapter }
}

const ref = { chainId: BASE, vault: VAULT, giftId: GIFT_ID }
const readsOf = (w: World, name: string) => w.calls.filter((c) => c.functionName === name)

describe('baseEscrowAdapter: the vault it serves and what it is handed', () => {
  it('serves the version 3 vault on Base mainnet, with the approver and the relayer it was given', () => {
    const { adapter } = setup()
    expect([adapter.chainId, adapter.vault, BASE_ESCROW_VAULT]).toEqual([BASE, VAULT, '0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265'])
    expect(adapter.approverAccount).toBe(approver)
    expect(adapter.relayer).toBe(relayer)
    expect(adapter.rules.declarationHash).toBe(DECLARATION_V1_HASH)
  })

  it('is built only on a Base mainnet client, with an approver that signs and a whole relayer', () => {
    const store: Store = { redis: new FakeRedis() as unknown as StoreRedis, prefix: 'moi:t:' }
    const sepolia = { ...client(world()), chain: { id: 84532 } } as unknown as BaseEscrowClient
    expect(() => baseEscrowAdapter({ client: sepolia, store, approverAccount: approver, relayer })).toThrow(TypeError)
    const noSigner = { address: approver.address } as never
    expect(() => baseEscrowAdapter({ client: client(world()), store, approverAccount: noSigner, relayer })).toThrow(TypeError)
    const halfRelayer = { ...relayer, relayClaim: undefined } as unknown as ClaimRelayer
    expect(() => baseEscrowAdapter({ client: client(world()), store, approverAccount: approver, relayer: halfRelayer })).toThrow(TypeError)
  })

  it("Base's region rules answer exactly as country.ts does for every country, and for every region of Ukraine", () => {
    for (const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      for (const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
        expect(regionDecision(BASE_REGION_RULES, `${a}${b}`, null)).toEqual(countryDecision(`${a}${b}`, null))
        expect(regionDecision(BASE_REGION_RULES, `${a}${b}`, '43')).toEqual(countryDecision(`${a}${b}`, '43'))
      }
    }
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    let blocked = 0
    for (const x of chars) {
      for (const region of [x, ...[...chars].flatMap((y) => [`${x}${y}`, ...[...chars].map((z) => `${x}${y}${z}`)])]) {
        const decision = countryDecision('UA', region)
        expect(regionDecision(BASE_REGION_RULES, 'UA', region)).toEqual(decision)
        if (!decision.allowed) blocked += 1
      }
    }
    expect(blocked).toBe(4)
    expect(BASE_REGION_RULES.blockedCountries.has('US') && BASE_REGION_RULES.blockedCountries.has('SY')).toBe(true)
  })
})

describe('baseEscrowAdapter: the chain reads', () => {
  it('readGift reads the version 3 record at the block it is handed, or at the latest block, with its state named', async () => {
    const { adapter, w } = setup()
    expect(await adapter.reads.readGift(VAULT, GIFT_ID, 123n)).toMatchObject({ sender: SENDER, token: NVDA, state: 'Open', slots: 1 })
    expect(await adapter.reads.readGift(VAULT, 77n)).toMatchObject({ state: 'None' })
    expect(readsOf(w, 'getGift').map((c) => [c.address, c.blockNumber])).toEqual([
      [VAULT, 123n],
      [VAULT, undefined],
    ])
  })

  it('approverState reads the approver, its epoch and its stop, all at one block', async () => {
    const { adapter, w } = setup({ epoch: 9n, stopped: true })
    expect(await adapter.reads.approverState(VAULT, 500n)).toEqual({ approver: approver.address, epoch: 9n, stopped: true })
    const read = w.calls.filter((c) => ['approver', 'approvalEpoch', 'approverStopped'].includes(c.functionName))
    expect(read.map((c) => c.blockNumber)).toEqual([500n, 500n, 500n])
  })

  it("refusesRecipient: the vault's own USDC and router, any live B20, never an ordinary wallet; a failed read throws", async () => {
    const { adapter, w } = setup()
    for (const [recipient, refused] of [
      [BASE_USDC, true],
      [AERO_SWAP_ROUTER, true],
      [NVDA, true],
      [RECIPIENT, false],
    ] as const) {
      expect(await adapter.reads.refusesRecipient(VAULT, recipient, 600n)).toBe(refused)
    }
    expect(readsOf(w, 'USDC').every((c) => c.address === VAULT && c.blockNumber === 600n)).toBe(true)
    expect(readsOf(w, 'isB20Initialized').every((c) => c.blockNumber === 600n)).toBe(true)
    w.failRead = 'isB20Initialized'
    await expect(adapter.reads.refusesRecipient(VAULT, RECIPIENT, 600n)).rejects.toThrow()
  })

  it('tokenRulesAllow asks the payout scopes for the vault and the recipient and the sender scope for the original sender, live at the block', async () => {
    const { adapter, w } = setup()
    const q = { token: NVDA, vault: VAULT, recipient: RECIPIENT, sender: SENDER }
    expect(await adapter.reads.tokenRulesAllow(q, 700n)).toBe(true)
    const asked = readsOf(w, 'isAuthorized').map((c) => `${c.args[0]} ${String(c.args[1])} ${c.blockNumber}`)
    expect(asked.sort()).toEqual([`11 ${SENDER} 700`, `11 ${VAULT} 700`, `12 ${RECIPIENT} 700`, `13 ${VAULT} 700`].sort())
    expect(readsOf(w, 'policyId').length).toBe(4)

    w.refused.add(`11 ${SENDER.toLowerCase()}`)
    expect(await adapter.reads.tokenRulesAllow(q, 701n)).toBe(false)
    w.refused.clear()
    w.paused = true
    expect(await adapter.reads.tokenRulesAllow(q, 702n)).toBe(false)
  })

  it('reserve reads the vault balance and what it owes in the token, at the block', async () => {
    const { adapter, w } = setup()
    expect(await adapter.reads.reserve(NVDA, VAULT, 800n)).toEqual({ balance: 7_000_000n, owed: 6_000_000n })
    expect(readsOf(w, 'balanceOf')[0]).toMatchObject({ address: NVDA, args: [VAULT], blockNumber: 800n })
    expect(readsOf(w, 'liabilities')[0]).toMatchObject({ address: VAULT, args: [NVDA], blockNumber: 800n })
  })

  it("holderGate: no gate, a gate token off Base's list, and a holder or not at the block", async () => {
    const { adapter, w } = setup({ holders: new Set([RECIPIENT.toLowerCase()]) })
    expect(await adapter.reads.holderGate(w.gift, RECIPIENT, 900n)).toBe('no_gate')
    const unlisted = { ...w.gift, gateToken: getAddress('0x0000000000000000000000000000000000000002'), gateMin: 1n }
    expect(await adapter.reads.holderGate(unlisted, RECIPIENT, 900n)).toBe('gate_token_not_listed')
    w.gift = { ...w.gift, gateToken: GATE_LISTED, gateMin: 1n }
    expect(await adapter.reads.holderGate(w.gift, RECIPIENT, 900n)).toBe('holder')
    expect(await adapter.reads.holderGate(w.gift, SENDER, 900n)).toBe('not_a_holder')
  })

  it('every read naming another vault throws before any request', async () => {
    const { adapter, w } = setup()
    await expect(adapter.reads.readGift(OLD_VAULT, GIFT_ID)).rejects.toThrow(TypeError)
    await expect(adapter.reads.approverState(OLD_VAULT, 1n)).rejects.toThrow(TypeError)
    await expect(adapter.reads.reserve(NVDA, OLD_VAULT, 1n)).rejects.toThrow(TypeError)
    await expect(adapter.reads.tokenRulesAllow({ token: NVDA, vault: OLD_VAULT, recipient: RECIPIENT, sender: SENDER }, 1n)).rejects.toThrow(TypeError)
    await expect(adapter.valueAtCreation(w.gift, { ...ref, vault: OLD_VAULT })).rejects.toThrow(TypeError)
    expect(w.calls).toEqual([])
  })
})

describe('baseEscrowAdapter: the value at creation', () => {
  it('a purchase is worth the USDC it spent, from its GiftBought log in the creation block, found once and then read from the store', async () => {
    const { adapter, w, redis } = setup({ gift: { ...world().gift, slots: 3, amountPerSlot: 3_333_333n }, bought: { amountIn: 16_000_000n, remainder: 1n } })
    expect(await adapter.valueAtCreation(w.gift, ref)).toEqual({ kind: 'priced', totalUsd8: 1_600_000_000n, perSlotUsd8: 533_333_333n })
    expect(w.events).toEqual(['GiftCreated', 'GiftBought'])
    const tag = `moi:t:{g:${BASE}:${VAULT.toLowerCase()}:${GIFT_ID}}`
    expect([redis.strings.get(`${tag}:cb`), redis.strings.get(`${tag}:buy`)]).toEqual([CREATED.toString(), '16000000'])

    w.calls = []
    w.events = []
    expect(await adapter.valueAtCreation(w.gift, ref)).toEqual({ kind: 'priced', totalUsd8: 1_600_000_000n, perSlotUsd8: 533_333_333n })
    expect([w.calls, w.events]).toEqual([[], []])
  })

  it('a createGift gift is priced by Chainlink at its creation block, as today, and marked as no purchase', async () => {
    const { adapter, w, redis } = setup()
    // 0.1 NVDA at $160.
    expect(await adapter.valueAtCreation(w.gift, ref)).toEqual({ kind: 'priced', totalUsd8: 1_600_000_000n, perSlotUsd8: 1_600_000_000n })
    const tag = `moi:t:{g:${BASE}:${VAULT.toLowerCase()}:${GIFT_ID}}`
    expect(redis.strings.get(`${tag}:buy`)).toBe('none')
    expect(JSON.parse(redis.strings.get(`${tag}:val`) ?? '{}')).toMatchObject({ kind: 'priced', basis: 'within_24h' })
    expect(readsOf(w, 'nextGiftId').length).toBeGreaterThan(1)
  })

  it('refuses a GiftBought log that does not describe the gift, and answers store_unavailable when the store fails', async () => {
    const mismatch = setup({ bought: { amountIn: 16_000_000n, remainder: 0n, payer: RECIPIENT } })
    expect(await mismatch.adapter.valueAtCreation(mismatch.w.gift, ref)).toEqual({
      kind: 'refuse',
      detail: 'purchase_does_not_match_gift',
      permanent: true,
    })
    const failing = setup({ bought: { amountIn: 16_000_000n, remainder: 0n } })
    failing.redis.failing.add('get')
    expect(await failing.adapter.valueAtCreation(failing.w.gift, ref)).toEqual({ kind: 'store_unavailable', detail: 'purchase_read' })
    const malformed = setup()
    malformed.redis.strings.set(`moi:t:{g:${BASE}:${VAULT.toLowerCase()}:${GIFT_ID}}:buy`, '-5')
    expect(await malformed.adapter.valueAtCreation(malformed.w.gift, ref)).toEqual({ kind: 'store_unavailable', detail: 'purchase_malformed' })
  })

  it('a Chainlink refusal keeps its own permanent flag: a token we never price for good, a failed price read for now', async () => {
    const unlisted = setup({ gift: { ...world().gift, token: getAddress('0x00000000000000000000000000000000000a11ce') } })
    expect(await unlisted.adapter.valueAtCreation(unlisted.w.gift, ref)).toMatchObject({ kind: 'refuse', permanent: true })
    const w = world()
    const store: Store = { redis: new FakeRedis() as unknown as StoreRedis, prefix: 'moi:t:' }
    const down = {
      ...client(w),
      multicall: async () => {
        throw new Error('rpc down')
      },
    } as unknown as BaseEscrowClient
    const adapter = baseEscrowAdapter({ client: down, store, approverAccount: approver, relayer })
    expect(await adapter.valueAtCreation(w.gift, ref)).toEqual({ kind: 'refuse', detail: 'price_refused: upstream_error', permanent: false })
  })
})

describe('baseEscrowAdapter: the country stamp', () => {
  it('a stamp naming a blocked country denies; no stamp, or an allowed country, changes nothing', async () => {
    const us = setup({ stamped: 'US' })
    expect(await us.adapter.countryStamp?.(RECIPIENT)).toEqual({ allowed: false, reason: 'blocked_country' })
    expect(await setup({ stamped: 'IN' }).adapter.countryStamp?.(RECIPIENT)).toEqual({ allowed: true })
    expect(await setup().adapter.countryStamp?.(RECIPIENT)).toEqual({ allowed: true })
  })
})

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const TOKEN = `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ sub: 'one' })}.${'c2lnbmF0dXJl'.repeat(8)}`
const hashKey = `0x${'5e'.repeat(32)}` as const

function shared() {
  const counted: string[] = []
  const one = (kind: string) => ({
    limit: async (identifier: string) => {
      counted.push(`${kind} ${identifier}`)
      return { success: true, limit: 10, remaining: 9, reset: 0, pending: Promise.resolve() }
    },
  })
  const limiters = {
    client: one('client'),
    clientAggregate: one('clientAggregate'),
    clientIpv4Aggregate: one('clientIpv4Aggregate'),
    identity: one('identity'),
    gift: one('gift'),
    send: one('send'),
  } as unknown as Limiters
  const privy = {
    verifyIdentityToken: async (token: string) => {
      if (token !== TOKEN) throw new PrivyTokenError('invalid')
      return {
        userId: 'did:privy:cm3np8xq2000008l4h7k2d9fz',
        issuedAt: Math.floor(Date.now() / 1000) - 30,
        linkedAccounts: [
          { type: 'email', address: 'ana.lopez@example.com' },
          { type: 'wallet', address: RECIPIENT, chain_type: 'ethereum', wallet_client_type: 'privy' },
        ],
      }
    },
  }
  return { counted, services: baseSharedServices({ privy, limiters, identityHashKey: hashKey }) }
}

describe('baseSharedServices', () => {
  it("verifies the sign-in with identity.ts: the shape check needs no request, and the identity is the hashed Privy user", async () => {
    const { services } = shared()
    expect(services.signIn.tokenLooksValid(TOKEN)).toBe(true)
    expect(services.signIn.tokenLooksValid('not.a.token')).toBe(false)
    const ok = await services.signIn.checkSignIn(TOKEN)
    expect(ok).toMatchObject({ kind: 'ok', provider: 'email', wallets: [RECIPIENT] })
    expect(ok.kind === 'ok' && ok.identityHash).toMatch(/^0x[0-9a-f]{64}$/)
    expect(await services.signIn.checkSignIn(`${TOKEN}x`)).toEqual({ kind: 'refuse', reason: 'invalid_token' })
  })

  it('counts the client address unless already counted, and counts a gift under its chain version 3 vault', async () => {
    const { services, counted } = shared()
    expect(await services.limits.checkLimits({ clientKey: '203.0.113.7', aggregateKey: '203.0.113.0/24' })).toBe('ok')
    const identityHash = keccak256(stringToBytes('me'))
    expect(await services.limits.checkLimits({ clientKey: '203.0.113.7', identityHash }, { clientCounted: true })).toBe('ok')
    expect(await services.limits.checkLimits({ clientKey: '203.0.113.7', giftKey: '8453:5' }, { clientCounted: true })).toBe('ok')
    expect(counted).toEqual([
      'client ip:203.0.113.7',
      'clientIpv4Aggregate net:203.0.113.0/24',
      `identity id:${identityHash}`,
      `gift vault:${VAULT.toLowerCase()}:gift:8453:5`,
    ])
    // Base Sepolia has no version 3 vault, so its gift ceiling cannot be named and nothing is counted.
    expect(await services.limits.checkLimits({ clientKey: '203.0.113.7', giftKey: '84532:5' }, { clientCounted: true })).toBe('store_unavailable')
    expect(counted.length).toBe(4)
  })

  it("hands out @moi/base's client address keys, platform country and failure names, and refuses a malformed hashing key", () => {
    const { services } = shared()
    expect(services.clientAddress('2001:db8:abcd:12:1:2:3:4')).toEqual({ address: '2001:db8:abcd:12::/64', aggregate: '2001:db8:abcd::/48' })
    expect(services.platformCountry(new Headers({ 'x-vercel-ip-country': 'ua', 'x-vercel-ip-country-region': '43' }))).toEqual({ country: 'UA', region: '43' })
    expect(services.failureKind(new TypeError('https://rpc.example/key'))).toBe('TypeError')
    expect(services.identityHashKey).toBe(hashKey)
    const limiters = {} as Limiters
    expect(() => baseSharedServices({ privy: { verifyIdentityToken: async () => ({}) as never }, limiters, identityHashKey: '0x12' as `0x${string}` })).toThrow(TypeError)
  })
})

