// Not covered here: whether a vault is really at its address, or its source really verified (the chain packages
// prove that against the networks). These tests keep the pages' list of vaults from drifting away from the
// records the chain packages hold.
import { readFileSync } from 'node:fs'
import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import { DROP_MAX_PEOPLE, VAULTS, shortAddress } from '../src/lib/vaults.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('VAULTS', () => {
  it('names the Base vault its own deployment record names', () => {
    const record = JSON.parse(read('../../../chains/base/contracts/deployments/base-sepolia-vault.json')) as { vault: string; chainId: number }
    const base = VAULTS.find((vault) => vault.chain === 'Base')
    expect(base?.address).toBe(record.vault)
    expect(base?.chainId).toBe(record.chainId)
  })

  it('names the BNB Chain vault its own README names', () => {
    const bnb = VAULTS.find((vault) => vault.chain === 'BNB Chain')
    expect(bnb).toBeDefined()
    expect(read('../../../chains/bnb/README.md')).toContain(`bscscan.com/address/${bnb?.address}`)
  })

  it('writes every address in checksum form, with links that carry the same address', () => {
    for (const vault of VAULTS) {
      expect(getAddress(vault.address)).toBe(vault.address)
      expect(vault.explorer.endsWith(vault.address)).toBe(true)
      expect(vault.source).toBe(`https://repo.sourcify.dev/${vault.chainId}/${vault.address}`)
    }
  })

  it('marks a test network as not live', () => {
    for (const vault of VAULTS) {
      if (/test/i.test(vault.network)) expect(vault.live).toBe(false)
    }
  })
})

describe('DROP_MAX_PEOPLE', () => {
  it('is the slot limit the Base code holds a gift to', () => {
    expect(read('../../../chains/base/core/src/value.ts')).toContain(`const MAX_SLOTS = ${DROP_MAX_PEOPLE}\n`)
  })
})

describe('shortAddress', () => {
  it('keeps the first six and the last four characters', () => {
    expect(shortAddress('0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C')).toBe('0x808E…975C')
  })
})
