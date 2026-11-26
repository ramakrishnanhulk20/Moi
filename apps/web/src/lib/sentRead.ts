import { giftVaultAbi } from '@moi/base/abi/giftVault'
import type { Gift } from '@moi/base/vault'
import { erc20Abi, type Address } from 'viem'
import { BNB_CHAIN_ID } from './bnbChain.ts'
import { readBnbSentGifts, type BnbSentReadings } from './bnbSentRead.ts'
import { readerFor, vaultFor } from './giftRead.ts'
import type { OldBnbGifts } from './oldBnbGifts.ts'
import type { FinalState, MakingGift, SentGift } from './sentGifts.ts'
import { bnbFinalOf, finalOf } from './takeBack.ts'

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

/** What one chain answered, tagged with the chain's own kind of vault so a row never reads one with the other's words. */
export type ChainReading = Readonly<{ chain: 'base'; readings: SentReadings }> | Readonly<{ chain: 'bnb'; readings: BnbSentReadings }>

/** Reads the gifts named from whichever vault `chainId` has: BNB Chain's own, or Base's. Undefined when the chain did not answer. */
export async function readSentGiftsOn(chainId: number, giftIds: readonly bigint[]): Promise<ChainReading | undefined> {
  if (chainId === BNB_CHAIN_ID) {
    const readings = await readBnbSentGifts(giftIds)
    return readings === undefined ? undefined : { chain: 'bnb', readings }
  }
  const readings = await readSentGifts(chainId, giftIds)
  return readings === undefined ? undefined : { chain: 'base', readings }
}

/**
 * How a saved gift ended according to its chain's reading, or null while it can still change or could not be
 * read. A gift is believed only when the vault's gift has the same sender: an id alone could be someone else's.
 */
export function endedAccordingTo(gift: SentGift, reading: ChainReading | 'silent' | undefined): FinalState | null {
  if (reading === undefined || reading === 'silent') return null
  if (reading.chain === 'bnb') {
    const found = reading.readings.byId.get(gift.giftId)
    return found === undefined || found.sender.toLowerCase() !== gift.sender.toLowerCase() ? null : bnbFinalOf(found)
  }
  const found = reading.readings.byId.get(gift.giftId)
  return found === undefined || found.gift.sender.toLowerCase() !== gift.sender.toLowerCase() ? null : finalOf(found.gift)
}

/** A gift on the list, and whether only the first BNB Chain site's own keys know it (this site never edits those). */
export type ListedGift = Readonly<{ sent: SentGift; fromOldSite: boolean }>

/** The list as the page shows it: the gifts, and the keys of gifts whose making did not finish. */
export type SentList = Readonly<{ gifts: readonly ListedGift[]; unfinished: readonly MakingGift[] }>

const giftName = (gift: SentGift) => `${gift.chainId}:${gift.giftId}`

/**
 * Puts every place a sent gift is kept into one list, newest first. A gift is one entry whichever place names it:
 * by chain and gift id, and this browser's own record wins over the first BNB site's. The keys of gifts still being
 * made have no gift id yet, so they are told apart by claim key, and a key whose gift is already on the list is
 * not an unfinished gift. The first BNB site's gifts are kept as they were read: nothing here writes to them.
 */
export function mergeSentSources(saved: readonly SentGift[], making: readonly MakingGift[], old: OldBnbGifts): SentList {
  const byGift = new Map<string, ListedGift>()
  for (const sent of saved) if (!byGift.has(giftName(sent))) byGift.set(giftName(sent), { sent, fromOldSite: false })
  for (const sent of old.sent) if (!byGift.has(giftName(sent))) byGift.set(giftName(sent), { sent, fromOldSite: true })
  const gifts = [...byGift.values()].sort((a, b) => b.sent.madeAt - a.sent.madeAt || Number(BigInt(b.sent.giftId) - BigInt(a.sent.giftId)))

  const finished = new Set(gifts.flatMap(({ sent }) => (sent.claimKey === null ? [] : [sent.claimKey.toLowerCase()])))
  const seen = new Set<string>()
  const unfinished: MakingGift[] = []
  for (const entry of [...making, ...old.making]) {
    const key = entry.claimKey.toLowerCase()
    if (finished.has(key) || seen.has(key)) continue
    seen.add(key)
    unfinished.push(entry)
  }
  return { gifts, unfinished }
}
