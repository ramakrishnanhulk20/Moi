import {
  hashTypedData,
  hexToNumber,
  isHex,
  recoverAddress,
  slice,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'

/**
 * The four message types the vault accepts, field for field as GiftVault.sol hashes them (C15). Each kind
 * of signature counts for one thing only, so a key proof can never pass as a claim.
 */
export const moiTypes = {
  KeyProof: [{ name: 'sender', type: 'address' }],
  Claim: [
    { name: 'giftId', type: 'uint256' },
    { name: 'recipient', type: 'address' },
  ],
  Decline: [{ name: 'giftId', type: 'uint256' }],
  Approval: [
    { name: 'giftId', type: 'uint256' },
    { name: 'recipient', type: 'address' },
    { name: 'deadline', type: 'uint64' },
  ],
} as const

export type MoiDomain = Readonly<{ name: 'Moi'; version: '2'; chainId: number; verifyingContract: Address }>

/** The vault's EIP-712 domain. It binds every signature to one vault on one chain. */
export function moiDomain(chainId: number, vault: Address): MoiDomain {
  return { name: 'Moi', version: '2', chainId, verifyingContract: vault }
}

export function keyProofDigest(domain: MoiDomain, sender: Address): Hex {
  return hashTypedData({ domain, types: moiTypes, primaryType: 'KeyProof', message: { sender } })
}

export function claimDigest(domain: MoiDomain, giftId: bigint, recipient: Address): Hex {
  return hashTypedData({ domain, types: moiTypes, primaryType: 'Claim', message: { giftId, recipient } })
}

export function declineDigest(domain: MoiDomain, giftId: bigint): Hex {
  return hashTypedData({ domain, types: moiTypes, primaryType: 'Decline', message: { giftId } })
}

export function approvalDigest(domain: MoiDomain, giftId: bigint, recipient: Address, deadline: bigint): Hex {
  return hashTypedData({
    domain,
    types: moiTypes,
    primaryType: 'Approval',
    message: { giftId, recipient, deadline },
  })
}

const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
// OpenZeppelin's ECDSA, which the vault uses, refuses any s above half the order, so a signature the vault
// would refuse must never match here either (C16).
const HALF_ORDER = CURVE_ORDER / 2n

/**
 * The address that signed `digest`, or null for anything the vault would refuse: a signature that is not
 * exactly 65 bytes (so no 64-byte compact form), an s above half the curve order, a v other than 27 or 28,
 * or a signature that does not recover. Only plain keys can sign; contract signatures are never consulted.
 */
export async function recoverStrict(digest: Hex, signature: Hex): Promise<Address | null> {
  // Lengths are checked in characters, so an odd-length hex string can never round up to a valid size.
  if (!isHex(digest, { strict: true }) || digest.length !== 2 + 64) return null
  if (!isHex(signature, { strict: true }) || signature.length !== 2 + 130) return null
  const r = slice(signature, 0, 32)
  const s = slice(signature, 32, 64)
  const v = hexToNumber(slice(signature, 64, 65))
  if (v !== 27 && v !== 28) return null
  const rValue = BigInt(r)
  const sValue = BigInt(s)
  // ecrecover returns the zero address for these, which the vault treats as no signer.
  if (rValue === 0n || rValue >= CURVE_ORDER || sValue === 0n) return null
  if (sValue > HALF_ORDER) return null
  try {
    const signer = await recoverAddress({ hash: digest, signature: { r, s, yParity: v - 27 } })
    return signer === zeroAddress ? null : signer
  } catch {
    return null
  }
}
