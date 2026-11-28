// The vault registry and the gift states per generation. Not covered here: whether each vault really sits at its
// address on chain (the deploy records and Sourcify say so; no network is touched), and the record shapes
// themselves (records.test.ts).
import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import baseGiftVault from '../../../base/contracts/deployments/base-mainnet-vault.json' with { type: 'json' }
import baseEscrow from '../../../base/contracts/deployments/base-mainnet-vault-v3.json' with { type: 'json' }
import baseSepolia from '../../../base/contracts/deployments/base-sepolia-vault.json' with { type: 'json' }
import bnbClaims from '../../../bnb/deployments/claims-history.json' with { type: 'json' }
import bnbEscrow from '../../../bnb/deployments/bnb-mainnet-vault-v3.json' with { type: 'json' }
import { VAULTS, currentVault, parseAddress, vaultByAddress, vaultsOn, type Generation } from '../src/registry.ts'
import { GIFT_STATES, giftState } from '../src/state.ts'

function flipOneLetter(address: string): string {
  const at = address.slice(2).search(/[a-fA-F]/) + 2
  const letter = address.charAt(at)
  const flipped = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()
  return `${address.slice(0, at)}${flipped}${address.slice(at + 1)}`
}

describe('the vault list', () => {
  it('holds both generations on Base, from the deploy records', () => {
    expect(vaultsOn(8453)).toEqual([
      { chainId: 8453, address: getAddress(baseGiftVault.vault), generation: 'v2-base', eip712Version: '2', live: true, deployBlock: 61_980_240n },
      { chainId: 8453, address: getAddress(baseEscrow.address), generation: 'v3', eip712Version: '3', live: true, deployBlock: 63_365_868n },
    ])
    expect(vaultsOn(8453)[1]?.address).toBe('0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265')
  })

  it('holds both generations on BNB Chain, the first vault named by the claims history', () => {
    expect(vaultsOn(56)).toEqual([
      { chainId: 56, address: getAddress(bnbClaims.vault), generation: 'v1-bnb', eip712Version: '1', live: true, deployBlock: 126_281_406n },
      { chainId: 56, address: getAddress(bnbEscrow.address), generation: 'v3', eip712Version: '3', live: true, deployBlock: 136_219_175n },
    ])
    expect(vaultsOn(56)[0]?.address).toBe('0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C')
    expect(vaultsOn(56)[1]?.address).toBe('0x550B6Daa1559D044440dCb64403047698B7fDB37')
  })

  it('keeps the Base test vault, marked not live, and nothing for a chain Moi is not on', () => {
    expect(vaultsOn(84532)).toEqual([
      { chainId: 84532, address: getAddress(baseSepolia.vault), generation: 'v2-base', eip712Version: '2', live: false, deployBlock: 59_415_901n },
    ])
    expect(vaultsOn(1)).toEqual([])
    expect(VAULTS).toHaveLength(5)
  })

  it('cannot be changed by a caller', () => {
    expect(Object.isFrozen(VAULTS)).toBe(true)
    expect(VAULTS.every((vault) => Object.isFrozen(vault))).toBe(true)
    expect(Object.isFrozen(vaultsOn(8453))).toBe(true)
  })

  it('names each chain and address once', () => {
    const keys = VAULTS.map((vault) => `${vault.chainId}:${vault.address}`)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('currentVault', () => {
  it('sends new gifts to the version 3 vault on Base and on BNB Chain', () => {
    expect(currentVault(8453)?.address).toBe(getAddress(baseEscrow.address))
    expect(currentVault(8453)?.generation).toBe('v3')
    expect(currentVault(56)?.address).toBe(getAddress(bnbEscrow.address))
    expect(currentVault(56)?.generation).toBe('v3')
  })

  it('sends no new gift to an old vault or a chain without a version 3 vault', () => {
    expect(currentVault(84532)).toBeNull()
    expect(currentVault(1)).toBeNull()
    expect(currentVault(Number.NaN)).toBeNull()
  })
})

describe('parseAddress, the one address parser', () => {
  const checksummed = '0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265'

  it('returns a lowercase or checksummed address checksummed', () => {
    expect(parseAddress(checksummed)).toBe(checksummed)
    expect(parseAddress(checksummed.toLowerCase())).toBe(checksummed)
  })

  it('refuses a wrong checksum, which viem getAddress alone would quietly fix', () => {
    const wrong = flipOneLetter(checksummed)
    expect(getAddress(wrong)).toBe(checksummed)
    expect(parseAddress(wrong)).toBeNull()
    expect(parseAddress(`0x${checksummed.slice(2).toUpperCase()}`)).toBeNull()
  })

  it('refuses anything that is not a 20-byte hex address', () => {
    for (const value of [
      '',
      '0x',
      checksummed.slice(0, 41),
      `${checksummed}00`,
      `0X${checksummed.slice(2)}`,
      checksummed.slice(2),
      ` ${checksummed}`,
      `${checksummed} `,
      `${checksummed.slice(0, 41)}g`,
      undefined,
      null,
      42,
      { address: checksummed },
    ]) {
      expect(parseAddress(value)).toBeNull()
    }
  })
})

describe('vaultByAddress', () => {
  it('finds each vault by its checksummed and its lowercase address', () => {
    for (const vault of VAULTS) {
      expect(vaultByAddress(vault.chainId, vault.address)).toBe(vault)
      expect(vaultByAddress(vault.chainId, vault.address.toLowerCase())).toBe(vault)
    }
  })

  it('tells the two vaults on one chain apart', () => {
    expect(vaultByAddress(8453, baseGiftVault.vault)?.generation).toBe('v2-base')
    expect(vaultByAddress(8453, baseEscrow.address)?.generation).toBe('v3')
    expect(vaultByAddress(56, bnbClaims.vault)?.generation).toBe('v1-bnb')
    expect(vaultByAddress(56, bnbEscrow.address)?.generation).toBe('v3')
  })

  it('finds nothing for a vault on the wrong chain, an unknown address or a wrong checksum', () => {
    expect(vaultByAddress(56, baseEscrow.address)).toBeNull()
    expect(vaultByAddress(8453, bnbEscrow.address)).toBeNull()
    expect(vaultByAddress(84532, baseGiftVault.vault)).toBeNull()
    expect(vaultByAddress(8453, '0x0000000000000000000000000000000000000000')).toBeNull()
    expect(vaultByAddress(8453, baseEscrow.approver)).toBeNull()
    expect(vaultByAddress(8453, flipOneLetter(baseEscrow.address))).toBeNull()
    expect(vaultByAddress(8453, 'not an address')).toBeNull()
    expect(vaultByAddress(8453.5, baseEscrow.address)).toBeNull()
  })
})

describe('gift states per generation', () => {
  it('names the version 3 states in GiftEscrow.State order', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => giftState('v3', n))).toEqual([
      'None',
      'Open',
      'Claimed',
      'Declined',
      'TakenBack',
      'Closed',
      'Refunded',
    ])
  })

  it('reads one number differently per generation', () => {
    expect(giftState('v3', 4)).toBe('TakenBack')
    expect(giftState('v2-base', 4)).toBe('Closed')
    expect(giftState('v3', 5)).toBe('Closed')
    expect(giftState('v2-base', 5)).toBe('Refunded')
    expect(giftState('v1-bnb', 3)).toBe('Refunded')
    expect(GIFT_STATES['v2-base']).toEqual(['None', 'Open', 'Claimed', 'Declined', 'Closed', 'Refunded'])
    expect(GIFT_STATES['v1-bnb']).toEqual(['None', 'Open', 'Claimed', 'Refunded'])
  })

  it('has states for every generation in the registry', () => {
    for (const vault of VAULTS) expect(giftState(vault.generation, 0)).toBe('None')
  })

  it('refuses a number past the enum, a fraction, a negative, or an unknown generation', () => {
    expect(() => giftState('v3', 7)).toThrow(RangeError)
    expect(() => giftState('v2-base', 6)).toThrow(RangeError)
    expect(() => giftState('v1-bnb', 4)).toThrow(RangeError)
    expect(() => giftState('v3', 1.5)).toThrow(RangeError)
    expect(() => giftState('v3', -1)).toThrow(RangeError)
    expect(() => giftState('v3', Number.NaN)).toThrow(RangeError)
    expect(() => giftState('v4' as Generation, 1)).toThrow(RangeError)
    expect(() => giftState('toString' as Generation, 1)).toThrow(RangeError)
  })

  it('cannot be changed by a caller', () => {
    expect(Object.isFrozen(GIFT_STATES) && Object.isFrozen(GIFT_STATES.v3)).toBe(true)
  })
})
