import { createHmac } from 'node:crypto'
import { domainToASCII } from 'node:url'
import { getAddress, isAddress, isAddressEqual, zeroAddress, type Address, type Hex } from 'viem'
import type { IdentityEnv } from './env.ts'
import { PRIVY_USER_ID, PrivyTokenError, verifyPrivyIdentityToken, type PrivyIdentity } from './privy.ts'

export type SignInProvider = 'email' | 'google'

export type SignInRefusal = 'no_token' | 'invalid_token' | 'linked_account' | 'no_wallet' | 'upstream_error'

export type SignInResult =
  | Readonly<{ kind: 'ok'; identityHash: Hex; emailHash?: Hex; provider: SignInProvider; wallets: readonly Address[] }>
  | Readonly<{ kind: 'refuse'; reason: SignInRefusal }>

/**
 * The one check checkSignIn asks for: verify a Privy identity token and hand back what it says. Narrow on
 * purpose, so tests can stand in a fake. Its linked accounts are parsed here like any other input.
 */
export type SignInVerifier = Readonly<{ verifyIdentityToken: (token: string) => Promise<PrivyIdentity> }>

export type SignInDeps = Readonly<{ privy: SignInVerifier; identityHashKey: `0x${string}` }>

/** The longest identity token we read. A real one, with an email and a wallet in it, is about 1,000 characters. */
export const MAX_IDENTITY_TOKEN_LENGTH = 4_096
/**
 * The shortest signed JWT that names a real algorithm, {"alg":"HS256"} over {} with a 32-byte signature, is 68
 * characters, so nothing shorter than this can be a token.
 */
export const MIN_IDENTITY_TOKEN_LENGTH = 64
/** Caps the whole check, the fetch of Privy's keys included. */
export const SIGN_IN_TIMEOUT_MS = 6_000
/** More embedded wallets than this on one account is a token we do not understand. */
export const MAX_SIGN_IN_WALLETS = 10
/**
 * How far past its `exp`, by this server's clock, a token may be and still be checked. The slack keeps a server
 * clock a little ahead from turning away a live token.
 */
export const TOKEN_EXPIRY_GRACE_SECONDS = 60
/**
 * The oldest identity token we accept, counted from when Privy issued it. Privy's own pages give two lifetimes,
 * one hour and ten hours, and a token outlives a sign-out until it expires, so the limit is ours: a token older
 * than this is refused and the browser asks Privy for a fresh one.
 */
export const MAX_TOKEN_AGE_SECONDS = 3_600

// One unpadded base64url part of a compact JWT. A length of 1 more than a multiple of 4 encodes no bytes.
const BASE64URL_PART = /^[A-Za-z0-9_-]+$/
const HASH_KEY = /^0x[0-9a-fA-F]{64}$/

/**
 * The identity the store keeps for one person (C20, C25): HMAC-SHA256 under IDENTITY_HASH_KEY of
 * `moi:v1:<provider>:<subject>`, as 0x plus 64 lowercase hex. `subject` is the Privy user id, the stable
 * account id (`did:privy:` and letters or digits), so an email address is refused with a throw.
 * The key makes the hash useless to anyone holding a copy of the store but not the key.
 * Two sign-in methods are two identities: an email sign-in and a Google sign-in give two Privy accounts with
 * two user ids. emailHash ties sign-ins on one mailbox together, so they share one slot: every email
 * sign-in, and a Google sign-in whose address is a Gmail one, which Google itself owns and verifies. Any other
 * Google sign-in carries no proven mailbox, so it stays its own person, as separate inboxes do (non-goal N3).
 * Throws on a malformed key, provider or subject.
 */
export function identityHash(key: `0x${string}`, provider: SignInProvider, subject: string): Hex {
  if (typeof key !== 'string' || !HASH_KEY.test(key)) throw new TypeError('The identity hashing key is malformed.')
  if (provider !== 'email' && provider !== 'google') throw new TypeError("provider must be 'email' or 'google'.")
  if (typeof subject !== 'string' || !PRIVY_USER_ID.test(subject)) throw new TypeError('subject must be a Privy user id.')
  const mac = createHmac('sha256', Buffer.from(key.slice(2), 'hex'))
  return `0x${mac.update(`moi:v1:${provider}:${subject}`, 'utf8').digest('hex')}`
}

/** RFC 5321's cap on a whole address. */
const MAX_EMAIL_LENGTH = 254
// Characters that would make the URL parser behind domainToASCII read a different host than the one written.
const HOST_BREAKERS = /[/\\?#@:%[\]]/
const ASCII_DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/
// Gmail delivers every dotted spelling, and googlemail.com, to the same inbox.
const GMAIL_DOMAINS: ReadonlySet<string> = new Set(['gmail.com', 'googlemail.com'])
const GMAIL_DOMAIN = 'gmail.com'

/**
 * The one spelling a mailbox is compared in (C20; standard 2, one normalizer for both sides): Unicode NFKC,
 * then the local part lowercased with any "+tag" removed, and the domain lowercased to its ASCII form by
 * Node's domainToASCII with one trailing dot dropped; for gmail.com and googlemail.com the local part's dots
 * are removed too and the domain becomes gmail.com. undefined for anything that is not one address: no "@",
 * an empty side, whitespace or control characters, a domain that is not plain labels, or over 254 characters.
 * Not covered: providers other than Gmail that ignore dots or use other tag characters, and one person's
 * separate inboxes, which stay separate (N3).
 */
function normalizedEmail(address: unknown): string | undefined {
  return mailboxParts(address)?.join('@')
}

// normalizedEmail's two sides, so a check on the domain reads exactly the spelling that is hashed.
function mailboxParts(address: unknown): readonly [local: string, domain: string] | undefined {
  if (typeof address !== 'string' || address.length > MAX_EMAIL_LENGTH) return undefined
  const text = address.normalize('NFKC')
  if (/[\s\p{C}]/u.test(text)) return undefined
  const at = text.lastIndexOf('@')
  if (at <= 0 || at === text.length - 1) return undefined
  let local = text.slice(0, at).toLowerCase()
  const written = text.endsWith('.') ? text.slice(at + 1, -1) : text.slice(at + 1)
  if (HOST_BREAKERS.test(written)) return undefined
  const domain = domainToASCII(written)
  if (!ASCII_DOMAIN.test(domain)) return undefined
  const plus = local.indexOf('+')
  if (plus >= 0) local = local.slice(0, plus)
  if (GMAIL_DOMAINS.has(domain)) return [local.replaceAll('.', ''), GMAIL_DOMAIN]
  return [local, domain]
}

/**
 * True for an address on gmail.com or googlemail.com, read through normalizedEmail's own parser, so any
 * spelling it hashes as a Gmail mailbox passes and nothing else does. Google creates and verifies these
 * mailboxes itself, so a Google sign-in naming one has proven it as surely as an email code does. Not covered:
 * Google Workspace domains and other addresses on a Google account, which Privy passes on with no verified
 * flag, so they are never taken as proven.
 */
function isGmail(address: unknown): boolean {
  return mailboxParts(address)?.[1] === GMAIL_DOMAIN
}

/**
 * The mailbox the store keeps for one person (C20, C25): HMAC-SHA256 under IDENTITY_HASH_KEY of
 * `moi:v1:mailbox:<address as normalizedEmail spells it>`, as 0x plus 64 lowercase hex. Two spellings of one
 * address give one hash, so two email sign-ins on one mailbox cannot take two slots of a gift. The label keeps it
 * apart from every identityHash, and the raw address is never stored.
 * Throws on a malformed key or an address that does not parse.
 */
export function emailHash(key: `0x${string}`, address: string): Hex {
  if (typeof key !== 'string' || !HASH_KEY.test(key)) throw new TypeError('The identity hashing key is malformed.')
  const normalized = normalizedEmail(address)
  if (normalized === undefined) throw new TypeError('address must be one email address.')
  const mac = createHmac('sha256', Buffer.from(key.slice(2), 'hex'))
  return `0x${mac.update(`moi:v1:mailbox:${normalized}`, 'utf8').digest('hex')}`
}

/**
 * The shape check made before any signature is verified: a string of 64 to 4,096 characters made of exactly
 * three dot-separated unpadded base64url parts (RFC 7515's compact form), whose first part decodes to a JSON
 * object naming a signing algorithm in `alg` (not "none"), and whose second part decodes to a JSON object, the
 * claims, with an `exp`, if it has one, that is a number no more than TOKEN_EXPIRY_GRACE_SECONDS in the past
 * by this server's clock. It needs no request and no key, so callers run it before any store command or
 * upstream call. True says only that the string could be a live token; it checks no signature or issuer and a
 * token with no `exp` passes. checkSignIn alone says whether it is one.
 */
export function tokenLooksValid(token: unknown): token is string {
  if (typeof token !== 'string' || token.length < MIN_IDENTITY_TOKEN_LENGTH || token.length > MAX_IDENTITY_TOKEN_LENGTH) {
    return false
  }
  const parts = token.split('.')
  if (parts.length !== 3 || !parts.every((part) => part.length % 4 !== 1 && BASE64URL_PART.test(part))) return false
  const [header, claims] = parts.slice(0, 2).map(decodedObject)
  if (header === undefined || claims === undefined) return false
  const alg = header.alg
  if (typeof alg !== 'string' || alg === '' || alg.toLowerCase() === 'none') return false
  const exp = claims.exp
  if (exp === undefined) return true
  return typeof exp === 'number' && Number.isFinite(exp) && exp >= Date.now() / 1000 - TOKEN_EXPIRY_GRACE_SECONDS
}

function decodedObject(part: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * Checks the Privy identity token a browser sent, on our server, at the moment it is used (C19). The token is
 * verified with Privy's public keys for our own app, so no request leaves for Privy except to load those keys,
 * and nothing is cached per person.
 * - 'no_token' for a missing or empty token, and 'invalid_token' for one tokenLooksValid refuses. Neither is
 *   verified.
 * - 'invalid_token' when the token does not verify (wrong signature, issuer or app, expired, a guest account),
 *   when Privy issued it more than MAX_TOKEN_AGE_SECONDS ago or more than a minute in the future by this
 *   server's clock, and when the account has no sign-in method or its one method is neither email nor Google.
 * - 'linked_account' when the account has more than one sign-in method, a wallet that is not its own embedded
 *   Ethereum wallet included. Its provider, and so its identity, would depend on which method we read, gaining
 *   a second slot in every drop. This only arises if account linking is ever used in our app.
 * - 'no_wallet' when the account has no embedded Ethereum wallet yet. The browser refreshes the token once the
 *   wallet exists.
 * - 'upstream_error' when Privy's keys cannot be loaded, the check runs past SIGN_IN_TIMEOUT_MS, our Privy
 *   settings are unusable, or the token verified but its user data does not parse, including an email sign-in
 *   without an address or any address that is not one email address.
 * On 'ok' the wallets are the account's embedded Ethereum wallets, checksummed, without repeats, and
 * `emailHash` is present for an email sign-in, whose address the person proved by entering the one-time code
 * sent to it, and for a Google sign-in whose address is on gmail.com or googlemail.com, a mailbox Google itself
 * verifies. Both are hashed by emailHash, so one Gmail reached by email code and by Google is one mailbox. Any
 * other Google `email` carries no verified flag, so it is checked for shape and never hashed, and nobody can
 * take a mailbox's slot by putting an address they do not control on a Google account.
 * Throws on a malformed identityHashKey, before anything is verified.
 */
export async function checkSignIn(deps: SignInDeps, identityToken: string): Promise<SignInResult> {
  if (typeof deps.identityHashKey !== 'string' || !HASH_KEY.test(deps.identityHashKey)) {
    throw new TypeError('The identity hashing key is malformed.')
  }
  if (typeof identityToken !== 'string' || identityToken === '') return refuse('no_token')
  if (!tokenLooksValid(identityToken)) return refuse('invalid_token')

  let identity: PrivyIdentity
  try {
    identity = await withTimeout(
      Promise.resolve().then(() => deps.privy.verifyIdentityToken(identityToken)),
      SIGN_IN_TIMEOUT_MS,
    )
  } catch (error) {
    return refuse(isTokenRefused(error) ? 'invalid_token' : 'upstream_error')
  }

  const { userId, issuedAt, linkedAccounts } = (identity ?? {}) as Partial<PrivyIdentity>
  if (typeof userId !== 'string' || !PRIVY_USER_ID.test(userId)) return refuse('upstream_error')
  if (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || !Array.isArray(linkedAccounts)) return refuse('upstream_error')
  const age = Math.floor(Date.now() / 1000) - issuedAt
  if (age > MAX_TOKEN_AGE_SECONDS || age < -TOKEN_EXPIRY_GRACE_SECONDS) return refuse('invalid_token')

  const user = parseLinkedAccounts(linkedAccounts)
  if (user === 'malformed') return refuse('upstream_error')
  if (user === 'linked') return refuse('linked_account')
  if (user === 'unsupported_method') return refuse('invalid_token')
  if (user.wallets.length === 0) return refuse('no_wallet')
  return Object.freeze({
    kind: 'ok',
    identityHash: identityHash(deps.identityHashKey, user.provider, userId),
    ...(user.email === undefined ? {} : { emailHash: emailHash(deps.identityHashKey, user.email) }),
    provider: user.provider,
    wallets: Object.freeze(user.wallets),
  })
}

/**
 * The verifier checkSignIn uses on the server: Privy identity tokens for our own app, checked against Privy's
 * public keys. The app id is public by design, and no Privy secret exists here. Makes no request until the
 * first token, or the start-up check, asks for the keys.
 */
export function makePrivyVerifier(env: Pick<IdentityEnv, 'NEXT_PUBLIC_PRIVY_APP_ID'>): SignInVerifier {
  const appId = env.NEXT_PUBLIC_PRIVY_APP_ID
  return Object.freeze({ verifyIdentityToken: (token: string) => verifyPrivyIdentityToken(token, { appId }) })
}

function refuse(reason: SignInRefusal): SignInResult {
  return Object.freeze({ kind: 'refuse', reason })
}

// The token itself is at fault only for these. Keys that will not load, settings we got wrong and user data
// we cannot read say nothing about the person, so they are ours to fix and the answer is 'upstream_error'.
const TOKEN_FAULTS: ReadonlySet<string> = new Set(['malformed', 'invalid', 'expired', 'guest_account'])

function isTokenRefused(error: unknown): boolean {
  return error instanceof PrivyTokenError && TOKEN_FAULTS.has(error.kind)
}

type ParsedUser = Readonly<{ provider: SignInProvider; wallets: Address[]; email?: string }>

/**
 * Reads the entries of an identity token's `linked_accounts` (C19, C20). Each entry is one of:
 * - the account's own embedded Ethereum wallet: type "wallet", wallet_client_type "privy", chain_type
 *   "ethereum". Its address joins the wallets;
 * - a Privy smart wallet (type "smart_wallet"), or an embedded wallet on another chain: not a way to sign in
 *   and never paid to, so it is skipped;
 * - anything else, which is a way to sign in: an email, a Google account, an outside wallet, or a type we do
 *   not know.
 * 'linked' for more than one way to sign in, 'unsupported_method' for none or for one that is neither email
 * nor Google, 'malformed' for an entry that is not an object with a type, a wallet whose address does not
 * parse, more than MAX_SIGN_IN_WALLETS wallets, or an email address that is not one address.
 */
function parseLinkedAccounts(accounts: readonly unknown[]): ParsedUser | 'malformed' | 'linked' | 'unsupported_method' {
  const wallets: Address[] = []
  const methods: Array<Record<string, unknown>> = []
  for (const account of accounts) {
    if (typeof account !== 'object' || account === null || Array.isArray(account)) return 'malformed'
    const entry = account as Record<string, unknown>
    if (typeof entry.type !== 'string' || entry.type === '') return 'malformed'
    if (entry.type === 'smart_wallet') continue
    if (entry.type === 'wallet' && entry.wallet_client_type === 'privy') {
      if (entry.chain_type !== 'ethereum') continue
      const address = entry.address
      if (typeof address !== 'string' || !isAddress(address) || isAddressEqual(address, zeroAddress)) return 'malformed'
      const checksummed = getAddress(address)
      if (!wallets.includes(checksummed)) wallets.push(checksummed)
      continue
    }
    methods.push(entry)
  }
  if (wallets.length > MAX_SIGN_IN_WALLETS) return 'malformed'
  if (methods.length > 1) return 'linked'
  const [method] = methods
  if (method === undefined) return 'unsupported_method'

  if (method.type === 'email') {
    // An email sign-in always names its address, and the one-time code sent to it proved the mailbox.
    if (typeof method.address !== 'string' || normalizedEmail(method.address) === undefined) return 'malformed'
    return { provider: 'email', wallets, email: method.address }
  }
  if (method.type === 'google_oauth') {
    if (method.email === undefined || method.email === null) return { provider: 'google', wallets }
    if (typeof method.email !== 'string' || normalizedEmail(method.email) === undefined) return 'malformed'
    // C20: a mailbox joins the reservation only when it is proven, and for Google that is a Gmail address.
    if (!isGmail(method.email)) return { provider: 'google', wallets }
    return { provider: 'google', wallets, email: method.email }
  }
  return 'unsupported_method'
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The sign-in check ran past its time limit.')), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}
