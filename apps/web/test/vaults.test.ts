// Not covered here: whether a vault is really at its address, or its source really verified (the chain packages
// prove that against the networks). These tests keep the pages' list of vaults from drifting away from the
// records the chain packages hold.
import { readFileSync } from 'node:fs'
import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import { DROP_MAX_PEOPLE, VAULTS, baseMainnetVault, shortAddress, vaultOn } from '../src/lib/vaults.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('VAULTS', () => {
  it('names the Base test vault its own deployment record names', () => {
    const record = JSON.parse(read('../../../chains/base/contracts/deployments/base-sepolia-vault.json')) as { vault: string; chainId: number; deployBlock: number }
    const base = VAULTS.find((vault) => vault.chainId === 84532)
    expect(base?.address).toBe(record.vault)
    expect(base?.chainId).toBe(record.chainId)
    expect(base?.deployBlock).toBe(record.deployBlock)
  })

  it('lists a Base mainnet vault exactly when its deployment record names one', () => {
    const record = JSON.parse(read('../../../chains/base/contracts/deployments/base-mainnet-vault.json')) as { deployed: boolean; vault?: string; deployBlock?: number }
    const mainnet = VAULTS.find((vault) => vault.chainId === 8453)
    if (record.deployed) {
      expect(mainnet?.address).toBe(record.vault)
      expect(mainnet?.deployBlock).toBe(record.deployBlock)
      expect(mainnet?.live).toBe(true)
      expect(vaultOn('Base')).toBe(mainnet)
    } else {
      expect(mainnet).toBeUndefined()
      expect(vaultOn('Base')?.chainId).toBe(84532)
    }
  })

  it('reads a mainnet vault only out of a whole, deployed Base mainnet record', () => {
    const vault = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
    const deployBlock = 61_980_240
    expect(baseMainnetVault({ chainId: 8453, deployed: true, vault, deployBlock })).toMatchObject({ chainId: 8453, address: vault, live: true, feeCoin: 'ETH', deployBlock })
    expect(baseMainnetVault({ chainId: 8453, deployed: false })).toBeNull()
    expect(baseMainnetVault({ chainId: 8453, deployed: false, vault, deployBlock })).toBeNull()
    expect(baseMainnetVault({ chainId: 84532, deployed: true, vault, deployBlock })).toBeNull()
    expect(baseMainnetVault({ chainId: 8453, deployed: true, deployBlock })).toBeNull()
    expect(baseMainnetVault({ chainId: 8453, deployed: true, vault: '0x1234', deployBlock })).toBeNull()
    expect(baseMainnetVault({ chainId: 8453, deployed: true, vault: `${vault.slice(0, -1)}A`, deployBlock })).toBeNull()
    expect(baseMainnetVault({ chainId: 8453, deployed: true, vault: vault.toLowerCase(), deployBlock })?.address).toBe(vault)
    expect(baseMainnetVault({ chainId: 8453, deployed: 'true', vault, deployBlock })).toBeNull()
    expect(baseMainnetVault(null)).toBeNull()
  })

  it('reads a mainnet vault only with a deploy block that is a positive whole number', () => {
    const vault = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
    for (const deployBlock of [undefined, 0, -1, 1.5, '61980240', 2 ** 53]) {
      expect(baseMainnetVault({ chainId: 8453, deployed: true, vault, deployBlock })).toBeNull()
    }
  })

  it('gives every vault a deploy block', () => {
    for (const vault of VAULTS) expect(Number.isSafeInteger(vault.deployBlock) && vault.deployBlock > 0).toBe(true)
    expect(vaultOn('BNB Chain')?.deployBlock).toBe(126_281_406)
  })

  it('names the live vault of a chain ahead of its test vault', () => {
    expect(vaultOn('BNB Chain')?.chainId).toBe(56)
    expect(vaultOn('A chain Moi is not on')).toBeUndefined()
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
