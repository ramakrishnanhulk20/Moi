import { createLocalJWKSet, errors as joseErrors, jwtVerify, type JWK, type JWTPayload, type JWTVerifyGetKey } from 'jose'
import { z } from 'zod'

/** Every reason a Privy identity token is refused. The message for each is fixed text. */
export type PrivyTokenRefusal =
  | 'bad_config'
  | 'malformed'
  | 'keys_unavailable'
  | 'expired'
  | 'invalid'
  | 'bad_claims'
  | 'guest_account'

const MESSAGES: Readonly<Record<PrivyTokenRefusal, string>> = {
  bad_config: 'The Privy app id or key set address is not usable.',
  malformed: 'The identity token is not a well-formed token.',
  keys_unavailable: "Privy's signing keys could not be loaded.",
  expired: 'The identity token has expired.',
  invalid: 'The identity token did not verify.',
  bad_claims: "The identity token's user data is not readable.",
  guest_account: 'Guest accounts cannot sign in.',
}

/**
 * Thrown for every refusal. The message is fixed per kind and never carries the token, its claims or any text
 * from Privy (standard 3), and no underlying error is attached as a cause for the same reason.
 */
export class PrivyTokenError extends Error {
  readonly kind: PrivyTokenRefusal
  constructor(kind: PrivyTokenRefusal) {
    super(MESSAGES[kind])
    this.name = 'PrivyTokenError'
    this.kind = kind
  }
}

/** What a verified identity token says. `linkedAccounts` is unparsed: identity.ts is its one parser. */
export type PrivyIdentity = Readonly<{
  /** The Privy user id, `did:privy:` and letters or digits. */
  userId: string
  /** When Privy issued the token, in seconds since 1970. */
  issuedAt: number
  linkedAccounts: readonly unknown[]
}>

/** `now` returns milliseconds since 1970 (Date.now by default). */
export type PrivyVerifyOptions = Readonly<{ appId: string; jwksUrl?: string; now?: () => number; fetchImpl?: typeof fetch }>

// From Privy's docs (identity tokens, tokens): ES256 only, issuer "privy.io", audience the app id.
const ALGORITHM = 'ES256'
const ISSUER = 'privy.io'
const CLOCK_SKEW_SECONDS = 60
const KEY_CACHE_MS = 10 * 60 * 1000
const KEY_REFETCH_MIN_MS = 60 * 1000
const KEY_FETCH_TIMEOUT_MS = 5_000
// Privy's key set is two P-256 keys in about 420 bytes. Anything far larger is not Privy's.
const MAX_KEY_SET_BYTES = 16_384
const MAX_KEY_SET_URLS = 16
const MAX_TOKEN_CHARS = 4_096
const MAX_LINKED_ACCOUNTS = 64

/** A Privy app id as the dashboard shows it: exactly 25 letters and digits. */
export const PRIVY_APP_ID = /^[A-Za-z0-9]{25}$/
const JWT_TEXT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
/** A Privy user id. It has no "@" and no ".", so an email address can never pass as one. */
export const PRIVY_USER_ID = /^did:privy:[A-Za-z0-9]{1,128}$/

const keySetSchema = z.object({
  keys: z
    .array(
      z.object({
        kty: z.string().max(16),
        crv: z.string().max(16).optional(),
        x: z.string().max(128).optional(),
        y: z.string().max(128).optional(),
        kid: z.string().max(256).optional(),
        alg: z.string().max(16).optional(),
        use: z.string().max(16).optional(),
      }),
    )
    .min(1)
    .max(16),
})

// The key set Privy's own server SDK reads. The docs pages do not print this address; the live endpoint does.
function defaultKeySetUrl(appId: string): string {
  return `https://api.privy.io/v1/apps/${appId}/jwks.json`
}

function keySetUrl(appId: string, override: string | undefined): string {
  if (override === undefined) return defaultKeySetUrl(appId)
  let url: URL
  try {
    url = new URL(override)
  } catch {
    throw new PrivyTokenError('bad_config')
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw new PrivyTokenError('bad_config')
  return url.href
}

type CachedKeys = { fetchedAt: number; keys: Promise<JWTVerifyGetKey> }
const keyCache = new Map<string, CachedKeys>()

async function fetchKeySet(url: string, fetchImpl: typeof fetch): Promise<JWTVerifyGetKey> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), KEY_FETCH_TIMEOUT_MS)
  let text: string
  try {
    // The key set host is fixed by our own settings, so a redirect to anywhere else is refused.
    const reply = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error', signal: controller.signal })
    if (reply.status !== 200) throw new PrivyTokenError('keys_unavailable')
    text = await reply.text()
  } catch {
    throw new PrivyTokenError('keys_unavailable')
  } finally {
    clearTimeout(timer)
  }
  if (typeof text !== 'string' || text.length > MAX_KEY_SET_BYTES) throw new PrivyTokenError('keys_unavailable')
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new PrivyTokenError('keys_unavailable')
  }
  const parsed = keySetSchema.safeParse(json)
  if (!parsed.success) throw new PrivyTokenError('keys_unavailable')
  // Only public P-256 signing keys are rebuilt, field by field, so a private part or any other field a reply
  // carries never reaches the key importer.
  const keys: JWK[] = []
  for (const k of parsed.data.keys) {
    if (k.kty !== 'EC' || k.crv !== 'P-256' || k.x === undefined || k.y === undefined) continue
    if ((k.alg !== undefined && k.alg !== ALGORITHM) || (k.use !== undefined && k.use !== 'sig')) continue
    keys.push({ kty: 'EC', crv: 'P-256', x: k.x, y: k.y, alg: ALGORITHM, use: 'sig', ...(k.kid === undefined ? {} : { kid: k.kid }) })
  }
  if (keys.length === 0) throw new PrivyTokenError('keys_unavailable')
  try {
    return createLocalJWKSet({ keys })
  } catch {
    throw new PrivyTokenError('keys_unavailable')
  }
}

// A failed fetch is dropped from the cache at once, so the next request tries again instead of failing for ten
// minutes. A refetch made because of an unknown key id passes the keys it replaces as `fallback`: if Privy
// cannot be reached, the keys that still work stay in use.
function startFetch(url: string, fetchImpl: typeof fetch, nowMs: number, fallback?: Promise<JWTVerifyGetKey>): CachedKeys {
  if (keyCache.size >= MAX_KEY_SET_URLS && !keyCache.has(url)) keyCache.clear()
  const fetched = fetchKeySet(url, fetchImpl)
  const entry: CachedKeys = { fetchedAt: nowMs, keys: fallback === undefined ? fetched : fetched.catch(() => fallback) }
  keyCache.set(url, entry)
  entry.keys.catch(() => {
    if (keyCache.get(url) === entry) keyCache.delete(url)
  })
  return entry
}

// One fetch per key set address per ten minutes, shared by concurrent requests.
function cachedKeys(url: string, fetchImpl: typeof fetch, nowMs: number): CachedKeys {
  const cached = keyCache.get(url)
  if (cached !== undefined && nowMs >= cached.fetchedAt && nowMs - cached.fetchedAt < KEY_CACHE_MS) return cached
  return startFetch(url, fetchImpl, nowMs)
}

// The key set to try once more after a token named a key id that `used` lacks, or null to refuse now. When
// Privy rotates its signing key, new tokens name a key the cached set does not hold yet, and waiting out the
// ten-minute cache would lock people out. A fetch happens at most once per 60 seconds per address, so tokens
// with made-up key ids cannot turn into a stream of requests to Privy.
function refreshedKeys(url: string, fetchImpl: typeof fetch, nowMs: number, used: CachedKeys): CachedKeys | null {
  const current = keyCache.get(url)
  if (current !== undefined && current !== used) return current
  if (nowMs >= used.fetchedAt && nowMs - used.fetchedAt < KEY_REFETCH_MIN_MS) return null
  return startFetch(url, fetchImpl, nowMs, used.keys)
}

function refusalFor(error: unknown): PrivyTokenError {
  return new PrivyTokenError(error instanceof joseErrors.JWTExpired ? 'expired' : 'invalid')
}

async function verifyWith(token: string, getKey: JWTVerifyGetKey, nowMs: number): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, getKey, {
    algorithms: [ALGORITHM],
    issuer: ISSUER,
    requiredClaims: ['exp', 'iat', 'sub'],
    clockTolerance: CLOCK_SKEW_SECONDS,
    currentDate: new Date(nowMs),
  })
  return payload
}

function settings(opts: PrivyVerifyOptions): { appId: string; url: string; nowMs: number; fetchImpl: typeof fetch } {
  const appId = opts?.appId
  if (typeof appId !== 'string' || !PRIVY_APP_ID.test(appId)) throw new PrivyTokenError('bad_config')
  const url = keySetUrl(appId, opts.jwksUrl)
  const nowMs = (opts.now ?? Date.now)()
  if (!Number.isFinite(nowMs)) throw new PrivyTokenError('bad_config')
  return { appId, url, nowMs, fetchImpl: opts.fetchImpl ?? globalThis.fetch }
}

/**
 * Loads Privy's signing keys for our app, through the same cache every token check uses. For the start-up
 * check: it proves the app id names a real Privy app and that Privy can be reached from this server.
 * Throws only PrivyTokenError: 'bad_config' for an app id that is not 25 letters and digits or a key set address
 * that is not https, 'keys_unavailable' when the key set cannot be fetched or holds no usable key.
 */
export async function loadPrivyKeys(opts: PrivyVerifyOptions): Promise<void> {
  const { url, nowMs, fetchImpl } = settings(opts)
  await cachedKeys(url, fetchImpl, nowMs).keys
}

/**
 * Verifies a Privy identity token on our own server, with Privy's public keys and no call per request:
 * 1. `opts.appId` is 25 letters and digits, and `opts.jwksUrl`, when given, is https ('bad_config');
 * 2. the token is a string of at most 4,096 characters in three base64url parts ('malformed'), before any
 *    network call;
 * 3. Privy's key set for the app, fetched with a 5 second limit and no redirects, cached for 10 minutes
 *    ('keys_unavailable'). A token naming a key id the cached set lacks makes one refetch, at most once per 60
 *    seconds, before it is refused, so a Privy key rotation locks nobody out;
 * 4. the signature is ES256 under a key in that set, the issuer is exactly "privy.io", the audience exactly our
 *    app id as one string, `exp`, `iat` and `sub` are present, and it is not expired by more than 60 seconds of
 *    clock skew ('expired' for the last, 'invalid' for everything else);
 * 5. the account is not a guest: a `guest` claim, when present, must be "f" ('guest_account');
 * 6. `sub` is a Privy user id, `iat` a whole number of seconds, and `linked_accounts` a JSON array of at most
 *    64 entries in a string ('bad_claims').
 * The entries of `linkedAccounts` are returned unparsed. Throws only PrivyTokenError.
 * Not covered: a token stays valid until it expires even if the person signs out sooner, so the caller sets its
 * own age limit from `issuedAt`.
 */
export async function verifyPrivyIdentityToken(token: string, opts: PrivyVerifyOptions): Promise<PrivyIdentity> {
  const { appId, url, nowMs, fetchImpl } = settings(opts)
  if (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS || !JWT_TEXT.test(token)) throw new PrivyTokenError('malformed')

  const first = cachedKeys(url, fetchImpl, nowMs)
  const getKey = await first.keys
  let payload: JWTPayload
  try {
    payload = await verifyWith(token, getKey, nowMs)
  } catch (error) {
    if (!(error instanceof joseErrors.JWKSNoMatchingKey)) throw refusalFor(error)
    const fresh = refreshedKeys(url, fetchImpl, nowMs, first)
    if (fresh === null) throw new PrivyTokenError('invalid')
    const freshKey = await fresh.keys
    try {
      payload = await verifyWith(token, freshKey, nowMs)
    } catch (again) {
      throw refusalFor(again)
    }
  }
  // The audience is checked here and not by the library, which accepts a list that merely contains our app id.
  // A token meant for several apps is not one Privy issues for Moi, so only the exact string passes.
  if (payload.aud !== appId) throw new PrivyTokenError('invalid')
  if (payload.guest !== undefined && payload.guest !== 'f') throw new PrivyTokenError('guest_account')

  const { sub, iat, linked_accounts: claim } = payload
  if (typeof sub !== 'string' || !PRIVY_USER_ID.test(sub)) throw new PrivyTokenError('bad_claims')
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat <= 0) throw new PrivyTokenError('bad_claims')
  if (typeof claim !== 'string') throw new PrivyTokenError('bad_claims')
  let accounts: unknown
  try {
    accounts = JSON.parse(claim)
  } catch {
    throw new PrivyTokenError('bad_claims')
  }
  if (!Array.isArray(accounts) || accounts.length > MAX_LINKED_ACCOUNTS) throw new PrivyTokenError('bad_claims')
  return Object.freeze({ userId: sub, issuedAt: iat, linkedAccounts: Object.freeze([...accounts]) })
}
