// Rebuilds every domain, type, hash, digest and signature in the two v3 vector files from their own inputs. Not
// covered here: whether the deployed vaults hash the same way (the vault suites wrote these files from the compiled
// contracts, and the live simulations of 28 Nov 2026 matched them), real wallets, and the old vaults' messages.
import {
  domainSeparator,
  getAddress,
  hashTypedData,
  hexToBytes,
  keccak256,
  maxUint64,
  stringToHex,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import base from '../../../base/contracts/test/vectors/v3-base.json' with { type: 'json' }
import bnb from '../../../bnb/contracts/test/vectors/v3-bnb.json' with { type: 'json' }
import {
  BNB_USDT,
  BUY_TAG,
  MOI_BUY_WITNESS_TYPE_STRING,
  approvalDigest,
  approvalTypedData,
  buyNonce,
  claimDigest,
  claimTypedData,
  declineDigest,
  declineTypedData,
  keyProofDigest,
  keyProofTypedData,
  moiBuyWitness,
  moiDomain,
  moiTypes,
  normaliseSignature,
  permit2BuyTypedData,
  permit2BuyTypes,
  permit2Domain,
  poolRoute,
  receiveWithAuthorizationTypedData,
  receiveWithAuthorizationTypes,
  recoverStrict,
  routeHash,
  serverOkDigest,
  serverOkTypedData,
  termsHash,
  usdcDomain,
  type GiftTerms,
  type Purchase,
} from '../src/typedData.ts'

const typeString = (name: string, fields: readonly { name: string; type: string }[]) =>
  `${name}(${fields.map((field) => `${field.type} ${field.name}`).join(',')})`

// One signature check for both files: the strict recovery must name the signer, and signing the same typed data
// again with the vector's test key must give the same bytes (RFC 6979), which proves the message matched too.
type Signable = Parameters<ReturnType<typeof privateKeyToAccount>['signTypedData']>[0]
async function expectSigned(typed: Signable, signature: string, signer: string, privateKey: Hex) {
  expect(normaliseSignature(signature)).toBe(signature.toLowerCase())
  expect(await recoverStrict(hashTypedData(typed), signature)).toBe(getAddress(signer))
  expect(await privateKeyToAccount(privateKey).signTypedData(typed)).toBe(signature)
}

// The same address with one letter's case flipped: still 20 bytes, but its checksum is now wrong.
function flipOneLetter(address: string): Address {
  const at = address.slice(2).search(/[a-fA-F]/) + 2
  const letter = address.charAt(at)
  const flipped = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()
  return `${address.slice(0, at)}${flipped}${address.slice(at + 1)}` as Address
}

describe('the Base vector file (v3-base.json)', () => {
  const input = base.inputs
  const chainId = Number(base.chainId)
  const vault = base.vault as Address
  const domain = moiDomain(chainId, vault)
  const terms: GiftTerms = {
    token: input.terms.token as Address,
    slots: Number(input.terms.slots),
    opensAt: BigInt(input.terms.opensAt),
    expiry: BigInt(input.terms.expiry),
    gateToken: input.terms.gateToken as Address,
    gateMin: BigInt(input.terms.gateMin),
    claimKey: input.terms.claimKey as Address,
  }
  const note = input.note as Hex
  const purchase: Purchase = {
    payer: input.payer as Address,
    terms: termsHash(terms, note),
    amountIn: BigInt(input.amountIn),
    minStockOut: BigInt(input.minStockOut),
    route: poolRoute(Number(input.tickSpacing)),
    deadline: BigInt(input.deadline),
  }
  const giftId = BigInt(input.giftId)
  const recipient = input.recipient as Address
  const approvalDeadline = BigInt(input.approvalDeadline)
  const epoch = BigInt(input.approvalEpoch)
  const keys = base.publicTestKeys
  const keyOf = (signer: string): Hex => {
    const found = [keys.approver, keys.claimKey, keys.payer, keys.recipient].find((key) => getAddress(key.address) === getAddress(signer))
    if (found === undefined) throw new Error(`no test key for ${signer}`)
    expect(privateKeyToAccount(found.privateKey as Hex).address).toBe(getAddress(found.address))
    return found.privateKey as Hex
  }

  it('writes every type string exactly as the vault hashes it', () => {
    for (const name of Object.keys(moiTypes) as (keyof typeof moiTypes)[]) {
      expect(typeString(name, moiTypes[name])).toBe(base.typeStrings[name])
    }
    expect(typeString('ReceiveWithAuthorization', receiveWithAuthorizationTypes.ReceiveWithAuthorization)).toBe(
      base.typeStrings.ReceiveWithAuthorization,
    )
  })

  it('builds the Moi and USDC domains the file names, separators included', () => {
    expect(domain).toEqual({ name: base.domains.moi.name, version: base.domains.moi.version, chainId: Number(base.domains.moi.chainId), verifyingContract: getAddress(base.domains.moi.verifyingContract) })
    expect(domainSeparator({ domain })).toBe(base.domains.moi.separator)
    expect(usdcDomain).toEqual({ name: base.domains.usdc.name, version: base.domains.usdc.version, chainId: Number(base.domains.usdc.chainId), verifyingContract: getAddress(base.domains.usdc.verifyingContract) })
    expect(usdcDomain.verifyingContract).toBe(getAddress(base.usdc))
    expect(domainSeparator({ domain: usdcDomain })).toBe(base.domains.usdc.separator)
  })

  it('rebuilds the note hash, termsHash, the pool route and the payment nonce', () => {
    expect(keccak256(note)).toBe(input.noteHash)
    expect(purchase.terms).toBe(base.termsHash)
    expect(purchase.route).toBe(input.route)
    expect(BUY_TAG).toBe(keccak256(toHex('Moi.buy.v3')))
    expect(buyNonce(chainId, vault, purchase.terms, purchase.amountIn, purchase.minStockOut, purchase.route, purchase.deadline)).toBe(base.buyNonce)
  })

  it('rebuilds all six digests', () => {
    const usdc = receiveWithAuthorizationTypedData(vault, purchase)
    expect(usdc.message.validAfter).toBe(BigInt(input.validAfter))
    expect(usdc.message.nonce).toBe(base.buyNonce)
    expect(hashTypedData(usdc)).toBe(base.digests.receiveWithAuthorization)
    expect(serverOkDigest(domain, purchase)).toBe(base.digests.serverOk)
    expect(keyProofDigest(domain, purchase.payer)).toBe(base.digests.keyProof)
    expect(claimDigest(domain, giftId, recipient)).toBe(base.digests.claim)
    expect(declineDigest(domain, giftId)).toBe(base.digests.decline)
    expect(approvalDigest(domain, giftId, recipient, approvalDeadline, epoch)).toBe(base.digests.approval)
  })

  it('checks every signature recovers to its signer and is what that key signs', async () => {
    const s = base.signatures
    await expectSigned(receiveWithAuthorizationTypedData(vault, purchase), s.receiveWithAuthorization.signature, s.receiveWithAuthorization.signer, keyOf(s.receiveWithAuthorization.signer))
    await expectSigned(serverOkTypedData(domain, purchase), s.serverOk.signature, s.serverOk.signer, keyOf(s.serverOk.signer))
    await expectSigned(keyProofTypedData(domain, purchase.payer), s.keyProof.signature, s.keyProof.signer, keyOf(s.keyProof.signer))
    await expectSigned(claimTypedData(domain, giftId, recipient), s.claim.signature, s.claim.signer, keyOf(s.claim.signer))
    await expectSigned(declineTypedData(domain, giftId), s.decline.signature, s.decline.signer, keyOf(s.decline.signer))
    await expectSigned(approvalTypedData(domain, giftId, recipient, approvalDeadline, epoch), s.approval.signature, s.approval.signer, keyOf(s.approval.signer))
  })

  it('gives a different digest when one signed field changes, so a mismatch cannot pass', () => {
    expect(approvalDigest(domain, giftId, recipient, approvalDeadline, 0n)).not.toBe(base.digests.approval)
    expect(serverOkDigest(domain, { ...purchase, route: poolRoute(200) })).not.toBe(base.digests.serverOk)
    expect(serverOkDigest(moiDomain(chainId + 1, vault), purchase)).not.toBe(base.digests.serverOk)
    expect(termsHash(terms, '0x')).not.toBe(base.termsHash)
  })
})

describe('the BNB vector file (v3-bnb.json)', () => {
  const vault = bnb.vault as Address
  const domain = moiDomain(bnb.chainId, vault)
  const t = bnb.terms
  const terms: GiftTerms = {
    token: t.token as Address,
    slots: Number(t.slots),
    opensAt: BigInt(t.opensAt),
    expiry: BigInt(t.expiry),
    gateToken: t.gateToken as Address,
    gateMin: BigInt(t.gateMin),
    claimKey: t.claimKey as Address,
  }
  const note = bnb.note as Hex
  const purchase: Purchase = {
    payer: bnb.buy.payer as Address,
    terms: termsHash(terms, note),
    amountIn: BigInt(bnb.buy.amountIn),
    minStockOut: BigInt(bnb.buy.minStockOut),
    route: routeHash(bnb.routerCallData as Hex),
    deadline: BigInt(bnb.buy.deadline),
  }
  const keyOf = (role: keyof typeof bnb.signers): Hex => {
    const label = bnb.signerKeyLabels[role]
    const privateKey = keccak256(stringToHex(label))
    expect(privateKeyToAccount(privateKey).address).toBe(getAddress(bnb.signers[role]))
    return privateKey
  }

  it('builds the Moi and Permit2 domains the file names, separators included', () => {
    expect(domain).toEqual({ ...bnb.moiDomain, verifyingContract: getAddress(bnb.moiDomain.verifyingContract) })
    expect(domainSeparator({ domain })).toBe(bnb.moiDomainSeparator)
    expect(permit2Domain).toEqual({ ...bnb.permit2Domain, verifyingContract: getAddress(bnb.permit2Domain.verifyingContract) })
    expect(domainSeparator({ domain: permit2Domain })).toBe(bnb.permit2DomainSeparator)
  })

  it('rebuilds the note hash, termsHash, the route and the MoiBuy witness', () => {
    expect(toHex(new TextEncoder().encode(bnb.noteText))).toBe(note)
    expect(keccak256(note)).toBe(bnb.noteHash)
    expect(purchase.terms).toBe(bnb.termsHash)
    expect(purchase.route).toBe(bnb.route)
    expect(moiBuyWitness(purchase)).toBe(bnb.witness)
  })

  it('carries the witness type string the vault hands Permit2, and it matches the types signed', () => {
    expect(MOI_BUY_WITNESS_TYPE_STRING).toBe(bnb.witnessTypeString)
    expect(MOI_BUY_WITNESS_TYPE_STRING).toBe(
      `MoiBuy witness)${typeString('MoiBuy', permit2BuyTypes.MoiBuy)}${typeString('TokenPermissions', permit2BuyTypes.TokenPermissions)}`,
    )
  })

  it('rebuilds the Permit2 message and digest, and all five Moi digests', () => {
    const permit = permit2BuyTypedData(vault, purchase, BigInt(bnb.permit2.nonce))
    expect(permit.message.permitted).toEqual({ token: getAddress(bnb.permit2.token), amount: BigInt(bnb.permit2.amount) })
    expect(BNB_USDT).toBe(getAddress(bnb.permit2.token))
    expect(permit.message.spender).toBe(getAddress(bnb.permit2.spender))
    expect(permit.message.deadline).toBe(BigInt(bnb.permit2.deadline))
    expect(hashTypedData(permit)).toBe(bnb.permit2.digest)
    expect(serverOkDigest(domain, purchase)).toBe(bnb.serverOk.digest)
    expect(bnb.keyProof.sender).toBe(bnb.buy.payer)
    expect(keyProofDigest(domain, bnb.keyProof.sender as Address)).toBe(bnb.keyProof.digest)
    expect(claimDigest(domain, BigInt(bnb.claim.giftId), bnb.claim.recipient as Address)).toBe(bnb.claim.digest)
    expect(declineDigest(domain, BigInt(bnb.decline.giftId))).toBe(bnb.decline.digest)
    const a = bnb.approval
    expect(BigInt(a.epoch)).not.toBe(0n)
    expect(approvalDigest(domain, BigInt(a.giftId), a.recipient as Address, BigInt(a.deadline), BigInt(a.epoch))).toBe(a.digest)
  })

  it('checks every signature recovers to its signer and is what that key signs', async () => {
    const a = bnb.approval
    await expectSigned(permit2BuyTypedData(vault, purchase, BigInt(bnb.permit2.nonce)), bnb.permit2.signature, bnb.signers.payer, keyOf('payer'))
    await expectSigned(serverOkTypedData(domain, purchase), bnb.serverOk.signature, bnb.signers.approver, keyOf('approver'))
    await expectSigned(keyProofTypedData(domain, bnb.keyProof.sender as Address), bnb.keyProof.signature, bnb.signers.claimKey, keyOf('claimKey'))
    await expectSigned(claimTypedData(domain, BigInt(bnb.claim.giftId), bnb.claim.recipient as Address), bnb.claim.signature, bnb.signers.claimKey, keyOf('claimKey'))
    await expectSigned(declineTypedData(domain, BigInt(bnb.decline.giftId)), bnb.decline.signature, bnb.signers.claimKey, keyOf('claimKey'))
    await expectSigned(
      approvalTypedData(domain, BigInt(a.giftId), a.recipient as Address, BigInt(a.deadline), BigInt(a.epoch)),
      a.signature,
      bnb.signers.approver,
      keyOf('approver'),
    )
  })
})

describe('the strict signature rules (V3-C11)', () => {
  const digest = base.digests.claim as Hex
  const good = base.signatures.claim.signature as Hex
  const signer = getAddress(base.signatures.claim.signer)
  const withV = (v: number) => `${good.slice(0, 130)}${v.toString(16).padStart(2, '0')}` as Hex
  const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
  const word = (value: bigint) => value.toString(16).padStart(64, '0')

  it('accepts the vector signature in either letter case and returns it lowercased', async () => {
    expect(normaliseSignature(good.toUpperCase().replace('0X', '0x'))).toBe(good.toLowerCase())
    expect(await recoverStrict(digest, good)).toBe(signer)
  })

  it('refuses a v of 0 or 1, or anything but 27 and 28', async () => {
    for (const v of [0, 1, 2, 26, 29, 255]) {
      expect(normaliseSignature(withV(v))).toBeNull()
      expect(await recoverStrict(digest, withV(v))).toBeNull()
    }
  })

  it('refuses the high-s twin of a valid signature, though it recovers the same key elsewhere', async () => {
    const s = BigInt(`0x${good.slice(66, 130)}`)
    const v = Number.parseInt(good.slice(130), 16)
    const twin = `${good.slice(0, 66)}${word(CURVE_ORDER - s)}${(v === 27 ? 28 : 27).toString(16)}` as Hex
    expect(normaliseSignature(twin)).toBeNull()
    expect(await recoverStrict(digest, twin)).toBeNull()
  })

  it('refuses the compact 64-byte form, other lengths, zero or out-of-order r and s, and non-hex', async () => {
    const r = good.slice(2, 66)
    const s = good.slice(66, 130)
    const cases: unknown[] = [
      good.slice(0, 130),
      `${good}00`,
      `${good.slice(0, 131)}`,
      `0x${word(0n)}${s}1b`,
      `0x${r}${word(0n)}1b`,
      `0x${word(CURVE_ORDER)}${s}1b`,
      `${good.slice(0, 129)}zz`,
      good.slice(2),
      '',
      undefined,
      42,
    ]
    for (const signature of cases) {
      expect(normaliseSignature(signature)).toBeNull()
      expect(await recoverStrict(digest, signature)).toBeNull()
    }
  })

  it('refuses a digest that is not 32 bytes', async () => {
    expect(await recoverStrict(digest.slice(0, 64) as Hex, good)).toBeNull()
    expect(await recoverStrict(`${digest}00` as Hex, good)).toBeNull()
  })
})

describe('input checks', () => {
  const vault = base.vault as Address
  const terms: GiftTerms = {
    token: base.inputs.terms.token as Address,
    slots: 1,
    opensAt: 0n,
    expiry: 1n,
    gateToken: '0x0000000000000000000000000000000000000000',
    gateMin: 0n,
    claimKey: base.inputs.terms.claimKey as Address,
  }

  it('refuses a bad chain id or a vault with a wrong checksum in the domain', () => {
    expect(() => moiDomain(0, vault)).toThrow(RangeError)
    expect(() => moiDomain(1.5, vault)).toThrow(RangeError)
    expect(() => moiDomain(8453, flipOneLetter(vault))).toThrow(TypeError)
    expect(moiDomain(8453, vault.toLowerCase() as Address).verifyingContract).toBe(getAddress(vault))
  })

  it('refuses a tick spacing the vault would never list', () => {
    for (const spacing of [0, -10, 1.5, 2 ** 23, Number.NaN]) expect(() => poolRoute(spacing)).toThrow(RangeError)
    expect(poolRoute(2 ** 23 - 1)).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it('refuses a note that is not whole bytes or is past 512 bytes', () => {
    expect(() => termsHash(terms, '0x123' as Hex)).toThrow(TypeError)
    expect(() => termsHash(terms, 'hello' as Hex)).toThrow(TypeError)
    expect(() => termsHash(terms, toHex(new Uint8Array(513)))).toThrow(TypeError)
    expect(termsHash(terms, toHex(new Uint8Array(512)))).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it('refuses router call data that is not whole bytes', () => {
    expect(() => routeHash('0xad43f73' as Hex)).toThrow(TypeError)
    expect(routeHash(toHex(hexToBytes('0xad43f73d')))).toBe(keccak256('0xad43f73d'))
  })

  it('refuses a value past its Solidity type instead of wrapping it', () => {
    const domain = moiDomain(8453, vault)
    expect(() => approvalDigest(domain, 1n, vault, maxUint64 + 1n, 0n)).toThrow()
    expect(() => approvalDigest(domain, 1n, vault, 1n, maxUint64 + 1n)).toThrow()
    expect(() => buyNonce(8453, vault, base.termsHash as Hex, -1n, 1n, base.inputs.route as Hex, 1n)).toThrow()
    expect(() => buyNonce(8453, vault, '0x1234', 1n, 1n, base.inputs.route as Hex, 1n)).toThrow()
  })
})
