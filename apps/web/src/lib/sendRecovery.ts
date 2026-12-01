import type { Hex } from 'viem'
import { KEY_DROP_MARGIN_SECONDS, type ChainBlock } from './buyRecovery.ts'
import type { FoundGift } from './sendChain.ts'
import type { MakingGift } from './sentGifts.ts'

// What to do with a gift key that was saved and whose making did not finish: a tab that closed, a wallet that
// said no, a chain that was slow. The chain decides, never the browser's memory of what happened.

/** A run that stopped with nothing made is believed only after this long, in seconds, with the key still unused on the chain. */
export const STOPPED_WAIT = 600
/**
 * A gift made in one batch carries its purchase's five-minute limit, so a key saved this long ago, in seconds,
 * and still unused belongs to a batch that can no longer land.
 */
export const BATCH_WINDOW = 900
/** The vault wants over an hour left on a gift when it is made. With less than this, in seconds, it is not started. */
export const LEAST_ROOM = 2 * 3600

/** What looking for one saved key came to. */
export type Settled =
  /** The gift exists. It is on the sent list now and the saved key is let go. */
  | Readonly<{ kind: 'found'; giftId: bigint }>
  /** The stock was bought and the gift was never made. `tooLate` when too little of its time is left to make it. */
  | Readonly<{ kind: 'bought'; making: MakingGift; tooLate: boolean }>
  /** No gift yet, and one could still land. */
  | Readonly<{ kind: 'in_flight'; making: MakingGift }>
  /** No gift was made and none can be: the key is let go. */
  | Readonly<{ kind: 'gone' }>
  /** The run stopped moments ago with nothing made. Nothing to show; the key waits out STOPPED_WAIT and the margin after it. */
  | Readonly<{ kind: 'quiet' }>
  /** The chain did not answer, or the list would not take the gift. Everything stays as it was. */
  | Readonly<{ kind: 'unreadable'; making: MakingGift }>

export type RecoveryIO = Readonly<{
  /** Whether the key made a gift, read at block `blockNumber`. 'unreadable' when that read fails, a node behind that block included. */
  find: (making: MakingGift, blockNumber: bigint) => Promise<FoundGift | 'unused' | 'unreadable'>
  /** The chain's latest block, its number and its time in seconds, or undefined when it does not answer. */
  now: (chainId: number) => Promise<ChainBlock | undefined>
  finish: (making: MakingGift, giftId: bigint) => boolean
  drop: (claimKey: Hex) => void
}>

// A key is dropped only when the very block its use was read at is past `endsAt` plus the margin: a block mined just
// before the end can reach a node minutes after it.
const pastMargin = (time: bigint, endsAt: number): boolean => time > BigInt(endsAt) + KEY_DROP_MARGIN_SECONDS

/**
 * Settles one saved key. The latest block is read first and the key's use is read at that block's number, so the
 * time the key is judged against is the time of the block it was read at, whichever node answers. A key is let go in
 * exactly two cases: the vault says it was never used and either its run stopped STOPPED_WAIT ago, or the gift was to
 * be made in one batch and BATCH_WINDOW has passed, each with KEY_DROP_MARGIN_SECONDS more on top. A key whose stock
 * was bought is never let go here: only its sender can do that. A block or a read that fails keeps everything as it was.
 */
export async function settleMaking(making: MakingGift, io: RecoveryIO): Promise<Settled> {
  const block = await io.now(making.chainId)
  if (block === undefined || typeof block.number !== 'bigint' || typeof block.timestamp !== 'bigint') return { kind: 'unreadable', making }
  const found = await io.find(making, block.number)
  if (found === 'unreadable') return { kind: 'unreadable', making }
  if (found !== 'unused') return io.finish(making, found.giftId) ? { kind: 'found', giftId: found.giftId } : { kind: 'unreadable', making }
  const time = block.timestamp
  const now = Number(time)
  if (making.stoppedAt !== null) {
    if (!pastMargin(time, making.stoppedAt + STOPPED_WAIT)) return { kind: 'quiet' }
    io.drop(making.claimKey)
    return { kind: 'gone' }
  }
  if (making.stage === 'bought') return { kind: 'bought', making, tooLate: Number(making.expiry) - now < LEAST_ROOM }
  if (!pastMargin(time, making.madeAt + BATCH_WINDOW)) return { kind: 'in_flight', making }
  io.drop(making.claimKey)
  return { kind: 'gone' }
}
