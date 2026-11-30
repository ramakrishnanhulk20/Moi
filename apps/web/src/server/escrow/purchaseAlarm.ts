import { maxUint64, type Address, type Hash } from 'viem'
import { SCRIPTS, type Store } from '@moi/base/store'
import { vaultByAddress } from '@moi/escrow/registry'
import { findUnloggedPurchases, type GiftBoughtEvent, type GiftCreatedEvent, type UnloggedPurchase } from '@moi/escrow/serverOk'
import type { SignatureLog } from './signatureLog.ts'

// The stolen-key alarm (V3-C86, ruling 8), run after each chain's daily keeper. A vault accepts a purchase only with
// a ServerOk from its approver, and Moi logs every ServerOk before it leaves the server, so a GiftBought that no
// logged ServerOk covers was paid for with an approval Moi did not give: the approver key is out. The alarm says so in
// the platform log and in the store; stopping the approver stays a person's click.
// A logs endpoint can answer an empty list for blocks it no longer serves instead of refusing, and an empty list reads
// as "no purchases". So each window is held to the vault's own gift counter: every gift, bought or not, emits exactly
// one GiftCreated and moves nextGiftId by one, so the GiftCreated read for a window must be exactly the ids the
// counter moved through there, or the run stops at that window.
// A node can also keep a GiftCreated and drop the GiftBought of the same transaction. So the logs node is asked only
// for GiftCreated, and each one's transaction receipt is read from the chain's own node: its GiftBought events come
// from there, and the receipt must hold exactly the GiftCreated ids the logs node placed in that transaction.

/** The widest window a chain's wiring may ask for; each chain sets its own inside what its logs endpoint answers. */
export const MAX_ALARM_WINDOW_BLOCKS = 100_000n
/** Windows per run, so one run stays inside the keeper route's time; a run that stops short resumes next time. */
export const MAX_ALARM_WINDOWS = 100
/** GiftEscrow's first gift id (nextGiftId starts at 1), so the counter before the deploy block is this. */
export const FIRST_GIFT_ID = 1n
/**
 * Purchases the stored alarm lists for the person who clears it, so the value stays a few kilobytes however many one
 * window held; every purchase found also has its own alarm_unlogged_purchase line in the platform log.
 */
export const ALARM_PURCHASES_KEPT = 25
// Receipts asked for at once, so a window full of purchases never sends the chain's node a burst of requests.
const RECEIPTS_AT_ONCE = 8

export type AlarmEvents = Readonly<{ created: readonly GiftCreatedEvent[] }>

/** What one transaction's receipt holds of the vault: the ids of its GiftCreated events and its GiftBought events. */
export type ReceiptEvents = Readonly<{ createdIds: readonly bigint[]; bought: readonly GiftBoughtEvent[] }>

export type PurchaseAlarmInput = Readonly<{
  chainId: number
  vault: Address
  /** This vault's GiftCreated events from `fromBlock` to `toBlock`, both included, from the logs node. Throws on failure. */
  readEvents: (fromBlock: bigint, toBlock: bigint) => Promise<AlarmEvents>
  /**
   * The vault's events in one transaction's receipt, read from the chain's own node and never the logs node. Throws
   * when the receipt cannot be read, the node does not know the transaction, or the transaction failed.
   */
  readReceipt: (transactionHash: Hash) => Promise<ReceiptEvents>
  /** The highest block the alarm may read through: the chain's latest block its wiring treats as final. */
  latestBlock: () => Promise<bigint>
  /** Blocks per window, 1 to MAX_ALARM_WINDOW_BLOCKS: what the chain's logs endpoint answers in one request. */
  windowBlocks: bigint
  /** The vault's nextGiftId at the end of `blockNumber`, from a node that keeps old state. Throws on failure. */
  nextGiftIdAt: (blockNumber: bigint) => Promise<bigint>
  store: Store
  signatureLog: Pick<SignatureLog, 'entriesFor'>
}>

export type AlarmStep = 'cursor' | 'latest_block' | 'signature_log' | 'events' | 'gift_count' | 'incomplete_logs' | 'receipt' | 'alarm' | 'advance'

export type PurchaseAlarmResult =
  | Readonly<{ kind: 'up_to_date'; nextBlock: bigint }>
  | Readonly<{ kind: 'scanned'; fromBlock: bigint; toBlock: bigint; purchases: number; unlogged: readonly UnloggedPurchase[]; caughtUp: boolean }>
  | Readonly<{ kind: 'failed'; step: AlarmStep; nextBlock: bigint | null; unlogged: readonly UnloggedPurchase[] }>

const DECIMAL = /^(0|[1-9][0-9]{0,19})$/
const isCounter = (value: unknown): value is bigint => typeof value === 'bigint' && value >= FIRST_GIFT_ID && value <= maxUint64

/** The store key a status check reads: present once an unlogged purchase was found on this vault. */
export function alarmKey(store: Store, chainId: number, vault: Address): string {
  return `${store.prefix}alarm:{${chainId}:${vault.toLowerCase()}}`
}

/** What a claim or a purchase approval answers while the vault's alarm stands, or while it cannot be read. */
export type AlarmHalt = Readonly<{ kind: 'refused'; code: 'alarm_raised' | 'store_unavailable' }>

/**
 * The refusal for a claim or a purchase approval on `vault` while its alarm is raised: 'alarm_raised' when alarmKey
 * holds any value at all, 'store_unavailable' when the store does not answer the read, and undefined only when the
 * key is plainly absent. So once the alarm finds a purchase Moi never approved, the approver signs nothing more on
 * that vault until a person has checked and cleared it (scripts/clear-purchase-alarm.ts). Writes one log line per
 * refusal, naming the route, the chain and the vault only. Hand-backs, refunds and the keeper never ask: they only
 * return gifts to their senders.
 */
export async function alarmHalt(store: Store, chainId: number, vault: Address, route: 'claim' | 'buy_quote'): Promise<AlarmHalt | undefined> {
  let value: unknown
  try {
    value = await store.redis.get(alarmKey(store, chainId, vault))
  } catch {
    value = undefined
  }
  if (value === null) return undefined
  const code = value === undefined ? 'store_unavailable' : 'alarm_raised'
  console.log(JSON.stringify({ event: 'alarm_halt', route, code, chainId, vault }))
  return { kind: 'refused', code }
}

/** The alarm's own cursor for one vault: the next block it has not read. */
export function alarmCursorKey(store: Store, chainId: number, vault: Address): string {
  return `${store.prefix}alarm_cursor:{${chainId}:${vault.toLowerCase()}}`
}

const text = (value: bigint | null) => (value === null ? null : value.toString())

function report(chainId: number, vault: Address, found: UnloggedPurchase): void {
  console.error(
    JSON.stringify({
      event: 'alarm_unlogged_purchase',
      chainId,
      vault,
      giftId: text(found.giftId),
      transactionHash: found.transactionHash,
      payer: found.payer,
      amountIn: text(found.amountIn),
      reason: found.reason,
    }),
  )
}

// SET NX with no expiry: the first alarm stays until a person clears it, and a later one only adds log lines. A lost
// reply is settled by reading the key: any value there means the alarm is raised.
async function raise(store: Store, key: string, value: string): Promise<boolean> {
  let reply: unknown
  try {
    reply = await store.redis.set(key, value, { nx: true })
  } catch {
    reply = undefined
  }
  if (reply === 'OK') return true
  try {
    return typeof (await store.redis.get(key)) === 'string'
  } catch {
    return false
  }
}

// The window is complete only when the GiftCreated ids read are exactly the ids nextGiftId moved through: none missing,
// none twice, none from outside it.
function completeWindow(created: AlarmEvents['created'], before: bigint, after: bigint): boolean {
  if (BigInt(created.length) !== after - before) return false
  const ids = new Set<bigint>()
  for (const event of created) {
    const id: unknown = event?.giftId
    if (typeof id !== 'bigint' || id < before || id >= after || ids.has(id)) return false
    ids.add(id)
  }
  return true
}

// The window's GiftBought events, from the receipt of each transaction its GiftCreated events name. Undefined when a
// receipt cannot be read, or holds other GiftCreated ids than the logs node placed in that transaction.
async function boughtFromReceipts(created: AlarmEvents['created'], readReceipt: PurchaseAlarmInput['readReceipt']): Promise<GiftBoughtEvent[] | undefined> {
  const idsByTx = new Map<Hash, bigint[]>()
  for (const event of created) {
    const ids = idsByTx.get(event.transactionHash)
    if (ids === undefined) idsByTx.set(event.transactionHash, [event.giftId])
    else ids.push(event.giftId)
  }
  const hashes = [...idsByTx.keys()]
  const bought: GiftBoughtEvent[] = []
  for (let i = 0; i < hashes.length; i += RECEIPTS_AT_ONCE) {
    const batch = hashes.slice(i, i + RECEIPTS_AT_ONCE)
    let receipts: ReceiptEvents[]
    try {
      receipts = await Promise.all(batch.map((hash) => readReceipt(hash)))
    } catch {
      return undefined
    }
    for (const [j, receipt] of receipts.entries()) {
      if (!Array.isArray(receipt?.createdIds) || !Array.isArray(receipt.bought)) return undefined
      const logged = idsByTx.get(batch[j] as Hash) ?? []
      const held = new Set(receipt.createdIds)
      if (held.size !== receipt.createdIds.length || held.size !== logged.length || !logged.every((id) => held.has(id))) return undefined
      bought.push(...receipt.bought)
    }
  }
  return bought
}

/**
 * Reads one version 3 vault's purchases from its stored cursor (the vault's deploy block on the first run) up to
 * `latestBlock()`, `windowBlocks` at a time and at most MAX_ALARM_WINDOWS windows a run, and holds each window's
 * GiftBought and GiftCreated events to the vault's signature log with findUnloggedPurchases. First, each window must be
 * complete: its GiftCreated ids are exactly nextGiftIdAt(from - 1) up to nextGiftIdAt(to), FIRST_GIFT_ID standing for
 * the counter before the deploy block, or the run ends 'incomplete_logs' at that window with one console.error line,
 * event alarm_incomplete_logs; a counter read that fails or answers no count ends it 'gift_count'. The window's
 * GiftBought events then come from readReceipt for each transaction its GiftCreated events name, never from the logs
 * node; a receipt that cannot be read, or that holds other GiftCreated ids than the logs node placed in that
 * transaction, ends the run 'receipt' at that window. The log is read once,
 * after the latest block, so every purchase read had its ServerOk logged before the read. Each purchase it finds
 * writes one console.error line, event alarm_unlogged_purchase, and sets alarmKey, whose value names the window, the
 * count and the first ALARM_PURCHASES_KEPT purchases by gift id and transaction. The cursor moves past a window
 * only after that window is read and any alarm is stored, and only forward, so a failed or overlapping run never
 * skips a block. Answers which step failed instead of throwing. Throws TypeError, before any request, for a vault
 * that is not a version 3 Moi vault on `chainId`, a window outside 1 to MAX_ALARM_WINDOW_BLOCKS, or no counter or
 * receipt read.
 */
export async function runPurchaseAlarm(input: PurchaseAlarmInput): Promise<PurchaseAlarmResult> {
  const { chainId, readEvents, readReceipt, latestBlock, windowBlocks, nextGiftIdAt, store, signatureLog } = input
  const record = vaultByAddress(chainId, input.vault)
  if (record === null || record.generation !== 'v3') throw new TypeError('The purchase alarm watches only version 3 Moi vaults.')
  if (typeof windowBlocks !== 'bigint' || windowBlocks < 1n || windowBlocks > MAX_ALARM_WINDOW_BLOCKS) {
    throw new TypeError(`The alarm window is 1 to ${MAX_ALARM_WINDOW_BLOCKS} blocks.`)
  }
  if (typeof nextGiftIdAt !== 'function') throw new TypeError("The purchase alarm needs the vault's gift counter.")
  if (typeof readReceipt !== 'function') throw new TypeError("The purchase alarm needs the chain's own node for receipts.")
  const vault = record.address
  const cursorKey = alarmCursorKey(store, chainId, vault)
  const failed = (step: AlarmStep, nextBlock: bigint | null, unlogged: readonly UnloggedPurchase[] = []): PurchaseAlarmResult => ({
    kind: 'failed',
    step,
    nextBlock,
    unlogged,
  })

  let stored: unknown
  try {
    stored = await store.redis.get(cursorKey)
  } catch {
    return failed('cursor', null)
  }
  if (stored !== null && (typeof stored !== 'string' || !DECIMAL.test(stored) || BigInt(stored) > maxUint64)) return failed('cursor', null)
  const start = stored === null ? record.deployBlock : BigInt(stored)

  let latest: unknown
  try {
    latest = await latestBlock()
  } catch {
    return failed('latest_block', start)
  }
  if (typeof latest !== 'bigint' || latest < 0n || latest >= maxUint64) return failed('latest_block', start)
  if (start > latest) return { kind: 'up_to_date', nextBlock: start }

  let signed: Awaited<ReturnType<SignatureLog['entriesFor']>>
  try {
    signed = await signatureLog.entriesFor(chainId, vault)
  } catch {
    return failed('signature_log', start)
  }
  if (typeof signed === 'string') return failed('signature_log', start)

  const unlogged: UnloggedPurchase[] = []
  let purchases = 0
  let from = start
  // The counter at the end of the window before, carried from one window to the next so each is read once.
  let before: unknown = start <= record.deployBlock ? FIRST_GIFT_ID : undefined
  for (let window = 0; window < MAX_ALARM_WINDOWS && from <= latest; window += 1) {
    const to = from + windowBlocks - 1n < latest ? from + windowBlocks - 1n : latest
    let after: unknown
    try {
      if (before === undefined) before = await nextGiftIdAt(from - 1n)
      after = await nextGiftIdAt(to)
    } catch {
      return failed('gift_count', from, unlogged)
    }
    if (!isCounter(before) || !isCounter(after) || after < before) return failed('gift_count', from, unlogged)
    let events: AlarmEvents
    try {
      events = await readEvents(from, to)
    } catch {
      return failed('events', from, unlogged)
    }
    if (!Array.isArray(events?.created) || !completeWindow(events.created, before, after)) {
      console.error(
        JSON.stringify({
          event: 'alarm_incomplete_logs',
          chainId,
          vault,
          fromBlock: from.toString(),
          toBlock: to.toString(),
          giftsCreated: (after - before).toString(),
          giftCreatedRead: Array.isArray(events?.created) ? events.created.length : null,
        }),
      )
      return failed('incomplete_logs', from, unlogged)
    }
    const bought = await boughtFromReceipts(events.created, readReceipt)
    if (bought === undefined) return failed('receipt', from, unlogged)
    let found: readonly UnloggedPurchase[]
    try {
      found = findUnloggedPurchases({ chainId, vault, bought, created: events.created, signed })
      purchases += bought.length
    } catch {
      return failed('events', from, unlogged)
    }
    if (found.length > 0) {
      for (const purchase of found) report(chainId, vault, purchase)
      const [first] = found
      const raised = JSON.stringify({
        chainId,
        vault,
        fromBlock: from.toString(),
        toBlock: to.toString(),
        count: found.length,
        giftId: text(first?.giftId ?? null),
        transactionHash: first?.transactionHash ?? null,
        reason: first?.reason ?? null,
        purchases: found.slice(0, ALARM_PURCHASES_KEPT).map((purchase) => ({ giftId: text(purchase.giftId), transactionHash: purchase.transactionHash })),
      })
      if (!(await raise(store, alarmKey(store, chainId, vault), raised))) return failed('alarm', from, [...unlogged, ...found])
      unlogged.push(...found)
    }
    let moved: unknown
    try {
      moved = await store.redis.eval(SCRIPTS.cursor, [cursorKey], [(to + 1n).toString()])
    } catch {
      return failed('advance', from, unlogged)
    }
    if (typeof moved !== 'string' || !DECIMAL.test(moved) || BigInt(moved) < to + 1n) return failed('advance', from, unlogged)
    from = to + 1n
    before = after
  }
  const result = { kind: 'scanned', fromBlock: start, toBlock: from - 1n, purchases, unlogged, caughtUp: from > latest } as const
  console.log(
    JSON.stringify({
      event: 'purchase_alarm_ran',
      chainId,
      vault,
      fromBlock: start.toString(),
      toBlock: (from - 1n).toString(),
      purchases,
      unlogged: unlogged.length,
      caughtUp: result.caughtUp,
    }),
  )
  return result
}
