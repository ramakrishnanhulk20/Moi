import {
  encodeAbiParameters,
  getAddress,
  hashStruct,
  hashTypedData,
  hexToNumber,
  isAddress,
  isHex,
  keccak256,
  recoverAddress,
  slice,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'

// Every message a version 3 vault checks, field for field as GiftEscrow.sol, B20GiftVault.sol and
// BStockGiftVault.sol hash them, so the browser and the server sign exactly what the chain verifies (V3-C12). Each
// typed message is built in one function and its digest is taken from that same object, so a digest and the
// signature a wallet makes can never be over different data. This module runs in the browser and on the server.

export type MoiDomain = Readonly<{ name: 'Moi'; version: '3'; chainId: number; verifyingContract: Address }>

/**
 * The version 3 vault's EIP-712 domain: name "Moi", version "3", the chain id and the vault. It binds every Moi
 * signature to one vault on one chain. Throws RangeError for a chain id that is not a positive whole number and
 * TypeError for a vault that is not an address (a mixed-case address with a wrong checksum included).
 */
export function moiDomain(chainId: number, vault: Address): MoiDomain {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new RangeError('The chain id must be a positive whole number.')
  if (typeof vault !== 'string' || !isAddress(vault, { strict: true })) throw new TypeError('The vault is not an address.')
  return Object.freeze({ name: 'Moi', version: '3', chainId, verifyingContract: getAddress(vault) })
}

/** The six Moi types, in GiftEscrow.sol's field order. GiftTerms carries the note as its keccak256 hash. */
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
    { name: 'epoch', type: 'uint64' },
  ],
  GiftTerms: [
    { name: 'token', type: 'address' },
    { name: 'slots', type: 'uint32' },
    { name: 'opensAt', type: 'uint64' },
    { name: 'expiry', type: 'uint64' },
    { name: 'gateToken', type: 'address' },
    { name: 'gateMin', type: 'uint256' },
    { name: 'noteHash', type: 'bytes32' },
    { name: 'claimKey', type: 'address' },
  ],
  ServerOk: [
    { name: 'sender', type: 'address' },
    { name: 'terms', type: 'bytes32' },
    { name: 'amountIn', type: 'uint256' },
    { name: 'minStockOut', type: 'uint256' },
    { name: 'route', type: 'bytes32' },
    { name: 'deadline', type: 'uint64' },
  ],
} as const

/** A gift's terms as createGift and buyAndGift take them. The note travels beside them as raw bytes. */
export type GiftTerms = Readonly<{
  token: Address
  slots: number
  opensAt: bigint
  expiry: bigint
  gateToken: Address
  gateMin: bigint
  claimKey: Address
}>

/**
 * One purchase, as the approver's ServerOk, the Base USDC authorization and the BNB Permit2 witness all carry it.
 * Building all three from one object keeps them from drifting apart. `terms` is termsHash(terms, note); `route` is
 * poolRoute(tickSpacing) on Base and routeHash(routerCallData) on BNB; `deadline` is the purchase's last second.
 */
export type Purchase = Readonly<{
  payer: Address
  terms: Hex
  amountIn: bigint
  minStockOut: bigint
  route: Hex
  deadline: bigint
}>

// The vault refuses a longer note at creation (MAX_NOTE_BYTES), so no purchase can ever be signed for one.
const MAX_NOTE_BYTES = 512

/** What a claim key signs so that `sender` may create a gift with it (V3-C15). */
export function keyProofTypedData(domain: MoiDomain, sender: Address) {
  return { domain, types: { KeyProof: moiTypes.KeyProof }, primaryType: 'KeyProof' as const, message: { sender } }
}

/** What a claim key signs to release one slot of `giftId` to `recipient` (V3-C11). */
export function claimTypedData(domain: MoiDomain, giftId: bigint, recipient: Address) {
  return { domain, types: { Claim: moiTypes.Claim }, primaryType: 'Claim' as const, message: { giftId, recipient } }
}

/** What a claim key signs to hand personal gift `giftId` back to its sender (V3-C11). */
export function declineTypedData(domain: MoiDomain, giftId: bigint) {
  return { domain, types: { Decline: moiTypes.Decline }, primaryType: 'Decline' as const, message: { giftId } }
}

/**
 * What the approver signs to let `recipient` claim one slot of `giftId` until `deadline`. `epoch` is the vault's
 * approvalEpoch() read at signing: the vault refuses the approval once the epoch moves (V3-C13).
 */
export function approvalTypedData(domain: MoiDomain, giftId: bigint, recipient: Address, deadline: bigint, epoch: bigint) {
  return {
    domain,
    types: { Approval: moiTypes.Approval },
    primaryType: 'Approval' as const,
    message: { giftId, recipient, deadline, epoch },
  }
}

/** What the approver signs to let one purchase go ahead (V3-C17). The payer becomes the gift's sender. */
export function serverOkTypedData(domain: MoiDomain, purchase: Purchase) {
  const { payer, terms, amountIn, minStockOut, route, deadline } = purchase
  return {
    domain,
    types: { ServerOk: moiTypes.ServerOk },
    primaryType: 'ServerOk' as const,
    message: { sender: payer, terms, amountIn, minStockOut, route, deadline },
  }
}

/** The vault's keyProofDigest(sender). Throws if any field is out of its Solidity type's range. */
export function keyProofDigest(domain: MoiDomain, sender: Address): Hex {
  return hashTypedData(keyProofTypedData(domain, sender))
}

/** The vault's claimDigest(giftId, recipient). */
export function claimDigest(domain: MoiDomain, giftId: bigint, recipient: Address): Hex {
  return hashTypedData(claimTypedData(domain, giftId, recipient))
}

/** The vault's declineDigest(giftId). */
export function declineDigest(domain: MoiDomain, giftId: bigint): Hex {
  return hashTypedData(declineTypedData(domain, giftId))
}

/** The vault's approvalDigest(giftId, recipient, deadline, epoch). */
export function approvalDigest(domain: MoiDomain, giftId: bigint, recipient: Address, deadline: bigint, epoch: bigint): Hex {
  return hashTypedData(approvalTypedData(domain, giftId, recipient, deadline, epoch))
}

/** The vault's serverOkDigest(payer, terms, amountIn, minStockOut, route, deadline). */
export function serverOkDigest(domain: MoiDomain, purchase: Purchase): Hex {
  return hashTypedData(serverOkTypedData(domain, purchase))
}

/**
 * The vault's termsHash(t, note): the GiftTerms struct hash with noteHash = keccak256(note). It is `terms` in
 * ServerOk, in the Base payment nonce and in the BNB witness. Throws TypeError for a note that is not whole bytes
 * of hex or is longer than the vault's 512-byte limit, and viem's error for a field out of range.
 */
export function termsHash(terms: GiftTerms, note: Hex): Hex {
  if (typeof note !== 'string' || !isHex(note, { strict: true }) || note.length % 2 !== 0) {
    throw new TypeError('The note must be whole bytes of hex.')
  }
  if ((note.length - 2) / 2 > MAX_NOTE_BYTES) throw new TypeError(`The note is longer than ${MAX_NOTE_BYTES} bytes.`)
  const { token, slots, opensAt, expiry, gateToken, gateMin, claimKey } = terms
  return hashStruct({
    types: { GiftTerms: moiTypes.GiftTerms },
    primaryType: 'GiftTerms',
    data: { token, slots, opensAt, expiry, gateToken, gateMin, noteHash: keccak256(note), claimKey },
  })
}

/** B20GiftVault's BUY_TAG, which leads every Base payment nonce so it cannot be read as one signed for anything else. */
export const BUY_TAG: Hex = keccak256(toHex('Moi.buy.v3'))

/**
 * B20GiftVault.buyNonce: the USDC authorization nonce a payer signs for one purchase,
 * keccak256(abi.encode(BUY_TAG, chainId, vault, terms, amountIn, minStockOut, route, deadline)). The vault builds
 * it itself from what it is given, so any change to these breaks the payer's signature (V3-C16). Throws if a value
 * does not fit its Solidity type.
 */
export function buyNonce(
  chainId: number,
  vault: Address,
  terms: Hex,
  amountIn: bigint,
  minStockOut: bigint,
  route: Hex,
  deadline: bigint,
): Hex {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new RangeError('The chain id must be a positive whole number.')
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'bytes32' },
        { type: 'uint64' },
      ],
      [BUY_TAG, BigInt(chainId), vault, terms, amountIn, minStockOut, route, deadline],
    ),
  )
}

const MAX_INT24 = 2 ** 23 - 1

/**
 * B20GiftVault.poolRoute for a token listed at `tickSpacing`: keccak256(abi.encode(int24 tickSpacing)). Throws
 * RangeError for a spacing the vault would never list (zero, negative, fractional or past int24): a route built
 * from one could only ever be refused on chain.
 */
export function poolRoute(tickSpacing: number): Hex {
  if (!Number.isInteger(tickSpacing) || tickSpacing <= 0 || tickSpacing > MAX_INT24) {
    throw new RangeError('The tick spacing must be a whole number from 1 to the int24 limit.')
  }
  return keccak256(encodeAbiParameters([{ type: 'int24' }], [tickSpacing]))
}

/**
 * The BNB route: keccak256 of the exact router call data the vault will run, which ServerOk and the Permit2 witness
 * both carry (V3-C17). Pinning the router and its one function is the route builder's job; this only hashes.
 * Throws TypeError for call data that is not whole bytes of hex.
 */
export function routeHash(routerCallData: Hex): Hex {
  if (typeof routerCallData !== 'string' || !isHex(routerCallData, { strict: true }) || routerCallData.length % 2 !== 0) {
    throw new TypeError('The router call data must be whole bytes of hex.')
  }
  return keccak256(routerCallData)
}

/** Circle's USDC on Base, the only coin a Base purchase is paid in (B20GiftVault.USDC). */
export const BASE_USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

/** USDC's own EIP-712 domain on Base mainnet. */
export const usdcDomain = Object.freeze({ name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_USDC } as const)

export const receiveWithAuthorizationTypes = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const

/**
 * The USDC ReceiveWithAuthorization a payer signs for a relayed Base purchase, with every field the way
 * B20GiftVault._pull passes it: from the payer, to the vault, exactly amountIn, valid from 0 until the purchase
 * deadline, and the nonce the vault builds with buyNonce on chain 8453. The nonce is derived here, never taken in,
 * so a signed authorization always pays for exactly this purchase.
 */
export function receiveWithAuthorizationTypedData(vault: Address, purchase: Purchase) {
  const { payer, terms, amountIn, minStockOut, route, deadline } = purchase
  return {
    domain: usdcDomain,
    types: receiveWithAuthorizationTypes,
    primaryType: 'ReceiveWithAuthorization' as const,
    message: {
      from: payer,
      to: vault,
      value: amountIn,
      validAfter: 0n,
      validBefore: deadline,
      nonce: buyNonce(usdcDomain.chainId, vault, terms, amountIn, minStockOut, route, deadline),
    },
  }
}

/** Uniswap's Permit2, which pulls BSC-USD on the payer's signature for a relayed BNB purchase. */
export const PERMIT2: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3'

/** BSC-USD, the only coin a BNB purchase is paid in (BStockGiftVault.USDT). */
export const BNB_USDT: Address = '0x55d398326f99059fF775485246999027B3197955'

/** Permit2's domain on BNB Chain. Permit2 names no version. */
export const permit2Domain = Object.freeze({ name: 'Permit2', chainId: 56, verifyingContract: PERMIT2 } as const)

/** BStockGiftVault.WITNESS_TYPE_STRING, the tail of the type Permit2 rebuilds the payer's message from. */
export const MOI_BUY_WITNESS_TYPE_STRING =
  'MoiBuy witness)MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)TokenPermissions(address token,uint256 amount)'

export const permit2BuyTypes = {
  PermitWitnessTransferFrom: [
    { name: 'permitted', type: 'TokenPermissions' },
    { name: 'spender', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'witness', type: 'MoiBuy' },
  ],
  TokenPermissions: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
  MoiBuy: [
    { name: 'terms', type: 'bytes32' },
    { name: 'minStockOut', type: 'uint256' },
    { name: 'route', type: 'bytes32' },
    { name: 'deadline', type: 'uint64' },
  ],
} as const

/**
 * The MoiBuy witness hash BStockGiftVault._checkPurchase hands Permit2:
 * keccak256(abi.encode(MOI_BUY_TYPEHASH, terms, minStockOut, route, deadline)).
 */
export function moiBuyWitness(purchase: Purchase): Hex {
  const { terms, minStockOut, route, deadline } = purchase
  return hashStruct({ types: { MoiBuy: permit2BuyTypes.MoiBuy }, primaryType: 'MoiBuy', data: { terms, minStockOut, route, deadline } })
}

/**
 * The Permit2 PermitWitnessTransferFrom a payer signs for a relayed BNB purchase, as BStockGiftVault._pull asks
 * Permit2 to check it: BSC-USD for exactly amountIn, the vault as spender, the purchase deadline, and the MoiBuy
 * witness. `nonce` is the Permit2 nonce the payer's payment carries. Permit2's digest does not name the payer; the
 * witness and the key proof are what tie the payment to one gift.
 */
export function permit2BuyTypedData(vault: Address, purchase: Purchase, nonce: bigint) {
  const { amountIn, terms, minStockOut, route, deadline } = purchase
  return {
    domain: permit2Domain,
    types: permit2BuyTypes,
    primaryType: 'PermitWitnessTransferFrom' as const,
    message: {
      permitted: { token: BNB_USDT, amount: amountIn },
      spender: vault,
      nonce,
      deadline,
      witness: { terms, minStockOut, route, deadline },
    },
  }
}

const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
// OpenZeppelin's ECDSA, which the vault uses, refuses an s above half the order (V3-C11).
const HALF_ORDER = CURVE_ORDER / 2n

/**
 * A signature in the one form the vault accepts, lowercased: exactly 65 bytes (r, s, v), r and s inside the curve
 * order, s in the lower half, and v of 27 or 28. Anything else returns null, including a v of 0 or 1, the 64-byte
 * compact form and a high s: the vault would refuse each one (V3-C11), so a signer must never send one and a
 * checker must never accept one.
 */
export function normaliseSignature(signature: unknown): Hex | null {
  if (typeof signature !== 'string' || !isHex(signature, { strict: true }) || signature.length !== 2 + 130) return null
  const lower = signature.toLowerCase() as Hex
  const r = BigInt(slice(lower, 0, 32))
  const s = BigInt(slice(lower, 32, 64))
  const v = hexToNumber(slice(lower, 64, 65))
  if (v !== 27 && v !== 28) return null
  if (r === 0n || r >= CURVE_ORDER || s === 0n || s > HALF_ORDER) return null
  return lower
}

/**
 * The plain key that signed `digest`, or null for a digest that is not 32 bytes, a signature normaliseSignature
 * refuses, or one that recovers nothing. Contract signatures are never consulted, as the vault never consults them.
 */
export async function recoverStrict(digest: Hex, signature: unknown): Promise<Address | null> {
  if (typeof digest !== 'string' || !isHex(digest, { strict: true }) || digest.length !== 2 + 64) return null
  const normal = normaliseSignature(signature)
  if (normal === null) return null
  try {
    const signer = await recoverAddress({ hash: digest, signature: normal })
    return signer === zeroAddress ? null : signer
  } catch {
    return null
  }
}
