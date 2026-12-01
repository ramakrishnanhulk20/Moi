// Not covered here: a real Redis store, a real chain's ERC-1271 call and a real wallet's signing prompt. A map
// stands in for the store's SET NX EX and GETDEL, and a stand-in contract check accepts an owner key's signature
// for one smart wallet. So this file proves the typed message, the one-time take, every binding (session, payer,
// chain and vault), the expiry and the signature rules; apps/web/test/escrowServer.test.ts
// proves the real store and verifier keep the contracts.
import {
  concat,
  domainSeparator,
  encodeAbiParameters,
  getAddress,
  keccak256,
  recoverAddress,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import {
  issuePayerProof,
  MAX_PAYER_PROOF_LIFETIME_SECONDS,
  PAYER_PROOF_KEY_PREFIX,
  PAYER_PROOF_LIFETIME_SECONDS,
  payerProofDigest,
  payerProofTypedData,
  takePayerProof,
  type Erc1271Check,
  type PayerProofAnswer,
  type PayerProofDeps,
  type PayerProofStore,
  type PayerProofTypedData,
} from '../src/payerProof.ts'
import { vaultsOn } from '../src/registry.ts'
import { keyProofDigest, moiDomain, recoverStrict } from '../src/typedData.ts'

const BASE = 8453
const BNB = 56
const [oldBase, baseV3] = vaultsOn(BASE)
const [, bnbV3] = vaultsOn(BNB)
if (oldBase === undefined || baseV3 === undefined || bnbV3 === undefined) throw new Error('the registry lost a vault')
const VAULT = baseV3.address
const NOW = 1_800_000_000n
const hashKey = `0x${'5e'.repeat(32)}` as const
const payer = privateKeyToAccount(`0x${'66'.repeat(32)}`)
const stranger = privateKeyToAccount(`0x${'67'.repeat(32)}`)
const owner = privateKeyToAccount(`0x${'68'.repeat(32)}`)
const smartWallet: Address = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const SESSION = 'sess_Ab3dEf6hIj9kLm2nOp5qRs8t'
const OTHER_SESSION = 'sess_Zz9yXw8vUt7sRq6pOn5mLk4j'

class MapStore implements PayerProofStore {
  readonly records = new Map<string, string>()
  readonly ttls = new Map<string, number>()
  calls: string[] = []
  down = false
  throws = false
  answerExists = false

  putNew = async (key: string, value: string, ttlSeconds: number) => {
    this.calls.push('put')
    if (this.throws) throw new Error('ECONNRESET')
    if (this.down) return 'store_unavailable' as const
    if (this.answerExists || this.records.has(key)) return 'exists' as const
    this.records.set(key, value)
    this.ttls.set(key, ttlSeconds)
    return 'stored' as const
  }

  take = async (key: string) => {
    this.calls.push('take')
    if (this.throws) throw new Error('ECONNRESET')
    if (this.down) return 'store_unavailable' as const
    const value = this.records.get(key) ?? null
    this.records.delete(key)
    return value
  }
}

type Rig = { deps: PayerProofDeps; store: MapStore; checks: Erc1271Check[]; clock: { now: bigint }; verifier: { throws: boolean } }

// The stand-in contract check: only `smartWallet` has code, and it accepts its owner key's plain signature.
function rig(): Rig {
  const store = new MapStore()
  const checks: Erc1271Check[] = []
  const clock = { now: NOW }
  const verifier = { throws: false }
  const deps: PayerProofDeps = {
    payerProofStore: store,
    identityHashKey: hashKey,
    serverClock: () => clock.now,
    verifyErc1271: async (check) => {
      checks.push(check)
      if (verifier.throws) throw new Error('HTTP request failed. Status: 503')
      if (check.payer !== smartWallet || check.signature.length !== 132) return false
      return (await recoverAddress({ hash: check.digest, signature: check.signature })) === owner.address
    },
  }
  return { deps, store, checks, clock, verifier }
}

const ask = (over: Record<string, unknown> = {}) => ({ chainId: BASE, vault: VAULT, payer: payer.address, session: SESSION, ...over })

async function issued(r: Rig, over: Record<string, unknown> = {}): Promise<PayerProofTypedData> {
  const challenge = await issuePayerProof(r.deps, ask(over) as never)
  if (typeof challenge === 'string') throw new Error(`not issued: ${challenge}`)
  return challenge
}

async function answerFor(challenge: PayerProofTypedData, signer = payer, over: Partial<PayerProofAnswer> = {}): Promise<PayerProofAnswer> {
  return {
    chainId: challenge.domain.chainId,
    vault: challenge.domain.verifyingContract,
    payer: challenge.message.payer,
    session: SESSION,
    nonce: challenge.message.nonce,
    signature: await signer.signTypedData(challenge),
    ...over,
  }
}

describe('issuePayerProof', () => {
  it('returns PayerProof(address payer,bytes32 nonce,uint64 expires) under the vault domain, good for 300 s, and its digest is that exact type', async () => {
    const challenge = await issued(rig())
    expect(challenge.domain).toEqual({ name: 'Moi', version: '3', chainId: BASE, verifyingContract: VAULT })
    expect(challenge.primaryType).toBe('PayerProof')
    expect(challenge.message).toMatchObject({ payer: payer.address, expires: NOW + 300n })
    expect(challenge.message.nonce).toMatch(/^0x[0-9a-f]{64}$/)
    expect(PAYER_PROOF_LIFETIME_SECONDS).toBeLessThanOrEqual(MAX_PAYER_PROOF_LIFETIME_SECONDS)
    expect(MAX_PAYER_PROOF_LIFETIME_SECONDS).toBe(600n)
    const typeHash = keccak256(toHex('PayerProof(address payer,bytes32 nonce,uint64 expires)'))
    const structHash = keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'address' }, { type: 'bytes32' }, { type: 'uint64' }],
        [typeHash, payer.address, challenge.message.nonce, challenge.message.expires],
      ),
    )
    const expected = keccak256(concat(['0x1901', domainSeparator({ domain: challenge.domain }), structHash]))
    expect(payerProofDigest(challenge.domain, payer.address, challenge.message.nonce, challenge.message.expires)).toBe(expected)
  })

  it('stores one record under the fixed prefix for 300 s, holding the session only as an HMAC', async () => {
    const r = rig()
    const challenge = await issued(r)
    const [[key, value]] = [...r.store.records.entries()] as [[string, string]]
    expect(key).toBe(`${PAYER_PROOF_KEY_PREFIX}${challenge.message.nonce}`)
    expect(r.store.ttls.get(key)).toBe(300)
    expect(value).not.toContain(SESSION)
    expect(JSON.parse(value)).toEqual({
      session: expect.stringMatching(/^[0-9a-f]{64}$/),
      chainId: BASE,
      vault: VAULT,
      payer: payer.address,
      expires: String(NOW + 300n),
    })
  })

  it('gives every challenge its own nonce', async () => {
    const r = rig()
    expect((await issued(r)).message.nonce).not.toBe((await issued(r)).message.nonce)
  })

  it.each([
    ["the old Base vault", { vault: oldBase.address }],
    ['an address that is no Moi vault', { vault: getAddress('0x00000000000000000000000000000000000c0ffe') }],
    ["the Base vault named on BNB Chain", { chainId: BNB }],
    ['a zero payer', { payer: '0x0000000000000000000000000000000000000000' }],
    ['a payer with a wrong checksum', { payer: payer.address.replace(/[a-f]/, (c) => c.toUpperCase()) }],
    ['a session that is too short', { session: 'short' }],
    ['a session with other characters', { session: `${SESSION}/..` }],
  ])('bad_request: %s, before any store call', async (_, over) => {
    const r = rig()
    expect(await issuePayerProof(r.deps, ask(over) as never)).toBe('bad_request')
    expect(r.store.calls).toEqual([])
  })

  it('store_unavailable: a store that is down, throws, or says a fresh nonce exists', async () => {
    for (const fault of ['down', 'throws', 'answerExists'] as const) {
      const r = rig()
      r.store[fault] = true
      expect(await issuePayerProof(r.deps, ask() as never)).toBe('store_unavailable')
    }
  })
})

describe('takePayerProof: one use', () => {
  it('ok for the payer once; the same answer again is unknown_or_used', async () => {
    const r = rig()
    const answer = await answerFor(await issued(r))
    expect(await takePayerProof(r.deps, answer)).toBe('ok')
    expect(await takePayerProof(r.deps, answer)).toBe('unknown_or_used')
  })

  it('unknown_or_used: a nonce Moi never issued', async () => {
    const r = rig()
    const answer = await answerFor(await issued(r))
    expect(await takePayerProof(r.deps, { ...answer, nonce: `0x${'01'.repeat(32)}` })).toBe('unknown_or_used')
  })

  it('two requests racing on one challenge: only the first passes', async () => {
    const r = rig()
    const answer = await answerFor(await issued(r))
    expect((await Promise.all([takePayerProof(r.deps, answer), takePayerProof(r.deps, answer)])).sort()).toEqual(['ok', 'unknown_or_used'])
  })
})

describe('takePayerProof: what the challenge is bound to', () => {
  it.each([
    ['wrong_session', "a stranger presenting the payer's signed proof from another session", { session: OTHER_SESSION }],
    ['wrong_payer', 'another payer', { payer: stranger.address }],
    ['wrong_vault', 'the BNB vault', { chainId: BNB, vault: bnbV3.address }],
  ])('%s: %s, and the challenge is used up even so', async (code, _, over) => {
    const r = rig()
    const answer = await answerFor(await issued(r))
    expect(await takePayerProof(r.deps, { ...answer, ...over })).toBe(code)
    expect(await takePayerProof(r.deps, answer)).toBe('unknown_or_used')
  })

  it('expired one second after its expiry by the server clock, ok at its expiry', async () => {
    const late = rig()
    const lateAnswer = await answerFor(await issued(late))
    late.clock.now = NOW + 301n
    expect(await takePayerProof(late.deps, lateAnswer)).toBe('expired')
    const onTime = rig()
    const onTimeAnswer = await answerFor(await issued(onTime))
    onTime.clock.now = NOW + 300n
    expect(await takePayerProof(onTime.deps, onTimeAnswer)).toBe('ok')
  })
})

describe('takePayerProof: the signature', () => {
  it('a payer delegated by EIP-7702 signs with its own key, so plain ECDSA recovers it and the contract check is never asked', async () => {
    const r = rig()
    expect(await takePayerProof(r.deps, await answerFor(await issued(r)))).toBe('ok')
    expect(r.checks).toEqual([])
  })

  it('a contract wallet passes only through the ERC-1271 check, which is asked about the PayerProof digest', async () => {
    const r = rig()
    const challenge = await issued(r, { payer: smartWallet })
    expect(await takePayerProof(r.deps, await answerFor(challenge, owner))).toBe('ok')
    const digest = payerProofDigest(challenge.domain, smartWallet, challenge.message.nonce, challenge.message.expires)
    expect(r.checks).toEqual([{ chainId: BASE, payer: smartWallet, digest, signature: expect.any(String) }])
  })

  it("bad_signature: another key, a contract check that says no, or the payer's key in a form the vault refuses", async () => {
    const forms = [
      async (c: PayerProofTypedData) => stranger.signTypedData(c),
      async (c: PayerProofTypedData) => {
        const sig = await payer.signTypedData(c)
        return `${sig.slice(0, 130)}${sig.endsWith('1b') ? '00' : '01'}` as Hex
      },
      async (c: PayerProofTypedData) => {
        const sig = await payer.signTypedData(c)
        const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
        const highS = (n - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, '0')
        const v = sig.endsWith('1b') ? '1c' : '1b'
        return `${sig.slice(0, 66)}${highS}${v}` as Hex
      },
    ]
    for (const form of forms) {
      const r = rig()
      const challenge = await issued(r)
      expect(await takePayerProof(r.deps, { ...(await answerFor(challenge)), signature: await form(challenge) })).toBe('bad_signature')
    }
    const wallet = rig()
    const challenge = await issued(wallet, { payer: smartWallet })
    expect(await takePayerProof(wallet.deps, await answerFor(challenge, stranger))).toBe('bad_signature')
  })

  it('verifier_unavailable: the contract check fails to answer', async () => {
    const r = rig()
    r.verifier.throws = true
    expect(await takePayerProof(r.deps, await answerFor(await issued(r, { payer: smartWallet }), owner))).toBe('verifier_unavailable')
  })

  it('a PayerProof signature counts for nothing else: not a KeyProof for the payer, not a proof for another vault', async () => {
    const r = rig()
    const challenge = await issued(r)
    const signature = await payer.signTypedData(challenge)
    expect(await recoverStrict(keyProofDigest(challenge.domain, payer.address), signature)).not.toBe(payer.address)
    const elsewhere = payerProofTypedData(moiDomain(BNB, bnbV3.address), payer.address, challenge.message.nonce, challenge.message.expires)
    expect(await takePayerProof(r.deps, { ...(await answerFor(challenge)), signature: await payer.signTypedData(elsewhere) })).toBe('bad_signature')
  })
})

describe('takePayerProof: malformed answers and stored records', () => {
  it.each([
    ['a short nonce', { nonce: '0x1234' }],
    ['a signature that is not hex', { signature: 'not-hex' }],
    ['a signature over 8,192 bytes', { signature: `0x${'ab'.repeat(8_193)}` }],
    ['a session without the session shape', { session: 'short' }],
    ['the old vault', { vault: oldBase.address }],
  ])('malformed: %s, with no store call', async (_, over) => {
    const r = rig()
    const answer = await answerFor(await issued(r))
    r.store.calls = []
    expect(await takePayerProof(r.deps, { ...answer, ...over } as PayerProofAnswer)).toBe('malformed')
    expect(r.store.calls).toEqual([])
  })

  it('a stored record that does not parse is store_unavailable; one claiming more than 10 minutes of life is malformed', async () => {
    const r = rig()
    const challenge = await issued(r)
    const key = `${PAYER_PROOF_KEY_PREFIX}${challenge.message.nonce}`
    const answer = await answerFor(challenge)
    const good = JSON.parse(r.store.records.get(key) ?? '{}') as Record<string, unknown>
    r.store.records.set(key, '{"session":')
    expect(await takePayerProof(r.deps, answer)).toBe('store_unavailable')
    r.store.records.set(key, JSON.stringify({ ...good, expires: String(NOW + 601n) }))
    expect(await takePayerProof(r.deps, answer)).toBe('malformed')
  })

  it('store_unavailable: a store that is down or throws on the take', async () => {
    for (const fault of ['down', 'throws'] as const) {
      const r = rig()
      const answer = await answerFor(await issued(r))
      r.store[fault] = true
      expect(await takePayerProof(r.deps, answer)).toBe('store_unavailable')
    }
  })
})
