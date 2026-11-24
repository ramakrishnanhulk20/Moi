import { DECLARATION_V1_HASH } from '@moi/base/declaration'
import { moiDomain, moiTypes } from '@moi/base/eip712'
import type { GiftRoute } from '@moi/base/link'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

// What the gift page sends to Moi's server, and how it reads the answer. The link's key signs in the browser and
// never leaves it: the server only ever sees the signature.

/** Each chain's routes live under its own path, so a new chain adds a line here and never a default. */
const ROUTES: Readonly<Record<number, string>> = { 8453: '/api/base', 84532: '/api/base' }

const CODE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+(?:_[a-z]+)*)?$/
const HASH = /^0x[0-9a-f]{64}$/

export type ClaimAnswer =
  | Readonly<{ kind: 'relayed'; hash: Hex }>
  | Readonly<{ kind: 'refused'; code: string }>
  | Readonly<{ kind: 'unreachable' }>

/** The key's signature over `Claim(giftId, recipient)`: its word that this gift goes to this wallet. */
export function signClaim(key: Hex, route: GiftRoute, vault: Address, recipient: Address): Promise<Hex> {
  return privateKeyToAccount(key).signTypedData({
    domain: moiDomain(route.chainId, vault),
    types: moiTypes,
    primaryType: 'Claim',
    message: { giftId: route.giftId, recipient },
  })
}

/** The key's signature over `Decline(giftId)`: its word that this gift goes back to its sender. */
export function signDecline(key: Hex, route: GiftRoute, vault: Address): Promise<Hex> {
  return privateKeyToAccount(key).signTypedData({
    domain: moiDomain(route.chainId, vault),
    types: moiTypes,
    primaryType: 'Decline',
    message: { giftId: route.giftId },
  })
}

/**
 * Reads a route's reply. Anything that is not exactly a relayed hash or a refusal with a well-formed code is
 * 'unreachable': the page then says it could not tell, never that a gift moved.
 */
export function readAnswer(reply: unknown): ClaimAnswer {
  if (typeof reply !== 'object' || reply === null) return { kind: 'unreachable' }
  const { kind, hash, code } = reply as { kind?: unknown; hash?: unknown; code?: unknown }
  if (kind === 'relayed' && typeof hash === 'string' && HASH.test(hash)) return { kind: 'relayed', hash: hash as Hex }
  if (kind === 'refused' && typeof code === 'string' && code.length <= 80 && CODE.test(code)) return { kind: 'refused', code }
  return { kind: 'unreachable' }
}

async function post(route: GiftRoute, name: 'claim' | 'decline', body: Record<string, unknown>): Promise<ClaimAnswer> {
  const base = ROUTES[route.chainId]
  if (base === undefined) return { kind: 'refused', code: 'bad_request' }
  try {
    const response = await fetch(`${base}/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    })
    return readAnswer(await response.json())
  } catch {
    return { kind: 'unreachable' }
  }
}

/**
 * Asks Moi to send the claim and pay its fee. The recipient is the wallet behind the person's sign-in, and the
 * declaration hash goes only because they ticked it.
 */
export async function requestClaim(
  key: Hex,
  route: GiftRoute,
  vault: Address,
  recipient: Address,
  identityToken: string,
): Promise<ClaimAnswer> {
  return post(route, 'claim', {
    chainId: route.chainId,
    giftId: route.giftId.toString(),
    recipient,
    keySignature: await signClaim(key, route, vault, recipient),
    identityToken,
    declarationHash: DECLARATION_V1_HASH,
    path: 'relayer',
  })
}

/** Asks Moi to hand a personal gift back to its sender. No sign-in is needed: the key's word is enough. */
export async function requestDecline(key: Hex, route: GiftRoute, vault: Address): Promise<ClaimAnswer> {
  return post(route, 'decline', {
    chainId: route.chainId,
    giftId: route.giftId.toString(),
    keySignature: await signDecline(key, route, vault),
  })
}
