// Not covered here: the live services and the real store scripts. The fake adapter in fakeAdapter.ts stands in for
// the chain, the sign-in, the limiters, the slot store, the wallet proof and the relayer, each keeping the contract
// adapter.ts states, while the real gate.ts, approver.ts, registry.ts and typedData.ts run over them. So this file
// proves the order of the checks, every refusal code, what is recorded before an approval leaves, the epoch and
// history rules, and what is logged; chains/base/core/test/escrowGate.test.ts and
// chains/bnb/core/test/escrowAdapter.test.ts prove Base's and BNB Chain's real code keeps the same contracts.
import { getAddress, keccak256, zeroHash, type Address, type Hex } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  handleClaimRequest,
  isPublicCode,
  reservationNonce,
  type GateDeps,
  type GateLogLine,
  type GateResult,
} from '../src/gate.ts'
import { approvalDigest, claimTypedData, moiDomain, recoverStrict, type MoiDomain } from '../src/typedData.ts'
import {
  adapterOf,
  approver,
  BASE,
  BASE_DECLARATION,
  BASE_VAULT,
  BNB,
  BNB_DECLARATION,
  BNB_VAULT,
  bnbWorld,
  claimKey,
  CLIENT_IP,
  CLIENT_NET,
  EPOCH,
  GIFT_ID,
  hashKey,
  IN,
  LATEST,
  LINKED_TOKEN,
  ME,
  mailboxOf,
  NOW,
  OLD_BASE_VAULT,
  OTHER,
  OTHER_TOKEN,
  otherSmartWallet,
  outside,
  person,
  sharedOf,
  smartWallet,
  STOCK,
  stranger,
  TOKEN,
  TX_HASH,
  UNKNOWN_TOKEN,
  world,
  wrongKey,
  type World,
} from './fakeAdapter.ts'

const gates = new WeakMap<World, { deps: GateDeps; logs: GateLogLine[] }>()
function gateOf(w: World) {
  let gate = gates.get(w)
  if (gate === undefined) {
    const logs: GateLogLine[] = []
    gate = { deps: { ...sharedOf(w), adapters: [adapterOf(w)], log: (line) => logs.push(line) }, logs }
    gates.set(w, gate)
  }
  return gate
}
const logsOf = (w: World) => gateOf(w).logs

const domainOf = (w: World) => moiDomain(w.chainId, w.vault)
const signClaim = (w: World, recipient: Address, key = claimKey, giftId = GIFT_ID, on: MoiDomain = domainOf(w)) =>
  key.signTypedData(claimTypedData(on, giftId, recipient))

async function claimRequest(w: World, overrides: Record<string, unknown> = {}, recipient: Address = smartWallet) {
  return {
    chainId: w.chainId,
    vault: w.vault,
    giftId: String(GIFT_ID),
    recipient,
    keySignature: await signClaim(w, recipient),
    identityToken: TOKEN,
    declarationHash: w.chainId === BNB ? BNB_DECLARATION : BASE_DECLARATION,
    path: 'relayer',
    ...overrides,
  }
}

const run = (w: World, input: unknown, headers: Headers = IN, clientIp = CLIENT_IP) =>
  handleClaimRequest(gateOf(w).deps, input, { headers, clientIp })

const refusedWith = (code: string): GateResult => ({ kind: 'refused', code }) as GateResult

const touched = (w: World) => ({
  limits: w.limits.length,
  signIn: w.signInCalls,
  chain: w.chainCalls.length,
  store: w.store.calls.length,
  signed: w.signed,
  relay: w.relayCalls.length,
})
const UNTOUCHED = { limits: 0, signIn: 0, chain: 0, store: 0, signed: 0, relay: 0 }

const slotKey = (w: World, identity: string) => `${w.chainId}:${w.vault.toLowerCase()}:${GIFT_ID}:${identity.toLowerCase()}`
const recordOf = (w: World, identity: string = ME) => w.store.records.get(slotKey(w, identity))
const lapseCount = (w: World, identity: string = ME) => w.store.lapses.get(slotKey(w, identity))?.size ?? 0
const liveCount = (w: World) => w.store.live.get(`${w.chainId}:${w.vault.toLowerCase()}:${GIFT_ID}`)?.size ?? 0

// Chain time and the server's clock move together, as they do on a live server.
function at(w: World, time: bigint) {
  w.chainNow = time
  vi.setSystemTime(Number(time) * 1_000)
}

async function outsideProof(w: World, identity: Hex) {
  const typed = await adapterOf(w).walletProof.issueWalletChallenge(
    { chainId: w.chainId, vault: w.vault, giftId: GIFT_ID, wallet: outside.address, identityHash: identity },
    w.chainNow,
  )
  if (typed === 'store_unavailable') throw new Error('challenge not stored')
  return { nonce: typed.message.nonce, expiresAt: String(typed.message.expiresAt), signature: await outside.signTypedData(typed) }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Number(NOW) * 1_000)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('handleClaimRequest: claims that pass', () => {
  it('relayed: the approval, with its epoch and the chain declaration, is recorded before the relayer sends it', async () => {
    const w = world()
    expect(await run(w, await claimRequest(w))).toEqual({ kind: 'relayed', hash: TX_HASH, blockNumber: LATEST, amount: 1_000_000n })
    expect(w.approvalsSeenAtSend).toEqual([1])
    expect(w.store.approvalList(ME)).toMatchObject([
      { path: 'relayer', country: 'IN', declarationHash: BASE_DECLARATION, at: NOW, deadline: NOW + 300n, epoch: EPOCH },
    ])
    expect(recordOf(w)?.nonce).toBe(
      reservationNonce(hashKey, { identityHash: ME, chainId: BASE, vault: BASE_VAULT, giftId: GIFT_ID, recipient: smartWallet }),
    )
    expect(logsOf(w)).toEqual([
      { event: 'claim_relayed', slot: 'claimed', identityHash: ME, chainId: BASE, vault: BASE_VAULT, giftId: '12', txHash: TX_HASH },
    ])
  })

  it('a relayed claim marks the slot claimed at once, from the chain, after the relayer gave its lock up', async () => {
    const w = world()
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
    expect(recordOf(w)?.status).toBe('claimed')
    expect(w.relayerLockAtMark).toEqual([false])
  })

  it('claim_not_marked: the node never reaches the claim block, so the slot stays pending for a later release', async () => {
    const w = world({}, { nodeBehindClaim: true })
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
    expect(recordOf(w)?.status).toBe('pending')
    expect(logsOf(w)[0]).toMatchObject({ event: 'claim_relayed', slot: 'claim_not_marked' })
    expect(w.chainCalls.filter((c) => c === 'blockNumber').length).toBe(5)
  })

  it('approved: the wallet path hands back an approval signed for the epoch, recorded first, relaying nothing', async () => {
    const w = world({}, { epoch: 9n })
    const result = await run(w, await claimRequest(w, { path: 'wallet' }))
    if (result.kind !== 'approved') throw new Error(`not approved: ${JSON.stringify(result)}`)
    expect([result.deadline, result.epoch]).toEqual([NOW + 300n, 9n])
    expect(await recoverStrict(approvalDigest(domainOf(w), GIFT_ID, smartWallet, NOW + 300n, 9n), result.approval)).toBe(approver.address)
    expect(w.store.approvalList(ME)).toEqual([
      { deadline: NOW + 300n, path: 'wallet', approvalHash: keccak256(result.approval), declarationHash: BASE_DECLARATION, country: 'IN', at: NOW, epoch: 9n },
    ])
    expect(w.relayCalls).toEqual([])
    expect(logsOf(w)[0]).toMatchObject({ event: 'claim_approved', deadline: String(NOW + 300n), epoch: '9' })
  })

  it('an outside wallet proven with a wallet proof for this gift and vault is the person own', async () => {
    const w = world()
    const walletProof = await outsideProof(w, ME)
    expect(await run(w, await claimRequest(w, { walletProof }, outside.address))).toMatchObject({ kind: 'relayed' })
    expect(recordOf(w)?.recipient).toBe(outside.address)
  })

  it("BNB Chain's vault runs the same gate: its declaration, its keys, and no country stamp", async () => {
    const w = bnbWorld()
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
    expect(w.store.approvalList(ME)).toMatchObject([{ declarationHash: BNB_DECLARATION, epoch: EPOCH }])
    expect(recordOf(w)?.status).toBe('claimed')
    expect(w.chainCalls).not.toContain('countryStamp')
    expect(logsOf(w)[0]).toMatchObject({ chainId: BNB, vault: BNB_VAULT })
  })
})

describe('handleClaimRequest: the vault the request names', () => {
  const flipCase = (address: string) => address.replace(/[a-f]/, (c) => c.toUpperCase())

  it.each([
    ['null', null],
    ['an array', []],
    ['an extra field', { extra: 1 }],
    ['no vault', { vault: undefined }],
    ['a vault that is not an address', { vault: '0x1234' }],
    ['a vault with a bad checksum', { vault: flipCase(BASE_VAULT) }],
    ['the chain id as text', { chainId: '8453' }],
    ['chain id 0', { chainId: 0 }],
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
  ])('bad_request: %s, before anything else is touched', async (_, change) => {
    const w = world()
    const input = change === null || Array.isArray(change) ? change : await claimRequest(w, change)
    expect(await run(w, input)).toEqual(refusedWith('bad_request'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it.each([
    ["Base's old vault, which gets no v3 approval", BASE, OLD_BASE_VAULT, 'old_vault'],
    ['an address that is no Moi vault', BASE, getAddress('0x00000000000000000000000000000000000c0ffe'), 'unknown_vault'],
    ["the Base vault's address named on BNB Chain", BNB, BASE_VAULT, 'unknown_vault'],
    ["BNB Chain's v3 vault, which no adapter on this server serves", BNB, BNB_VAULT, 'network_not_served'],
  ])('bad_request: %s, with nothing touched', async (_, chainId, vault, detail) => {
    const w = world()
    expect(await run(w, await claimRequest(w, { chainId, vault }))).toEqual(refusedWith('bad_request'))
    expect(logsOf(w)[0]).toMatchObject({ code: 'bad_request', detail })
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('a vault named in lowercase is the same vault, through the one address parser', async () => {
    const w = world()
    expect((await run(w, await claimRequest(w, { vault: BASE_VAULT.toLowerCase(), path: 'wallet' }))).kind).toBe('approved')
    expect(logsOf(w)[0]).toMatchObject({ vault: BASE_VAULT })
  })
})

describe('handleClaimRequest: place and declaration', () => {
  it.each([
    ['the United States', { 'x-vercel-ip-country': 'US' }],
    ['Puerto Rico', { 'x-vercel-ip-country': 'PR' }],
    ['no platform country, only a client-set header', { 'cf-ipcountry': 'IN' }],
    ['Crimea', { 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' }],
    ['Ukraine with no region', { 'x-vercel-ip-country': 'UA' }],
  ])('blocked_place: %s, with no limit, sign-in, chain or store call', async (_, headers) => {
    const w = world()
    expect(await run(w, await claimRequest(w), new Headers(headers))).toEqual(refusedWith('blocked_place'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it.each([
    ['NL', true, false],
    ['JP', true, false],
    ['AU', false, false],
    ['SG', false, false],
    ['SY', false, false],
    ['GB', false, false],
    ['IN', true, true],
  ])('both region lists: %s is open on Base %s and on BNB Chain %s', async (country, onBase, onBnb) => {
    for (const [w, open] of [
      [world(), onBase],
      [bnbWorld(), onBnb],
    ] as const) {
      const result = await run(w, await claimRequest(w, { path: 'wallet' }), new Headers({ 'x-vercel-ip-country': country }))
      expect(result.kind).toBe(open ? 'approved' : 'refused')
      if (!open) expect(touched(w)).toEqual(UNTOUCHED)
    }
  })

  it('both region lists refuse Crimea and let Kyiv through', async () => {
    for (const w of [world(), bnbWorld()]) {
      const crimea = new Headers({ 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' })
      expect(await run(w, await claimRequest(w, { path: 'wallet' }), crimea)).toEqual(refusedWith('blocked_place'))
      const kyiv = new Headers({ 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '30' })
      expect((await run(w, await claimRequest(w, { path: 'wallet' }), kyiv)).kind).toBe('approved')
    }
  })

  it("declaration_required: any other wording, and each chain's declaration on the other chain, before the rate limit", async () => {
    const base = world()
    for (const declarationHash of [keccak256('0x01'), BNB_DECLARATION]) {
      expect(await run(base, await claimRequest(base, { declarationHash }))).toEqual(refusedWith('declaration_required'))
    }
    const bnb = bnbWorld()
    expect(await run(bnb, await claimRequest(bnb, { declarationHash: BASE_DECLARATION }))).toEqual(refusedWith('declaration_required'))
    expect([touched(base), touched(bnb)]).toEqual([UNTOUCHED, UNTOUCHED])
  })
})

describe('handleClaimRequest: limits, sign-in and the recipient', () => {
  it('rate_limited: the client address is over its limit, and the sign-in is never asked', async () => {
    const w = world({}, { blockedLimit: 'client' })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('rate_limited'))
    expect(w.limits).toEqual([`client ip:${CLIENT_IP}`])
    expect(touched(w)).toEqual({ ...UNTOUCHED, limits: 1 })
  })

  it('rate_limited: a client address the platform did not give as one IP cannot be counted', async () => {
    const w = world()
    expect(await run(w, await claimRequest(w), IN, '203.0.113.7, 10.0.0.1')).toEqual(refusedWith('rate_limited'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('store_unavailable: the client limit cannot be read', async () => {
    const w = world({}, { failingLimit: 'client' })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('store_unavailable'))
    expect(touched(w)).toEqual({ ...UNTOUCHED, limits: 1 })
  })

  it('an IPv4 caller is counted on its address and on its /24, and a /24 over its ceiling is refused before the sign-in', async () => {
    const w = world({}, { ceilings: { clientIpv4Aggregate: 1 } })
    expect(await run(w, await claimRequest(w, { identityToken: UNKNOWN_TOKEN }))).toEqual(refusedWith('sign_in_required'))
    expect(w.limits).toEqual([`client ip:${CLIENT_IP}`, `clientIpv4Aggregate net:${CLIENT_NET}`])
    expect(await run(w, await claimRequest(w), IN, '203.0.113.200')).toEqual(refusedWith('rate_limited'))
    expect(w.signInCalls).toBe(1)
  })

  it('sign_in_required: the sign-in refuses the token, and nothing after it is read', async () => {
    const w = world()
    expect(await run(w, await claimRequest(w, { identityToken: UNKNOWN_TOKEN }))).toEqual(refusedWith('sign_in_required'))
    expect(touched(w)).toEqual({ ...UNTOUCHED, limits: 2, signIn: 1 })
  })

  it.each([
    ['no token', ''],
    ['a space', `${TOKEN} `],
    ['a character outside the JWT alphabet', `${'a'.repeat(40)}.töken.${'b'.repeat(40)}`],
    ['a string with no dots', 'a'.repeat(80)],
  ])('sign_in_required: %s, before any rate limit, store command or signature check', async (_, identityToken) => {
    const w = world()
    expect(await run(w, await claimRequest(w, { identityToken }))).toEqual(refusedWith('sign_in_required'))
    expect(touched(w)).toEqual(UNTOUCHED)
  })

  it('linked_account_unsupported: an account with two sign-in methods', async () => {
    const w = world()
    expect(await run(w, await claimRequest(w, { identityToken: LINKED_TOKEN }))).toEqual(refusedWith('linked_account_unsupported'))
    expect(touched(w)).toEqual({ ...UNTOUCHED, limits: 2, signIn: 1 })
  })

  it('rate_limited: the identity limit, with the client address counted only once, before any chain or store read', async () => {
    const w = world({}, { blockedLimit: 'identity' })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('rate_limited'))
    expect(w.limits).toEqual([`client ip:${CLIENT_IP}`, `clientIpv4Aggregate net:${CLIENT_NET}`, `identity id:${ME}`])
    expect(touched(w)).toMatchObject({ chain: 0, store: 0, signed: 0 })
  })

  it('recipient_not_own: neither a sign-in wallet nor proven, before any chain read', async () => {
    const w = world()
    expect(await run(w, await claimRequest(w, {}, stranger))).toEqual(refusedWith('recipient_not_own'))
    expect(touched(w)).toMatchObject({ chain: 0, store: 0, signed: 0 })
  })

  it('recipient_not_own: a wallet proof answered for another person, or used twice', async () => {
    const w = world()
    const theirs = await outsideProof(w, OTHER)
    expect(await run(w, await claimRequest(w, { walletProof: theirs }, outside.address))).toEqual(refusedWith('recipient_not_own'))
    expect(logsOf(w).at(-1)).toMatchObject({ detail: 'wrong_identity' })
    const mine = await outsideProof(w, ME)
    expect((await run(w, await claimRequest(w, { walletProof: mine, path: 'wallet' }, outside.address))).kind).toBe('approved')
    expect(await run(w, await claimRequest(w, { walletProof: mine, path: 'wallet' }, outside.address))).toEqual(refusedWith('recipient_not_own'))
    expect(w.signed).toBe(1)
  })

  it('blocked_place: a country stamp that denies, or answers anything but yes, before the gift is read', async () => {
    for (const stamp of [{ allowed: false, reason: 'blocked_country' } as const, {} as never]) {
      const w = world({}, { stamp })
      expect(await run(w, await claimRequest(w))).toEqual(refusedWith('blocked_place'))
      expect(w.chainCalls).toEqual(['countryStamp'])
      expect(touched(w)).toMatchObject({ store: 0, signed: 0 })
    }
  })
})

describe('handleClaimRequest: the gift, its value and the key', () => {
  it('price_unavailable: a gift with no value (a BNB createGift gift, Q5) or no gift at all, with no slot reserved', async () => {
    const unpriced = bnbWorld({}, { value: { kind: 'refuse', detail: 'no_price_source', permanent: true } })
    expect(await run(unpriced, await claimRequest(unpriced))).toEqual(refusedWith('price_unavailable'))
    expect(logsOf(unpriced)[0]).toMatchObject({ detail: 'no_price_source' })
    expect([unpriced.store.calls.length, unpriced.signed]).toEqual([0, 0])
    const missing = world()
    const input = await claimRequest(missing, { giftId: '99', keySignature: await signClaim(missing, smartWallet, claimKey, 99n) })
    expect(await run(missing, input)).toEqual(refusedWith('price_unavailable'))
    expect(missing.signed).toBe(0)
  })

  it('store_unavailable: the value cache cannot answer', async () => {
    const w = world({}, { value: { kind: 'store_unavailable', detail: 'verdict_read' } })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('store_unavailable'))
    expect(w.signed).toBe(0)
  })

  it('over_cap: a personal gift over $105 or a drop over $1,050, each cap itself allowed', async () => {
    const over = world({}, { usd8PerSlot: 10_500_000_001n })
    expect(await run(over, await claimRequest(over, { path: 'wallet' }))).toEqual(refusedWith('over_cap'))
    expect(logsOf(over)[0]).toMatchObject({ detail: 'over_personal_cap' })
    expect(over.store.calls).toEqual([])
    const atCap = world({}, { usd8PerSlot: 10_500_000_000n })
    expect((await run(atCap, await claimRequest(atCap, { path: 'wallet' }))).kind).toBe('approved')
    const drop = world({ slots: 10 }, { usd8PerSlot: 10_500_000_001n })
    expect(await run(drop, await claimRequest(drop, { path: 'wallet' }))).toEqual(refusedWith('over_cap'))
    expect(logsOf(drop)[0]).toMatchObject({ detail: 'over_drop_cap' })
  })

  it('price_unavailable: a value reading that is not whole non-negative dollars never passes the caps', async () => {
    const w = world({}, { value: { kind: 'priced', perSlotUsd8: -1n, totalUsd8: -1n } })
    expect(await run(w, await claimRequest(w, { path: 'wallet' }))).toEqual(refusedWith('price_unavailable'))
    expect(logsOf(w)[0]).toMatchObject({ detail: 'malformed_value' })
  })

  it('gas_not_sponsored: a slot below $0.50 on the relayer path; the same drop on the wallet path is approved', async () => {
    const w = world({ slots: 2 }, { usd8PerSlot: 49_999_999n })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('gas_not_sponsored'))
    expect(w.store.calls).toEqual([])
    expect((await run(w, await claimRequest(w, { path: 'wallet' }))).kind).toBe('approved')
  })

  it('bad_key_signature: a wrong key, another recipient, or a claim signed for the old vault, before any value or slot', async () => {
    const w = world()
    const oldDomain = { ...domainOf(w), version: '2', verifyingContract: OLD_BASE_VAULT } as unknown as MoiDomain
    for (const keySignature of [
      await signClaim(w, smartWallet, wrongKey),
      await signClaim(w, otherSmartWallet),
      await signClaim(w, smartWallet, claimKey, GIFT_ID, oldDomain),
    ]) {
      expect(await run(w, await claimRequest(w, { keySignature }))).toEqual(refusedWith('bad_key_signature'))
    }
    expect(w.chainCalls).toEqual(['countryStamp', 'readGift', 'countryStamp', 'readGift', 'countryStamp', 'readGift'])
    expect(w.limits.filter((l) => l.startsWith('gift'))).toEqual([])
    expect(touched(w)).toMatchObject({ store: 0, signed: 0, relay: 0 })
  })

  it('a holders-only drop: requests from non-holders spend none of its ceiling, then a holder is approved', async () => {
    const w = world({ slots: 10, gateToken: STOCK, gateMin: 1n }, { ceilings: { gift: 60 } })
    const people = Array.from({ length: 4 }, (_, n) => person(w, n))
    const holder = people[3] as (typeof people)[number]
    w.holders = new Set([holder.wallet.toLowerCase()])
    for (const p of people.slice(0, 3)) {
      for (let i = 0; i < 2; i += 1) {
        const ask = await claimRequest(w, { identityToken: p.token, path: 'wallet', keySignature: await signClaim(w, p.wallet) }, p.wallet)
        expect(await run(w, ask, IN, p.ip)).toEqual(refusedWith('chain_refused:not_a_holder'))
      }
    }
    expect(w.limits.filter((l) => l.startsWith('gift'))).toEqual([])
    expect(liveCount(w)).toBe(0)
    const ask = await claimRequest(w, { identityToken: holder.token, path: 'wallet', keySignature: await signClaim(w, holder.wallet) }, holder.wallet)
    expect((await run(w, ask, IN, holder.ip)).kind).toBe('approved')
    expect(w.limits.filter((l) => l.startsWith('gift'))).toEqual([`gift gift:${BASE}:${GIFT_ID}`])
  })

  it('rate_limited: the gift ceiling is counted only once the approver said yes, and that approval is never recorded', async () => {
    const w = world({}, { blockedLimit: 'gift' })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('rate_limited'))
    expect(w.limits.at(-1)).toBe(`gift gift:${BASE}:${GIFT_ID}`)
    expect(w.signed).toBe(1)
    expect([liveCount(w), recordOf(w), w.relayCalls]).toEqual([0, undefined, []])
    expect(logsOf(w)[0]).toMatchObject({ code: 'rate_limited', detail: 'gift', slot: 'dropped' })
  })
})

describe('handleClaimRequest: the v3 rules', () => {
  it('chain_refused:approver_stopped: a stopped approver gets nothing signed, and the reservation goes back at once', async () => {
    const w = world({}, { stopped: true })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('chain_refused:approver_stopped'))
    expect([w.signed, recordOf(w), w.relayCalls]).toEqual([0, undefined, []])
    expect(logsOf(w)[0]).toMatchObject({ slot: 'dropped' })
    w.stopped = false
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
  })

  it('a paused vault still pays claims: the claim is approved and relayed, and no check reads the pause', async () => {
    const w = world({}, { paused: true })
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
    expect(w.chainCalls).not.toContain('paused')
  })

  it('store_unavailable: a store that has lost its history, or cannot say, reserves nothing and signs nothing', async () => {
    const lost = world()
    lost.store.history = 'lost'
    expect(await run(lost, await claimRequest(lost))).toEqual(refusedWith('store_unavailable'))
    expect(logsOf(lost)[0]).toMatchObject({ detail: 'history_lost' })
    expect([lost.store.calls, lost.signed, lost.store.records.size]).toEqual([['history'], 0, 0])
    const unsure = world()
    unsure.store.failing.add('history')
    expect(await run(unsure, await claimRequest(unsure))).toEqual(refusedWith('store_unavailable'))
    expect(logsOf(unsure)[0]).toMatchObject({ detail: 'history_unavailable' })
    expect(unsure.signed).toBe(0)
  })

  it('a wallet approval killed by a rotation is no lapse: the next request is approved at once for the new epoch', async () => {
    const w = world()
    const input = await claimRequest(w, { path: 'wallet' })
    expect(await run(w, input)).toMatchObject({ kind: 'approved', epoch: EPOCH })
    w.epoch = EPOCH + 1n
    at(w, NOW + 301n)
    expect(await run(w, input)).toMatchObject({ kind: 'approved', epoch: EPOCH + 1n })
    expect(lapseCount(w)).toBe(0)
    expect(w.store.approvalList(ME).map((e) => e.epoch)).toEqual([EPOCH, EPOCH + 1n])
  })

  it('without a rotation the same lapse is charged: cooling_down', async () => {
    const w = world()
    const input = await claimRequest(w, { path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    at(w, NOW + 301n)
    expect(await run(w, input)).toEqual(refusedWith('cooling_down'))
    expect(lapseCount(w)).toBe(1)
  })

  it('chain_refused:deadline_too_far: a node whose latest block runs more than 300 s ahead of the server clock', async () => {
    const w = world()
    vi.setSystemTime(Number(NOW - 301n) * 1_000)
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('chain_refused:deadline_too_far'))
    expect([w.signed, recordOf(w)]).toEqual([0, undefined])
  })
})

describe('handleClaimRequest: one mailbox, one slot', () => {
  it('slot_taken: a second sign-in on the same mailbox, on the same drop', async () => {
    const w = world({ slots: 5 })
    expect((await run(w, await claimRequest(w, { path: 'wallet' }))).kind).toBe('approved')
    const twin = person(w, 1, 'ana.lopez@example.com')
    expect(await run(w, await claimRequest(w, { identityToken: twin.token, path: 'wallet' }, twin.wallet))).toEqual(refusedWith('slot_taken'))
    expect(logsOf(w)[1]).toMatchObject({ detail: 'taken_by_identity' })
    expect(w.signed).toBe(1)
  })

  it('a sign-in that proves no mailbox takes none, so it never blocks that mailbox', async () => {
    const w = world({ slots: 5 })
    const squatter = person(w, 1)
    w.users[squatter.token] = { identityHash: squatter.identity, wallets: [squatter.wallet] }
    expect((await run(w, await claimRequest(w, { identityToken: squatter.token, path: 'wallet' }, squatter.wallet))).kind).toBe('approved')
    expect(recordOf(w, squatter.identity)?.email).toBeUndefined()
    expect((await run(w, await claimRequest(w, { path: 'wallet' }))).kind).toBe('approved')
  })

  it('a refused reservation frees its mailbox at once, and a different mailbox is another person', async () => {
    const w = world({ slots: 5, opensAt: NOW + 60n })
    expect(await run(w, await claimRequest(w, { path: 'wallet' }))).toEqual(refusedWith('chain_refused:not_open_yet'))
    w.gift = { ...w.gift, opensAt: NOW - 10n }
    const twin = person(w, 1, 'ana.lopez@example.com')
    expect((await run(w, await claimRequest(w, { identityToken: twin.token, path: 'wallet' }, twin.wallet))).kind).toBe('approved')
    const other = person(w, 2, 'ana.lopez2@example.com')
    expect((await run(w, await claimRequest(w, { identityToken: other.token, path: 'wallet' }, other.wallet))).kind).toBe('approved')
    expect(mailboxOf('ana.lopez@example.com')).not.toBe(mailboxOf('ana.lopez2@example.com'))
  })
})

describe('handleClaimRequest: one slot, one live approval', () => {
  it('slot_taken: a second person proving the same outside wallet on the same gift', async () => {
    const w = world({ slots: 2 })
    expect((await run(w, await claimRequest(w, { walletProof: await outsideProof(w, ME), path: 'wallet' }, outside.address))).kind).toBe('approved')
    const theirs = await claimRequest(w, { walletProof: await outsideProof(w, OTHER), path: 'wallet', identityToken: OTHER_TOKEN }, outside.address)
    expect(await run(w, theirs)).toEqual(refusedWith('slot_taken'))
    expect(w.signed).toBe(1)
  })

  it("approval_pending while the first approval can land; once it lapsed, cooling_down for 900 s, then 'held' under the same nonce", async () => {
    const w = world()
    const input = await claimRequest(w, { path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    expect(await run(w, input)).toEqual(refusedWith('approval_pending'))
    const nonce = recordOf(w)?.nonce
    at(w, NOW + 301n)
    expect(await run(w, input)).toEqual(refusedWith('cooling_down'))
    expect(logsOf(w).at(-1)).toMatchObject({ code: 'cooling_down', slot: 'kept' })
    at(w, NOW + 300n + 900n)
    expect(await run(w, input)).toEqual(refusedWith('cooling_down'))
    at(w, NOW + 300n + 901n)
    expect(await run(w, input)).toMatchObject({ kind: 'approved', deadline: NOW + 1_201n + 300n })
    expect(recordOf(w)?.nonce).toBe(nonce)
    expect(w.signed).toBe(2)
  })

  it('lapsed_too_often: a person whose approvals lapsed twice on a gift gets no more on it, even long after', async () => {
    const w = world()
    const input = await claimRequest(w, { path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    at(w, NOW + 1_201n)
    expect((await run(w, input)).kind).toBe('approved')
    at(w, NOW + 5_000n)
    expect(await run(w, input)).toEqual(refusedWith('lapsed_too_often'))
    expect([lapseCount(w), w.signed]).toEqual([2, 2])
  })

  it('a 3-slot drop: three people re-asking after each deadline without claiming cool down, and a fourth is approved', async () => {
    const w = world({ slots: 3 })
    const [one, two, three, fourth] = [1, 2, 3, 4].map((n) => person(w, n)) as Array<ReturnType<typeof person>>
    const ask = async (p: ReturnType<typeof person>) => run(w, await claimRequest(w, { identityToken: p.token, path: 'wallet' }, p.wallet), IN, p.ip)
    for (const p of [one, two, three]) expect((await ask(p as ReturnType<typeof person>)).kind).toBe('approved')
    expect(await ask(fourth as ReturnType<typeof person>)).toEqual(refusedWith('gift_full'))
    at(w, NOW + 301n)
    for (const p of [one, two, three]) expect(await ask(p as ReturnType<typeof person>)).toEqual(refusedWith('cooling_down'))
    at(w, NOW + 302n)
    expect((await ask(fourth as ReturnType<typeof person>)).kind).toBe('approved')
    expect(w.signed).toBe(5)
  })

  it('a lapse is not recorded while the chain shows the claim: the slot is marked claimed instead', async () => {
    const w = world({ slots: 2 })
    const input = await claimRequest(w, { path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    w.claimedBy.add(smartWallet.toLowerCase())
    at(w, NOW + 301n)
    expect(await run(w, input)).toEqual(refusedWith('slot_taken'))
    expect([recordOf(w)?.status, lapseCount(w)]).toEqual(['claimed', 0])
  })

  it('approval_pending reads the record and changes nothing: no chain claim read', async () => {
    const w = world()
    const input = await claimRequest(w, { path: 'wallet' })
    await run(w, input)
    const before = JSON.stringify(w.store.approvalList(ME), (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))
    const calls = w.chainCalls.length
    expect(await run(w, input)).toEqual(refusedWith('approval_pending'))
    expect(w.chainCalls.slice(calls)).not.toContain('hasClaimed')
    expect(JSON.stringify(w.store.approvalList(ME), (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))).toBe(before)
  })

  it('a refused request gives its reservation back at once, so the person can name another wallet', async () => {
    const w = world({ opensAt: NOW + 60n })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('chain_refused:not_open_yet'))
    expect(logsOf(w)[0]).toMatchObject({ slot: 'dropped' })
    w.gift = { ...w.gift, opensAt: NOW - 10n }
    const walletProof = await outsideProof(w, ME)
    expect((await run(w, await claimRequest(w, { walletProof, path: 'wallet' }, outside.address))).kind).toBe('approved')
    expect(recordOf(w)?.recipient).toBe(outside.address)
  })

  it('another wallet: refused while the first approval can land; once it lapsed the slot is released, the lapse kept, and the new wallet cools down', async () => {
    const w = world()
    const second = getAddress('0x000000000000000000000000000000000000d0d1')
    w.users[TOKEN] = { identityHash: ME, emailHash: mailboxOf('ana.lopez@example.com'), wallets: [smartWallet, second] }
    expect((await run(w, await claimRequest(w, { path: 'wallet' }))).kind).toBe('approved')
    const moveTo = async () => run(w, await claimRequest(w, { path: 'wallet' }, second))
    expect(await moveTo()).toEqual(refusedWith('slot_taken'))
    expect(logsOf(w)[1]).toMatchObject({ detail: 'release_pending' })
    at(w, NOW + 301n)
    expect(await moveTo()).toEqual(refusedWith('cooling_down'))
    expect(logsOf(w)[2]).toMatchObject({ slot: 'dropped' })
    expect([recordOf(w), lapseCount(w)]).toEqual([undefined, 1])
    expect(w.chainCalls).toContain('hasClaimed')
    at(w, NOW + 1_201n)
    expect((await moveTo()).kind).toBe('approved')
    expect(recordOf(w)?.recipient).toBe(second)
  })

  it('another wallet after a claim landed: never released, slot_taken', async () => {
    const w = world({ slots: 2 })
    const second = getAddress('0x000000000000000000000000000000000000d0d1')
    w.users[TOKEN] = { identityHash: ME, emailHash: mailboxOf('ana.lopez@example.com'), wallets: [smartWallet, second] }
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
    at(w, NOW + 301n)
    expect(await run(w, await claimRequest(w, { path: 'wallet' }, second))).toEqual(refusedWith('slot_taken'))
    expect([recordOf(w)?.status, w.signed]).toEqual(['claimed', 1])
  })

  it('a reservation that holds an approval is never given back, even when the next request is refused', async () => {
    const w = world()
    const input = await claimRequest(w, { path: 'wallet' })
    expect((await run(w, input)).kind).toBe('approved')
    at(w, NOW + 7_150n)
    expect(await run(w, input)).toEqual(refusedWith('chain_refused:too_close_to_expiry'))
    expect(logsOf(w)[1]).toMatchObject({ slot: 'kept' })
    expect([w.store.approvalList(ME).length, recordOf(w)?.status]).toEqual([1, 'pending'])
  })

  it('approval_pending: two requests from one person at once, and only one is signed', async () => {
    const w = world()
    const input = await claimRequest(w, { path: 'wallet' })
    const results = await Promise.all([run(w, input), run(w, input)])
    expect(results.map((r) => r.kind).sort()).toEqual(['approved', 'refused'])
    expect(results.find((r) => r.kind === 'refused')).toEqual(refusedWith('approval_pending'))
    expect(w.signed).toBe(1)
  })

  it('gift_full: a 2-slot drop with three people, the third refused while two approvals are live, then approved once they lapse', async () => {
    const w = world({ slots: 2 })
    const third = person(w, 3)
    expect((await run(w, await claimRequest(w, { path: 'wallet' }))).kind).toBe('approved')
    expect((await run(w, await claimRequest(w, { path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))).kind).toBe('approved')
    const ask = async () => run(w, await claimRequest(w, { path: 'wallet', identityToken: third.token }, third.wallet))
    expect(await ask()).toEqual(refusedWith('gift_full'))
    expect(logsOf(w)[2]).toMatchObject({ code: 'gift_full', slot: 'dropped' })
    expect(recordOf(w, third.identity)).toBeUndefined()
    at(w, NOW + 301n)
    expect((await ask()).kind).toBe('approved')
  })

  it('a relayed claim the store marked no longer counts: on a 2-slot drop one more approval fits, and the next is gift_full', async () => {
    const w = world({ slots: 2 })
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
    expect((await run(w, await claimRequest(w, { path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))).kind).toBe('approved')
    const third = person(w, 3)
    expect(await run(w, await claimRequest(w, { path: 'wallet', identityToken: third.token }, third.wallet))).toEqual(refusedWith('gift_full'))
  })

  it('slot_taken: the same request again once the claim landed', async () => {
    const w = world()
    const input = await claimRequest(w)
    expect((await run(w, input)).kind).toBe('relayed')
    expect(await run(w, input)).toEqual(refusedWith('slot_taken'))
    expect(logsOf(w)[1]).toMatchObject({ detail: 'claimed' })
    expect(w.relayCalls.filter((c) => c === 'send')).toHaveLength(1)
  })
})

describe('handleClaimRequest: the store and the relayer', () => {
  it('store_unavailable: the record fails, so the signed approval is dropped and never returned or sent', async () => {
    const w = world()
    w.store.failing.add('record')
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('store_unavailable'))
    expect([w.signed, w.relayCalls, recordOf(w)]).toEqual([1, [], undefined])
    expect(logsOf(w)[0]).toMatchObject({ detail: 'record_store_unavailable', slot: 'dropped' })
    w.store.failing.clear()
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
  })

  it('store_unavailable: the reservation or the person lock fails, and nothing is signed', async () => {
    for (const op of ['reserve', 'lock']) {
      const w = world()
      w.store.failing.add(op)
      expect(await run(w, await claimRequest(w))).toEqual(refusedWith('store_unavailable'))
      expect(w.signed).toBe(0)
    }
  })

  it('relayer_busy after 10 s of waiting: the unsent approval leaves no live entry, record or reservation', async () => {
    const w = world()
    const input = await claimRequest(w)
    w.relayerLock = 'another-holder'
    vi.useFakeTimers()
    vi.setSystemTime(Number(NOW) * 1_000)
    const pending = run(w, input)
    await vi.advanceTimersByTimeAsync(9_900)
    expect(logsOf(w)).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(await pending).toEqual(refusedWith('relayer_busy'))
    expect([w.signed, w.relayCalls, liveCount(w), recordOf(w)]).toEqual([1, [], 0, undefined])
    expect(logsOf(w)[0]).toMatchObject({ code: 'relayer_busy', slot: 'dropped' })
    expect((await run(w, await claimRequest(w, { path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))).kind).toBe('approved')
  })

  it('a busy relayer lock that frees up inside the wait is taken, and the claim is relayed', async () => {
    const w = world()
    const input = await claimRequest(w)
    w.relayerLock = 'another-holder'
    vi.useFakeTimers()
    vi.setSystemTime(Number(NOW) * 1_000)
    const pending = run(w, input)
    setTimeout(() => {
      w.relayerLock = undefined
    }, 1_000)
    await vi.advanceTimersByTimeAsync(1_500)
    expect((await pending).kind).toBe('relayed')
  })

  it('relay_failed: the relayer simulation reverts, nothing is sent, and the approval holds no slot', async () => {
    const w = world({}, { simulateFails: true })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('relay_failed:simulation_failed'))
    expect([w.relayCalls, liveCount(w)]).toEqual([['simulate'], 0])
    expect(logsOf(w)[0]).toMatchObject({ slot: 'dropped' })
    w.simulateFails = false
    expect((await run(w, await claimRequest(w))).kind).toBe('relayed')
  })

  it('relay_failed:daily_cap: nothing is sent and the approval holds no slot', async () => {
    const w = world({}, { dailyCapReached: true })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('relay_failed:daily_cap'))
    expect([w.sent, recordOf(w)]).toEqual([[], undefined])
  })

  it('relay_failed:timeout after the send keeps the live entry and the record, since the claim may still land', async () => {
    const w = world({}, { receiptFails: true })
    expect(await run(w, await claimRequest(w))).toEqual(refusedWith('relay_failed:timeout'))
    expect(w.relayCalls).toContain('send')
    expect(liveCount(w)).toBe(1)
    expect(w.store.approvalList(ME)).toMatchObject([{ path: 'relayer' }])
    expect(logsOf(w)[0]).not.toHaveProperty('slot')
  })

  it('our relayer timing out twice costs the person nothing: no lapse, no cooldown, and a third request is approved', async () => {
    const w = world({}, { receiptFails: true })
    const input = await claimRequest(w)
    expect(await run(w, input)).toEqual(refusedWith('relay_failed:timeout'))
    at(w, NOW + 301n)
    expect(await run(w, input)).toEqual(refusedWith('relay_failed:timeout'))
    at(w, NOW + 602n)
    expect((await run(w, await claimRequest(w, { path: 'wallet' }))).kind).toBe('approved')
    expect(lapseCount(w)).toBe(0)
    expect(w.store.approvalList(ME).map((e) => e.path)).toEqual(['relayer', 'relayer', 'wallet'])
  })

  it('an unexpected failure refuses with the code of the step it happened in', async () => {
    const w = world()
    const result = await handleClaimRequest(gateOf(w).deps, await claimRequest(w), { headers: {} as Headers, clientIp: CLIENT_IP })
    expect(result).toEqual(refusedWith('blocked_place'))
    expect(logsOf(w)).toEqual([
      { event: 'claim_refused', code: 'blocked_place', detail: 'unexpected_failure: TypeError', chainId: BASE, vault: BASE_VAULT, giftId: '12' },
    ])
  })
})

describe('handleClaimRequest: what a reply and a log line may carry', () => {
  it('isPublicCode passes our codes and refuses anything that could carry RPC or relayer text', () => {
    for (const code of ['bad_request', 'gift_full', 'chain_refused:approver_stopped', 'relay_failed:simulation_failed']) {
      expect(isPublicCode(code)).toBe(true)
    }
    for (const leak of ['relay_failed:execution reverted', 'chain_refused:https://rpc.example/v2/KEY', 'relay_failed:0xdeadbeef', 'Rate_limited', 'a:b:c', 'a'.repeat(65), '', undefined]) {
      expect(isPublicCode(leak)).toBe(false)
    }
  })

  it("a relayer detail holding a URL and a key reaches neither the reply nor the log", async () => {
    const secret = 'K3Y-1b2c3d4e5f60718293a4'
    const w = world({}, { simulateFails: true, relayDetail: `https://rpc.example/v2/${secret}` })
    expect(await run(w, await claimRequest(w))).toStrictEqual({ kind: 'refused', code: 'relay_failed:simulation_failed' })
    expect(JSON.stringify(logsOf(w))).not.toContain(secret)
    expect(logsOf(w)[0]).toMatchObject({ detail: 'unloggable_detail' })
  })

  it('never logs the client address, IPv4 or IPv6, while the rate limiter still counts on it', async () => {
    // The fake's clientAddress reads IPv4 only, so the platform keys for each caller are given here, in the real form.
    const KEYS: Readonly<Record<string, { address: string; aggregate: string }>> = {
      '203.0.113.7': { address: '203.0.113.7', aggregate: '203.0.113.0/24' },
      '2001:db8::1': { address: '2001:db8::/64', aggregate: '2001:db8::/48' },
    }
    for (const [ip, keys] of Object.entries(KEYS)) {
      const w = world()
      const logs: GateLogLine[] = []
      const deps: GateDeps = { ...sharedOf(w), clientAddress: (asked) => KEYS[asked] ?? keys, adapters: [adapterOf(w)], log: (line) => logs.push(line) }
      const ask = (input: unknown) => handleClaimRequest(deps, input, { headers: IN, clientIp: ip })
      expect((await ask(await claimRequest(w))).kind).toBe('relayed')
      expect(await ask(await claimRequest(w, { keySignature: await signClaim(w, smartWallet, wrongKey) }))).toEqual(refusedWith('bad_key_signature'))
      expect(logs.map((line) => line.event)).toEqual(['claim_relayed', 'claim_refused'])
      const written = JSON.stringify(logs)
      for (const leak of ['203.0.113', '2001:db8', 'clientKey']) expect(written, ip).not.toContain(leak)
      expect(w.limits, ip).toContain(`client ip:${keys.address}`)
    }
  })

  it('an approval and a relayed claim come back with only their own fields', async () => {
    const w = world({ slots: 2 })
    expect(Object.keys(await run(w, await claimRequest(w))).sort()).toEqual(['amount', 'blockNumber', 'hash', 'kind'])
    const approved = await run(w, await claimRequest(w, { path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet))
    expect(Object.keys(approved).sort()).toEqual(['approval', 'deadline', 'epoch', 'kind'])
  })

  it('logs every request once, with its code and identity hash, and never a token, key or signature', async () => {
    const w = world({ slots: 2 })
    const relayed = await claimRequest(w)
    const walletProof = await outsideProof(w, OTHER)
    const inputs: unknown[] = [
      await claimRequest(w, { keySignature: await signClaim(w, smartWallet, wrongKey) }),
      relayed,
      relayed,
      await claimRequest(w, { walletProof, path: 'wallet', identityToken: OTHER_TOKEN }, outside.address),
      await claimRequest(w, { identityToken: LINKED_TOKEN }),
      await claimRequest(w, { identityToken: UNKNOWN_TOKEN }),
      await claimRequest(w, {}, stranger),
      { ...relayed, extra: TOKEN },
    ]
    const results: GateResult[] = []
    for (const input of inputs) results.push(await run(w, input))
    expect(logsOf(w)).toHaveLength(inputs.length)
    expect(results.map((r) => r.kind)).toEqual(['refused', 'relayed', 'refused', 'approved', 'refused', 'refused', 'refused', 'refused'])
    const approval = results.find((r) => r.kind === 'approved')
    const secrets = [
      TOKEN,
      OTHER_TOKEN,
      LINKED_TOKEN,
      hashKey.slice(2),
      relayed.keySignature.slice(2),
      walletProof.signature.slice(2),
      approval?.kind === 'approved' ? approval.approval.slice(2) : 'missing approval',
    ]
    const written = JSON.stringify(logsOf(w)).toLowerCase()
    for (const secret of secrets) expect(written).not.toContain(secret.toLowerCase())
    expect(logsOf(w)[0]).toMatchObject({ code: 'bad_key_signature', identityHash: ME })
    expect(logsOf(w)[2]).toMatchObject({ code: 'slot_taken', detail: 'claimed' })
    expect(logsOf(w)[4]).toMatchObject({ code: 'linked_account_unsupported', detail: 'linked_account' })
    expect(logsOf(w)[5]).not.toHaveProperty('identityHash')
  })
})
