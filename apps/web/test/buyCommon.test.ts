// Not covered here: a real wallet signing the payer proof, Moi's live buy-challenge route, the server's own check of
// the signed proof, or a browser's fetch and cookies. These tests prove what the page checks before a wallet is
// asked to sign: the payer proof's domain, types, payer and expiry window, the claim key's KeyProof against the
// vault's own test vectors, the strict readers for server replies, and that postJson stays on this site and
// refuses a reply larger than Moi ever sends.
import { payerProofDigest, payerProofTypedData } from '@moi/escrow/payerProof'
import { keyProofDigest, moiDomain, recoverStrict } from '@moi/escrow/typedData'
import { hashTypedData, maxUint64, type Address, type Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import vectors from '../../../chains/base/contracts/test/vectors/v3-base.json' with { type: 'json' }
import {
  MAX_REPLY_BYTES,
  PAYER_PROOF_SECONDS,
  PAYER_PROOF_SKEW_SECONDS,
  addressOf,
  decimalBig,
  hexBytes,
  payerProofLooksRight,
  postJson,
  signKeyProof,
} from '../src/lib/buyCommon.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

const NOW = 1_795_000_000n
const PAYER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const OTHER: Address = '0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41'
const NONCE: Hex = `0x${'ab'.repeat(32)}`

function baseVault(): Address {
  const vault = currentVaultOn(8453)
  if (vault === null) throw new Error('The registry is missing the Base version 3 vault these tests read.')
  return vault.address
}

// A challenge as the server writes it to the wire: its own typed data, bigints as decimal text.
function challenge(over?: Readonly<{ vault?: Address; payer?: Address; expires?: bigint; chainId?: number }>): unknown {
  const typed = payerProofTypedData(moiDomain(over?.chainId ?? 8453, over?.vault ?? baseVault()), over?.payer ?? PAYER, NONCE, over?.expires ?? NOW + 302n)
  return JSON.parse(JSON.stringify(typed, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value)))
}

const expect8453 = () => ({ chainId: 8453, vault: baseVault(), payer: PAYER, nowSeconds: NOW })

describe('payerProofLooksRight', () => {
  it('passes an honest challenge, and the page copy hashes to the server digest', () => {
    const checked = payerProofLooksRight(challenge(), expect8453())
    if (typeof checked === 'string') throw new Error(`Refused an honest challenge: ${checked}`)
    expect(checked.message.expires).toBe(NOW + 302n)
    expect(hashTypedData(checked)).toBe(payerProofDigest(moiDomain(8453, baseVault()), PAYER, NONCE, NOW + 302n))
  })

  it('a payer proof for another vault is refused before signing', () => {
    expect(payerProofLooksRight(challenge({ vault: OTHER }), expect8453())).toBe('wrong_domain')
    expect(payerProofLooksRight(challenge({ chainId: 56 }), expect8453())).toBe('wrong_domain')
  })

  it('a payer proof expiring more than 360 s ahead is refused', () => {
    expect(PAYER_PROOF_SECONDS + PAYER_PROOF_SKEW_SECONDS).toBe(360)
    expect(payerProofLooksRight(challenge({ expires: NOW + 361n }), expect8453())).toBe('too_far')
  })

  it('a payer proof expiring exactly 360 s ahead passes', () => {
    const checked = payerProofLooksRight(challenge({ expires: NOW + 360n }), expect8453())
    expect(typeof checked === 'string' ? checked : checked.message.expires).toBe(NOW + 360n)
  })

  it('a payer proof ending at or before now is refused', () => {
    expect(payerProofLooksRight(challenge({ expires: NOW }), expect8453())).toBe('expired')
  })

  it('a payer proof naming another payer is refused', () => {
    expect(payerProofLooksRight(challenge({ payer: OTHER }), expect8453())).toBe('wrong_payer')
  })

  it('refuses other types, another primary type, and any field the page did not check', () => {
    const typed = challenge() as { types: { PayerProof: { name: string; type: string }[] }; primaryType: string; message: Record<string, unknown> }
    const swapped = structuredClone(typed)
    swapped.types.PayerProof[2] = { name: 'expires', type: 'uint256' }
    expect(payerProofLooksRight(swapped, expect8453())).toBe('wrong_types')
    expect(payerProofLooksRight({ ...typed, primaryType: 'KeyProof' }, expect8453())).toBe('wrong_types')
    expect(payerProofLooksRight({ ...typed, message: { ...typed.message, extra: '1' } }, expect8453())).toBe('bad_shape')
    expect(payerProofLooksRight({ ...typed, message: { ...typed.message, expires: Number(NOW + 302n) } }, expect8453())).toBe('bad_shape')
  })
})

describe('signKeyProof', () => {
  it('the key proof matches the vault\'s keyProofDigest', async () => {
    const vault = vectors.vault as Address
    const payer = vectors.inputs.payer as Address
    const signature = await signKeyProof(vectors.publicTestKeys.claimKey.privateKey as Hex, 8453, vault, payer)
    const digest = keyProofDigest(moiDomain(8453, vault), payer)
    expect(digest).toBe(vectors.digests.keyProof)
    expect(signature).toBe(vectors.signatures.keyProof.signature.toLowerCase())
    expect(await recoverStrict(digest, signature)).toBe(vectors.signatures.keyProof.signer)
  })
})

describe('the strict readers', () => {
  it('reads decimal text up to its limit and nothing else', () => {
    expect(decimalBig('0', 10n)).toBe(0n)
    expect(decimalBig(maxUint64.toString(), maxUint64)).toBe(maxUint64)
    for (const bad of ['', '01', '-1', '+1', '1.0', ' 1', '0x1', '11', 1, 1n, null]) expect(() => decimalBig(bad, 10n)).toThrow(RangeError)
  })

  it('reads whole bytes of hex, lowercased, at an exact size when one is asked', () => {
    expect(hexBytes('0xABcd')).toBe('0xabcd')
    expect(hexBytes('0x', 0)).toBe('0x')
    for (const [bad, size] of [['0xabc', undefined], ['abcd', undefined], ['0xabcd', 3], [12, undefined]] as const) {
      expect(() => hexBytes(bad, size)).toThrow(RangeError)
    }
  })

  it('reads an address through the one parser, refusing a wrong checksum', () => {
    expect(addressOf(PAYER.toLowerCase())).toBe(PAYER)
    expect(addressOf('0x0000000000000000000000000000000000000000')).toBe('0x0000000000000000000000000000000000000000')
    expect(() => addressOf(PAYER.replace('AAc', 'aAc'))).toThrow(RangeError)
    expect(() => addressOf('0x1234')).toThrow(RangeError)
  })
})

describe('postJson', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function replying(response: () => Response) {
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => response())
    vi.stubGlobal('fetch', fetch)
    return fetch
  }

  it('posts JSON to this site only, with its cookies and no redirect, and reads the reply', async () => {
    const fetch = replying(() => new Response('{"kind":"challenge"}', { status: 200 }))
    const reply = await postJson('/api/base/buy-challenge', { chainId: 8453 })
    expect(reply).toEqual({ status: 200, body: { kind: 'challenge' } })
    const [path, init] = fetch.mock.calls[0] ?? []
    expect(path).toBe('/api/base/buy-challenge')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', redirect: 'error', body: '{"chainId":8453}' })
    for (const elsewhere of ['//moi.example/api', '/\\moi.example/api', 'https://moi.example/api', 'api/base']) {
      await expect(postJson(elsewhere, {})).rejects.toThrow(TypeError)
    }
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('answers a body of null for an empty or non-JSON reply', async () => {
    replying(() => new Response('<html>busy</html>', { status: 502 }))
    expect(await postJson('/api/x', {})).toEqual({ status: 502, body: null })
    replying(() => new Response(null, { status: 204 }))
    expect(await postJson('/api/x', {})).toEqual({ status: 204, body: null })
  })

  it('postJson refuses a reply over 64 KB', async () => {
    expect(MAX_REPLY_BYTES).toBe(65_536)
    replying(() => new Response('x'.repeat(MAX_REPLY_BYTES + 1), { status: 200, headers: { 'content-length': String(MAX_REPLY_BYTES + 1) } }))
    await expect(postJson('/api/x', {})).rejects.toThrow(RangeError)

    // The same size streamed with no length named, so only the capped read can catch it.
    const piece = new Uint8Array(16_384).fill(0x20)
    let sent = 0
    const stream = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1
          if (sent > 8) controller.close()
          else controller.enqueue(piece)
        },
      })
    replying(() => new Response(stream(), { status: 200 }))
    await expect(postJson('/api/x', {})).rejects.toThrow(RangeError)
    expect(sent).toBeLessThan(8)

    replying(() => new Response(`"${'y'.repeat(MAX_REPLY_BYTES - 2)}"`, { status: 200 }))
    expect((await postJson('/api/x', {})).body).toHaveLength(MAX_REPLY_BYTES - 2)
  })
})
