// Not covered here: that Sourcify still lists the vault. This pins the source file to the bytes Sourcify verified
// for the vault on Base Sepolia, so a change to the file, line endings included, is noticed here and not only
// by someone who later tries to verify the contract again.
import { readFileSync } from 'node:fs'
import { keccak256 } from 'viem'
import { describe, expect, it } from 'vitest'
import { loadSepoliaDeployment } from '../src/deployment.ts'

// From Sourcify's record for 0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa on chain 84532, an exact match, read on
// 23 November 2026: the keccak256 its metadata gives for src/GiftVault.sol.
const VERIFIED_SOURCE_HASH = '0x6a584baecbc00e5a0c6e57071f0b8584bc54ea73e27c893874f0acb626427fc6'
const VERIFIED_VAULT = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'

describe('GiftVault.sol', () => {
  it('is byte for byte the source verified for the deployed vault', () => {
    expect(loadSepoliaDeployment().vault).toBe(VERIFIED_VAULT)
    const source = readFileSync(new URL('../../contracts/src/GiftVault.sol', import.meta.url))
    expect(source.includes('\r')).toBe(false)
    expect(keccak256(source)).toBe(VERIFIED_SOURCE_HASH)
  })
})
