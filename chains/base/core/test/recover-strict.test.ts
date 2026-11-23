// Not covered here: that the digests themselves match the vault (test/eip712.test.ts does that against
// vectors read from the live vault), and contract-wallet signatures, which recoverStrict never consults.
import {
  compactSignatureToSignature,
  concat,
  numberToHex,
  parseCompactSignature,
  recoverAddress,
  slice,
  toHex,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { claimDigest, moiDomain, recoverStrict } from '../src/eip712.ts'

const signer = privateKeyToAccount(`0x${'11'.repeat(32)}`)
const stranger = privateKeyToAccount(`0x${'22'.repeat(32)}`)
const domain = moiDomain(84532, '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa')
const digest = claimDigest(domain, 7n, '0x000000000000000000000000000000000000dEaD')
const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

function parts(signature: Hex) {
  return { r: slice(signature, 0, 32), s: BigInt(slice(signature, 32, 64)), v: Number(BigInt(slice(signature, 64))) }
}

describe('recoverStrict', () => {
  it('returns the signer for a well-formed 65-byte signature', async () => {
    const signature = await signer.sign({ hash: digest })
    expect(await recoverStrict(digest, signature)).toBe(signer.address)
  })

  it('returns another address for a signature by a different key, so it never matches the expected one', async () => {
    const signature = await stranger.sign({ hash: digest })
    const recovered = await recoverStrict(digest, signature)
    expect(recovered).toBe(stranger.address)
    expect(recovered).not.toBe(signer.address)
  })

  it('refuses the high-s twin of a valid signature, which plain recovery accepts', async () => {
    const { r, s, v } = parts(await signer.sign({ hash: digest }))
    const twin = concat([r, numberToHex(ORDER - s, { size: 32 }), toHex(v === 27 ? 28 : 27, { size: 1 })])
    expect(await recoverAddress({ hash: digest, signature: twin })).toBe(signer.address)
    expect(await recoverStrict(digest, twin)).toBeNull()
  })

  it('refuses the 64-byte compact form of a valid signature, which EIP-2098 readers accept', async () => {
    const { r, s, v } = parts(await signer.sign({ hash: digest }))
    const yParityAndS = (BigInt(v - 27) << 255n) | s
    const compact = concat([r, numberToHex(yParityAndS, { size: 32 })])
    const expanded = compactSignatureToSignature(parseCompactSignature(compact))
    expect(await recoverAddress({ hash: digest, signature: expanded })).toBe(signer.address)
    expect(await recoverStrict(digest, compact)).toBeNull()
  })

  it('refuses v written as 0 or 1 instead of 27 or 28', async () => {
    const signature = await signer.sign({ hash: digest })
    const { v } = parts(signature)
    const raw = concat([slice(signature, 0, 64), toHex(v - 27, { size: 1 })])
    expect(await recoverAddress({ hash: digest, signature: raw })).toBe(signer.address)
    expect(await recoverStrict(digest, raw)).toBeNull()
    const other = concat([slice(signature, 0, 64), toHex(v === 27 ? 1 : 0, { size: 1 })])
    expect(await recoverStrict(digest, other)).toBeNull()
  })

  it('refuses a zero r or s, an odd-length string and a 66-byte signature', async () => {
    const signature = await signer.sign({ hash: digest })
    const zeroR = concat([numberToHex(0n, { size: 32 }), slice(signature, 32)])
    const zeroS = concat([slice(signature, 0, 32), numberToHex(0n, { size: 32 }), slice(signature, 64)])
    expect(await recoverStrict(digest, zeroR)).toBeNull()
    expect(await recoverStrict(digest, zeroS)).toBeNull()
    expect(await recoverStrict(digest, `${signature}0` as Hex)).toBeNull()
    expect(await recoverStrict(digest, concat([signature, '0x00']))).toBeNull()
  })
})
