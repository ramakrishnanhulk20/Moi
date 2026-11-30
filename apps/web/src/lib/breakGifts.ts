import { getAddress } from 'viem'
import { BSC_RPC } from './bnbChain.ts'
import { VAULTS } from './vaults.ts'

// The real gifts the /break page runs Moi's vaults against, one per chain, and the real take-backs it shows
// as recorded proof. Nothing here is a secret: a gift id, a vault address and a public node are all public.

export type BreakChain = 'base' | 'bnb'

/**
 * One gift the break page simulates on. `giftId` is null while the chain has no demo gift, and the page then
 * says so instead of running anything. `explorer` is the explorer's origin: add `/block/N` or `/tx/hash`.
 */
export type BreakGift = Readonly<{
  chainId: number
  vault: `0x${string}`
  giftId: bigint | null
  rpc: string
  explorer: string
}>

/** A real take-back on chain: the transaction, the gift it returned, its block and that block's Unix time. */
export type BreakRecord = Readonly<{ txHash: `0x${string}`; giftId: bigint; block: bigint; at: bigint }>

function mainnetVault(chainId: number): `0x${string}` {
  const record = VAULTS.find((vault) => vault.chainId === chainId && vault.live)
  if (record === undefined) throw new Error(`The vault list has no main network vault for chain ${chainId}.`)
  return getAddress(record.address)
}

export const BREAK_GIFTS: Readonly<Record<BreakChain, BreakGift>> = Object.freeze({
  // Moi's demo gift: $1 of Apple sent by the team wallet on 27 November 2026, open until 25 February 2027.
  base: Object.freeze({
    chainId: 8453,
    vault: mainnetVault(8453),
    giftId: 2n,
    rpc: 'https://mainnet.base.org',
    explorer: 'https://basescan.org',
  }),
  // Moi's demo gift: $1 of Apple sent by the team wallet on 27 November 2026, open until 25 February 2027.
  bnb: Object.freeze({
    chainId: 56,
    vault: mainnetVault(56),
    giftId: 16n,
    rpc: BSC_RPC,
    explorer: 'https://bscscan.com',
  }),
})

/** The real take-backs per chain, copied from their receipts once they land. Null until then. */
export const BREAK_RECORDED: Readonly<Record<BreakChain, BreakRecord | null>> = Object.freeze({
  // Gift 3, $1 of SpaceX, taken back by the team wallet after its expiry on 30 November 2026.
  base: Object.freeze({
    txHash: '0xac863703a1381d2c61bb5b03a18906e20af3e519317d5f6942fa7c19bb10e8d7',
    giftId: 3n,
    block: 64117755n,
    at: 1796013926n,
  }),
  // Gift 14, $1 of NVIDIA, taken back by the team wallet after its expiry on 27 November 2026.
  bnb: Object.freeze({
    txHash: '0x406fdc2478042537d1a7bcb016ba2c1e3897d5535464f45f0252a11b3909bca3',
    giftId: 14n,
    block: 136072320n,
    at: 1795797681n,
  }),
})
