// The deploy record shapes: the real files load, and a malformed copy of each throws with its file name. Not
// covered here: whether a record is true on chain (deploy scripts and Sourcify checked that when they were written).
import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import baseGiftVault from '../../../base/contracts/deployments/base-mainnet-vault.json' with { type: 'json' }
import baseEscrow from '../../../base/contracts/deployments/base-mainnet-vault-v3.json' with { type: 'json' }
import baseSepolia from '../../../base/contracts/deployments/base-sepolia-vault.json' with { type: 'json' }
import bnbClaims from '../../../bnb/deployments/claims-history.json' with { type: 'json' }
import bnbEscrow from '../../../bnb/deployments/bnb-mainnet-vault-v3.json' with { type: 'json' }
import {
  RECORD_FILES,
  loadBaseEscrowRecord,
  loadBaseGiftVaultRecord,
  loadBaseSepoliaRecord,
  loadBnbEscrowRecord,
  loadBnbGiftVaultRecord,
  parseBaseEscrowRecord,
  parseBaseGiftVaultRecord,
  parseBaseSepoliaRecord,
  parseBnbEscrowRecord,
  parseBnbGiftVaultRecord,
} from '../src/records.ts'

type Json = Record<string, unknown>
const copy = (record: object): Json => structuredClone(record) as Json
const without = (record: object, field: string): Json => {
  const next = copy(record)
  delete next[field]
  return next
}
const withField = (record: object, field: string, value: unknown): Json => ({ ...copy(record), [field]: value })

function flipOneLetter(address: string): string {
  const at = address.slice(2).search(/[a-fA-F]/) + 2
  const letter = address.charAt(at)
  const flipped = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()
  return `${address.slice(0, at)}${flipped}${address.slice(at + 1)}`
}

describe('the real records load', () => {
  it('reads the version 3 Base record, checksummed, blocks and times as whole numbers', () => {
    const record = loadBaseEscrowRecord()
    expect(record.file).toBe(RECORD_FILES.baseEscrow)
    expect(record.contract).toBe('B20GiftVault')
    expect(record.address).toBe(getAddress(baseEscrow.address))
    expect(record.block).toBe(63_365_868n)
    expect(record.approver).toBe('0x00C6131dFbC2329164A8253953C785f491E411B9')
    expect(record.owner).toBe(getAddress(baseEscrow.owner))
    expect(record.serviceEnd).toBe(1_814_399_999n)
    expect(record.tokens).toEqual(baseEscrow.tokens.map((token) => getAddress(token)))
    expect(record.tickSpacings).toEqual(Array(10).fill(10))
    expect(record.deployTx).toBe(baseEscrow.deployTx)
    expect(record.eip712).toEqual({ name: 'Moi', version: '3' })
    expect(Object.isFrozen(record) && Object.isFrozen(record.tokens)).toBe(true)
  })

  it('reads the version 3 BNB record with its stock code hash', () => {
    const record = loadBnbEscrowRecord()
    expect(record.file).toBe(RECORD_FILES.bnbEscrow)
    expect(record.contract).toBe('BStockGiftVault')
    expect(record.address).toBe('0x550B6Daa1559D044440dCb64403047698B7fDB37')
    expect(record.block).toBe(136_219_175n)
    expect(record.approver).toBe('0x0e07D888f6D2F7fF69c68282b3202EAfC707A39a')
    expect(record.stockCodehash).toBe('0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9')
    expect(record.tokens).toHaveLength(9)
  })

  it('reads the old Base mainnet record, the Base Sepolia record and the record naming the old BNB vault', () => {
    const first = loadBaseGiftVaultRecord()
    expect(first.vault).toBe('0xf97e6c5e16233092a566a619c5e74F2303139C74')
    expect(first.deployBlock).toBe(61_980_240n)
    expect(first.relayer).toBe(getAddress(baseGiftVault.relayer))
    const sepolia = loadBaseSepoliaRecord()
    expect(sepolia.vault).toBe('0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa')
    expect(sepolia.deployBlock).toBe(59_415_901n)
    const firstBnb = loadBnbGiftVaultRecord()
    expect(firstBnb.vault).toBe('0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C')
    expect(firstBnb.deployBlock).toBe(126_281_406n)
    expect(firstBnb.file).toBe(RECORD_FILES.bnbGiftVault)
  })
})

describe('a malformed version 3 record throws with its file name', () => {
  const file = RECORD_FILES.baseEscrow
  const bnbFile = RECORD_FILES.bnbEscrow

  it('when a field is missing or the record is not an object', () => {
    for (const field of ['address', 'block', 'approver', 'owner', 'serviceEnd', 'tokens', 'tickSpacings', 'eip712', 'deployTx']) {
      expect(() => parseBaseEscrowRecord(without(baseEscrow, field))).toThrow(file)
    }
    expect(() => parseBnbEscrowRecord(without(bnbEscrow, 'stockCodehash'))).toThrow(bnbFile)
    for (const value of [null, [], 'record', 8453]) expect(() => parseBaseEscrowRecord(value)).toThrow(file)
  })

  it('when it carries a field from the old shape', () => {
    for (const field of ['vault', 'deployBlock', 'deployed', 'relayer']) {
      expect(() => parseBaseEscrowRecord(withField(baseEscrow, field, field === 'deployed' ? true : baseEscrow.address))).toThrow(file)
      expect(() => parseBnbEscrowRecord(withField(bnbEscrow, field, 1))).toThrow(bnbFile)
    }
  })

  it('when an address has a wrong checksum or is not an address', () => {
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'address', flipOneLetter(baseEscrow.address)))).toThrow(file)
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'approver', '0x00C6131dFbC2329164A8253953C785f491E411'))).toThrow(file)
    expect(() => parseBnbEscrowRecord(withField(bnbEscrow, 'tokens', [...bnbEscrow.tokens.slice(1), flipOneLetter(bnbEscrow.tokens[0] ?? '')]))).toThrow(bnbFile)
  })

  it('when the chain, the contract or the signing domain is wrong', () => {
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'chainId', 56))).toThrow(file)
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'contract', 'BStockGiftVault'))).toThrow(file)
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'eip712', { name: 'Moi', version: '2' }))).toThrow(file)
    expect(() => parseBnbEscrowRecord(withField(bnbEscrow, 'chainId', 8453))).toThrow(bnbFile)
    expect(() => parseBnbEscrowRecord(baseEscrow)).toThrow(bnbFile)
    expect(() => parseBaseEscrowRecord(bnbEscrow)).toThrow(file)
  })

  it('when the numbers or lists break the vault rules', () => {
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'block', 0))).toThrow(file)
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'block', 1.5))).toThrow(file)
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'block', '63365868'))).toThrow(file)
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'tickSpacings', baseEscrow.tickSpacings.slice(1)))).toThrow(file)
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'tickSpacings', [0, ...baseEscrow.tickSpacings.slice(1)]))).toThrow(file)
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'tokens', []))).toThrow(file)
    const twice = [...baseEscrow.tokens.slice(1), baseEscrow.tokens[1]]
    expect(() => parseBaseEscrowRecord(withField(baseEscrow, 'tokens', twice))).toThrow(file)
    expect(() => parseBnbEscrowRecord(withField(bnbEscrow, 'stockCodehash', `0x${'0'.repeat(64)}`))).toThrow(bnbFile)
    expect(() => parseBnbEscrowRecord(withField(bnbEscrow, 'deployTx', '0x1234'))).toThrow(bnbFile)
  })

  it('names the file the caller gives and the field at fault', () => {
    expect(() => parseBaseEscrowRecord(without(baseEscrow, 'approver'), 'somewhere/else.json')).toThrow(/^somewhere\/else\.json .*approver/)
  })
})

describe('a malformed old record throws with its file name', () => {
  it('for the old Base mainnet record', () => {
    const file = RECORD_FILES.baseGiftVault
    expect(() => parseBaseGiftVaultRecord(withField(baseGiftVault, 'deployed', false))).toThrow(file)
    for (const field of ['vault', 'approver', 'relayer', 'deployBlock', 'serviceEnd', 'tokens']) {
      expect(() => parseBaseGiftVaultRecord(without(baseGiftVault, field))).toThrow(file)
    }
    expect(() => parseBaseGiftVaultRecord(withField(baseGiftVault, 'vault', flipOneLetter(baseGiftVault.vault)))).toThrow(file)
    expect(() => parseBaseGiftVaultRecord(baseEscrow)).toThrow(file)
  })

  it('for the Base Sepolia record', () => {
    const file = RECORD_FILES.baseSepolia
    expect(() => parseBaseSepoliaRecord(withField(baseSepolia, 'chainId', 8453))).toThrow(file)
    expect(() => parseBaseSepoliaRecord(without(baseSepolia, 'deployBlock'))).toThrow(file)
    expect(() => parseBaseSepoliaRecord(withField(baseSepolia, 'vault', flipOneLetter(baseSepolia.vault)))).toThrow(file)
  })

  it('for the record naming the old BNB vault', () => {
    const file = RECORD_FILES.bnbGiftVault
    expect(() => parseBnbGiftVaultRecord(withField(bnbClaims, 'chainId', 8453))).toThrow(file)
    expect(() => parseBnbGiftVaultRecord(without(bnbClaims, 'vault'))).toThrow(file)
    expect(() => parseBnbGiftVaultRecord(withField(bnbClaims, 'vault', flipOneLetter(bnbClaims.vault)))).toThrow(file)
  })
})
