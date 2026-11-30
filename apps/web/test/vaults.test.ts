// Not covered here: whether a vault is really at its address, or its source really verified (the chain packages
// prove that against the networks). These tests keep the pages' list of vaults from drifting away from the
// records the chain packages hold, and keep the first vaults the only ones the pre-version 3 exports name.
import { readFileSync } from 'node:fs'
import { VAULTS as REGISTRY } from '@moi/escrow/registry'
import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import { DROP_MAX_PEOPLE, EVERY_VAULT, VAULTS, baseMainnetVault, currentVaultOn, firstVaultOn, shortAddress, vaultByAddress, vaultOn } from '../src/lib/vaults.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

type EscrowFile = { address: string; chainId: number; block: number; serviceEnd: number }
const BASE_V3 = JSON.parse(read('../../../chains/base/contracts/deployments/base-mainnet-vault-v3.json')) as EscrowFile
const BNB_V3 = JSON.parse(read('../../../chains/bnb/deployments/bnb-mainnet-vault-v3.json')) as EscrowFile
const BASE_FIRST = (JSON.parse(read('../../../chains/base/contracts/deployments/base-mainnet-vault.json')) as { vault: string }).vault
const BNB_FIRST = '0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C'
const SEPOLIA = (JSON.parse(read('../../../chains/base/contracts/deployments/base-sepolia-vault.json')) as { vault: string }).vault

// Capitalises the first lowercase letter of a checksummed address: still mixed case, so its checksum is now wrong.
function badChecksum(address: string): string {
  const at = address.slice(2).search(/[a-f]/) + 2
  if (at < 2) throw new Error('This address has no lowercase letter to change.')
  return `${address.slice(0, at)}${address.charAt(at).toUpperCase()}${address.slice(at + 1)}`
}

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

describe('the first vaults, as every page before version 3 reads them', () => {
  it('keeps VAULTS and vaultOn on the first vaults, with no version 3 vault in them', () => {
    expect(VAULTS.map((vault) => vault.address)).toEqual([BNB_FIRST, SEPOLIA, BASE_FIRST])
    expect(VAULTS.map((vault) => vault.generation)).toEqual(['v1-bnb', 'v2-base', 'v2-base'])
    expect(vaultOn('Base')?.address).toBe(BASE_FIRST)
    expect(vaultOn('BNB Chain')?.address).toBe(BNB_FIRST)
    for (const vault of VAULTS) expect([BASE_V3.address, BNB_V3.address]).not.toContain(vault.address)
  })

  it('names the one first vault of each chain, the same one the registry has before version 3', () => {
    expect(firstVaultOn(8453)?.address).toBe(BASE_FIRST)
    expect(firstVaultOn(56)?.address).toBe(BNB_FIRST)
    expect(firstVaultOn(84532)?.address).toBe(SEPOLIA)
    for (const chainId of [8453, 56, 84532]) {
      const before = REGISTRY.filter((vault) => vault.chainId === chainId && vault.generation !== 'v3')
      expect(before.map((vault) => vault.address)).toEqual([firstVaultOn(chainId)?.address])
    }
    expect(firstVaultOn(1)).toBeNull()
    expect(firstVaultOn(Number.NaN)).toBeNull()
  })
})

describe('EVERY_VAULT', () => {
  it('is VAULTS, unchanged, then the version 3 vaults from their deploy records', () => {
    expect(EVERY_VAULT.slice(0, VAULTS.length)).toEqual([...VAULTS])
    const added = EVERY_VAULT.slice(VAULTS.length)
    expect(added.map((vault) => [vault.chainId, vault.address, vault.generation, vault.deployBlock, vault.serviceEnd])).toEqual([
      [8453, getAddress(BASE_V3.address), 'v3', BASE_V3.block, BASE_V3.serviceEnd],
      [56, getAddress(BNB_V3.address), 'v3', BNB_V3.block, BNB_V3.serviceEnd],
    ])
    expect(added.map((vault) => [vault.chain, vault.network, vault.feeCoin, vault.live])).toEqual([
      ['Base', 'Main network', 'ETH', true],
      ['BNB Chain', 'Main network', 'BNB', true],
    ])
  })

  it('holds exactly the vaults the escrow registry holds, with the same facts', () => {
    const facts = (vault: { chainId: number; address: string; generation: string; live: boolean; deployBlock: number | bigint }) =>
      `${vault.chainId}:${vault.address}:${vault.generation}:${vault.live}:${vault.deployBlock}`
    expect(EVERY_VAULT.map(facts)).toEqual(REGISTRY.map(facts))
  })

  it('writes every address in checksum form, with links that carry the same address', () => {
    for (const vault of EVERY_VAULT) {
      expect(getAddress(vault.address)).toBe(vault.address)
      expect(vault.explorer.endsWith(`/address/${vault.address}`)).toBe(true)
      expect(vault.explorerTx).toBe(vault.chainId === 56 ? 'https://bscscan.com/tx/' : vault.chainId === 8453 ? 'https://basescan.org/tx/' : 'https://sepolia.basescan.org/tx/')
      expect(vault.source).toBe(`https://repo.sourcify.dev/${vault.chainId}/${vault.address}`)
    }
  })
})

describe('vaultByAddress', () => {
  it('finds every vault, old and new, by its chain and its address', () => {
    for (const vault of EVERY_VAULT) expect(vaultByAddress(vault.chainId, vault.address)).toBe(vault)
  })

  it('finds the same vault from a lowercase address, and none from a wrong checksum', () => {
    expect(vaultByAddress(8453, BASE_V3.address.toLowerCase())?.address).toBe(getAddress(BASE_V3.address))
    expect(vaultByAddress(56, BNB_FIRST.toLowerCase())?.address).toBe(BNB_FIRST)
    expect(vaultByAddress(8453, badChecksum(getAddress(BASE_V3.address)))).toBeNull()
    expect(vaultByAddress(56, badChecksum(BNB_FIRST))).toBeNull()
  })

  it.each([
    ['a vault asked for on another chain', 56, BASE_V3.address],
    ['the Base test vault asked for on Base mainnet', 8453, SEPOLIA],
    ['an address Moi has no vault at', 8453, '0x1111111111111111111111111111111111111111'],
    ['a short address', 8453, '0x1234'],
    ['a value that is not text', 8453, 42],
    ['a chain id that is not a whole number', 8453.5, BASE_V3.address],
  ])('finds nothing for %s', (_, chainId, address) => {
    expect(vaultByAddress(chainId as number, address)).toBeNull()
  })
})

describe('currentVaultOn', () => {
  it('names the version 3 vault on Base and on BNB Chain, from the deploy records', () => {
    expect(currentVaultOn(8453)?.address).toBe(getAddress(BASE_V3.address))
    expect(currentVaultOn(56)?.address).toBe(getAddress(BNB_V3.address))
    expect(currentVaultOn(8453)?.generation).toBe('v3')
    expect(currentVaultOn(56)?.serviceEnd).toBe(BNB_V3.serviceEnd)
  })

  it('names no vault on the Base test network or a chain Moi is not on, because no new gift goes to an old vault', () => {
    expect(currentVaultOn(84532)).toBeNull()
    expect(currentVaultOn(1)).toBeNull()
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
