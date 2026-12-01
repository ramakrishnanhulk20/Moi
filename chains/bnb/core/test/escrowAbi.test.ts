// Not covered here: whether the compiled artifact is the code deployed at the version 3 BNB vault's address. The
// deploy record's Sourcify exact match and a separate live read, not part of this suite, speak to that. This test
// needs forge build in chains/bnb/contracts first and fails, rather than skips, when the artifact is missing.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { escrowAbiModulePath, escrowArtifactPath, renderEscrowAbi } from '../scripts/gen-escrow-abi.ts'

describe('bStockGiftVaultAbi', () => {
  it('is exactly what gen-escrow-abi writes from the current forge artifact', () => {
    const expected = renderEscrowAbi(readFileSync(escrowArtifactPath, 'utf8'))
    // A checkout with Windows line endings is the same file; any other difference is drift.
    const actual = readFileSync(escrowAbiModulePath, 'utf8').replace(/\r\n/g, '\n')
    expect(actual).toBe(expected)
  })

  it('refuses the first BNB vault artifact, which also has getGift, claim and GiftClaimed', () => {
    const old = readFileSync(new URL('../../contracts/out/GiftVault.sol/GiftVault.json', import.meta.url), 'utf8')
    expect(() => renderEscrowAbi(old)).toThrow(/not the version 3 BNB vault/)
  })

  it('refuses an artifact with no ABI', () => {
    expect(() => renderEscrowAbi('{"abi":[]}')).toThrow(/has no ABI/)
    expect(() => renderEscrowAbi('null')).toThrow(/has no ABI/)
  })
})
