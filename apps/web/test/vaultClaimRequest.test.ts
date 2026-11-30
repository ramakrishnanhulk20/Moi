// Not covered here: Privy's sign-in, the gate's checks past its first one, Moi's relayer, or a claim landing on a
// chain. These tests prove the page's side of a version 3 claim and hand-back: that the key signs exactly the bytes
// the vaults' own test vectors hold, that a body carries exactly the keys the gate's strict parser accepts, that
// each chain's declaration is the one its server checks, and that a reply is read strictly.
import { readFileSync } from 'node:fs'
import { DECLARATION_V1, DECLARATION_V1_HASH } from '@moi/base/declaration'
import { bnbChainRules } from '@moi/bnb/escrow/region'
import { handleDeclineRequest, type DeclineDeps, type DeclineLogLine } from '@moi/escrow/decline'
import { handleClaimRequest, type GateDeps, type GateLogLine } from '@moi/escrow/gate'
import { claimDigest, declineDigest, moiDomain, recoverStrict } from '@moi/escrow/typedData'
import { getAddress, keccak256, stringToBytes, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  declarationFor,
  readVaultAnswer,
  requestVaultClaim,
  requestVaultDecline,
  ROUTES,
  signVaultClaim,
  signVaultDecline,
} from '../src/lib/vaultClaimRequest.ts'
import { currentVaultOn, firstVaultOn } from '../src/lib/vaults.ts'

type BaseVector = {
  vault: Address
  inputs: { giftId: string; recipient: Address }
  publicTestKeys: { claimKey: { address: Address; privateKey: Hex } }
  signatures: { claim: { signature: Hex }; decline: { signature: Hex } }
}
type BnbVector = {
  vault: Address
  signers: { claimKey: Address }
  signerKeyLabels: { claimKey: string }
  claim: { giftId: string; recipient: Address; signature: Hex }
  decline: { giftId: string; signature: Hex }
}

const vector = <T,>(path: string): T => JSON.parse(readFileSync(new URL(`../../../chains/${path}`, import.meta.url), 'utf8')) as T
const BASE = vector<BaseVector>('base/contracts/test/vectors/v3-base.json')
const BNB = vector<BnbVector>('bnb/contracts/test/vectors/v3-bnb.json')
const BNB_KEY = keccak256(stringToBytes(BNB.signerKeyLabels.claimKey))

const BASE_VAULT = currentVaultOn(8453)?.address as Address
const BNB_VAULT = currentVaultOn(56)?.address as Address
const KEY: Hex = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const RECIPIENT = getAddress('0x2fbe5d18a830abf220ccf3c4e74253ef91496b41')
const TOKEN = 'privy-identity-token'
const HASH = `0x${'ab'.repeat(32)}`

describe('what the key signs', () => {
  it('the claim signature matches the v3 vector', async () => {
    expect(BASE.publicTestKeys.claimKey.address).toBe(privateKeyToAddress(BASE.publicTestKeys.claimKey.privateKey))
    expect(BNB.signers.claimKey).toBe(privateKeyToAddress(BNB_KEY))
    const base = await signVaultClaim(BASE.publicTestKeys.claimKey.privateKey, 8453, BASE.vault, BigInt(BASE.inputs.giftId), BASE.inputs.recipient)
    const bnb = await signVaultClaim(BNB_KEY, 56, BNB.vault, BigInt(BNB.claim.giftId), BNB.claim.recipient)
    expect(base).toBe(BASE.signatures.claim.signature.toLowerCase())
    expect(bnb).toBe(BNB.claim.signature.toLowerCase())
  })

  it('the decline signature matches the v3 vector', async () => {
    const base = await signVaultDecline(BASE.publicTestKeys.claimKey.privateKey, 8453, BASE.vault, BigInt(BASE.inputs.giftId))
    const bnb = await signVaultDecline(BNB_KEY, 56, BNB.vault, BigInt(BNB.decline.giftId))
    expect(base).toBe(BASE.signatures.decline.signature.toLowerCase())
    expect(bnb).toBe(BNB.decline.signature.toLowerCase())
  })

  it('does not sign for another chain, vault, gift or wallet', async () => {
    const signature = await signVaultClaim(KEY, 56, BNB_VAULT, 7n, RECIPIENT)
    const owner = privateKeyToAddress(KEY)
    expect(await recoverStrict(claimDigest(moiDomain(56, BNB_VAULT), 7n, RECIPIENT), signature)).toBe(owner)
    for (const digest of [
      claimDigest(moiDomain(8453, BNB_VAULT), 7n, RECIPIENT),
      claimDigest(moiDomain(56, BASE_VAULT), 7n, RECIPIENT),
      claimDigest(moiDomain(56, BNB_VAULT), 8n, RECIPIENT),
      claimDigest(moiDomain(56, BNB_VAULT), 7n, getAddress('0x1111111111111111111111111111111111111111')),
      declineDigest(moiDomain(56, BNB_VAULT), 7n),
    ]) {
      expect(await recoverStrict(digest, signature)).not.toBe(owner)
    }
  })
})

describe('declarations', () => {
  it("the BNB declaration's hash is the server's", () => {
    const bnb = declarationFor(56)
    expect(bnb.hash).toBe(bnbChainRules.declarationHash)
    expect(keccak256(stringToBytes(bnb.text))).toBe(bnb.hash)
    expect(bnb.text).toMatch(/Netherlands, Japan/)
  })

  it("Base's declaration is DECLARATION_V1 and its hash", () => {
    expect(declarationFor(8453)).toEqual({ text: DECLARATION_V1, hash: DECLARATION_V1_HASH })
    expect(keccak256(stringToBytes(DECLARATION_V1))).toBe(DECLARATION_V1_HASH)
  })

  it('names no declaration for another chain', () => {
    expect(() => declarationFor(84532 as never)).toThrow(RangeError)
  })
})

type Posted = { path: string; body: Record<string, unknown> }

function serve(reply: unknown, status = 200) {
  const posted: Posted[] = []
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    posted.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> })
    return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetch)
  return posted
}

afterEach(() => {
  vi.unstubAllGlobals()
})

// What the gate's own first step makes of a body: 'network_not_served' means its strict schema took every key and
// value, and the vault resolved to one of Moi's version 3 vaults, which no adapter in this test serves.
async function gateReads(body: unknown): Promise<string | undefined> {
  const lines: GateLogLine[] = []
  const deps = { adapters: [], log: (line: GateLogLine) => lines.push(line), clientAddress: () => undefined, failureKind: () => 'test' } as unknown as GateDeps
  await handleClaimRequest(deps, body, { headers: new Headers(), clientIp: '203.0.113.7' })
  return lines[0]?.detail
}

async function declineGateReads(body: unknown): Promise<string | undefined> {
  const lines: DeclineLogLine[] = []
  const deps = { adapters: [], log: (line: DeclineLogLine) => lines.push(line), clientAddress: () => undefined, failureKind: () => 'test' } as unknown as DeclineDeps
  await handleDeclineRequest(deps, body, { clientIp: '203.0.113.7' })
  return lines[0]?.detail
}

describe('what goes to the gate', () => {
  it('the claim body has exactly the gate\'s keys', async () => {
    for (const [chainId, vault] of [
      [8453, BASE_VAULT],
      [56, BNB_VAULT],
    ] as const) {
      const posted = serve({ kind: 'refused', code: 'rate_limited' }, 429)
      expect(await requestVaultClaim(KEY, chainId, vault.toLowerCase() as Address, 12n, RECIPIENT, TOKEN)).toEqual({ kind: 'refused', code: 'rate_limited' })
      expect(posted).toHaveLength(1)
      const [{ path, body }] = posted as [Posted]
      expect(path).toBe(`${ROUTES[chainId]}/claim`)
      expect(Object.keys(body).sort()).toEqual(['chainId', 'declarationHash', 'giftId', 'identityToken', 'keySignature', 'path', 'recipient', 'vault'])
      expect(body).toMatchObject({ chainId, vault, giftId: '12', recipient: RECIPIENT, identityToken: TOKEN, declarationHash: declarationFor(chainId).hash, path: 'relayer' })
      expect(await recoverStrict(claimDigest(moiDomain(chainId, vault), 12n, RECIPIENT), body.keySignature)).toBe(privateKeyToAddress(KEY))
      expect(await gateReads(body)).toBe('network_not_served')
      expect(await gateReads({ ...body, extra: true })).toBeUndefined()
    }
  })

  it('the decline body has exactly the gate\'s keys and no sign-in', async () => {
    const posted = serve({ kind: 'relayed', hash: HASH })
    expect(await requestVaultDecline(KEY, 56, BNB_VAULT, 12n)).toEqual({ kind: 'relayed', hash: HASH })
    const [{ path, body }] = posted as [Posted]
    expect(path).toBe('/api/bnb/decline')
    expect(Object.keys(body).sort()).toEqual(['chainId', 'giftId', 'keySignature', 'vault'])
    expect(body).toMatchObject({ chainId: 56, vault: BNB_VAULT, giftId: '12' })
    expect(await recoverStrict(declineDigest(moiDomain(56, BNB_VAULT), 12n), body.keySignature)).toBe(privateKeyToAddress(KEY))
    expect(await declineGateReads(body)).toBe('network_not_served')
    expect(await declineGateReads({ ...body, identityToken: TOKEN })).toBeUndefined()
  })

  it('reads a relayed claim with its block and amount', async () => {
    serve({ kind: 'relayed', hash: HASH, blockNumber: '40000000', amount: '2000000000000000000' })
    expect(await requestVaultClaim(KEY, 8453, BASE_VAULT, 12n, RECIPIENT, TOKEN)).toEqual({
      kind: 'relayed',
      hash: HASH,
      blockNumber: 40_000_000n,
      amount: 2_000_000_000_000_000_000n,
    })
  })

  it.each([
    ['the first Base vault', 8453, firstVaultOn(8453)?.address as Address, 12n, RECIPIENT],
    ['the BNB vault on Base', 8453, BNB_VAULT, 12n, RECIPIENT],
    ['gift id zero', 56, BNB_VAULT, 0n, RECIPIENT],
    ['a recipient that is no address', 56, BNB_VAULT, 12n, '0x1234' as Address],
  ] as const)('refuses a claim on %s here, signing and sending nothing', async (_, chainId, vault, giftId, recipient) => {
    const posted = serve({ kind: 'relayed', hash: HASH, blockNumber: '1', amount: '1' })
    expect(await requestVaultClaim(KEY, chainId, vault, giftId, recipient, TOKEN)).toEqual({ kind: 'refused', code: 'bad_request' })
    expect(posted).toHaveLength(0)
  })

  it.each([
    ['the first Base vault', 8453, firstVaultOn(8453)?.address as Address, 12n],
    ['the BNB vault on Base', 8453, BNB_VAULT, 12n],
    ['gift id zero', 56, BNB_VAULT, 0n],
  ] as const)('refuses a hand-back on %s here, signing and sending nothing', async (_, chainId, vault, giftId) => {
    const posted = serve({ kind: 'relayed', hash: HASH })
    expect(await requestVaultDecline(KEY, chainId, vault, giftId)).toEqual({ kind: 'refused', code: 'bad_request' })
    expect(posted).toHaveLength(0)
  })

  it('a key that cannot sign is refused here', async () => {
    const posted = serve({ kind: 'relayed', hash: HASH })
    expect(await requestVaultDecline('0x00' as Hex, 56, BNB_VAULT, 12n)).toEqual({ kind: 'refused', code: 'bad_request' })
    expect(posted).toHaveLength(0)
  })

  it('answers unreachable when the server cannot be reached or does not answer JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))))
    expect(await requestVaultClaim(KEY, 56, BNB_VAULT, 12n, RECIPIENT, TOKEN)).toEqual({ kind: 'unreachable' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>busy</html>', { status: 502 })))
    expect(await requestVaultDecline(KEY, 56, BNB_VAULT, 12n)).toEqual({ kind: 'unreachable' })
  })
})

describe('readVaultAnswer', () => {
  const claim = { kind: 'relayed', hash: HASH, blockNumber: '5', amount: '1000000' }

  it('reads a relayed claim, a relayed decline and every kind of refusal', () => {
    expect(readVaultAnswer('claim', { status: 200, body: claim })).toEqual({ kind: 'relayed', hash: HASH, blockNumber: 5n, amount: 1_000_000n })
    expect(readVaultAnswer('decline', { status: 200, body: { kind: 'relayed', hash: HASH.toUpperCase().replace('0X', '0x') } })).toEqual({ kind: 'relayed', hash: HASH })
    expect(readVaultAnswer('claim', { status: 409, body: { kind: 'refused', code: 'chain_refused:approver_stopped' } })).toEqual({ kind: 'refused', code: 'chain_refused:approver_stopped' })
    expect(readVaultAnswer('decline', { status: 503, body: { kind: 'refused', code: 'unavailable' } })).toEqual({ kind: 'refused', code: 'unavailable' })
    expect(readVaultAnswer('claim', { status: 400, body: { kind: 'refused', code: 'bad_request' } })).toEqual({ kind: 'refused', code: 'bad_request' })
  })

  it.each([
    ['nothing', 'claim', 200, null],
    ['a claim with no amount', 'claim', 200, { kind: 'relayed', hash: HASH, blockNumber: '5' }],
    ['a claim with an extra field', 'claim', 200, { ...claim, note: 'hi' }],
    ['a claim whose amount is a number', 'claim', 200, { ...claim, amount: 1000000 }],
    ['a claim whose block has a leading zero', 'claim', 200, { ...claim, blockNumber: '05' }],
    ['a claim with a short hash', 'claim', 200, { ...claim, hash: '0xabc' }],
    ['a relayed claim with a failing status', 'claim', 502, claim],
    ['a decline read as a claim', 'claim', 200, { kind: 'relayed', hash: HASH }],
    ['a claim read as a decline', 'decline', 200, claim],
    ['an approval, which no v3 page asks for', 'claim', 200, { kind: 'approved', approval: '0x', deadline: '1', epoch: '0' }],
    ['a refusal whose code is a sentence', 'claim', 409, { kind: 'refused', code: 'Insufficient funds for gas' }],
    ['a refusal whose code is too long', 'claim', 409, { kind: 'refused', code: `chain_refused:${'a'.repeat(60)}` }],
    ['a refusal with an extra field', 'decline', 409, { kind: 'refused', code: 'gift_not_open', detail: 'x' }],
  ] as const)('answers unreachable for %s', (_, route, status, body) => {
    expect(readVaultAnswer(route as 'claim', { status, body })).toEqual({ kind: 'unreachable' })
  })
})
