import { getAddress, isAddress, type Address } from 'viem'
import {
  loadBaseEscrowRecord,
  loadBaseGiftVaultRecord,
  loadBaseSepoliaRecord,
  loadBnbEscrowRecord,
  loadBnbGiftVaultRecord,
} from './records.ts'

// Every Moi vault, old and new, built from the deploy records so no address is typed here. Two vaults share one
// chain id on Base and on BNB Chain, so a vault is always named by its chain id and its address together, never by
// the chain id alone. Links and pages resolve only to vaults in this list (V3-C29).

/** Which contract a vault runs: the first BNB vault, the first Base vault, or the shared version 3 escrow. */
export type Generation = 'v1-bnb' | 'v2-base' | 'v3'

export type Eip712Version = '1' | '2' | '3'

export type VaultRecord = Readonly<{
  chainId: number
  address: Address
  generation: Generation
  /** The version in the vault's EIP-712 domain, so a signature for one generation never counts in another. */
  eip712Version: Eip712Version
  /** True for a vault on a main network, where real gifts sit. A test network vault is false. */
  live: boolean
  /** The first block holding the vault's code. No event of the vault is older, so a scan starts here. */
  deployBlock: bigint
}>

/**
 * The one address parser. Every address the registry holds and every address a caller asks about passes through
 * it, so a lookup always compares two outputs of the same parser (V3-C29). Accepts a 20-byte hex address that is
 * all lowercase or correctly checksummed and returns it checksummed; returns null for anything else, including a
 * mixed-case address with a wrong checksum. viem's getAddress alone would quietly re-checksum that, so the strict
 * check comes first.
 */
export function parseAddress(value: unknown): Address | null {
  if (typeof value !== 'string' || !isAddress(value, { strict: true })) return null
  return getAddress(value)
}

// GiftVault.sol on BNB Chain hashes under EIP712("Moi", "1"), Base's GiftVault.sol under ("Moi", "2"), and
// GiftEscrow.sol under ("Moi", "3"). The v3 records also state their version, and the record schema holds it to "3".
function versionOf(generation: Generation): Eip712Version {
  switch (generation) {
    case 'v1-bnb':
      return '1'
    case 'v2-base':
      return '2'
    case 'v3':
      return '3'
  }
}

function entry(file: string, chainId: number, address: string, generation: Generation, live: boolean, deployBlock: bigint): VaultRecord {
  const parsed = parseAddress(address)
  if (parsed === null) throw new Error(`${file} names a vault address the registry cannot parse.`)
  return Object.freeze({ chainId, address: parsed, generation, eip712Version: versionOf(generation), live, deployBlock })
}

function build(): readonly VaultRecord[] {
  const firstBnb = loadBnbGiftVaultRecord()
  const sepolia = loadBaseSepoliaRecord()
  const firstBase = loadBaseGiftVaultRecord()
  const baseEscrow = loadBaseEscrowRecord()
  const bnbEscrow = loadBnbEscrowRecord()
  // In the order they went up.
  const vaults = [
    entry(firstBnb.file, firstBnb.chainId, firstBnb.vault, 'v1-bnb', true, firstBnb.deployBlock),
    entry(sepolia.file, sepolia.chainId, sepolia.vault, 'v2-base', false, sepolia.deployBlock),
    entry(firstBase.file, firstBase.chainId, firstBase.vault, 'v2-base', true, firstBase.deployBlock),
    entry(baseEscrow.file, baseEscrow.chainId, baseEscrow.address, 'v3', true, baseEscrow.block),
    entry(bnbEscrow.file, bnbEscrow.chainId, bnbEscrow.address, 'v3', true, bnbEscrow.block),
  ]
  for (const [index, vault] of vaults.entries()) {
    if (vaults.findIndex((other) => other.chainId === vault.chainId && other.address === vault.address) !== index) {
      throw new Error(`Two records name vault ${vault.address} on chain ${vault.chainId}.`)
    }
    if (vaults.filter((other) => other.chainId === vault.chainId && takesNewGifts(other)).length > 1) {
      throw new Error(`More than one vault on chain ${vault.chainId} would take new gifts.`)
    }
  }
  return Object.freeze(vaults)
}

function takesNewGifts(vault: VaultRecord): boolean {
  return vault.generation === 'v3' && vault.live
}

/** Every Moi vault, in the order they went up. */
export const VAULTS: readonly VaultRecord[] = build()

/**
 * The one vault at `address` on chain `chainId`, or null when Moi has no vault there, the chain id is not a whole
 * number, or the address does not pass parseAddress (so a wrong checksum is no vault at all). A lowercase address
 * finds the same vault as its checksummed form.
 */
export function vaultByAddress(chainId: number, address: unknown): VaultRecord | null {
  if (!Number.isSafeInteger(chainId)) return null
  const parsed = parseAddress(address)
  if (parsed === null) return null
  const matches = VAULTS.filter((vault) => vault.chainId === chainId && vault.address === parsed)
  return matches.length === 1 ? (matches[0] ?? null) : null
}

/** Every Moi vault on chain `chainId`, oldest first. Empty for a chain Moi is not on. */
export function vaultsOn(chainId: number): readonly VaultRecord[] {
  return Object.freeze(VAULTS.filter((vault) => vault.chainId === chainId))
}

/**
 * The vault new gifts on chain `chainId` go to: the version 3 vault on Base (8453) and on BNB Chain (56). Null for
 * any other chain, the Base test network included, because no new gift goes to an old vault.
 */
export function currentVault(chainId: number): VaultRecord | null {
  return VAULTS.find((vault) => vault.chainId === chainId && takesNewGifts(vault)) ?? null
}
