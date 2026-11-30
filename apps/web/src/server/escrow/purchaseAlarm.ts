import { maxUint64, type Address } from 'viem'
import { SCRIPTS, type Store } from '@moi/base/store'
import { vaultByAddress } from '@moi/escrow/registry'
import { findUnloggedPurchases, type GiftBoughtEvent, type GiftCreatedEvent, type UnloggedPurchase } from '@moi/escrow/serverOk'
import type { SignatureLog } from './signatureLog.ts'

// The stolen-key alarm (V3-C86, ruling 8), run after each chain's daily keeper. A vault accepts a purchase only with
// a ServerOk from its approver, and Moi logs every ServerOk before it leaves the server, so a GiftBought that no
// logged ServerOk covers was paid for with an approval Moi did not give: the approver key is out. The alarm says so in
// the platform log and in the store; stopping the approver stays a person's click.

/** Blocks read per window, inside what each chain's logs endpoint answers in one request. */
export const ALARM_WINDOW_BLOCKS = 5_000n
/** Windows per run, so one run stays inside the keeper route's time; a run that stops short resumes next time. */
export const MAX_ALARM_WINDOWS = 100

export type AlarmEvents = Readonly<{ bought: readonly GiftBoughtEvent[]; created: readonly GiftCreatedEvent[] }>

export type PurchaseAlarmInput = Readonly<{
  chainId: number
  vault: Address
  /** This vault's GiftBought and GiftCreated events from `fromBlock` to `toBlock`, both included. Throws on failure. */
  readEvents: (fromBlock: bigint, toBlock: bigint) => Promise<AlarmEvents>
  /** The highest block the alarm may read through: the chain's latest block its wiring treats as final. */
  latestBlock: () => Promise<bigint>
  store: Store
  signatureLog: Pick<SignatureLog, 'entriesFor'>
}>

export type AlarmStep = 'cursor' | 'latest_block' | 'signature_log' | 'events' | 'alarm' | 'advance'

export type PurchaseAlarmResult =
  | Readonly<{ kind: 'up_to_date'; nextBlock: bigint }>
  | Readonly<{ kind: 'scanned'; fromBlock: bigint; toBlock: bigint; purchases: number; unlogged: readonly UnloggedPurchase[]; caughtUp: boolean }>
  | Readonly<{ kind: 'failed'; step: AlarmStep; nextBlock: bigint | null; unlogged: readonly UnloggedPurchase[] }>

const DECIMAL = /^(0|[1-9][0-9]{0,19})$/

/** The store key a status check reads: present once an unlogged purchase was found on this vault. */
export function alarmKey(store: Store, chainId: number, vault: Address): string {
  return `${store.prefix}alarm:{${chainId}:${vault.toLowerCase()}}`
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

/**
 * Reads one version 3 vault's purchases from its stored cursor (the vault's deploy block on the first run) up to
 * `latestBlock()`, ALARM_WINDOW_BLOCKS at a time and at most MAX_ALARM_WINDOWS windows a run, and holds each window's
 * GiftBought and GiftCreated events to the vault's signature log with findUnloggedPurchases. The log is read once,
 * after the latest block, so every purchase read had its ServerOk logged before the read. Each purchase it finds
 * writes one console.error line, event alarm_unlogged_purchase, and sets alarmKey. The cursor moves past a window
 * only after that window is read and any alarm is stored, and only forward, so a failed or overlapping run never
 * skips a block. Answers which step failed instead of throwing. Throws TypeError, before any request, for a vault
 * that is not a version 3 Moi vault on `chainId`.
 */
export async function runPurchaseAlarm(input: PurchaseAlarmInput): Promise<PurchaseAlarmResult> {
  const { chainId, readEvents, latestBlock, store, signatureLog } = input
  const record = vaultByAddress(chainId, input.vault)
  if (record === null || record.generation !== 'v3') throw new TypeError('The purchase alarm watches only version 3 Moi vaults.')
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
  for (let window = 0; window < MAX_ALARM_WINDOWS && from <= latest; window += 1) {
    const to = from + ALARM_WINDOW_BLOCKS - 1n < latest ? from + ALARM_WINDOW_BLOCKS - 1n : latest
    let found: readonly UnloggedPurchase[]
    try {
      const events = await readEvents(from, to)
      found = findUnloggedPurchases({ chainId, vault, bought: events.bought, created: events.created, signed })
      purchases += events.bought.length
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
