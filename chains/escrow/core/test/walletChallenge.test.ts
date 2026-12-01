// Not covered here: a real sign-in, store or chain. The fake adapter in fakeAdapter.ts stands in for the sign-in,
// the limiters, the chain and the wallet proof by the contracts adapter.ts states, while the real walletChallenge.ts,
// gate.ts and registry.ts run over them. So this file proves the order of the checks, what each refusal costs
// upstream, that the message names exactly this vault, and that an issued challenge answers the proof check once;
// it does not prove a real wallet's signature prompt.
import { getAddress, type Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import type { ChainAdapter } from '../src/adapter.ts'
import { handleWalletChallengeRequest, type WalletChallengeDeps, type WalletChallengeLogLine } from '../src/walletChallenge.ts'
import {
  adapterOf,
  BASE,
  BASE_VAULT,
  BNB,
  BNB_VAULT,
  bnbWorld,
  CLIENT_IP,
  GIFT_ID,
  IN,
  LINKED_TOKEN,
  ME,
  NOW,
  OLD_BASE_VAULT,
  outside,
  sharedOf,
  smartWallet,
  TOKEN,
  UNKNOWN_TOKEN,
  world,
  type World,
} from './fakeAdapter.ts'

const impostor = privateKeyToAccount(`0x${'99'.repeat(32)}`)

const routes = new WeakMap<World, { deps: WalletChallengeDeps; logs: WalletChallengeLogLine[]; adapter: ChainAdapter }>()
function routeOf(w: World, adapter: ChainAdapter = adapterOf(w)) {
  let route = routes.get(w)
  if (route === undefined) {
    const logs: WalletChallengeLogLine[] = []
    route = { deps: { ...sharedOf(w), adapters: [adapter], log: (line) => logs.push(line) }, logs, adapter }
    routes.set(w, route)
  }
  return route
}
const logsOf = (w: World) => routeOf(w).logs

const request = (w: World, overrides: Record<string, unknown> = {}) => ({
  chainId: w.chainId,
  vault: w.vault,
  giftId: String(GIFT_ID),
  wallet: outside.address,
  identityToken: TOKEN,
  ...overrides,
})

const run = (w: World, input: unknown, headers: Headers = IN) =>
  handleWalletChallengeRequest(routeOf(w).deps, input, { headers, clientIp: CLIENT_IP })
const refusedWith = (code: string) => ({ kind: 'refused', code })
const touched = (w: World) => [w.limits.length, w.signInCalls, w.chainCalls.length, w.store.calls.length]
const UNTOUCHED = [0, 0, 0, 0]

async function issued(w: World) {
  const result = await run(w, request(w))
  if (result.kind !== 'challenge') throw new Error(`refused: ${result.code}`)
  return result.typedData
}

describe('handleWalletChallengeRequest: a challenge that is issued', () => {
  it('returns the message for exactly this gift, wallet and v3 vault, good for 300 chain seconds, and logs neither token nor nonce', async () => {
    const w = world()
    const typedData = await issued(w)
    expect(typedData.domain).toEqual({ name: 'Moi wallet proof', version: '1', chainId: BASE, verifyingContract: BASE_VAULT })
    expect(typedData.primaryType).toBe('WalletProof')
    expect(typedData.message).toMatchObject({ giftId: GIFT_ID, wallet: outside.address, expiresAt: NOW + 300n })
    expect(typedData.message.nonce).toMatch(/^0x[0-9a-f]{64}$/)
    expect(logsOf(w)).toEqual([
      { event: 'wallet_challenge_issued', identityHash: ME, chainId: BASE, vault: BASE_VAULT, giftId: '12' },
    ])
    expect(JSON.stringify(logsOf(w))).not.toContain(TOKEN)
    expect(JSON.stringify(logsOf(w))).not.toContain(typedData.message.nonce.slice(2))
  })

  it("the wallet signs it, the chain's proof check accepts it once, and never a second time", async () => {
    const w = world()
    const typedData = await issued(w)
    const { nonce, expiresAt } = typedData.message
    const proof = { chainId: BASE, vault: BASE_VAULT, giftId: GIFT_ID, wallet: outside.address, identityHash: ME, nonce, expiresAt, signature: await outside.signTypedData(typedData) }
    const check = routeOf(w).adapter.walletProof.checkWalletProof
    expect(await check(proof, NOW + 10n)).toBe('ok')
    expect(await check(proof, NOW + 11n)).toBe('unknown_or_used')
  })

  it('a signature by another key does not answer the challenge', async () => {
    const w = world()
    const typedData = await issued(w)
    const { nonce, expiresAt } = typedData.message
    const proof = { chainId: BASE, vault: BASE_VAULT, giftId: GIFT_ID, wallet: outside.address, identityHash: ME, nonce, expiresAt, signature: await impostor.signTypedData(typedData) }
    expect(await routeOf(w).adapter.walletProof.checkWalletProof(proof, NOW + 10n)).toBe('bad_signature')
  })

  it("BNB Chain's vault gets a message under its own address", async () => {
    const w = bnbWorld()
    expect((await issued(w)).domain).toEqual({ name: 'Moi wallet proof', version: '1', chainId: BNB, verifyingContract: BNB_VAULT })
  })

  it('counts the address, its /24 and the identity once each, in that order, and checks the sign-in once', async () => {
    const w = world()
    await issued(w)
    expect(w.limits).toEqual([`client ip:${CLIENT_IP}`, 'clientIpv4Aggregate net:203.0.113.0/24', `identity id:${ME}`])
    expect([w.signInCalls, w.chainCalls]).toEqual([1, ['latestBlock']])
  })

  it('takes a wallet written in lowercase and issues the message for its checksummed form', async () => {
    const w = world()
    const result = await run(w, request(w, { wallet: outside.address.toLowerCase() }))
    expect(result.kind === 'challenge' && result.typedData.message.wallet).toBe(outside.address)
  })

  it('store_unavailable: a challenge that names another vault, gift or wallet is never handed out', async () => {
    const w = world()
    const adapter = adapterOf(w)
    routeOf(w, {
      ...adapter,
      walletProof: {
        ...adapter.walletProof,
        issueWalletChallenge: async (c, chainNow) => {
          const real = await adapter.walletProof.issueWalletChallenge(c, chainNow)
          return real === 'store_unavailable' ? real : { ...real, domain: { ...real.domain, verifyingContract: OLD_BASE_VAULT } }
        },
      },
    })
    expect(await run(w, request(w))).toEqual(refusedWith('store_unavailable'))
    expect(logsOf(w)[0]).toMatchObject({ detail: 'challenge_mismatch' })
  })
})

describe('handleWalletChallengeRequest: the order of the checks', () => {
  const probe = world()
  it.each([
    ['a missing field', { chainId: BASE, vault: BASE_VAULT, giftId: '12', wallet: outside.address }],
    ['an extra field', request(probe, { note: 'hi' })],
    ['a gift id of zero', request(probe, { giftId: '0' })],
    ['a gift id with a sign', request(probe, { giftId: '+12' })],
    ['a gift id past uint256', request(probe, { giftId: '2'.padEnd(78, '0') })],
    ['a gift id as a number', request(probe, { giftId: 12 })],
    ['a wallet that is not an address', request(probe, { wallet: '0x1234' })],
    ['the zero address', request(probe, { wallet: '0x0000000000000000000000000000000000000000' })],
    ["Base's old vault", request(probe, { vault: OLD_BASE_VAULT })],
    ['an address that is no Moi vault', request(probe, { vault: getAddress('0x00000000000000000000000000000000000c0ffe') })],
    ["BNB Chain's vault, which no adapter here serves", request(probe, { chainId: BNB, vault: BNB_VAULT })],
    ['a token over 4,096 characters', request(probe, { identityToken: 'a'.repeat(4_097) })],
    ['nothing at all', undefined],
  ])('bad_request: %s, with no limiter, sign-in, chain or store call', async (_, input) => {
    const w = world()
    expect(await run(w, input)).toEqual(refusedWith('bad_request'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it.each([
    ['the United States', { 'x-vercel-ip-country': 'US' }, 'blocked_country'],
    ['the United Kingdom', { 'x-vercel-ip-country': 'GB' }, 'blocked_country'],
    ['Crimea', { 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' }, 'blocked_region'],
    ['no platform country at all', { 'cf-ipcountry': 'IN', 'x-forwarded-for': '1.2.3.4' }, 'no_country'],
  ])('blocked_place: %s, before any limiter, sign-in, chain or store call', async (_, headers, detail) => {
    const w = world()
    expect(await run(w, request(w), new Headers(headers))).toEqual(refusedWith('blocked_place'))
    expect(logsOf(w)[0]).toMatchObject({ event: 'wallet_challenge_refused', code: 'blocked_place', detail })
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it("the chain's own list decides: the Netherlands is open on Base and blocked on BNB Chain", async () => {
    const netherlands = new Headers({ 'x-vercel-ip-country': 'NL' })
    const base = world()
    expect((await run(base, request(base), netherlands)).kind).toBe('challenge')
    const bnb = bnbWorld()
    expect(await run(bnb, request(bnb), netherlands)).toEqual(refusedWith('blocked_place'))
  })

  it.each([
    ['an empty token', '', 'no_token'],
    ['a string that is not a JWT', 'x'.repeat(80), 'invalid_token'],
  ])('sign_in_required: %s, refused on its shape before any limiter or signature check', async (_, identityToken, detail) => {
    const w = world()
    expect(await run(w, request(w, { identityToken }))).toEqual(refusedWith('sign_in_required'))
    expect(logsOf(w)[0]).toMatchObject({ detail })
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('rate_limited: a client address that is not one IP, or missing, before any limiter', async () => {
    for (const clientIp of ['not-an-ip', '203.0.113.7, 10.0.0.1', undefined]) {
      const w = world()
      const result = await handleWalletChallengeRequest(routeOf(w).deps, request(w), { headers: IN, clientIp: clientIp as string })
      expect(result).toEqual(refusedWith('rate_limited'))
      expect(logsOf(w)[0]).toMatchObject({ detail: 'no_client_address' })
      expect(touched(w)).toEqual(UNTOUCHED)
    }
  })

  it('rate_limited on the address or its /24, before the sign-in', async () => {
    for (const blockedLimit of ['client', 'clientIpv4Aggregate'] as const) {
      const w = world({}, { blockedLimit })
      expect(await run(w, request(w))).toEqual(refusedWith('rate_limited'))
      expect([w.signInCalls, w.chainCalls.length, w.store.calls.length]).toEqual([0, 0, 0])
    }
  })

  it('store_unavailable when a limiter fails, never a challenge', async () => {
    for (const failingLimit of ['client', 'identity'] as const) {
      const w = world({}, { failingLimit })
      expect(await run(w, request(w))).toEqual(refusedWith('store_unavailable'))
      expect([w.chainCalls.length, w.store.calls.length]).toEqual([0, 0])
    }
  })

  it('sign_in_required for a refused token, and linked_account_unsupported for an account with two methods', async () => {
    const unknown = world()
    expect(await run(unknown, request(unknown, { identityToken: UNKNOWN_TOKEN }))).toEqual(refusedWith('sign_in_required'))
    expect([unknown.signInCalls, unknown.chainCalls.length, unknown.store.calls.length]).toEqual([1, 0, 0])
    const linked = world()
    expect(await run(linked, request(linked, { identityToken: LINKED_TOKEN }))).toEqual(refusedWith('linked_account_unsupported'))
  })

  it('rate_limited on the identity, after the sign-in and before the chain and the store', async () => {
    const w = world({}, { blockedLimit: 'identity' })
    expect(await run(w, request(w))).toEqual(refusedWith('rate_limited'))
    expect(logsOf(w)[0]).toMatchObject({ detail: 'identity', identityHash: ME })
    expect([w.signInCalls, w.chainCalls.length, w.store.calls.length]).toEqual([1, 0, 0])
  })

  it('proof_not_needed for a wallet the sign-in already owns, in any letter case, with no chain or store call', async () => {
    for (const wallet of [smartWallet, smartWallet.toLowerCase()]) {
      const w = world()
      expect(await run(w, request(w, { wallet }))).toEqual(refusedWith('proof_not_needed'))
      expect([w.chainCalls.length, w.store.calls.length]).toEqual([0, 0])
    }
  })

  it('chain_unavailable when the latest block cannot be read, with nothing stored and no RPC text in the reply or the log', async () => {
    const w = world()
    const adapter = adapterOf(w)
    routeOf(w, { ...adapter, reads: { ...adapter.reads, latestBlock: () => Promise.reject(new Error('https://rpc.example/secret-key')) } })
    const result = await run(w, request(w))
    expect(result).toEqual(refusedWith('chain_unavailable'))
    expect(w.store.calls).toEqual([])
    expect(JSON.stringify([result, logsOf(w)])).not.toContain('secret-key')
  })

  it('store_unavailable when the challenge cannot be stored', async () => {
    const w = world({}, { failChallenge: true })
    expect(await run(w, request(w))).toEqual(refusedWith('store_unavailable'))
    expect(logsOf(w)[0]).toMatchObject({ code: 'store_unavailable', detail: 'challenge' })
    expect(w.challenges.size).toBe(0)
  })
})

describe('handleWalletChallengeRequest: what a reply may carry', () => {
  it('a refusal holds only its kind and a fixed public code', async () => {
    const w = world({}, { blockedLimit: 'client' })
    expect(Object.keys(await run(w, request(w))).sort()).toEqual(['code', 'kind'])
  })

  it('never logs the client address, IPv4 or IPv6, while the rate limiter still counts on it', async () => {
    // The fake's clientAddress reads IPv4 only, so the platform keys for each caller are given here, in the real form.
    const KEYS: Readonly<Record<string, { address: string; aggregate: string }>> = {
      '203.0.113.7': { address: '203.0.113.7', aggregate: '203.0.113.0/24' },
      '2001:db8::1': { address: '2001:db8::/64', aggregate: '2001:db8::/48' },
    }
    for (const [ip, keys] of Object.entries(KEYS)) {
      const w = world()
      const logs: WalletChallengeLogLine[] = []
      const deps: WalletChallengeDeps = { ...sharedOf(w), clientAddress: () => keys, adapters: [adapterOf(w)], log: (line) => logs.push(line) }
      for (const input of [request(w), request(w, { wallet: smartWallet })]) await handleWalletChallengeRequest(deps, input, { headers: IN, clientIp: ip })
      expect(logs.map((line) => line.code ?? line.event)).toEqual(['wallet_challenge_issued', 'proof_not_needed'])
      const written = JSON.stringify(logs)
      for (const leak of ['203.0.113', '2001:db8', 'clientKey']) expect(written, ip).not.toContain(leak)
      expect(w.limits, ip).toContain(`client ip:${keys.address}`)
    }
  })

  it('logs every request exactly once', async () => {
    const w = world()
    await run(w, request(w))
    await run(w, request(w, { giftId: '0' }))
    await run(w, request(w), new Headers({ 'x-vercel-ip-country': 'US' }))
    expect(logsOf(w).map((line) => line.event)).toEqual(['wallet_challenge_issued', 'wallet_challenge_refused', 'wallet_challenge_refused'])
    expect((logsOf(w) as Array<{ wallet?: Address }>).every((line) => line.wallet === undefined)).toBe(true)
  })
})
