import type { Address, Hex } from 'viem'
import type { EscrowGift, GiftRef, GiftValueReading } from './adapter.ts'
import { isPublicCode, loggableDetail } from './gate.ts'
import { vaultByAddress } from './registry.ts'
import { GIFT_STATES } from './state.ts'

// The daily refund keeper for one version 3 vault, on any chain. Each chain hands in its own reads, value, relayer
// and store through EscrowKeeperPorts, so the rules below (V3-C54, the $0.50 floor, the cursor) hold for Base and
// BNB Chain by construction. This file reads no network and holds no store of its own.

/**
 * Gifts read per batch. A gift with a full 512-byte note is about 2 KB of reply, so 100 stay far under a 1 MB reply
 * cap, and one batch's below-floor read stays well inside Base's store limit of 500 ids.
 */
export const ESCROW_KEEPER_SCAN_BATCH = 100
/** New valuations per run, so a flood of dust gifts slows the keeper down but never stops it. */
export const ESCROW_KEEPER_MAX_VALUATIONS = 200
export const ESCROW_KEEPER_DEFAULT_MAX_REFUNDS = 50
const MAX_REFUNDS_LIMIT = 1_000

const TX_HASH = /^0x[0-9a-fA-F]{64}$/

/** A chain relayer's answer for one refund: 'refunded' only on the vault's GiftRefunded for that gift and sender. */
export type KeeperRefund = Readonly<{ kind: 'refunded'; hash: Hex }> | Readonly<{ kind: 'refused'; code: string; detail?: string }>

/**
 * The keeper's memory for one vault, keyed by that vault, so a new vault starts from gift 1 with its own cursor.
 * Every call answers 'store_unavailable' on any doubt and never reads a lost reply as success.
 */
export type EscrowKeeperState = Readonly<{
  /** Runs `fn` under the vault's keeper lock; `stillHeld` re-reads it. */
  withLock: <T>(
    ttlMs: number,
    fn: (stillHeld: () => Promise<boolean>) => Promise<T>,
  ) => Promise<Readonly<{ ran: true; value: T }> | Readonly<{ ran: false; reason: 'busy' | 'store_unavailable' }>>
  /** The first gift id not yet passed; 1 for a new vault. */
  readCursor: () => Promise<bigint | 'store_unavailable'>
  /** Moves the cursor forward to `to`, never back, and answers the value now held. */
  advanceCursor: (to: bigint) => Promise<bigint | 'store_unavailable'>
  /** Whether each gift is in the below-floor set, in the order given. */
  readBelowFloor: (ids: readonly bigint[]) => Promise<readonly boolean[] | 'store_unavailable'>
  /** Adds gifts the keeper will never pay for to the below-floor set. */
  recordBelowFloor: (ids: readonly bigint[]) => Promise<'recorded' | 'store_unavailable'>
}>

export type EscrowKeeperSkip =
  | 'below_floor'
  | 'price_refused'
  | 'price_unavailable'
  | 'valuation_failed'
  | 'valuation_cap'
  | 'max_refunds'
  | 'store_unavailable'
  | 'keeper_lock_lost'
  | `relay_failed:${string}`

/** One line per refund, per skip and per run. Chain, vault, gift ids, hashes, codes and counts only. */
export type EscrowKeeperLogLine = Readonly<{
  event: 'keeper_refunded' | 'keeper_skipped' | 'keeper_run'
  chainId: number
  vault: Address
  giftId?: string
  reason?: EscrowKeeperSkip
  detail?: string
  txHash?: string
  scanned?: number
  valuations?: number
  refunded?: number
  skipped?: number
  cursorBefore?: string
  cursorAfter?: string
  stopped?: string
}>

export type EscrowKeeperPorts = Readonly<{
  /** The vault this run serves. It must be a version 3 vault in the registry. */
  ref: Readonly<{ chainId: number; vault: Address }>
  /** The latest block, its time and the vault's nextGiftId at that block, read once a run. */
  readTip: () => Promise<Readonly<{ blockNumber: bigint; chainNow: bigint; nextGiftId: bigint }>>
  /** getGift for each id at `blockNumber`, in the order given. Throws on any failed read. */
  readGifts: (ids: readonly bigint[], blockNumber: bigint) => Promise<readonly EscrowGift[]>
  /** The chain adapter's valueAtCreation. */
  valueAtCreation: (gift: EscrowGift, ref: GiftRef) => Promise<GiftValueReading>
  /** Sends refund(giftId) through the chain's relayer, under its own lock, nonce rule and caps. */
  relayRefund: (giftId: bigint, sender: Address) => Promise<KeeperRefund>
  state: EscrowKeeperState
  /** The smallest slot value, at creation, whose refund gas Moi pays. Dollars with 8 decimals. */
  floorUsd8: bigint
  maxRefunds: number
  lockTtlMs: number
  log: (line: EscrowKeeperLogLine) => void
}>

export type EscrowKeeperReport = Readonly<{
  scanned: number
  valuations: number
  refunded: ReadonlyArray<Readonly<{ giftId: bigint; hash: Hex }>>
  skipped: ReadonlyArray<Readonly<{ giftId: bigint; reason: EscrowKeeperSkip }>>
  cursorBefore: bigint
  cursorAfter: bigint
  /** Why the run ended early, if it did: a read or write it needed failed, or the keeper lock expired. */
  stopped?: 'rpc_unavailable' | 'store_unavailable' | 'keeper_lock_lost'
}>

export type EscrowKeeperRun = (Readonly<{ ran: true }> & EscrowKeeperReport) | Readonly<{ ran: false; reason: 'busy' | 'store_unavailable' }>

type Vault = Readonly<{ chainId: number; vault: Address }>
type Verdict = 'passable' | 'pinned'

/**
 * The daily refund keeper for one version 3 vault (V3-C54), inside the vault's keeper lock, so two overlapping
 * runs never both work ({ ran: false, reason: 'busy' } for the second). In order:
 * 1. the stored cursor, then the tip read once: its time is the only clock used and its block pins every gift read;
 * 2. getGift for every id from the cursor up to nextGiftId - 1, at that block, in batches of ESCROW_KEEPER_SCAN_BATCH;
 * 3. each Open gift with expiry at or before that time, not already in the below-floor set, is valued through
 *    valueAtCreation (at most ESCROW_KEEPER_MAX_VALUATIONS a run, the rest 'valuation_cap'); one slot worth at least
 *    `floorUsd8` is refunded to its sender through relayRefund once the keeper lock is confirmed still held; one
 *    below it, or refused a price for good ('price_refused', its detail logged), is recorded in the below-floor set
 *    and passed, since its sender can always refund it from the chain; a refusal a retry might change is
 *    'price_unavailable'; after `maxRefunds` refunds the rest are 'max_refunds';
 * 4. the cursor moves forward to the first gift still waiting (an unexpired Open gift, or one skipped for any other
 *    reason), or to nextGiftId when none is, and never back.
 * A gift is refunded only while Open at the run's block, and at most once a run; the vault refuses a second refund
 * and each relayer simulates before it sends. A failed read or write ends the run early with `stopped`, keeping all
 * work done so far; the next run catches up. It never turns a time into a block number and never reads logs.
 * Throws TypeError, before anything is read, for a ref that is not a version 3 vault in the registry, a maxRefunds
 * outside 0 to 1,000, a floor that is not a positive bigint, or a lock time that is not a positive whole number.
 */
export async function runEscrowKeeper(ports: EscrowKeeperPorts): Promise<EscrowKeeperRun> {
  const { maxRefunds, floorUsd8, lockTtlMs } = ports
  if (!Number.isInteger(maxRefunds) || maxRefunds < 0 || maxRefunds > MAX_REFUNDS_LIMIT) {
    throw new TypeError(`maxRefunds must be a whole number from 0 to ${MAX_REFUNDS_LIMIT}.`)
  }
  const record = vaultByAddress(ports.ref?.chainId, ports.ref?.vault)
  if (record?.generation !== 'v3') throw new TypeError('The keeper serves only the version 3 vaults in the registry.')
  // A zero floor would pay refund gas on dust, the cost the floor exists to refuse.
  if (typeof floorUsd8 !== 'bigint' || floorUsd8 < 1n) throw new TypeError('floorUsd8 must be a positive bigint.')
  if (!Number.isSafeInteger(lockTtlMs) || lockTtlMs < 1) throw new TypeError('lockTtlMs must be a positive whole number.')

  const vault: Vault = { chainId: record.chainId, vault: record.address }
  const ran = await ports.state.withLock(lockTtlMs, (stillHeld) => keep(ports, vault, stillHeld))
  if (ran.ran !== true) return { ran: false, reason: ran.reason }
  const report = ran.value
  ports.log({
    event: 'keeper_run',
    ...vault,
    scanned: report.scanned,
    valuations: report.valuations,
    refunded: report.refunded.length,
    skipped: report.skipped.length,
    cursorBefore: report.cursorBefore.toString(),
    cursorAfter: report.cursorAfter.toString(),
    ...(report.stopped === undefined ? {} : { stopped: report.stopped }),
  })
  return { ran: true, ...report }
}

// A store port that throws is treated like one that answers 'store_unavailable', so no store fault can skip a rule.
async function guarded<T>(call: () => Promise<T>): Promise<T | 'store_unavailable'> {
  try {
    return await call()
  } catch {
    return 'store_unavailable'
  }
}

async function keep(ports: EscrowKeeperPorts, vault: Vault, stillHeld: () => Promise<boolean>): Promise<EscrowKeeperReport> {
  const { state } = ports
  let scanned = 0
  let valuations = 0
  let lockLost = false
  const refunded: Array<{ giftId: bigint; hash: Hex }> = []
  const skipped: Array<{ giftId: bigint; reason: EscrowKeeperSkip }> = []

  const stored = await guarded(() => state.readCursor())
  if (typeof stored !== 'bigint' || stored < 1n) {
    return { scanned, valuations, refunded, skipped, cursorBefore: 0n, cursorAfter: 0n, stopped: 'store_unavailable' }
  }
  const cursor: bigint = stored
  const report = (cursorAfter: bigint, stopped?: EscrowKeeperReport['stopped']): EscrowKeeperReport => ({
    scanned,
    valuations,
    refunded,
    skipped,
    cursorBefore: cursor,
    cursorAfter,
    ...(stopped === undefined ? {} : { stopped }),
  })

  // One block and its time for the whole run, so every gift is judged against the same clock.
  let blockNumber: bigint
  let chainNow: bigint
  let nextGiftId: bigint
  try {
    const tip = await ports.readTip()
    blockNumber = tip.blockNumber
    chainNow = tip.chainNow
    nextGiftId = tip.nextGiftId
  } catch {
    return report(cursor, 'rpc_unavailable')
  }
  if (typeof blockNumber !== 'bigint' || typeof chainNow !== 'bigint' || typeof nextGiftId !== 'bigint' || nextGiftId < 1n) {
    return report(cursor, 'rpc_unavailable')
  }

  const skip = (giftId: bigint, reason: EscrowKeeperSkip, detail?: unknown): Verdict => {
    skipped.push({ giftId, reason })
    ports.log({
      event: 'keeper_skipped',
      ...vault,
      giftId: giftId.toString(),
      reason,
      ...(detail === undefined ? {} : { detail: loggableDetail(detail) }),
    })
    return reason === 'below_floor' || reason === 'price_refused' ? 'passable' : 'pinned'
  }

  // Records a gift we will never pay for in the below-floor set, so the cursor may pass it from now on.
  const leaveToSender = async (giftId: bigint, reason: 'below_floor' | 'price_refused', detail?: unknown): Promise<Verdict> => {
    if ((await guarded(() => state.recordBelowFloor([giftId]))) !== 'recorded') return skip(giftId, 'store_unavailable')
    return skip(giftId, reason, detail)
  }

  const work = async (giftId: bigint, gift: EscrowGift): Promise<Verdict> => {
    if (refunded.length >= ports.maxRefunds) return skip(giftId, 'max_refunds')
    if (valuations >= ESCROW_KEEPER_MAX_VALUATIONS) return skip(giftId, 'valuation_cap')
    valuations += 1
    let reading: GiftValueReading
    try {
      reading = await ports.valueAtCreation(gift, { ...vault, giftId })
    } catch {
      return skip(giftId, 'valuation_failed')
    }
    if (reading?.kind === 'store_unavailable') return skip(giftId, 'store_unavailable', reading.detail)
    if (reading?.kind === 'refuse') {
      // A refusal that can never change must not hold the cursor, or one run's worth of them would pin every later
      // gift for good. Anything short of an explicit true is one a retry might change.
      if (reading.permanent !== true) return skip(giftId, 'price_unavailable', reading.detail)
      return leaveToSender(giftId, 'price_refused', reading.detail)
    }
    if (reading?.kind !== 'priced' || typeof reading.perSlotUsd8 !== 'bigint') return skip(giftId, 'valuation_failed')
    // We pay a refund's gas only for a slot worth at least the floor at creation.
    if (reading.perSlotUsd8 < ports.floorUsd8) return leaveToSender(giftId, 'below_floor')

    let held = false
    try {
      held = (await stillHeld()) === true
    } catch {
      held = false
    }
    if (!held) {
      lockLost = true
      return skip(giftId, 'keeper_lock_lost')
    }
    let sent: KeeperRefund
    try {
      sent = await ports.relayRefund(giftId, gift.sender)
    } catch {
      // Whether anything reached the node is unknown, so the gift stays pinned and the next run reads its state again.
      return skip(giftId, 'relay_failed:relay_error')
    }
    if (sent?.kind === 'refunded' && typeof sent.hash === 'string' && TX_HASH.test(sent.hash)) {
      refunded.push({ giftId, hash: sent.hash })
      ports.log({ event: 'keeper_refunded', ...vault, giftId: giftId.toString(), txHash: sent.hash })
      return 'passable'
    }
    if (sent?.kind === 'refused' && isPublicCode(sent.code)) return skip(giftId, `relay_failed:${sent.code}`, sent.detail)
    return skip(giftId, 'relay_failed:malformed_reply')
  }

  let pinnedAt: bigint | undefined
  const batch = BigInt(ESCROW_KEEPER_SCAN_BATCH)
  for (let first = cursor; first < nextGiftId; first += batch) {
    const last = first + batch < nextGiftId ? first + batch : nextGiftId
    const ids: bigint[] = []
    for (let id = first; id < last; id += 1n) ids.push(id)
    let gifts: readonly EscrowGift[]
    try {
      gifts = await ports.readGifts(ids, blockNumber)
    } catch {
      return finish(pinnedAt ?? first, 'rpc_unavailable')
    }
    // Every id here is below nextGiftId at this block, so each must be a gift in a state the vault can hold.
    if (!Array.isArray(gifts) || gifts.length !== ids.length || !gifts.every(isReadable)) {
      return finish(pinnedAt ?? first, 'rpc_unavailable')
    }
    scanned += gifts.length

    const due = ids.filter((_, i) => isDue(gifts[i], chainNow))
    let recorded = new Set<bigint>()
    if (due.length > 0) {
      const known = await guarded(() => state.readBelowFloor(due))
      if (!Array.isArray(known) || known.length !== due.length) return finish(pinnedAt ?? first, 'store_unavailable')
      recorded = new Set(due.filter((_, i) => known[i] === true))
    }

    for (let i = 0; i < ids.length; i += 1) {
      const giftId = ids[i] as bigint
      const gift = gifts[i] as EscrowGift
      let verdict: Verdict
      if (gift.state !== 'Open' || recorded.has(giftId)) verdict = 'passable'
      else if (!isDue(gift, chainNow)) verdict = 'pinned'
      else verdict = await work(giftId, gift)
      if (verdict === 'pinned' && pinnedAt === undefined) pinnedAt = giftId
      if (lockLost) return finish(pinnedAt ?? giftId, 'keeper_lock_lost')
    }
  }
  return finish(pinnedAt ?? (nextGiftId > cursor ? nextGiftId : cursor))

  async function finish(target: bigint, stopped?: EscrowKeeperReport['stopped']): Promise<EscrowKeeperReport> {
    if (target <= cursor) return report(cursor, stopped)
    const moved = await guarded(() => state.advanceCursor(target))
    if (typeof moved !== 'bigint') return report(cursor, stopped ?? 'store_unavailable')
    return report(moved, stopped)
  }
}

// The names come from state.ts, so a state the vault gains later is never misread as Open or as final.
function isReadable(gift: EscrowGift | undefined): boolean {
  if (typeof gift !== 'object' || gift === null) return false
  const names: readonly string[] = GIFT_STATES.v3
  if (gift.state === 'None' || !names.includes(gift.state)) return false
  return gift.state !== 'Open' || typeof gift.expiry === 'bigint'
}

function isDue(gift: EscrowGift | undefined, chainNow: bigint): boolean {
  return gift !== undefined && gift.state === 'Open' && gift.expiry <= chainNow
}
