import { getAddress } from 'viem'
import { BSC_RPC } from './bnbChain.ts'
import { currentVaultOn } from './vaults.ts'

// The real gifts the /break page runs Moi's vaults against, one per chain, and the real hand-backs it shows as
// recorded proof. Nothing here is a secret: a gift id, a vault address and a public node are all public.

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

/** A real hand-back on chain: the transaction, the gift it returned, its block and that block's Unix time. */
export type BreakRecord = Readonly<{ txHash: `0x${string}`; giftId: bigint; block: bigint; at: bigint }>

// The vault new gifts go to, so the page attacks the same code a new gift sits in.
function newGiftVault(chainId: number): `0x${string}` {
  const record = currentVaultOn(chainId)
  if (record === null) throw new Error(`The vault list has no vault taking new gifts on chain ${chainId}.`)
  return getAddress(record.address)
}

export const BREAK_GIFTS: Readonly<Record<BreakChain, BreakGift>> = Object.freeze({
  // Moi's demo gift: $1 of NVIDIA sent by the team wallet on 30 November 2026 (tx 0xb2199471...43e, block
  // 64273475), open until 28 February 2027.
  base: Object.freeze({
    chainId: 8453,
    vault: newGiftVault(8453),
    giftId: 2n,
    rpc: 'https://mainnet.base.org',
    explorer: 'https://basescan.org',
  }),
  // Moi's demo gift: $1 of NVIDIA sent by the team wallet on 30 November 2026 (tx 0x704979fe...e59, block
  // 136622883), open until 28 February 2027.
  bnb: Object.freeze({
    chainId: 56,
    vault: newGiftVault(56),
    giftId: 2n,
    rpc: BSC_RPC,
    explorer: 'https://bscscan.com',
  }),
})

/** The real hand-backs per chain, copied from their receipts. Null for a chain with none yet. */
export const BREAK_RECORDED: Readonly<Record<BreakChain, BreakRecord | null>> = Object.freeze({
  // Gift 3, $1 of NVIDIA, handed back to the team wallet by a decline Moi paid for, on 30 November 2026.
  base: Object.freeze({
    txHash: '0xee3c74dc4e33088075ce869d6b47363895c35d2e7d28024feef9dbe1ffff6aad',
    giftId: 3n,
    block: 64274063n,
    at: 1796045188n,
  }),
  // Gift 3, $1 of NVIDIA, handed back to the team wallet by a decline Moi paid for, on 30 November 2026.
  bnb: Object.freeze({
    txHash: '0x8f28ab167b9c5acee72e0e72e45b0240a39b33db6204ff3ce59f61997011d5f7',
    giftId: 3n,
    block: 136623056n,
    at: 1796045661n,
  }),
})
