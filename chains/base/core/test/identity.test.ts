// Not covered here: Privy's real tokens and keys. A fake verifier stands in for the signature check, so this
// file proves how identity.ts reads every answer and failure; privy.test.ts proves the signature check itself
// with real ES256 keys, and prove-identity loads our app's real keys from Privy. loadIdentityEnv's tests live
// here because the sign-in check is its only user.
import { getAddress } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadIdentityEnv } from '../src/env.ts'
import {
  MAX_IDENTITY_TOKEN_LENGTH,
  MAX_SIGN_IN_WALLETS,
  MAX_TOKEN_AGE_SECONDS,
  MIN_IDENTITY_TOKEN_LENGTH,
  SIGN_IN_TIMEOUT_MS,
  TOKEN_EXPIRY_GRACE_SECONDS,
  checkSignIn,
  emailHash,
  identityHash,
  makePrivyVerifier,
  tokenLooksValid,
  type SignInVerifier,
} from '../src/identity.ts'
import { PrivyTokenError, type PrivyIdentity, type PrivyTokenRefusal } from '../src/privy.ts'

// Every string handed to an HMAC in this file is recorded, so a test can show what the hash was made from.
const { hmacInputs } = vi.hoisted(() => ({ hmacInputs: [] as string[] }))
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>()
  const recording = ((...args: Parameters<typeof real.createHmac>) => {
    const hmac = real.createHmac(...args)
    const update = hmac.update.bind(hmac) as (data: string, encoding: 'utf8') => typeof hmac
    hmac.update = ((data: string, encoding: 'utf8') => {
      hmacInputs.push(String(data))
      return update(data, encoding)
    }) as typeof hmac.update
    return hmac
  }) as typeof real.createHmac
  return { ...real, createHmac: recording }
})

const appId = 'a1a1a1a1a1a1a1a1a1a1a1a1b'
const hashKey = `0x${'5e'.repeat(32)}` as const
const goodEnv = { NEXT_PUBLIC_PRIVY_APP_ID: appId, IDENTITY_HASH_KEY: hashKey }

function envMessage(source: Record<string, string | undefined>): string {
  try {
    loadIdentityEnv(source)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('loadIdentityEnv accepted a bad environment')
}

describe('loadIdentityEnv', () => {
  it('returns the two values, frozen', () => {
    const env = loadIdentityEnv({ ...goodEnv, OTHER: 'x' })
    expect(env).toEqual(goodEnv)
    expect(Object.isFrozen(env)).toBe(true)
  })

  it('names every missing variable, empty counting as missing', () => {
    expect(envMessage({ IDENTITY_HASH_KEY: '' })).toBe('Environment variables missing NEXT_PUBLIC_PRIVY_APP_ID, IDENTITY_HASH_KEY.')
  })

  it('refuses a short or unprefixed hashing key by name, never printing any value', () => {
    for (const bad of [`0x${'5e'.repeat(31)}`, '5e'.repeat(32)]) {
      const message = envMessage({ ...goodEnv, IDENTITY_HASH_KEY: bad })
      expect(message).toBe('Environment variables malformed IDENTITY_HASH_KEY.')
      expect(message).not.toContain(bad)
    }
  })

  it.each([
    ['24 characters', appId.slice(1)],
    ['26 characters', `${appId}c`],
    ['a dash', `${appId.slice(0, 24)}-`],
    ['a space', `${appId.slice(0, 24)} `],
  ])('refuses an app id that is not exactly 25 letters and digits: %s', (_, bad) => {
    expect(envMessage({ ...goodEnv, NEXT_PUBLIC_PRIVY_APP_ID: bad })).toBe('Environment variables malformed NEXT_PUBLIC_PRIVY_APP_ID.')
  })
})

const userId = 'did:privy:cm3np8xq2000008l4h7k2d9fz'
const email = 'ana.lopez@example.com'
const googleSub = '108234567890123456789'
const wallet = '0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b'
const secondWallet = '0x00000000000000000000000000000000000c0ffe'
const outsideWallet = '0x1111111111111111111111111111111111111111'
// Well formed, never valid: three base64url parts.
const token = 'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJlLW5vdC1yZWFs'

const embedded = (address: unknown, chain = 'ethereum') => ({ type: 'wallet', address, chain_type: chain, wallet_client_type: 'privy', connector_type: 'embedded' })
const outside = (address: unknown) => ({ type: 'wallet', address, chain_type: 'ethereum', wallet_client_type: 'metamask', connector_type: 'injected' })
const emailAccount = (address: unknown = email) => ({ type: 'email', address })
const googleAccount = (over: Record<string, unknown> = {}) => ({ type: 'google_oauth', subject: googleSub, email, name: 'Ana', ...over })

function identity(over: Record<string, unknown> = {}): PrivyIdentity {
  return { userId, issuedAt: Math.floor(Date.now() / 1000) - 30, linkedAccounts: [emailAccount(), embedded(wallet)], ...over } as PrivyIdentity
}
const withAccounts = (...linkedAccounts: unknown[]) => identity({ linkedAccounts })

function fakePrivy(answer: () => Promise<unknown>): { privy: SignInVerifier; calls: string[] } {
  const calls: string[] = []
  const verifyIdentityToken = async (sent: string) => {
    calls.push(sent)
    return (await answer()) as PrivyIdentity
  }
  return { calls, privy: { verifyIdentityToken } }
}

const answering = (reply: unknown) => fakePrivy(async () => reply)
const throwing = (failure: unknown) =>
  fakePrivy(async () => {
    throw failure
  })
const refused = (reason: string) => ({ kind: 'refuse', reason })

async function webCryptoHmac(key: string, message: string): Promise<string> {
  const raw = Buffer.from(key.slice(2), 'hex')
  const cryptoKey = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message))
  return `0x${Buffer.from(mac).toString('hex')}`
}

describe('identityHash', () => {
  it('is HMAC-SHA256 of moi:v1:<provider>:<user id> under the key, checked against WebCrypto', async () => {
    expect(identityHash(hashKey, 'email', userId)).toBe(await webCryptoHmac(hashKey, `moi:v1:email:${userId}`))
    expect(identityHash(hashKey, 'email', userId)).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it('separates providers and keys', () => {
    const base = identityHash(hashKey, 'email', userId)
    expect(identityHash(hashKey, 'google', userId)).not.toBe(base)
    expect(identityHash(`0x${'6f'.repeat(32)}`, 'email', userId)).not.toBe(base)
  })

  it('refuses an email address, or anything else that is not a Privy user id, as the subject', () => {
    const notIds = [email, '', 'cm3np8xq2000008l4h7k2d9fz', 'did:privy:', `did:privy:${'a'.repeat(129)}`, 'did:privy:ab-cd', 'did:privy:ab.cd', 'did:other:abc']
    for (const subject of notIds) {
      expect(() => identityHash(hashKey, 'email', subject)).toThrow(TypeError)
    }
  })

  it('refuses a malformed key or an unknown provider', () => {
    expect(() => identityHash(`0x${'5e'.repeat(31)}`, 'email', userId)).toThrow(TypeError)
    expect(() => identityHash(hashKey, 'apple' as 'email', userId)).toThrow(TypeError)
  })
})

describe('emailHash', () => {
  it('is HMAC-SHA256 of moi:v1:mailbox:<normalized address> under the key, checked against WebCrypto', async () => {
    expect(emailHash(hashKey, email)).toBe(await webCryptoHmac(hashKey, `moi:v1:mailbox:${email}`))
    expect(emailHash(hashKey, email)).not.toBe(identityHash(hashKey, 'email', userId))
  })

  it.each([
    ['letter case and a +tag', 'Ana.Lopez+drops@EXAMPLE.com', email],
    ['one trailing dot on the domain', 'ana.lopez@example.com.', email],
    ['Gmail dots and a +tag', 'A.n.a+x@gmail.com', 'ana@gmail.com'],
    ['googlemail.com as gmail.com', 'ana@GoogleMail.com', 'ana@gmail.com'],
    ['a Unicode domain and its ASCII form', 'x@bücher.example', 'x@xn--bcher-kva.example'],
    ['fullwidth letters', 'ａｎａ@example.com', 'ana@example.com'],
  ])('one hash for %s', (_, spelling, canonical) => {
    expect(emailHash(hashKey, spelling)).toBe(emailHash(hashKey, canonical))
  })

  it('keeps dots outside Gmail, and separate mailboxes separate', () => {
    expect(emailHash(hashKey, 'a.b@example.com')).not.toBe(emailHash(hashKey, 'ab@example.com'))
    expect(emailHash(hashKey, 'ana@example.com')).not.toBe(emailHash(hashKey, 'ana@example.org'))
  })

  it.each(['', 'ana', '@example.com', 'ana@', 'a b@example.com', 'ana@exa mple.com', 'ana@example.com/evil', 'ana@[1.2.3.4]', 'ana@localhost', `${'a'.repeat(250)}@x.io`])(
    'throws on %j, which is not one email address',
    (bad) => {
      expect(() => emailHash(hashKey, bad)).toThrow(TypeError)
    },
  )
})

// A compact JWT of exactly `length` characters, its signature part padded out with base64url characters.
function jwtOfLength(length: number, header: object = { alg: 'ES256', typ: 'JWT' }, claims: object = { sub: 'test' }): string {
  const head = `${b64(header)}.${b64(claims)}.`
  return `${head}${'s'.repeat(length - head.length)}`
}
const b64 = (value: object | string) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')

describe('tokenLooksValid', () => {
  it('passes a compact JWT with a JSON header naming an algorithm, from 64 to 4,096 characters', () => {
    expect(tokenLooksValid(token)).toBe(true)
    expect(tokenLooksValid(jwtOfLength(MIN_IDENTITY_TOKEN_LENGTH))).toBe(true)
    expect(tokenLooksValid(jwtOfLength(MAX_IDENTITY_TOKEN_LENGTH))).toBe(true)
    const exp = Math.floor(Date.now() / 1000) + 900
    expect(tokenLooksValid(jwtOfLength(100, { alg: 'RS256', kid: 'k1' }, { iss: 'x', exp, iat: exp - 900 }))).toBe(true)
  })

  it('refuses a token whose exp is more than 60 s past by the server clock, and passes one at 60 s or with no exp', () => {
    vi.useFakeTimers()
    try {
      const now = 1_800_000_000
      vi.setSystemTime(now * 1000)
      const withExp = (exp: unknown) => jwtOfLength(120, { alg: 'ES256', typ: 'JWT' }, { sub: 'test', exp })
      expect(TOKEN_EXPIRY_GRACE_SECONDS).toBe(60)
      for (const live of [now + 900, now, now - 60, now - 59.5]) expect(tokenLooksValid(withExp(live))).toBe(true)
      for (const dead of [now - 61, now - 60.5, 1, 0]) expect(tokenLooksValid(withExp(dead))).toBe(false)
      for (const malformed of [String(now + 900), null, [now + 900], { at: now }]) expect(tokenLooksValid(withExp(malformed))).toBe(false)
      expect(tokenLooksValid(jwtOfLength(120))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses an empty or missing token, one outside 64 to 4,096 characters, and any character outside base64url', () => {
    const outside = [`${token} `, `${token}=`, token.replace('.', '+'), `${token}/`, token.replace('e', 'é')]
    for (const bad of ['', undefined, null, 42, jwtOfLength(MIN_IDENTITY_TOKEN_LENGTH - 1), jwtOfLength(MAX_IDENTITY_TOKEN_LENGTH + 1), ...outside]) {
      expect(tokenLooksValid(bad)).toBe(false)
    }
  })

  it('refuses anything that is not three parts with a JSON header naming a real algorithm and JSON claims', () => {
    const signature = 's'.repeat(86)
    const bad = [
      'a'.repeat(MAX_IDENTITY_TOKEN_LENGTH),
      `${b64({ alg: 'ES256' })}.${b64({ sub: 'x' })}.${signature}.${signature}`,
      `${b64({ alg: 'ES256' })}.${b64({ sub: 'x' })}`.padEnd(80, 'A'),
      `${b64({ alg: 'ES256' })}..${signature}`,
      `${b64('not json')}.${b64({ sub: 'x' })}.${signature}`,
      `${b64({ typ: 'JWT' })}.${b64({ sub: 'x' })}.${signature}`,
      `${b64({ alg: '' })}.${b64({ sub: 'x' })}.${signature}`,
      `${b64({ alg: 'none' })}.${b64({ sub: 'x' })}.${signature}`,
      `${b64({ alg: 'NONE' })}.${b64({ sub: 'x' })}.${signature}`,
      `${b64({ alg: 7 })}.${b64({ sub: 'x' })}.${signature}`,
      `${b64(['alg'])}.${b64({ sub: 'x' })}.${signature}`,
      `${b64({ alg: 'ES256' })}.${b64('[1,2]')}.${signature}`,
      `${b64({ alg: 'ES256' })}.${b64({ sub: 'x' })}.${'s'.repeat(85)}`,
    ]
    for (const shape of bad) expect(tokenLooksValid(shape)).toBe(false)
  })
})

describe('checkSignIn', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('accepts an email sign-in: the identity is the user id alone, and the mailbox is only ever hashed', async () => {
    const { privy, calls } = answering(withAccounts(emailAccount('Ana.Lopez+x@Example.com'), embedded(wallet)))
    hmacInputs.length = 0
    const result = await checkSignIn({ privy, identityHashKey: hashKey }, token)
    expect(result).toEqual({
      kind: 'ok',
      identityHash: identityHash(hashKey, 'email', userId),
      emailHash: emailHash(hashKey, email),
      provider: 'email',
      wallets: [getAddress(wallet)],
    })
    expect(calls).toEqual([token])
    expect(hmacInputs.slice(0, 2)).toEqual([`moi:v1:email:${userId}`, `moi:v1:mailbox:${email}`])
    expect(JSON.stringify(result)).not.toContain('@')
    expect(Object.isFrozen(result)).toBe(true)
  })

  it('accepts a Google sign-in, keyed on the user id, not the Google subject; an email Google does not verify is never hashed', async () => {
    const { privy } = answering(withAccounts(googleAccount(), embedded(wallet)))
    hmacInputs.length = 0
    const result = await checkSignIn({ privy, identityHashKey: hashKey }, token)
    expect(result).toEqual({ kind: 'ok', identityHash: identityHash(hashKey, 'google', userId), provider: 'google', wallets: [getAddress(wallet)] })
    expect(hmacInputs[0]).toBe(`moi:v1:google:${userId}`)
    expect(hmacInputs.some((input) => input.includes('mailbox'))).toBe(false)
    expect(hmacInputs.some((input) => input.includes(googleSub))).toBe(false)
  })

  it('a Google sign-in on a Gmail address is hashed as that mailbox, the same hash an email sign-in on it gets', async () => {
    const byGoogle = await checkSignIn(
      { privy: answering(withAccounts(googleAccount({ email: 'Ana.Lopez@googlemail.com' }), embedded(wallet))).privy, identityHashKey: hashKey },
      token,
    )
    const byEmail = await checkSignIn(
      { privy: answering(withAccounts(emailAccount('analopez+gifts@gmail.com'), embedded(wallet))).privy, identityHashKey: hashKey },
      token,
    )
    expect(byGoogle).toMatchObject({ kind: 'ok', provider: 'google', emailHash: emailHash(hashKey, 'analopez@gmail.com') })
    expect(byEmail).toMatchObject({ kind: 'ok', provider: 'email', emailHash: emailHash(hashKey, 'analopez@gmail.com') })
  })

  it.each(['ana@example.com', 'ana@gmail.com.example', 'ana@notgmail.com', 'ana@gmail.co', 'ana@mail.google.com'])(
    'a Google sign-in naming %s, which is not a Gmail mailbox, has no email hash',
    async (address) => {
      const { privy } = answering(withAccounts(googleAccount({ email: address }), embedded(wallet)))
      const result = await checkSignIn({ privy, identityHashKey: hashKey }, token)
      expect(result).toMatchObject({ kind: 'ok', provider: 'google' })
      expect(result).not.toHaveProperty('emailHash')
    },
  )

  it('a Google sign-in whose token carried no email has no email hash', async () => {
    for (const missing of [undefined, null]) {
      const { privy } = answering(withAccounts(googleAccount({ email: missing }), embedded(wallet)))
      const result = await checkSignIn({ privy, identityHashKey: hashKey }, token)
      expect(result).toMatchObject({ kind: 'ok', provider: 'google' })
      expect(result).not.toHaveProperty('emailHash')
    }
  })

  it("reads an email sign-in without an address, or any address that is not one, as 'upstream_error'", async () => {
    for (const method of [{ type: 'email' }, emailAccount('not an address'), emailAccount(42), googleAccount({ email: 42 }), googleAccount({ email: 'a b@x.io' })]) {
      const { privy } = answering(withAccounts(method, embedded(wallet)))
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('upstream_error'))
    }
  })

  it('returns every embedded Ethereum wallet checksummed, without repeats, and skips smart wallets and other chains', async () => {
    const accounts = [
      emailAccount(),
      embedded(wallet),
      embedded(getAddress(wallet)),
      { type: 'smart_wallet', address: outsideWallet, smart_wallet_type: 'safe' },
      embedded('7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV', 'solana'),
      embedded(secondWallet),
    ]
    const { privy } = answering(withAccounts(...accounts))
    const result = await checkSignIn({ privy, identityHashKey: hashKey }, token)
    expect(result).toMatchObject({ kind: 'ok', wallets: [getAddress(wallet), getAddress(secondWallet)] })
  })

  it("refuses a missing token as 'no_token' without verifying anything", async () => {
    const { privy, calls } = answering(identity())
    for (const missing of ['', undefined, null, 42]) {
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, missing as string)).toEqual(refused('no_token'))
    }
    expect(calls).toEqual([])
  })

  it("refuses a token over 4,096 characters as 'invalid_token' without verifying it", async () => {
    const { privy, calls } = answering(identity())
    expect(await checkSignIn({ privy, identityHashKey: hashKey }, jwtOfLength(MAX_IDENTITY_TOKEN_LENGTH + 1))).toEqual(refused('invalid_token'))
    expect(calls).toEqual([])
    await checkSignIn({ privy, identityHashKey: hashKey }, jwtOfLength(MAX_IDENTITY_TOKEN_LENGTH))
    expect(calls).toHaveLength(1)
  })

  it("refuses anything that is not a compact JWT as 'invalid_token' without verifying it", async () => {
    const { privy, calls } = answering(identity())
    const malformed = [`${token} `, `${token}=`, 'a+b.c/d', `${token}\n`, 'a"b', 'töken', 'a.b;c', 'a'.repeat(200), jwtOfLength(63)]
    for (const bad of malformed) {
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, bad)).toEqual(refused('invalid_token'))
    }
    expect(calls).toEqual([])
  })

  it.each(['malformed', 'invalid', 'expired', 'guest_account'] as PrivyTokenRefusal[])("reads a token Privy's keys refuse (%s) as 'invalid_token'", async (kind) => {
    const { privy } = throwing(new PrivyTokenError(kind))
    expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('invalid_token'))
  })

  it.each(['keys_unavailable', 'bad_config', 'bad_claims'] as PrivyTokenRefusal[])("reads a failure that is ours or Privy's (%s) as 'upstream_error'", async (kind) => {
    const { privy } = throwing(new PrivyTokenError(kind))
    expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('upstream_error'))
  })

  it("reads any other throw as 'upstream_error', even one that copies a refusal's kind", async () => {
    const lookalike = Object.assign(new Error('refused'), { name: 'PrivyTokenError', kind: 'invalid' })
    for (const failure of [new Error('boom'), 'a string', undefined, lookalike]) {
      const { privy } = throwing(failure)
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('upstream_error'))
    }
  })

  it("gives up after the time limit with 'upstream_error'", async () => {
    vi.useFakeTimers()
    const { privy } = fakePrivy(() => new Promise(() => {}))
    const pending = checkSignIn({ privy, identityHashKey: hashKey }, token)
    await vi.advanceTimersByTimeAsync(SIGN_IN_TIMEOUT_MS)
    expect(await pending).toEqual(refused('upstream_error'))
  })

  it('accepts a token up to an hour old and up to a minute ahead of this clock, and nothing outside that', async () => {
    vi.useFakeTimers()
    const now = 1_800_000_000
    vi.setSystemTime(now * 1000)
    expect([MAX_TOKEN_AGE_SECONDS, TOKEN_EXPIRY_GRACE_SECONDS]).toEqual([3_600, 60])
    const at = async (issuedAt: number) => (await checkSignIn({ privy: answering(identity({ issuedAt })).privy, identityHashKey: hashKey }, token)).kind
    for (const fresh of [now, now - 1, now - 3_600, now + 60]) expect(await at(fresh)).toBe('ok')
    for (const stale of [now - 3_601, now - 36_000, now + 61, 1]) {
      const { privy } = answering(identity({ issuedAt: stale }))
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('invalid_token'))
    }
  })

  it("refuses an account without an embedded Ethereum wallet as 'no_wallet'", async () => {
    for (const accounts of [[emailAccount()], [emailAccount(), { type: 'smart_wallet', address: outsideWallet }], [googleAccount(), embedded('So1ana', 'solana')]]) {
      const { privy } = answering(withAccounts(...accounts))
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('no_wallet'))
    }
  })

  it("reads an answer that does not parse as 'upstream_error'", async () => {
    const tooMany = Array.from({ length: MAX_SIGN_IN_WALLETS + 1 }, (_, i) => embedded(`0x${(i + 1).toString(16).padStart(40, '0')}`))
    const unreadable: unknown[] = [
      null,
      undefined,
      'a string',
      identity({ userId: email }),
      identity({ userId: 'cm3np8xq2000008l4h7k2d9fz' }),
      identity({ userId: 42 }),
      identity({ issuedAt: '1800000000' }),
      identity({ issuedAt: 1_800_000_000.5 }),
      identity({ issuedAt: undefined }),
      identity({ linkedAccounts: 'not a list' }),
      identity({ linkedAccounts: undefined }),
      withAccounts(emailAccount(), 'not an object'),
      withAccounts(emailAccount(), null),
      withAccounts(emailAccount(), [embedded(wallet)]),
      withAccounts(emailAccount(), { address: wallet }),
      withAccounts(emailAccount(), { type: '' }),
      withAccounts(emailAccount(), { type: 7 }),
      withAccounts(emailAccount(), embedded('0x1234')),
      withAccounts(emailAccount(), embedded(42)),
      withAccounts(emailAccount(), embedded('0x0000000000000000000000000000000000000000')),
      withAccounts(emailAccount(), ...tooMany),
    ]
    for (const reply of unreadable) {
      const { privy } = answering(reply)
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('upstream_error'))
    }
    const atLimit = withAccounts(emailAccount(), ...tooMany.slice(1))
    expect((await checkSignIn({ privy: answering(atLimit).privy, identityHashKey: hashKey }, token)).kind).toBe('ok')
  })

  it("refuses an account with no method, or one method that is neither email nor Google, as 'invalid_token'", async () => {
    const lone = [{ type: 'phone', number: '+15555550100' }, { type: 'passkey', credential_id: 'c' }, { type: 'farcaster', fid: 1 }, { type: 'twitter_oauth', subject: 's' }, { type: 'custom_auth', custom_user_id: 'u' }, outside(outsideWallet)]
    for (const method of lone) {
      const { privy } = answering(withAccounts(method, embedded(wallet)))
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('invalid_token'))
    }
    expect(await checkSignIn({ privy: answering(withAccounts(embedded(wallet))).privy, identityHashKey: hashKey }, token)).toEqual(refused('invalid_token'))
    expect(await checkSignIn({ privy: answering(withAccounts()).privy, identityHashKey: hashKey }, token)).toEqual(refused('invalid_token'))
  })

  it("refuses an account with linked sign-in methods as 'linked_account', whatever the methods are", async () => {
    const linked = [
      [emailAccount(), googleAccount()],
      [emailAccount(), emailAccount('second@example.com')],
      [googleAccount(), { type: 'phone', number: '+15555550100' }],
      [emailAccount(), outside(outsideWallet)],
      [emailAccount(), { type: 'wallet', address: outsideWallet, chain_type: 'ethereum' }],
      [emailAccount(), { type: 'something_new' }],
      [{ type: 'phone', number: '+15555550100' }, { type: 'passkey', credential_id: 'c' }],
    ]
    for (const methods of linked) {
      const { privy } = answering(withAccounts(...methods, embedded(wallet)))
      expect(await checkSignIn({ privy, identityHashKey: hashKey }, token)).toEqual(refused('linked_account'))
    }
  })

  it('throws on a malformed hashing key before verifying anything', async () => {
    const { privy, calls } = answering(identity())
    await expect(checkSignIn({ privy, identityHashKey: `0x${'5e'.repeat(31)}` }, token)).rejects.toThrow(TypeError)
    expect(calls).toEqual([])
  })
})

describe('makePrivyVerifier', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('builds the verifier from the app id without making a request, and refuses a malformed token before any', async () => {
    const fetched = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetched)
    const verifier = makePrivyVerifier(goodEnv)
    expect(Object.isFrozen(verifier)).toBe(true)
    await expect(verifier.verifyIdentityToken('not a token')).rejects.toMatchObject({ name: 'PrivyTokenError', kind: 'malformed' })
    expect(fetched).not.toHaveBeenCalled()
  })

  it("asks Privy for our app's keys, at Privy's own address, when a well-formed token arrives", async () => {
    const fetched = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('unavailable', { status: 503 }))
    vi.stubGlobal('fetch', fetched)
    await expect(makePrivyVerifier(goodEnv).verifyIdentityToken(token)).rejects.toMatchObject({ kind: 'keys_unavailable' })
    expect(fetched).toHaveBeenCalledTimes(1)
    expect(fetched.mock.calls[0]?.[0]).toBe(`https://api.privy.io/v1/apps/${appId}/jwks.json`)
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'error' })
  })

  it('refuses an app id that is not 25 letters and digits', async () => {
    const verifier = makePrivyVerifier({ NEXT_PUBLIC_PRIVY_APP_ID: 'short' })
    await expect(verifier.verifyIdentityToken(token)).rejects.toMatchObject({ kind: 'bad_config' })
  })
})
