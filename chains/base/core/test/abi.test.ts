// Not covered here: whether the compiled artifact matches the vault deployed on Base Sepolia. The live
// digests in prove-core-sepolia and the vectors test speak to that. This test needs `forge build` first and
// fails, rather than skips, when the artifact is missing.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { abiModulePath, artifactPath, renderGiftVaultAbi } from '../scripts/gen-abi.ts'

describe('giftVaultAbi', () => {
  it('is exactly what gen-abi writes from the current forge artifact', () => {
    const expected = renderGiftVaultAbi(readFileSync(artifactPath, 'utf8'))
    // A checkout with Windows line endings is the same file; any other difference is drift.
    const actual = readFileSync(abiModulePath, 'utf8').replace(/\r\n/g, '\n')
    expect(actual).toBe(expected)
  })
})
