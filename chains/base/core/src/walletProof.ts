import { randomBytes } from 'node:crypto'
import {
  getAddress,
  isAddress,
  isAddressEqual,
  isHex,
  maxUint256,
  maxUint64,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import type { SignInResult } from './identity.ts'
import type { Store } from './store.ts'

/** How long a wallet challenge can be answered, in chain seconds, and how long the store keeps it. */
export const WALLET_PROOF_LIFETIME_SECONDS = 300n
/**
 * The largest signature checked. A smart wallet not yet deployed sends its deploy call inside the signature
 * (ERC-6492), so these run far past 65 bytes; past this cap one is refused unchecked, because the RPC would
 * simulate whatever it carries.
 */
export const MAX_WALLET_PROOF_SIGNATURE_BYTES = 8_192

/**
 * The message an outside wallet signs to show it belongs to the signed-in person, for one gift (C19). Its own
 * domain name and version keep it apart from the four vault messages, so it can never pass as one of them.
 */
export const walletProofTypes = {
  WalletProof: [
    { name: 'giftId', type: 'uint256' },
    { name: 'wallet', type: 'address' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expiresAt', type: 'uint64' },
  ],
} as const

export type WalletProofDomain = Readonly<{
  name: 'Moi wallet proof'
  version: '1'
  chainId: number
  verifyingContract: Address
}>

export type WalletProofTypedData = Readonly<{
  domain: WalletProofDomain
  types: typeof walletProofTypes
  primaryType: 'WalletProof'
  message: Readonly<{ giftId: bigint; wallet: Address; nonce: Hex; expiresAt: bigint }>
}>

export type WalletChallengeRequest = Readonly<{
  chainId: number
  vault: Address
  giftId: bigint
  wallet: Address
  identityHash: string
}>

export type WalletProofRequest = WalletChallengeRequest &
  Readonly<{ nonce: Hex; expiresAt: bigint; signature: Hex }>

export type WalletProofResult =
  | 'ok'
  | 'expired'
  | 'unknown_or_used'
  | 'wrong_identity'
  | 'bad_signature'
  | 'store_unavailable'

/** The chain reads checkWalletProof makes. Narrow on purpose, so tests can stand in a fake client. */
export type WalletProofReader = Pick<PublicClient, 'verifyTypedData' | 'getChainId'>

export type WalletProofDeps = Readonly<{ store: Store; client: WalletProofReader }>

/** What recipientIsOwn needs from a wallet proof: the result, and the wallet and identity it was checked for. */
export type WalletProofOutcome = Readonly<{ wallet: Address; identityHash: string; result: WalletProofResult }>

const HASH32_PATTERN = /^0x[0-9a-fA-F]{64}$/
const SECONDS_PATTERN = /^(0|[1-9][0-9]{0,19})$/

// GETDEL in one script, so the challenge is read and removed in one step and works once. The client replays a
// command whose reply was lost; a replayed take finds nothing and the proof is refused, never accepted twice.
const TAKE_SCRIPT = `#!lua flags=allow-key-locking
return redis.call('GETDEL', KEYS[1])`

type ParsedChallenge = Readonly<{
  chainId: number
  vault: Address
  giftId: bigint
  wallet: Address
  identity: string
}>

/**
 * Starts the outside-wallet path (C19): stores a fresh random 32-byte nonce for this gift, wallet and identity,
 * under `<prefix>{g:<chainId>:<vault>:<giftId>}:wp:<nonce>`, kept for 300 seconds, and returns the EIP-712
 * message the wallet must sign. It expires at `chainNow` plus 300 seconds, in chain time.
 * 'store_unavailable' when the store's answer does not show our challenge written, read back to settle a lost
 * reply.
 * Throws on a malformed chainId, vault, giftId, wallet (the zero address included), identityHash or chainNow,
 * before any request.
 */
export async function issueWalletChallenge(
  store: Store,
  c: WalletChallengeRequest,
  chainNow: bigint,
): Promise<WalletProofTypedData | 'store_unavailable'> {
  const parsed = parseChallenge(c)
  const now = parseSeconds(chainNow, 'chainNow')
  const expiresAt = now + WALLET_PROOF_LIFETIME_SECONDS
  if (expiresAt > maxUint64) throw new TypeError('chainNow is too late for a challenge.')
  const nonce = toHex(randomBytes(32))
  const key = challengeKey(store, parsed, nonce)
  const value = JSON.stringify({ wallet: parsed.wallet, identityHash: parsed.identity, expiresAt: expiresAt.toString() })

  let reply: unknown
  try {
    reply = await store.redis.set(key, value, { nx: true, ex: Number(WALLET_PROOF_LIFETIME_SECONDS) })
  } catch {
    reply = undefined
  }
  if (reply !== 'OK') {
    let current: unknown
    try {
      current = await store.redis.get(key)
    } catch {
      return 'store_unavailable'
    }
    if (current !== value) return 'store_unavailable'
  }
  return walletProofTypedData(parsed, nonce, expiresAt)
}

/**
 * Checks an outside wallet's answer to a challenge from issueWalletChallenge (C19). The challenge is taken
 * from the store with GETDEL before anything is compared, so whatever the outcome it can be answered only once.
 * - 'unknown_or_used' when no such challenge is stored for this gift (never issued, used, or past its 300
 *   seconds in the store), or when the request's wallet or expiresAt differ from the stored ones.
 * - 'wrong_identity' when it was issued to another signed-in person.
 * - 'expired' when `chainNow` is past its expiresAt.
 * - 'bad_signature' when the signature does not verify for the stored wallet and message. viem's
 *   verifyTypedData accepts plain keys, deployed smart wallets (ERC-1271) and smart wallets not yet deployed
 *   (ERC-6492), so an outside Coinbase Smart Wallet can answer. This check is ours alone; the vault never sees
 *   these signatures and still takes only plain keys (C16). Also 'bad_signature', before the challenge is
 *   taken, for a signature that is not hex or is over 8,192 bytes, and when the RPC is on another chain or
 *   does not say which chain it is on.
 * - 'store_unavailable' when the store fails or holds a value that does not parse.
 * Throws on a malformed chainId, vault, giftId, wallet, identityHash, nonce, expiresAt or chainNow, before any
 * request.
 */
export async function checkWalletProof(
  deps: WalletProofDeps,
  p: WalletProofRequest,
  chainNow: bigint,
): Promise<WalletProofResult> {
  const parsed = parseChallenge(p)
  const nonce = parseHash32(p.nonce, 'nonce') as Hex
  const expiresAt = parseSeconds(p.expiresAt, 'expiresAt')
  const now = parseSeconds(chainNow, 'chainNow')
  const signature = p.signature
  if (
    typeof signature !== 'string' ||
    !isHex(signature, { strict: true }) ||
    signature.length % 2 !== 0 ||
    signature.length === 2 ||
    signature.length > 2 + 2 * MAX_WALLET_PROOF_SIGNATURE_BYTES
  ) {
    return 'bad_signature'
  }

  try {
    if ((await deps.client.getChainId()) !== parsed.chainId) return 'bad_signature'
  } catch {
    return 'bad_signature'
  }

  let taken: unknown
  try {
    taken = await deps.store.redis.eval(TAKE_SCRIPT, [challengeKey(deps.store, parsed, nonce)], [])
  } catch {
    return 'store_unavailable'
  }
  if (taken === null) return 'unknown_or_used'
  const stored = parseStored(taken)
  if (stored === undefined) return 'store_unavailable'
  if (stored.identity !== parsed.identity) return 'wrong_identity'
  if (stored.wallet !== parsed.wallet || stored.expiresAt !== expiresAt) return 'unknown_or_used'
  if (now > stored.expiresAt) return 'expired'

  // The message is rebuilt from the stored challenge, so what is verified is exactly what was issued.
  const typedData = walletProofTypedData(parsed, nonce, stored.expiresAt)
  let valid: unknown
  try {
    valid = await deps.client.verifyTypedData({ ...typedData, address: stored.wallet, signature })
  } catch {
    return 'bad_signature'
  }
  return valid === true ? 'ok' : 'bad_signature'
}

/**
 * Whether `recipient` is the signed-in person's own wallet (C19): true only for a sign-in that passed, and only
 * when the recipient is one of that sign-in's wallets, or `proofResult` is an 'ok' wallet proof for exactly
 * this recipient and this person's identity. Addresses compare case-insensitively; a recipient that is not a
 * valid address (a bad checksum included) is never their own.
 */
export function recipientIsOwn(signIn: SignInResult, recipient: Address, proofResult?: WalletProofOutcome): boolean {
  if (signIn.kind !== 'ok') return false
  if (typeof recipient !== 'string' || !isAddress(recipient)) return false
  if (signIn.wallets.some((wallet) => isAddressEqual(wallet, recipient))) return true
  return (
    proofResult !== undefined &&
    proofResult.result === 'ok' &&
    typeof proofResult.wallet === 'string' &&
    isAddress(proofResult.wallet) &&
    isAddressEqual(proofResult.wallet, recipient) &&
    typeof proofResult.identityHash === 'string' &&
    proofResult.identityHash.toLowerCase() === signIn.identityHash.toLowerCase()
  )
}

function walletProofTypedData(c: ParsedChallenge, nonce: Hex, expiresAt: bigint): WalletProofTypedData {
  return {
    domain: { name: 'Moi wallet proof', version: '1', chainId: c.chainId, verifyingContract: c.vault },
    types: walletProofTypes,
    primaryType: 'WalletProof',
    message: { giftId: c.giftId, wallet: c.wallet, nonce, expiresAt },
  }
}

// The per-gift hash tag with the vault in lowercase, so one gift's keys lock together on Upstash and different
// gifts run in parallel. It must stay the same form as the store's own tag once that carries the vault.
function challengeKey(store: Store, c: ParsedChallenge, nonce: string): string {
  return `${store.prefix}{g:${c.chainId}:${c.vault.toLowerCase()}:${c.giftId}}:wp:${nonce.toLowerCase()}`
}

function parseChallenge(c: WalletChallengeRequest): ParsedChallenge {
  if (!Number.isSafeInteger(c.chainId) || c.chainId <= 0) throw new TypeError('chainId must be a positive integer.')
  if (typeof c.giftId !== 'bigint' || c.giftId < 0n || c.giftId > maxUint256) {
    throw new TypeError('giftId must be a uint256.')
  }
  const wallet = parseAddress(c.wallet, 'wallet')
  if (wallet === zeroAddress) throw new TypeError('wallet must not be the zero address.')
  return {
    chainId: c.chainId,
    vault: parseAddress(c.vault, 'vault'),
    giftId: c.giftId,
    wallet,
    identity: parseHash32(c.identityHash, 'identityHash'),
  }
}

function parseAddress(value: unknown, name: string): Address {
  if (typeof value !== 'string' || !isAddress(value)) throw new TypeError(`${name} must be an address.`)
  return getAddress(value)
}

function parseHash32(value: unknown, name: string): string {
  if (typeof value !== 'string' || !HASH32_PATTERN.test(value)) throw new TypeError(`${name} must be 32-byte hex.`)
  return value.toLowerCase()
}

function parseSeconds(value: unknown, name: string): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > maxUint64) throw new TypeError(`${name} must be uint64 seconds.`)
  return value
}

type StoredChallenge = Readonly<{ wallet: Address; identity: string; expiresAt: bigint }>

// The stored value is read back like any input: exactly the three fields, each in the form we write.
function parseStored(raw: unknown): StoredChallenge | undefined {
  if (typeof raw !== 'string') return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 3) return undefined
  const { wallet, identityHash, expiresAt } = value as Record<string, unknown>
  if (typeof wallet !== 'string' || !isAddress(wallet) || getAddress(wallet) !== wallet) return undefined
  if (typeof identityHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(identityHash)) return undefined
  if (typeof expiresAt !== 'string' || !SECONDS_PATTERN.test(expiresAt) || BigInt(expiresAt) > maxUint64) {
    return undefined
  }
  return { wallet, identity: identityHash, expiresAt: BigInt(expiresAt) }
}
