import { loadBaseEscrowRecord, loadBnbEscrowRecord } from '@moi/escrow/records'
import { currentVault, parseAddress, vaultByAddress as registryVaultAt, type Generation, type VaultRecord as RegistryVault } from '@moi/escrow/registry'
import { getAddress, isAddress } from 'viem'
import baseMainnetRecord from '../../../../chains/base/contracts/deployments/base-mainnet-vault.json' with { type: 'json' }

// The gift vaults, as the pages name them. Each entry is a deployment record: the address a vault lives at and
// where anyone can read its verified source. Listed in the order they went up, so no chain is "the first choice".
//
// Base and BNB Chain each have two vaults on one chain id: the first one, which keeps serving the gifts already in
// it, and the version 3 vault new gifts go to. VAULTS and vaultOn name only the first vaults, because every page
// built before version 3 reads them and must go on reading the same vault. EVERY_VAULT, vaultByAddress and
// currentVaultOn add the version 3 vaults for the pages that know a gift is named by its chain and its vault.

/** One vault. `live` is true once real gifts move through it on a main network. */
export type VaultRecord = Readonly<{
  chain: string
  network: string
  chainId: number
  address: `0x${string}`
  /** Which contract the vault runs. A gift id or a state number means something different in each. */
  generation: Generation
  explorer: string
  /** Where a transaction on this network can be looked up: this, then the transaction's hash. */
  explorerTx: string
  /** The coin this chain's network fee is paid in. */
  feeCoin: string
  source: string
  live: boolean
  /** The first block holding the vault's code. No event of the vault can be older, so a scan starts here. */
  deployBlock: number
  /** The last second, in Unix time, the vault takes as a gift's expiry, where its deploy record names one. */
  serviceEnd?: number
}>

/**
 * The Base mainnet vault a deploy record names, or null for a record that says the vault is not deployed, or
 * that is not a whole Base mainnet record. The deploy script writes the record, so nobody types this address.
 * The address is read the way the server reads it: a bad checksum is no address at all. The service end is kept
 * only when it is a positive whole number, and left out otherwise.
 */
export function baseMainnetVault(record: unknown): VaultRecord | null {
  if (typeof record !== 'object' || record === null) return null
  const { chainId, deployed, vault, deployBlock, serviceEnd } = record as {
    chainId?: unknown
    deployed?: unknown
    vault?: unknown
    deployBlock?: unknown
    serviceEnd?: unknown
  }
  if (chainId !== 8453 || deployed !== true || typeof vault !== 'string' || !isAddress(vault)) return null
  if (typeof deployBlock !== 'number' || !Number.isSafeInteger(deployBlock) || deployBlock <= 0) return null
  const end = typeof serviceEnd === 'number' && Number.isSafeInteger(serviceEnd) && serviceEnd > 0 ? { serviceEnd } : {}
  const address = getAddress(vault)
  return {
    chain: 'Base',
    network: 'Main network',
    chainId: 8453,
    address,
    generation: 'v2-base',
    explorer: `https://basescan.org/address/${address}`,
    explorerTx: 'https://basescan.org/tx/',
    feeCoin: 'ETH',
    source: `https://repo.sourcify.dev/8453/${address}`,
    live: true,
    deployBlock,
    ...end,
  }
}

const baseMainnet = baseMainnetVault(baseMainnetRecord)

/** The Base mainnet vault's service end, from its deploy record, or null where there is no such vault or end. */
export const BASE_MAINNET_SERVICE_END: number | null = baseMainnet?.serviceEnd ?? null

export const VAULTS: readonly VaultRecord[] = Object.freeze([
  {
    chain: 'BNB Chain',
    network: 'Main network',
    chainId: 56,
    address: '0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C',
    generation: 'v1-bnb',
    explorer: 'https://bscscan.com/address/0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C',
    explorerTx: 'https://bscscan.com/tx/',
    feeCoin: 'BNB',
    source: 'https://repo.sourcify.dev/56/0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C',
    live: true,
    // No deploy record holds this one. Found on 25 November 2026 by binary search of eth_getCode on endpoints
    // that serve old state: code first appears at 126281406 and is absent at 126281405. That block's only
    // contract creation is 0xf5ccb5f450f300faec85b7a7f3797efcb60b8fcb16a11df358835aac55cb8dcc, whose receipt
    // names this vault, nextGiftId there is 1, and the vault's first GiftCreated (gift 1) is at 126283036.
    deployBlock: 126_281_406,
  },
  {
    chain: 'Base',
    network: 'Sepolia test network',
    chainId: 84532,
    address: '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa',
    generation: 'v2-base',
    explorer: 'https://sepolia.basescan.org/address/0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa',
    explorerTx: 'https://sepolia.basescan.org/tx/',
    feeCoin: 'ETH',
    source: 'https://repo.sourcify.dev/84532/0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa',
    live: false,
    deployBlock: 59_415_901,
  },
  ...(baseMainnet === null ? [] : [baseMainnet]),
])

/** The vault a page should name for a chain: the one on its main network once there is one, else its test vault. */
export function vaultOn(chain: string): VaultRecord | undefined {
  return VAULTS.find((vault) => vault.chain === chain && vault.live) ?? VAULTS.find((vault) => vault.chain === chain)
}

// How a page names each main network a version 3 vault is on. The vault facts themselves come from the registry.
const ESCROW_CHAINS: Readonly<Record<number, Readonly<{ chain: string; feeCoin: string; explorer: string }>>> = Object.freeze({
  8453: { chain: 'Base', feeCoin: 'ETH', explorer: 'https://basescan.org' },
  56: { chain: 'BNB Chain', feeCoin: 'BNB', explorer: 'https://bscscan.com' },
})

function escrowVaults(): VaultRecord[] {
  return [loadBaseEscrowRecord(), loadBnbEscrowRecord()].map((record) => {
    const vault: RegistryVault | null = registryVaultAt(record.chainId, record.address)
    const facts = ESCROW_CHAINS[record.chainId]
    if (vault === null || facts === undefined) throw new Error(`${record.file} names a vault the pages cannot describe.`)
    return Object.freeze({
      chain: facts.chain,
      network: 'Main network',
      chainId: vault.chainId,
      address: vault.address,
      generation: vault.generation,
      explorer: `${facts.explorer}/address/${vault.address}`,
      explorerTx: `${facts.explorer}/tx/`,
      feeCoin: facts.feeCoin,
      source: `https://repo.sourcify.dev/${vault.chainId}/${vault.address}`,
      live: vault.live,
      deployBlock: Number(vault.deployBlock),
      serviceEnd: Number(record.serviceEnd),
    })
  })
}

/** Every Moi vault, old and new: the first vaults as VAULTS lists them, then the version 3 vaults. */
export const EVERY_VAULT: readonly VaultRecord[] = Object.freeze([...VAULTS, ...escrowVaults()])

/**
 * The vault at `address` on chain `chainId`, old or new, or null when Moi has no vault there. Both sides of the
 * comparison come out of the registry's one address parser, so a lowercase address finds the same vault and a
 * mixed-case address with a wrong checksum finds none (V3-C29).
 */
export function vaultByAddress(chainId: number, address: unknown): VaultRecord | null {
  const found = registryVaultAt(chainId, address)
  if (found === null) return null
  return EVERY_VAULT.find((vault) => vault.chainId === found.chainId && parseAddress(vault.address) === found.address) ?? null
}

/** The vault new gifts on chain `chainId` go to: the version 3 vault on Base (8453) and on BNB Chain (56), else null. */
export function currentVaultOn(chainId: number): VaultRecord | null {
  const current = currentVault(chainId)
  return current === null ? null : vaultByAddress(current.chainId, current.address)
}

/**
 * The vault a saved gift, a key slot or a link that names no vault means: the one vault Moi had on chain
 * `chainId` before version 3, the same one every page before version 3 reads. Null for a chain with none.
 */
export function firstVaultOn(chainId: number): VaultRecord | null {
  const found = VAULTS.filter((vault) => vault.chainId === chainId)
  return found.length === 1 ? (found[0] ?? null) : null
}

/** The most people one drop can hold: the new Base vault and the new BNB Chain vault both cap a gift's slots at 500 (MAX_SLOTS). */
export const DROP_MAX_PEOPLE = 500

/** An address cut to its first six and last four characters, as in `0x808E…975C`. */
export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}
