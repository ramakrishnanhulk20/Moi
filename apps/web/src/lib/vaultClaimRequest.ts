import { DECLARATION_V1, DECLARATION_V1_HASH } from '@moi/base/declaration'
import { BNB_DECLARATION_V1, BNB_DECLARATION_V1_HASH } from '@moi/bnb/escrow/region'
import { parseAddress } from '@moi/escrow/registry'
import { claimTypedData, declineTypedData, moiDomain, normaliseSignature } from '@moi/escrow/typedData'
import { maxUint256, maxUint64, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { decimalBig, hexBytes, postJson, type PostReply } from './buyCommon.ts'
import { giftIdInRange, v3VaultAddress, type VaultChainId } from './vaultGiftRead.ts'

// What a version 3 gift's page sends to Moi's gate on either chain, and how it reads the answer. The link's key
// signs in the browser and never leaves it: the gate only ever sees the signature. Moi's relayer sends every claim,
// so a friend never pays a fee, and no body here ever asks for an approval to send from a wallet.

/** Each chain's routes live under its own path, so a new chain adds a line here and never a default. */
export const ROUTES: Readonly<Record<VaultChainId, string>> = Object.freeze({ 8453: '/api/base', 56: '/api/bnb' })

/** The sentence a claimer ticks on each chain, and the hash the gate holds the claim to. */
export type Declaration = Readonly<{ text: string; hash: Hex }>

// Imported from the modules the servers read, so the page cannot show one sentence while the gate checks another.
const DECLARATIONS: Readonly<Record<VaultChainId, Declaration>> = Object.freeze({
  8453: Object.freeze({ text: DECLARATION_V1, hash: DECLARATION_V1_HASH }),
  56: Object.freeze({ text: BNB_DECLARATION_V1, hash: BNB_DECLARATION_V1_HASH }),
})

export type VaultClaimAnswer =
  | Readonly<{ kind: 'relayed'; hash: Hex; blockNumber: bigint; amount: bigint }>
  | Readonly<{ kind: 'refused'; code: string }>
  | Readonly<{ kind: 'unreachable' }>

export type VaultDeclineAnswer = Readonly<{ kind: 'relayed'; hash: Hex }> | Readonly<{ kind: 'refused'; code: string }> | Readonly<{ kind: 'unreachable' }>

// The gate's own public code shape (isPublicCode in @moi/escrow/gate, which needs node:crypto and so cannot load
// here): lowercase words joined by "_", at most one ":", at most 64 characters.
const CODE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+(?:_[a-z]+)*)?$/
const MAX_CODE_LENGTH = 64

/** The declaration for `chainId`: Base's DECLARATION_V1 or BNB Chain's BNB_DECLARATION_V1. Throws RangeError for any other chain. */
export function declarationFor(chainId: VaultChainId): Declaration {
  const found = Object.hasOwn(DECLARATIONS, chainId) ? DECLARATIONS[chainId] : undefined
  if (found === undefined) throw new RangeError('Moi has no declaration for this chain.')
  return found
}

function checkedSignature(signature: Hex): Hex {
  const normal = normaliseSignature(signature)
  if (normal === null) throw new RangeError('The key made a signature the vault would refuse.')
  return normal
}

/**
 * The claim key's signature over the v3 Claim(giftId, recipient) in moiDomain(chainId, vault): its word that one
 * slot of this gift goes to this wallet, in the one form the vault accepts. Throws for a key that is not a private
 * key, a chain id or vault moiDomain refuses, or a recipient that is not an address.
 */
export async function signVaultClaim(key: Hex, chainId: VaultChainId, vault: Address, giftId: bigint, recipient: Address): Promise<Hex> {
  const to = parseAddress(recipient)
  if (to === null) throw new RangeError('The recipient is not an address.')
  return checkedSignature(await privateKeyToAccount(key).signTypedData(claimTypedData(moiDomain(chainId, vault), giftId, to)))
}

/** The claim key's signature over the v3 Decline(giftId): its word that this gift goes back to its sender. Throws as signVaultClaim. */
export async function signVaultDecline(key: Hex, chainId: VaultChainId, vault: Address, giftId: bigint): Promise<Hex> {
  return checkedSignature(await privateKeyToAccount(key).signTypedData(declineTypedData(moiDomain(chainId, vault), giftId)))
}

// Exactly these keys and no others.
function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function refusalOf(body: unknown): Readonly<{ kind: 'refused'; code: string }> | undefined {
  if (!hasKeys(body, ['kind', 'code']) || body.kind !== 'refused') return undefined
  const { code } = body
  return typeof code === 'string' && code.length <= MAX_CODE_LENGTH && CODE.test(code) ? { kind: 'refused', code } : undefined
}

/**
 * Reads a reply from a version 3 claim or decline route, strictly. A claim is 'relayed' only as exactly
 * { kind, hash, blockNumber, amount } with status 200, a 32-byte hash and both numbers as decimal text; a decline
 * only as exactly { kind, hash } with status 200. A refusal is exactly { kind: 'refused', code } with a code of the
 * gate's public shape, frame refusals ('bad_request', 'unavailable', 'server_error') included. Anything else,
 * an 'approved' reply among them, is 'unreachable': the page then says it could not tell, never that a gift moved.
 */
export function readVaultAnswer(route: 'claim', reply: PostReply): VaultClaimAnswer
export function readVaultAnswer(route: 'decline', reply: PostReply): VaultDeclineAnswer
export function readVaultAnswer(route: 'claim' | 'decline', reply: PostReply): VaultClaimAnswer | VaultDeclineAnswer {
  const body: unknown = reply?.body
  const refused = refusalOf(body)
  if (refused !== undefined) return refused
  if (reply?.status !== 200) return { kind: 'unreachable' }
  try {
    if (route === 'claim' && hasKeys(body, ['kind', 'hash', 'blockNumber', 'amount']) && body.kind === 'relayed') {
      return { kind: 'relayed', hash: hexBytes(body.hash, 32), blockNumber: decimalBig(body.blockNumber, maxUint64), amount: decimalBig(body.amount, maxUint256) }
    }
    if (route === 'decline' && hasKeys(body, ['kind', 'hash']) && body.kind === 'relayed') return { kind: 'relayed', hash: hexBytes(body.hash, 32) }
  } catch {
    // A field that did not read is the same as a reply that did not.
  }
  return { kind: 'unreachable' }
}

async function post(chainId: VaultChainId, route: 'claim' | 'decline', body: Record<string, unknown>): Promise<PostReply | undefined> {
  try {
    return await postJson(`${ROUTES[chainId]}/${route}`, body)
  } catch {
    return undefined
  }
}

/**
 * Asks Moi's gate to send one slot of gift `giftId` to `recipient`, the wallet behind the person's sign-in, with
 * Moi paying the fee. Posts exactly the gate's keys: { chainId, vault, giftId, recipient, keySignature,
 * identityToken, declarationHash, path: 'relayer' }, the vault checksummed from the registry, the gift id as decimal
 * text and the declaration hash of this chain's sentence, sent only because the person ticked it. A vault that is
 * not one of Moi's version 3 vaults, a gift id outside 1 to uint256, a recipient that is not an address or a key
 * that cannot sign is refused 'bad_request' here, before anything is signed or sent. Never throws.
 */
export async function requestVaultClaim(
  key: Hex,
  chainId: VaultChainId,
  vault: Address,
  giftId: bigint,
  recipient: Address,
  identityToken: string,
): Promise<VaultClaimAnswer> {
  const place = v3VaultAddress(chainId, vault)
  const to = parseAddress(recipient)
  if (place === null || to === null || !giftIdInRange(giftId) || typeof identityToken !== 'string') return { kind: 'refused', code: 'bad_request' }
  let keySignature: Hex
  try {
    keySignature = await signVaultClaim(key, chainId, place, giftId, to)
  } catch {
    return { kind: 'refused', code: 'bad_request' }
  }
  const reply = await post(chainId, 'claim', {
    chainId,
    vault: place,
    giftId: giftId.toString(),
    recipient: to,
    keySignature,
    identityToken,
    declarationHash: declarationFor(chainId).hash,
    path: 'relayer',
  })
  return reply === undefined ? { kind: 'unreachable' } : readVaultAnswer('claim', reply)
}

/**
 * Asks Moi to hand personal gift `giftId` back to its sender and pay the fee. No sign-in: the key's word is
 * enough. Posts exactly { chainId, vault, giftId, keySignature }. Refused 'bad_request' here, before anything is
 * signed or sent, as requestVaultClaim. Never throws.
 */
export async function requestVaultDecline(key: Hex, chainId: VaultChainId, vault: Address, giftId: bigint): Promise<VaultDeclineAnswer> {
  const place = v3VaultAddress(chainId, vault)
  if (place === null || !giftIdInRange(giftId)) return { kind: 'refused', code: 'bad_request' }
  let keySignature: Hex
  try {
    keySignature = await signVaultDecline(key, chainId, place, giftId)
  } catch {
    return { kind: 'refused', code: 'bad_request' }
  }
  const reply = await post(chainId, 'decline', { chainId, vault: place, giftId: giftId.toString(), keySignature })
  return reply === undefined ? { kind: 'unreachable' } : readVaultAnswer('decline', reply)
}
