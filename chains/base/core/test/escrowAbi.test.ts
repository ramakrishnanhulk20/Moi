// Not covered here: whether the compiled artifact matches the vault deployed on Base mainnet. A separate live
// read, not part of this suite, compares the artifact's metadata hash with the deployed code. This test needs
// `forge build` first and fails, rather than skips, when the artifact is missing.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { abiModulePath, artifactPath, renderB20GiftVaultAbi } from '../scripts/gen-escrow-abi.ts'

// A checkout with Windows line endings is the same file; any other difference is drift.
const committed = () => readFileSync(abiModulePath, 'utf8').replace(/\r\n/g, '\n')

describe('b20GiftVaultAbi', () => {
  it('is exactly what gen-escrow-abi writes from the current forge artifact', () => {
    expect(committed()).toBe(renderB20GiftVaultAbi(readFileSync(artifactPath, 'utf8')))
  })

  it('no longer matches once the artifact changes, so the check above catches drift', () => {
    const artifact = JSON.parse(readFileSync(artifactPath, 'utf8')) as { abi: Array<{ name?: string }> }
    const changed = { ...artifact, abi: artifact.abi.filter((item) => item.name !== 'approvalEpoch') }
    expect(changed.abi.length).toBe(artifact.abi.length - 1)
    expect(committed()).not.toBe(renderB20GiftVaultAbi(JSON.stringify(changed)))
  })

  it('refuses an artifact with no ABI instead of writing an empty one', () => {
    expect(() => renderB20GiftVaultAbi('{}')).toThrow(/has no ABI/)
    expect(() => renderB20GiftVaultAbi('{"abi":[]}')).toThrow(/has no ABI/)
  })
})
