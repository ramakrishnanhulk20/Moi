import { giftVaultAbi } from '@moi/base/abi/giftVault'
import type { Gift } from '@moi/base/vault'
import { erc20Abi, type Address } from 'viem'
import { readerFor, vaultFor } from './giftRead.ts'

// What the list of sent gifts reads from the chain: every gift's own record, in one request per chain. The
// list says nothing about a gift from memory; the vault is asked each time the page is opened.

/** One sent gift as the vault holds it now. */
export type SentReading = Readonly<{
  gift: Gift
  /** One person's part as the token itself counts shares, or null if the token would not say. */
  sharesPerSlot: bigint | null
  /** How many decimal places the token counts in, or null if it would not say. */
  decimals: number | null
}>

/** The gifts of one chain, by gift id, with that chain's clock at the block they were read at. */
export type SentReadings = Readonly<{ vault: Address; chainNow: bigint; byId: ReadonlyMap<string, SentReading> }>

/**
 * Reads the gifts named, all as of one block. Undefined when Moi has no vault on the chain or the chain did not
 * answer. A gift whose own read failed is left out of the map, and the page says it could not check that one.
 */
export async function readSentGifts(chainId: number, giftIds: readonly bigint[]): Promise<SentReadings | undefined> {
  const vault = vaultFor(chainId)
  const client = readerFor(chainId)
  if (vault === undefined || client === undefined) return undefined
  try {
    const block = await client.getBlock({ blockTag: 'latest' })
    const at = { blockNumber: block.number }
    const about = { address: vault, abi: giftVaultAbi } as const
    const [gifts, shares] = await Promise.all([
      client.multicall({ ...at, allowFailure: true, contracts: giftIds.map((id) => ({ ...about, functionName: 'getGift', args: [id] }) as const) }),
      client.multicall({ ...at, allowFailure: true, contracts: giftIds.map((id) => ({ ...about, functionName: 'giftSharesPerSlot', args: [id] }) as const) }),
    ])
    const tokens = [...new Set(gifts.flatMap((reply) => (reply.status === 'success' ? [(reply.result as Gift).token.toLowerCase()] : [])))] as Address[]
    const places = await client.multicall({ ...at, allowFailure: true, contracts: tokens.map((token) => ({ address: token, abi: erc20Abi, functionName: 'decimals' }) as const) })
    const decimalsOf = new Map(tokens.map((token, index) => [token, places[index]?.status === 'success' ? (places[index].result as number) : null]))
    const byId = new Map<string, SentReading>()
    for (const [index, id] of giftIds.entries()) {
      const reply = gifts[index]
      if (reply?.status !== 'success') continue
      const gift = reply.result as Gift
      const count = shares[index]
      byId.set(id.toString(), {
        gift,
        sharesPerSlot: count?.status === 'success' ? (count.result as bigint) : null,
        decimals: decimalsOf.get(gift.token.toLowerCase() as Address) ?? null,
      })
    }
    return { vault, chainNow: block.timestamp, byId }
  } catch {
    return undefined
  }
}
