// Not covered here: Privy's live service and its real tokens. ES256 keys made in this file stand in for Privy's
// and a fake fetch serves them, so this file proves the signature, issuer, audience, expiry, key cache and key
// rotation rules on real signed tokens. That Privy's own tokens carry these claims is settled by one real sign-in.
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose'
import { beforeAll, describe, expect, it } from 'vitest'
import { PrivyTokenError, loadPrivyKeys, verifyPrivyIdentityToken, type PrivyTokenRefusal, type PrivyVerifyOptions } from '../src/privy.ts'

const appId = 'a1a1a1a1a1a1a1a1a1a1a1a1b'
const userId = 'did:privy:cm3np8xq2000008l4h7k2d9fz'
const NOW = 1_800_000_000
const accounts = [
  { type: 'email', address: 'ana.lopez@example.com' },
  { type: 'wallet', address: '0x4D2CE1a2b3c4D5E6f708192A3b4C5d6E7F809A1b', chain_type: 'ethereum', wallet_client_type: 'privy' },
]

type Signer = { privateKey: CryptoKey; jwk: JWK }
let current: Signer
let next: Signer
let stranger: Signer

async function signer(kid: string): Promise<Signer> {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true })
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' } }
}

beforeAll(async () => {
  ;[current, next, stranger] = await Promise.all([signer('key-1'), signer('key-2'), signer('key-1')])
})

const keySet = (...signers: Signer[]) => JSON.stringify({ keys: signers.map((s) => s.jwk) })

type Body = string | Response
// Each world has its own key set address, because the keys are cached per address for the life of the module.
let worlds = 0
function world(body: () => Body | Promise<Body>) {
  worlds += 1
  const url = `https://keys.example.test/${worlds}/jwks.json`
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  let clockMs = NOW * 1000
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    const answer = await body()
    return typeof answer === 'string' ? new Response(answer, { status: 200 }) : answer
  }) as typeof fetch
  const opts: PrivyVerifyOptions = { appId, jwksUrl: url, now: () => clockMs, fetchImpl }
  return {
    opts,
    calls,
    advance: (ms: number) => {
      clockMs += ms
    },
  }
}

// A token as Privy issues one, with any claim replaced; a claim set to undefined is left out.
async function tokenFrom(by: Signer, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): Promise<string> {
  const payload: Record<string, unknown> = {
    iss: 'privy.io',
    aud: appId,
    sub: userId,
    iat: NOW - 10,
    exp: NOW + 3_590,
    linked_accounts: JSON.stringify(accounts),
    ...claims,
  }
  for (const name of Object.keys(payload)) if (payload[name] === undefined) delete payload[name]
  return new SignJWT(payload).setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: by.jwk.kid, ...header }).sign(by.privateKey)
}

async function refusal(work: Promise<unknown>): Promise<PrivyTokenRefusal | 'resolved' | 'other error'> {
  try {
    await work
    return 'resolved'
  } catch (error) {
    return error instanceof PrivyTokenError ? error.kind : 'other error'
  }
}

describe('verifyPrivyIdentityToken', () => {
  it('verifies a token signed by a key in the set and returns the user id, the issue time and the linked accounts', async () => {
    const w = world(() => keySet(current))
    const identity = await verifyPrivyIdentityToken(await tokenFrom(current), w.opts)
    expect(identity).toEqual({ userId, issuedAt: NOW - 10, linkedAccounts: accounts })
    expect(Object.isFrozen(identity) && Object.isFrozen(identity.linkedAccounts)).toBe(true)
    expect(w.calls).toHaveLength(1)
    expect(w.calls[0]?.init).toMatchObject({ method: 'GET', redirect: 'error' })
    expect(w.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
  })

  it("asks Privy's own address for the keys when none is given", async () => {
    const w = world(() => keySet(current))
    await verifyPrivyIdentityToken(await tokenFrom(current), { appId, now: w.opts.now, fetchImpl: w.opts.fetchImpl })
    expect(w.calls.map((call) => call.url)).toEqual([`https://api.privy.io/v1/apps/${appId}/jwks.json`])
  })

  it("refuses a token signed by a key that is not in the set, even under a known key's name", async () => {
    const w = world(() => keySet(current))
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(stranger), w.opts))).toBe('invalid')
  })

  it('refuses any algorithm but ES256', async () => {
    const w = world(() => keySet(current))
    const secret = new TextEncoder().encode('a-shared-secret-of-thirty-two-bytes!')
    const hs256 = await new SignJWT({ iss: 'privy.io', aud: appId, sub: userId, iat: NOW - 10, exp: NOW + 3_590, linked_accounts: '[]' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .sign(secret)
    expect(await refusal(verifyPrivyIdentityToken(hs256, w.opts))).toBe('invalid')
    const [head, body] = (await tokenFrom(current)).split('.')
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${body}.${'A'.repeat(86)}`
    expect(await refusal(verifyPrivyIdentityToken(unsigned, w.opts))).toBe('invalid')
    expect(head).toBeDefined()
  })

  it('refuses a token whose claims were changed after signing', async () => {
    const w = world(() => keySet(current))
    const [head, , signature] = (await tokenFrom(current)).split('.')
    const forged = Buffer.from(JSON.stringify({ iss: 'privy.io', aud: appId, sub: 'did:privy:someoneelse', iat: NOW - 10, exp: NOW + 3_590, linked_accounts: '[]' })).toString('base64url')
    expect(await refusal(verifyPrivyIdentityToken(`${head}.${forged}.${signature}`, w.opts))).toBe('invalid')
  })

  it.each([
    ['another issuer', { iss: 'privy.io.evil.example' }],
    ['no issuer', { iss: undefined }],
    ['another app', { aud: 'b2b2b2b2b2b2b2b2b2b2b2b2c' }],
    ['a list of apps that includes ours', { aud: [appId, 'b2b2b2b2b2b2b2b2b2b2b2b2c'] }],
    ['no audience', { aud: undefined }],
    ['no expiry', { exp: undefined }],
    ['no issue time', { iat: undefined }],
    ['no subject', { sub: undefined }],
    ['a text issue time', { iat: String(NOW - 10) }],
  ])("refuses a correctly signed token with %s as 'invalid'", async (_, claims) => {
    const w = world(() => keySet(current))
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current, claims), w.opts))).toBe('invalid')
  })

  it("refuses a token expired by more than 60 seconds as 'expired', and takes one inside that slack", async () => {
    const w = world(() => keySet(current))
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current, { exp: NOW - 61 }), w.opts))).toBe('expired')
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current, { exp: NOW - 59 }), w.opts))).toBe('resolved')
  })

  it('refuses a guest account, and takes an account marked as not a guest', async () => {
    const w = world(() => keySet(current))
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current, { guest: 't' }), w.opts))).toBe('guest_account')
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current, { guest: true }), w.opts))).toBe('guest_account')
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current, { guest: 'f' }), w.opts))).toBe('resolved')
  })

  it.each([
    ['an email address as the subject', { sub: 'ana.lopez@example.com' }],
    ['a subject that is not a Privy user id', { sub: 'did:privy:ab-cd' }],
    ['a subject with no id after the prefix', { sub: 'did:privy:' }],
    ['a fractional issue time', { iat: NOW - 10.5 }],
    ['no linked accounts', { linked_accounts: undefined }],
    ['linked accounts that are a list, not a string', { linked_accounts: accounts }],
    ['linked accounts that are not JSON', { linked_accounts: 'not json' }],
    ['linked accounts that are not a list', { linked_accounts: '{"type":"email"}' }],
    ['65 linked accounts', { linked_accounts: JSON.stringify(Array.from({ length: 65 }, () => ({ type: 'email' }))) }],
  ])("reads a verified token with %s as 'bad_claims'", async (_, claims) => {
    const w = world(() => keySet(current))
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current, claims), w.opts))).toBe('bad_claims')
  })

  it('hands the linked accounts back unparsed, 64 of them at most', async () => {
    const w = world(() => keySet(current))
    const many = Array.from({ length: 64 }, (_, i) => ({ type: 'x', n: i }))
    const identity = await verifyPrivyIdentityToken(await tokenFrom(current, { linked_accounts: JSON.stringify(many) }), w.opts)
    expect(identity.linkedAccounts).toEqual(many)
  })

  it("refuses a string that is not a token as 'malformed' before any request", async () => {
    const w = world(() => keySet(current))
    const good = await tokenFrom(current)
    for (const bad of ['', 'a.b', 'a.b.c.d', `${good} `, `${good}=`, `a.b.${'c'.repeat(4_093)}`, 42, undefined, null]) {
      expect(await refusal(verifyPrivyIdentityToken(bad as string, w.opts))).toBe('malformed')
    }
    expect(w.calls).toHaveLength(0)
  })

  it("refuses unusable settings as 'bad_config' before any request", async () => {
    const w = world(() => keySet(current))
    const good = await tokenFrom(current)
    const bad: PrivyVerifyOptions[] = [
      { ...w.opts, appId: 'short' },
      { ...w.opts, appId: `${appId}c` },
      { ...w.opts, appId: 42 as unknown as string },
      { ...w.opts, jwksUrl: 'http://keys.example.test/jwks.json' },
      { ...w.opts, jwksUrl: 'not a url' },
      { ...w.opts, jwksUrl: 'https://user:pass@keys.example.test/jwks.json' },
      { ...w.opts, now: () => Number.NaN },
    ]
    for (const opts of bad) expect(await refusal(verifyPrivyIdentityToken(good, opts))).toBe('bad_config')
    expect(w.calls).toHaveLength(0)
  })
})

describe("Privy's key set", () => {
  it.each([
    ['a server error', () => new Response('unavailable', { status: 503 })],
    ['a redirect answer', () => new Response('', { status: 302, headers: { location: 'https://evil.example/jwks.json' } })],
    ['a body that is not JSON', () => 'not json'],
    ['no keys', () => '{"keys":[]}'],
    ['a body over 16,384 characters', () => JSON.stringify({ keys: [], pad: 'a'.repeat(16_384) })],
    ['only an RSA key', () => JSON.stringify({ keys: [{ kty: 'RSA', kid: 'r', alg: 'RS256' }] })],
    ['only a key on another curve', () => JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-384', x: 'AA', y: 'AA' }] })],
    ['only an encryption key', () => JSON.stringify({ keys: [{ ...current.jwk, use: 'enc' }] })],
  ])("is 'keys_unavailable' for %s", async (_, body) => {
    const w = world(body as () => Body)
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current), w.opts))).toBe('keys_unavailable')
  })

  it("is 'keys_unavailable' when the request fails, and the next token tries again instead of waiting out the cache", async () => {
    let up = false
    const w = world(() => {
      if (!up) throw new Error('socket hang up')
      return keySet(current)
    })
    const token = await tokenFrom(current)
    expect(await refusal(verifyPrivyIdentityToken(token, w.opts))).toBe('keys_unavailable')
    up = true
    expect(await refusal(verifyPrivyIdentityToken(token, w.opts))).toBe('resolved')
    expect(w.calls).toHaveLength(2)
  })

  it('is fetched once for many tokens, and again after ten minutes', async () => {
    const w = world(() => keySet(current))
    const token = await tokenFrom(current, { exp: NOW + 7_200 })
    await Promise.all([verifyPrivyIdentityToken(token, w.opts), verifyPrivyIdentityToken(token, w.opts)])
    await verifyPrivyIdentityToken(token, w.opts)
    expect(w.calls).toHaveLength(1)
    w.advance(10 * 60 * 1000 - 1)
    await verifyPrivyIdentityToken(token, w.opts)
    expect(w.calls).toHaveLength(1)
    w.advance(1)
    await verifyPrivyIdentityToken(token, w.opts)
    expect(w.calls).toHaveLength(2)
  })

  it('ignores any private part a key set carries', async () => {
    const withPrivatePart = JSON.stringify({ keys: [{ ...current.jwk, d: 'c2VjcmV0LXNjYWxhci10aGF0LW11c3QtYmUtZHJvcHBlZA' }] })
    const w = world(() => withPrivatePart)
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(current), w.opts))).toBe('resolved')
  })

  it('a rotated key is picked up by one refetch, at most once a minute, and made-up key names cost no requests', async () => {
    let served = keySet(current)
    const w = world(() => served)
    const oldToken = await tokenFrom(current, { exp: NOW + 7_200 })
    const newToken = await tokenFrom(next, { exp: NOW + 7_200 })
    await verifyPrivyIdentityToken(oldToken, w.opts)
    served = keySet(current, next)

    // Inside the first minute the cached set is final: a token naming an unknown key is refused with no request.
    expect(await refusal(verifyPrivyIdentityToken(newToken, w.opts))).toBe('invalid')
    for (let i = 0; i < 5; i += 1) expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(stranger, {}, { kid: `made-up-${i}` }), w.opts))).toBe('invalid')
    expect(w.calls).toHaveLength(1)

    w.advance(60_000)
    expect(await refusal(verifyPrivyIdentityToken(newToken, w.opts))).toBe('resolved')
    expect(w.calls).toHaveLength(2)
    expect(await refusal(verifyPrivyIdentityToken(oldToken, w.opts))).toBe('resolved')
    expect(w.calls).toHaveLength(2)
  })

  it('keeps the keys that still work when a refetch for an unknown key fails', async () => {
    let up = true
    const w = world(() => {
      if (!up) throw new Error('socket hang up')
      return keySet(current)
    })
    const oldToken = await tokenFrom(current, { exp: NOW + 7_200 })
    await verifyPrivyIdentityToken(oldToken, w.opts)
    up = false
    w.advance(60_000)
    expect(await refusal(verifyPrivyIdentityToken(await tokenFrom(next), w.opts))).toBe('invalid')
    expect(w.calls).toHaveLength(2)
    expect(await refusal(verifyPrivyIdentityToken(oldToken, w.opts))).toBe('resolved')
  })
})

describe('loadPrivyKeys', () => {
  it('loads the key set once, and the first token then needs no request', async () => {
    const w = world(() => keySet(current))
    await loadPrivyKeys(w.opts)
    await verifyPrivyIdentityToken(await tokenFrom(current), w.opts)
    expect(w.calls).toHaveLength(1)
  })

  it("rejects with 'keys_unavailable' when the set cannot be loaded, and 'bad_config' for an app id that is not one", async () => {
    const down = world(() => new Response('no such app', { status: 404 }))
    expect(await refusal(loadPrivyKeys(down.opts))).toBe('keys_unavailable')
    expect(await refusal(loadPrivyKeys({ ...down.opts, appId: 'not-an-app-id' }))).toBe('bad_config')
  })

  it('never puts the token, a claim or a reply into an error', async () => {
    const w = world(() => keySet(current))
    const token = await tokenFrom(stranger)
    try {
      await verifyPrivyIdentityToken(token, w.opts)
      throw new Error('a forged token was accepted')
    } catch (error) {
      expect(error).toBeInstanceOf(PrivyTokenError)
      const text = `${(error as Error).message} ${String((error as Error).cause)} ${(error as Error).stack}`
      expect(text).not.toContain(token)
      expect(text).not.toContain(userId)
      expect((error as Error).cause).toBeUndefined()
    }
  })
})
