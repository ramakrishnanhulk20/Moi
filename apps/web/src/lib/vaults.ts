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
}>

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
  },
])

/** The most people one drop can hold: the Base vault's own limit on a gift's slots. */
export const DROP_MAX_PEOPLE = 500

/** An address cut to its first six and last four characters, as in `0x808E…975C`. */
export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}
