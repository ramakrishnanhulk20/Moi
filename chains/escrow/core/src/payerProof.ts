import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { hashTypedData, isAddressEqual, maxUint64, toHex, zeroAddress, type Address, type Hex } from 'viem'
import { z } from 'zod'
import { parseAddress, vaultByAddress } from './registry.ts'
import { moiDomain, recoverStrict, type MoiDomain } from './typedData.ts'

// A wallet shows its owner a purchase's terms and route only as hashes, so a payer can be tricked into signing a
// payment for a gift whose claim key someone else holds. That payment still needs a ServerOk, and Moi signs one
// only for a session that has just proven, with this one-time challenge, that it controls the payer's wallet
// (V3-C88). A phished payment plus a stranger's request therefore never gets a ServerOk: the stranger's session
// holds no proof for that payer.

export const payerProofTypes = {
  PayerProof: [
    { name: 'payer', type: 'address' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expires', type: 'uint64' },
  ],
} as const

/**
 * What the payer's wallet signs: PayerProof(address payer,bytes32 nonce,uint64 expires) under the vault's own
 * domain (name "Moi", version "3", the chain id, the vault). No vault function checks this type, so the signature
 * can never pass on chain as a KeyProof, Claim, Decline, Approval or ServerOk.
 */
export type PayerProofTypedData = Readonly<{
  domain: MoiDomain
  types: typeof payerProofTypes
  primaryType: 'PayerProof'
  message: Readonly<{ payer: Address; nonce: Hex; expires: bigint }>
}>

/** How long a challenge stays good, by the server's clock. */
export const PAYER_PROOF_LIFETIME_SECONDS = 300n
/** No challenge is ever good for longer than this, so a stored record that claims more is not one Moi wrote. */
export const MAX_PAYER_PROOF_LIFETIME_SECONDS = 600n
/** The one key prefix this module writes under (V3-C73). */
export const PAYER_PROOF_KEY_PREFIX = 'payer_proof:'
// A contract wallet's signature can be far longer than 65 bytes (a Coinbase Smart Wallet wraps its owner's), but
// nothing Moi checks needs more than this.
export const MAX_PAYER_PROOF_SIGNATURE_BYTES = 8_192

/**
 * The challenge store, shaped like @moi/base store.ts's Redis commands. `putNew` writes `value` under `key` for
 * `ttlSeconds` only when the key is new (SET NX EX); `take` reads and deletes `key` in one step (GETDEL), so a
 * record can be taken once. Each answers 'store_unavailable' on any doubt and never reads a lost reply as success.
 */
export type PayerProofStore = Readonly<{
  putNew: (key: string, value: string, ttlSeconds: number) => Promise<'stored' | 'exists' | 'store_unavailable'>
  take: (key: string) => Promise<string | null | 'store_unavailable'>
}>

export type Erc1271Check = Readonly<{ chainId: number; payer: Address; digest: Hex; signature: Hex }>

/**
 * The chain's own check for a smart wallet: true only when `payer`'s isValidSignature accepts `signature` over
 * `digest` at the latest block, or, for a wallet not deployed yet, when an ERC-6492 wrapper's factory call deploys it
 * in simulation and it then accepts. False for a plain address, so it never stands in for plain ECDSA. Throws on an
 * RPC failure.
 */
export type Erc1271Verifier = (check: Erc1271Check) => Promise<boolean>

export type PayerProofDeps = Readonly<{
  payerProofStore: PayerProofStore
  verifyErc1271: Erc1271Verifier
  /** SharedServices.identityHashKey. The session is stored only as an HMAC under it, never as itself. */
  identityHashKey: `0x${string}`
  /** The server's clock, in unix seconds. */
  serverClock: () => bigint
}>

/** `session` is Moi's own session id from the caller's session cookie, never a value from the request body. */
export type PayerProofRequest = Readonly<{ chainId: number; vault: string; payer: string; session: string }>
export type PayerProofAnswer = PayerProofRequest & Readonly<{ nonce: string; signature: string }>

export type PayerProofCheck =
  | 'ok'
  | 'malformed'
  | 'unknown_or_used'
  | 'wrong_session'
  | 'wrong_vault'
  | 'wrong_payer'
  | 'expired'
  | 'bad_signature'
  | 'verifier_unavailable'
  | 'store_unavailable'

// URL-safe characters only, and at least 22 of them: 128 bits when the id is random, as Moi's own ids are.
const SESSION = /^[A-Za-z0-9_-]{22,256}$/
const HEX32 = /^0x[0-9a-f]{64}$/
const HASH_KEY = /^0x[0-9a-fA-F]{64}$/

/** Whether `value` has the shape of a session id: 22 to 256 URL-safe characters. */
export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION.test(value)
}

/** The PayerProof typed data for one challenge. */
export function payerProofTypedData(domain: MoiDomain, payer: Address, nonce: Hex, expires: bigint): PayerProofTypedData {
  return { domain, types: payerProofTypes, primaryType: 'PayerProof', message: { payer, nonce, expires } }
}

/** The EIP-712 digest a payer's wallet signs for one challenge. Throws if a field is out of its type's range. */
export function payerProofDigest(domain: MoiDomain, payer: Address, nonce: Hex, expires: bigint): Hex {
  return hashTypedData(payerProofTypedData(domain, payer, nonce, expires))
}

type Bound = Readonly<{ chainId: number; vault: Address; payer: Address; session: string }>

// The same parse for issuing and taking: the vault through the registry's one address parser and only a version
// 3 vault, the payer through the same parser and never zero, the session by its shape.
function parseBound(req: PayerProofRequest): Bound | undefined {
  if (typeof req !== 'object' || req === null) return undefined
  const record = Number.isSafeInteger(req.chainId) ? vaultByAddress(req.chainId, req.vault) : null
  const payer = parseAddress(req.payer)
  if (record === null || record.generation !== 'v3' || payer === null || payer === zeroAddress) return undefined
  if (!isSessionId(req.session)) return undefined
  return { chainId: record.chainId, vault: record.address, payer, session: req.session }
}

function sessionHash(key: `0x${string}`, session: string): string {
  if (typeof key !== 'string' || !HASH_KEY.test(key)) throw new TypeError('The identity hashing key is malformed.')
  return createHmac('sha256', Buffer.from(key.slice(2), 'hex')).update(`payer_session|${session}`, 'utf8').digest('hex')
}

function clockNow(deps: PayerProofDeps): bigint {
  const now: unknown = deps.serverClock()
  if (typeof now !== 'bigint' || now < 0n || now > maxUint64 - MAX_PAYER_PROOF_LIFETIME_SECONDS) {
    throw new TypeError('The server clock gave no time.')
  }
  return now
}

const storeKey = (nonce: Hex) => `${PAYER_PROOF_KEY_PREFIX}${nonce}`

const recordSchema = z.strictObject({
  session: z.string().regex(/^[0-9a-f]{64}$/),
  chainId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  vault: z.string().max(42),
  payer: z.string().max(42),
  expires: z.string().max(20).regex(/^[1-9][0-9]*$/),
})

/**
 * Issues a one-time challenge binding this session to this payer on one version 3 vault: a fresh random nonce,
 * stored with the session's HMAC, the chain, the vault, the payer and the expiry, under PAYER_PROOF_KEY_PREFIX for
 * PAYER_PROOF_LIFETIME_SECONDS, and returns the PayerProof the payer's wallet must sign. 'bad_request' for a vault
 * that is not one of Moi's version 3 vaults, a payer that does not parse or is zero, or a session without the
 * session shape; 'store_unavailable' when the store does not confirm a new record. Throws only for a clock or
 * hashing key that is not usable, before anything is stored. Not covered: rate limits, which the route applies.
 */
export async function issuePayerProof(deps: PayerProofDeps, req: PayerProofRequest): Promise<PayerProofTypedData | 'bad_request' | 'store_unavailable'> {
  const bound = parseBound(req)
  if (bound === undefined) return 'bad_request'
  const { chainId, vault, payer } = bound
  const expires = clockNow(deps) + PAYER_PROOF_LIFETIME_SECONDS
  const session = sessionHash(deps.identityHashKey, bound.session)
  const nonce = toHex(randomBytes(32))
  const record = JSON.stringify({ session, chainId, vault, payer, expires: expires.toString() })
  let stored: unknown
  try {
    stored = await deps.payerProofStore.putNew(storeKey(nonce), record, Number(PAYER_PROOF_LIFETIME_SECONDS))
  } catch {
    return 'store_unavailable'
  }
  // A fresh 32-byte nonce that already exists means the store is not answering what it was asked.
  if (stored !== 'stored') return 'store_unavailable'
  return payerProofTypedData(moiDomain(chainId, vault), payer, nonce, expires)
}

type Answer = Bound & Readonly<{ nonce: Hex; signature: Hex }>

function parseAnswer(answer: PayerProofAnswer): Answer | undefined {
  const bound = parseBound(answer)
  if (bound === undefined) return undefined
  const { nonce, signature } = answer
  if (typeof nonce !== 'string' || !HEX32.test(nonce.toLowerCase())) return undefined
  if (typeof signature !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(signature)) return undefined
  if ((signature.length - 2) / 2 > MAX_PAYER_PROOF_SIGNATURE_BYTES) return undefined
  return { ...bound, nonce: nonce.toLowerCase() as Hex, signature: signature.toLowerCase() as Hex }
}

type Stored = Readonly<{ session: string; chainId: number; vault: Address; payer: Address; expires: bigint }>

// What the store hands back is checked like input: a record that does not parse is not taken as one of ours.
function parseStored(raw: string): Stored | undefined {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return undefined
  }
  const parsed = recordSchema.safeParse(json)
  if (!parsed.success) return undefined
  const vault = parseAddress(parsed.data.vault)
  const payer = parseAddress(parsed.data.payer)
  const expires = BigInt(parsed.data.expires)
  if (vault === null || payer === null || expires > maxUint64) return undefined
  return { session: parsed.data.session, chainId: parsed.data.chainId, vault, payer, expires }
}

/**
 * Takes one challenge and checks the payer's answer to it (V3-C88). The record is taken out of the store before
 * anything is compared, so every challenge is used once, whatever the outcome, and two requests racing on one
 * nonce cannot both pass. In order: the answer parses as issuePayerProof's request does plus a 32-byte nonce and a
 * signature of at most MAX_PAYER_PROOF_SIGNATURE_BYTES ('malformed', with no store call); the record exists
 * ('unknown_or_used'), parses ('store_unavailable') and claims no life over MAX_PAYER_PROOF_LIFETIME_SECONDS
 * ('malformed'); it names this session ('wrong_session'), this chain and vault ('wrong_vault') and this payer
 * ('wrong_payer'); the server's clock is not past its expiry ('expired'); then the signature over the PayerProof
 * digest rebuilt from the stored values recovers to the payer by plain ECDSA under the vault's strict rules, which
 * covers plain keys and EIP-7702 delegated keys, or else the chain's ERC-1271 check accepts it for a contract
 * wallet ('bad_signature', or 'verifier_unavailable' when that check fails to answer).
 */
export async function takePayerProof(deps: PayerProofDeps, answer: PayerProofAnswer): Promise<PayerProofCheck> {
  const given = parseAnswer(answer)
  if (given === undefined) return 'malformed'
  const session = sessionHash(deps.identityHashKey, given.session)
  let raw: unknown
  try {
    raw = await deps.payerProofStore.take(storeKey(given.nonce))
  } catch {
    return 'store_unavailable'
  }
  if (raw === null) return 'unknown_or_used'
  if (typeof raw !== 'string') return 'store_unavailable'
  const stored = parseStored(raw)
  if (stored === undefined) return 'store_unavailable'
  const now = clockNow(deps)
  if (stored.expires > now + MAX_PAYER_PROOF_LIFETIME_SECONDS) return 'malformed'

  if (!timingSafeEqual(Buffer.from(stored.session, 'hex'), Buffer.from(session, 'hex'))) return 'wrong_session'
  if (stored.chainId !== given.chainId || stored.vault !== given.vault) return 'wrong_vault'
  if (stored.payer !== given.payer) return 'wrong_payer'
  if (now > stored.expires) return 'expired'

  const digest = payerProofDigest(moiDomain(given.chainId, given.vault), given.payer, given.nonce, stored.expires)
  const signer = await recoverStrict(digest, given.signature)
  if (signer !== null && isAddressEqual(signer, given.payer)) return 'ok'
  let accepted: unknown
  try {
    accepted = await deps.verifyErc1271({ chainId: given.chainId, payer: given.payer, digest, signature: given.signature })
  } catch {
    return 'verifier_unavailable'
  }
  return accepted === true ? 'ok' : 'bad_signature'
}
