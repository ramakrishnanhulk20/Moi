// Not covered here: Coinbase, Upstash or a chain. Fakes stand in for the sign-in check, the store's Redis, the
// rate limiters and the gift network, while the real walletChallenge.ts, walletProof.ts, identity.ts, country.ts
// and ratelimit.ts code runs over them. So this file proves the order of the checks, what each refusal costs
// upstream, and that an issued challenge answers checkWalletProof once; it does not prove a real wallet's
// signature prompt, which is checked in the web app.
import { getAddress, verifyTypedData, type Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { identityHash } from '../src/identity.ts'
import { PrivyTokenError, type PrivyIdentity } from '../src/privy.ts'
import type { Limiters } from '../src/ratelimit.ts'
import type { Store, StoreRedis } from '../src/store.ts'
import {
  handleWalletChallengeRequest,
  type WalletChallengeDeps,
  type WalletChallengeLogLine,
  type WalletChallengeResult,
} from '../src/walletChallenge.ts'
import { checkWalletProof, WALLET_PROOF_LIFETIME_SECONDS } from '../src/walletProof.ts'

const SEPOLIA = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const GIFT_ID = 12n
const NOW = 1_800_000_000n
const hashKey = `0x${'5e'.repeat(32)}` as const
const outside = privateKeyToAccount(`0x${'77'.repeat(32)}`)
const impostor = privateKeyToAccount(`0x${'88'.repeat(32)}`)
const smartWallet = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const USER = 'did:privy:cm3np8xq2000008l4h7k2d9fz'
const ME = identityHash(hashKey, 'email', USER)

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (sub: string) => `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ sub })}.${'c2lnbmF0dXJl'.repeat(8)}`
const TOKEN = jwt('one')
const LINKED_TOKEN = jwt('link')
const UNKNOWN_TOKEN = jwt('nobody')
const CLIENT_IP = '203.0.113.7'
const IN = new Headers({ 'x-vercel-ip-country': 'IN' })

// What a verified Privy identity token says about the account: its sign-in methods, then its embedded wallet.
type Account = Pick<PrivyIdentity, 'userId' | 'linkedAccounts'>
const endUser = (methods: unknown[]): Account => ({
  userId: USER,
  linkedAccounts: [...methods, { type: 'wallet', address: smartWallet, chain_type: 'ethereum', wallet_client_type: 'privy' }],
})
const users: Record<string, Account> = {
  [TOKEN]: endUser([{ type: 'email', address: 'ana.lopez@example.com' }]),
  [LINKED_TOKEN]: endUser([
    { type: 'email', address: 'ana.lopez@example.com' },
    { type: 'google_oauth', subject: '108234567890123456789', email: 'ana.lopez@example.com', name: null },
  ]),
}

type LimitKind = 'client' | 'clientAggregate' | 'clientIpv4Aggregate' | 'identity' | 'gift'

type World = {
  strings: Map<string, string>
  storeCalls: number
  storeFails: boolean
  limits: string[]
  blockedLimit?: LimitKind
  failingLimit?: LimitKind
  privyCalls: number
  chainCalls: number
  chainFails: boolean
  chainId: number
  logs: WalletChallengeLogLine[]
}

const world = (more: Partial<World> = {}): World => ({
  strings: new Map(),
  storeCalls: 0,
  storeFails: false,
  limits: [],
  privyCalls: 0,
  chainCalls: 0,
  chainFails: false,
  chainId: SEPOLIA,
  logs: [],
  ...more,
})

function depsOf(w: World): WalletChallengeDeps {
  const redis = {
    set: async (key: string, value: string, opts?: { nx?: boolean }) => {
      w.storeCalls += 1
      if (w.storeFails) throw new Error('The operation was aborted due to timeout')
      if (opts?.nx === true && w.strings.has(key)) return null
      w.strings.set(key, value)
      return 'OK'
    },
    get: async (key: string) => {
      w.storeCalls += 1
      if (w.storeFails) throw new Error('The operation was aborted due to timeout')
      return w.strings.get(key) ?? null
    },
    // checkWalletProof's one script: read the challenge and remove it in one step.
    eval: async (_script: string, keys: string[]) => {
      w.storeCalls += 1
      const [key = ''] = keys
      const value = w.strings.get(key) ?? null
      w.strings.delete(key)
      return value
    },
  }
  const one = (kind: LimitKind) => ({
    limit: async (identifier: string) => {
      w.limits.push(`${kind} ${identifier}`)
      if (w.failingLimit === kind) throw new Error('fetch failed')
      return { success: w.blockedLimit !== kind, limit: 10, remaining: 0, reset: 0, pending: Promise.resolve() }
    },
  })
  const client = {
    chain: { id: w.chainId },
    getChainId: async () => w.chainId,
    getBlock: async () => {
      w.chainCalls += 1
      if (w.chainFails) throw new Error('rpc down at https://node.example/v1/secret-key')
      return { number: 2_000n, timestamp: NOW }
    },
    verifyTypedData: async (args: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(args),
  }
  return {
    networks: { [SEPOLIA]: { vault, client: client as unknown as NonNullable<WalletChallengeDeps['networks'][84532]>['client'] } },
    store: { redis: redis as unknown as StoreRedis, prefix: 'moi:t:' } satisfies Store,
    limiters: {
      client: one('client'),
      clientAggregate: one('clientAggregate'),
      clientIpv4Aggregate: one('clientIpv4Aggregate'),
      identity: one('identity'),
      gift: one('gift'),
    } as unknown as Limiters,
    privy: {
      verifyIdentityToken: async (identityToken: string) => {
        w.privyCalls += 1
        const user = users[identityToken]
        if (user === undefined) throw new PrivyTokenError('invalid')
        return { ...user, issuedAt: Math.floor(Date.now() / 1000) - 30 }
      },
    },
    identityHashKey: hashKey,
    log: (line) => {
      w.logs.push(line)
    },
  }
}

const request = (overrides: Record<string, unknown> = {}) => ({
  chainId: SEPOLIA,
  giftId: GIFT_ID.toString(),
  wallet: outside.address,
  identityToken: TOKEN,
  ...overrides,
})
const run = (w: World, input: unknown, headers: Headers = IN, clientIp = CLIENT_IP) =>
  handleWalletChallengeRequest(depsOf(w), input, { headers, clientIp })
const refusedWith = (code: string): WalletChallengeResult => ({ kind: 'refused', code }) as WalletChallengeResult
const touched = (w: World) => ({ limits: w.limits.length, privy: w.privyCalls, chain: w.chainCalls, store: w.storeCalls })
const UNTOUCHED = { limits: 0, privy: 0, chain: 0, store: 0 }

describe('handleWalletChallengeRequest: a challenge that is issued', () => {
  it('returns the message for exactly this gift, wallet and vault, good for 300 chain seconds, and logs neither token nor nonce', async () => {
    const w = world()
    const result = await run(w, request())
    if (result.kind !== 'challenge') throw new Error(`refused: ${result.code}`)
    const { typedData } = result
    expect(typedData.domain).toEqual({ name: 'Moi wallet proof', version: '1', chainId: SEPOLIA, verifyingContract: vault })
    expect(typedData.primaryType).toBe('WalletProof')
    expect(typedData.message).toMatchObject({ giftId: GIFT_ID, wallet: outside.address, expiresAt: NOW + WALLET_PROOF_LIFETIME_SECONDS })
    expect(typedData.message.nonce).toMatch(/^0x[0-9a-f]{64}$/)
    expect(Object.keys(result).sort()).toEqual(['kind', 'typedData'])

    expect(w.logs).toEqual([
      { event: 'wallet_challenge_issued', identityHash: ME, chainId: SEPOLIA, giftId: GIFT_ID.toString() },
    ])
    const logged = JSON.stringify(w.logs)
    expect(logged).not.toContain(TOKEN)
    expect(logged).not.toContain(typedData.message.nonce.slice(2))
  })

  it('the wallet signs it, the claim gate\'s own check accepts it once, and never a second time', async () => {
    const w = world()
    const result = await run(w, request())
    if (result.kind !== 'challenge') throw new Error(`refused: ${result.code}`)
    const { message } = result.typedData
    const signature = await outside.signTypedData(result.typedData)
    const deps = depsOf(w)
    const network = deps.networks[SEPOLIA]
    if (network === undefined) throw new Error('unreachable')
    const proof = { chainId: SEPOLIA, vault, giftId: GIFT_ID, wallet: outside.address, identityHash: ME, nonce: message.nonce, expiresAt: message.expiresAt, signature }
    expect(await checkWalletProof({ store: deps.store, client: network.client }, proof, NOW + 10n)).toBe('ok')
    expect(await checkWalletProof({ store: deps.store, client: network.client }, proof, NOW + 11n)).toBe('unknown_or_used')
  })

  it('a signature by another key does not answer the challenge', async () => {
    const w = world()
    const result = await run(w, request())
    if (result.kind !== 'challenge') throw new Error(`refused: ${result.code}`)
    const { message } = result.typedData
    const deps = depsOf(w)
    const network = deps.networks[SEPOLIA]
    if (network === undefined) throw new Error('unreachable')
    const signature = await impostor.signTypedData(result.typedData)
    const proof = { chainId: SEPOLIA, vault, giftId: GIFT_ID, wallet: outside.address, identityHash: ME, nonce: message.nonce, expiresAt: message.expiresAt, signature }
    expect(await checkWalletProof({ store: deps.store, client: network.client }, proof, NOW + 10n)).toBe('bad_signature')
  })

  it('counts the address, its /24 and the identity once each, in that order, and checks the sign-in once', async () => {
    const w = world()
    expect((await run(w, request())).kind).toBe('challenge')
    expect(w.limits).toEqual([`client ip:${CLIENT_IP}`, 'clientIpv4Aggregate net:203.0.113.0/24', `identity id:${ME}`])
    expect([w.privyCalls, w.chainCalls]).toEqual([1, 1])
  })

  it('takes a wallet written in lowercase and issues the message for its checksummed form', async () => {
    const w = world()
    const result = await run(w, request({ wallet: outside.address.toLowerCase() }))
    expect(result.kind === 'challenge' && result.typedData.message.wallet).toBe(outside.address)
  })
})

describe('handleWalletChallengeRequest: the order of the checks', () => {
  it.each([
    ['a missing field', { chainId: SEPOLIA, giftId: '12', wallet: outside.address }],
    ['an extra field', request({ note: 'hi' })],
    ['a gift id of zero', request({ giftId: '0' })],
    ['a gift id with a sign', request({ giftId: '+12' })],
    // 2 followed by 77 zeros is above 2^256, which is about 1.16 followed by 77 digits.
    ['a gift id past uint256', request({ giftId: '2'.padEnd(78, '0') })],
    ['a gift id as a number', request({ giftId: 12 })],
    ['a wallet that is not an address', request({ wallet: '0x1234' })],
    ['a wallet with a bad checksum', request({ wallet: outside.address.replace(/[a-f]/, (c) => c.toUpperCase()).replace(/[A-F]/, (c) => c.toLowerCase()) })],
    ['the zero address', request({ wallet: '0x0000000000000000000000000000000000000000' })],
    ['a network we do not serve', request({ chainId: 8453 })],
    ['a chain id we never serve', request({ chainId: 1 })],
    ['a token over 4,096 characters', request({ identityToken: 'a'.repeat(4_097) })],
    ['nothing at all', undefined],
  ])('bad_request: %s, with no limiter, sign-in, chain or store call', async (_, input) => {
    const w = world()
    expect(await run(w, input)).toEqual(refusedWith('bad_request'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('bad_request when the configured client is on another chain than the request names', async () => {
    const w = world({ chainId: 8453 })
    expect(await run(w, request())).toEqual(refusedWith('bad_request'))
    expect(w.logs[0]).toMatchObject({ detail: 'network_not_served' })
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it.each([
    ['the United States', new Headers({ 'x-vercel-ip-country': 'US' }), 'blocked_country'],
    ['the United Kingdom', new Headers({ 'x-vercel-ip-country': 'GB' }), 'blocked_country'],
    ['Crimea', new Headers({ 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' }), 'blocked_region'],
    ['no platform country at all', new Headers({ 'cf-ipcountry': 'IN', 'x-forwarded-for': '1.2.3.4' }), 'no_country'],
  ])('blocked_place: %s, before any limiter, sign-in, chain or store call', async (_, headers, detail) => {
    const w = world()
    expect(await run(w, request(), headers)).toEqual(refusedWith('blocked_place'))
    expect(w.logs[0]).toMatchObject({ event: 'wallet_challenge_refused', code: 'blocked_place', detail })
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it.each([
    ['an empty token', '', 'no_token'],
    ['a string that is not a JWT', 'x'.repeat(80), 'invalid_token'],
    ['a token that expired 61 s ago by the server clock', `${part({ alg: 'ES256' })}.${part({ exp: Math.floor(Date.now() / 1000) - 61 })}.${'c2lnbmF0dXJl'.repeat(8)}`, 'invalid_token'],
  ])('sign_in_required: %s, refused on its shape before any limiter or signature check', async (_, identityToken, detail) => {
    const w = world()
    expect(await run(w, request({ identityToken }))).toEqual(refusedWith('sign_in_required'))
    expect(w.logs[0]).toMatchObject({ detail })
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('rate_limited: a client address that is not an IP, or missing, before any limiter', async () => {
    for (const clientIp of ['not-an-ip', '203.0.113.7, 10.0.0.1', undefined]) {
      const w = world()
      // Called directly: `run` would replace a missing address with its default.
      const result = await handleWalletChallengeRequest(depsOf(w), request(), { headers: IN, clientIp: clientIp as string })
      expect(result).toEqual(refusedWith('rate_limited'))
      expect(w.logs[0]).toMatchObject({ detail: 'no_client_address' })
      expect(touched(w)).toEqual(UNTOUCHED)
    }
  })

  it('rate_limited on the address or its /24, before the signature check', async () => {
    for (const blockedLimit of ['client', 'clientIpv4Aggregate'] as const) {
      const w = world({ blockedLimit })
      expect(await run(w, request())).toEqual(refusedWith('rate_limited'))
      expect([w.privyCalls, w.chainCalls, w.storeCalls]).toEqual([0, 0, 0])
    }
  })

  it('store_unavailable when a limiter fails, never a challenge', async () => {
    for (const failingLimit of ['client', 'identity'] as const) {
      const w = world({ failingLimit })
      expect(await run(w, request())).toEqual(refusedWith('store_unavailable'))
      expect([w.chainCalls, w.storeCalls]).toEqual([0, 0])
    }
  })

  it('sign_in_required when Coinbase refuses the token, and linked_account_unsupported for an account with two methods', async () => {
    const unknown = world()
    expect(await run(unknown, request({ identityToken: UNKNOWN_TOKEN }))).toEqual(refusedWith('sign_in_required'))
    expect([unknown.privyCalls, unknown.chainCalls, unknown.storeCalls]).toEqual([1, 0, 0])
    const linked = world()
    expect(await run(linked, request({ identityToken: LINKED_TOKEN }))).toEqual(refusedWith('linked_account_unsupported'))
    expect([linked.chainCalls, linked.storeCalls]).toEqual([0, 0])
  })

  it('rate_limited on the identity, after the sign-in and before the chain and the store', async () => {
    const w = world({ blockedLimit: 'identity' })
    expect(await run(w, request())).toEqual(refusedWith('rate_limited'))
    expect(w.logs[0]).toMatchObject({ detail: 'identity', identityHash: ME })
    expect([w.privyCalls, w.chainCalls, w.storeCalls]).toEqual([1, 0, 0])
  })

  it('proof_not_needed for a wallet the sign-in already owns, in any letter case, with no chain or store call', async () => {
    for (const wallet of [smartWallet, smartWallet.toLowerCase()]) {
      const w = world()
      expect(await run(w, request({ wallet }))).toEqual(refusedWith('proof_not_needed'))
      expect([w.chainCalls, w.storeCalls]).toEqual([0, 0])
    }
  })

  it('chain_unavailable when the latest block cannot be read, with nothing stored and no RPC text in the reply or the log', async () => {
    const w = world({ chainFails: true })
    const result = await run(w, request())
    expect(result).toEqual(refusedWith('chain_unavailable'))
    expect(w.storeCalls).toBe(0)
    expect(JSON.stringify([result, w.logs])).not.toContain('secret-key')
  })

  it('store_unavailable when the challenge cannot be stored', async () => {
    const w = world({ storeFails: true })
    expect(await run(w, request())).toEqual(refusedWith('store_unavailable'))
    expect(w.logs[0]).toMatchObject({ code: 'store_unavailable', detail: 'challenge' })
    expect(w.strings.size).toBe(0)
  })
})

describe('handleWalletChallengeRequest: what a reply may carry', () => {
  it('a refusal holds only its kind and a fixed public code', async () => {
    const w = world({ blockedLimit: 'client' })
    const result = await run(w, request())
    expect(Object.keys(result).sort()).toEqual(['code', 'kind'])
  })

  it('never logs the client address, IPv4 or IPv6, while the rate limiter still counts on it', async () => {
    for (const [ip, counted] of [
      ['203.0.113.7', 'client ip:203.0.113.7'],
      ['2001:db8::1', 'client ip:2001:db8::/64'],
    ] as const) {
      const w = world()
      for (const input of [request(), request({ wallet: smartWallet })]) await run(w, input, IN, ip)
      expect(w.logs.map((line) => line.code ?? line.event)).toEqual(['wallet_challenge_issued', 'proof_not_needed'])
      const written = JSON.stringify(w.logs)
      for (const leak of ['203.0.113', '2001:db8', 'clientKey']) expect(written, ip).not.toContain(leak)
      expect(w.limits, ip).toContain(counted)
    }
  })

  it('logs every request exactly once', async () => {
    const w = world()
    await run(w, request())
    await run(w, request({ giftId: '0' }))
    await run(w, request(), new Headers({ 'x-vercel-ip-country': 'US' }))
    expect(w.logs.map((line) => line.event)).toEqual(['wallet_challenge_issued', 'wallet_challenge_refused', 'wallet_challenge_refused'])
  })
})
