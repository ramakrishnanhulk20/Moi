import { isAddressEqual, type Address } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import type { MakingGift } from './sentGifts.ts'

// What to do with the saved key of a gift bought into a version 3 vault whose making did not finish: a tab that
// closed mid-send, a wallet that said no, a relay that never answered. The chain decides, never the browser's
// memory of what happened, and a key is let go only when the chain shows it can no longer make a gift. Works for
// Base and BNB Chain alike: each chain's reads are passed in.

/** The most gift ids one recovery reads before it stops looking and answers 'unknown'. */
export const RECOVERY_WALK_MOST = 2_000n
// Gifts are read this many at a time, so a busy vault is walked in a few round trips rather than one per gift.
const WALK_PAGE = 25n

/**
 * How long past its landsBefore an unused key is kept, in seconds. A block mined just before the deadline can reach
 * a node minutes after it, so a key read as unused soon after the deadline is not yet proof that no gift came of it.
 */
export const KEY_DROP_MARGIN_SECONDS = 300n

/** The latest block as one read answers it: its number, and its time in seconds. */
export type ChainBlock = Readonly<{ number: bigint; timestamp: bigint }>

/** A gift as recovery needs it: who sent it and which key opens it. */
export type GiftSeen = Readonly<{ sender: Address; claimKey: Address }>

/**
 * One chain's reads on a version 3 vault, each throwing when the chain does not answer. `keyUsed` takes the claim
 * key's address and answers as of block `blockNumber`. `giftAt` answers null when no gift has that id.
 */
export type BuyRecoveryReads = Readonly<{
  keyUsed: (vault: Address, key: Address, blockNumber: bigint) => Promise<boolean>
  giftAt: (vault: Address, id: bigint) => Promise<GiftSeen | null>
  nextGiftId: (vault: Address) => Promise<bigint>
}>

/**
 * 'found': the gift this key and sender made; the caller puts it on the sent list with finishMaking. 'drop': the
 * key was never used and its time to land, and the margin after it, have passed, so no gift can come of it.
 * 'waiting': unused, and a purchase could still land. 'unknown': the chain did not answer, the key was used and its gift was not found
 * within RECOVERY_WALK_MOST ids, or the record names no vault; nothing is changed.
 */
export type BuyRecovery =
  | Readonly<{ kind: 'found'; giftId: bigint }>
  | Readonly<{ kind: 'drop' }>
  | Readonly<{ kind: 'waiting' }>
  | Readonly<{ kind: 'unknown' }>

const UNKNOWN: BuyRecovery = Object.freeze({ kind: 'unknown' })

const ours = (gift: unknown, key: Address, sender: Address): boolean => {
  if (gift === null) return false
  if (typeof gift !== 'object') throw new TypeError('A gift read is not a gift.')
  const { sender: from, claimKey } = gift as { sender?: unknown; claimKey?: unknown }
  if (typeof from !== 'string' || typeof claimKey !== 'string') throw new TypeError('A gift read is not a gift.')
  return isAddressEqual(claimKey as Address, key) && isAddressEqual(from as Address, sender)
}

/** The reads a walk over a vault's gifts takes: its next gift id, and one gift by id, null when no gift has it. */
export type GiftWalk<G extends GiftSeen> = Readonly<{
  nextGiftId: (vault: Address) => Promise<bigint>
  giftAt: (vault: Address, id: bigint) => Promise<G | null>
}>

/**
 * The gift `sender` made with the key whose address is `key`, and its id, looked for among the vault's gifts newest
 * first, from nextGiftId - 1 down to `firstId` (never below 1), at most RECOVERY_WALK_MOST of them; null when none of
 * them is. Read the key as used first: the gift it made then has an id below the nextGiftId read here. Throws when a
 * read fails or answers something that is not a gift id or a gift.
 */
export async function findGiftByKey<G extends GiftSeen>(vault: Address, key: Address, sender: Address, firstId: bigint, reads: GiftWalk<G>): Promise<Readonly<{ giftId: bigint; gift: G }> | null> {
  const next: unknown = await reads.nextGiftId(vault)
  if (typeof next !== 'bigint') throw new TypeError('A gift id read is not a number.')
  const lowest = firstId < 1n ? 1n : firstId
  const floor = next - RECOVERY_WALK_MOST > lowest ? next - RECOVERY_WALK_MOST : lowest
  for (let top = next - 1n; top >= floor; top -= WALK_PAGE) {
    const ids: bigint[] = []
    for (let id = top; id >= floor && id > top - WALK_PAGE; id -= 1n) ids.push(id)
    const gifts = await Promise.all(ids.map((id) => reads.giftAt(vault, id)))
    for (const [index, gift] of gifts.entries()) {
      const id = ids[index]
      if (id !== undefined && gift !== null && ours(gift, key, sender)) return { giftId: id, gift }
    }
  }
  return null
}

/**
 * Settles one saved key of a version 3 purchase. `block` is the chain's latest block, read before this is called,
 * and the key's use is read at that same block number, so the time an unused key is judged against is the time of
 * the very block it was read at, whichever node answers each read. A used key is looked for among the vault's
 * gifts newest first, from nextGiftId - 1 down to the record's firstId, at most RECOVERY_WALK_MOST of them. An
 * unused key is dropped only once the block's time is past the record's landsBefore plus KEY_DROP_MARGIN_SECONDS;
 * a record without one is never dropped. Any read that fails or answers something that is not what it should be,
 * the block included, gives 'unknown', and 'unknown' never drops a key.
 */
export async function recoverBuy(making: MakingGift, reads: BuyRecoveryReads, block: ChainBlock): Promise<BuyRecovery> {
  const vault = making.vault
  if (vault === undefined) return UNKNOWN
  try {
    const { number, timestamp } = block
    if (typeof number !== 'bigint' || typeof timestamp !== 'bigint') return UNKNOWN
    const key = privateKeyToAddress(making.claimKey)
    const used: unknown = await reads.keyUsed(vault, key, number)
    if (typeof used !== 'boolean') return UNKNOWN
    if (!used) {
      if (making.landsBefore === undefined || timestamp <= BigInt(making.landsBefore) + KEY_DROP_MARGIN_SECONDS) return { kind: 'waiting' }
      return { kind: 'drop' }
    }

    const found = await findGiftByKey(vault, key, making.sender, BigInt(making.firstId), reads)
    return found === null ? UNKNOWN : { kind: 'found', giftId: found.giftId }
  } catch {
    return UNKNOWN
  }
}
