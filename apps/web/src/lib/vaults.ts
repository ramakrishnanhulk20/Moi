import { getAddress, isAddress } from 'viem'
import baseMainnetRecord from '../../../../chains/base/contracts/deployments/base-mainnet-vault.json' with { type: 'json' }

// The gift vaults, as the pages name them. Each entry is a deployment record: the address a vault lives at and
// where anyone can read its verified source. Listed in the order they went up, so no chain is "the first choice".

/** One vault. `live` is true once real gifts move through it on a main network. */
export type VaultRecord = Readonly<{
  chain: string
  network: string
  chainId: number
  address: `0x${string}`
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
 * only when it is a positive whole number, and left out otherwise, so the send page then offers no wait at all.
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

/** The most people one drop can hold: the Base vault's own limit on a gift's slots. */
export const DROP_MAX_PEOPLE = 500

/** An address cut to its first six and last four characters, as in `0x808E…975C`. */
export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}
