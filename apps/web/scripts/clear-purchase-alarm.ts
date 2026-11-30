// Shows, and with --clear removes, the purchase alarm on one version 3 vault (S12f).
//   npx tsx scripts/clear-purchase-alarm.ts <chainId> <vault>            (from apps/web: shows it, writes nothing)
//   npx tsx scripts/clear-purchase-alarm.ts <chainId> <vault> --clear    (deletes it)
// Run it with --clear only after a person has opened every purchase it lists on the chain's explorer and checked each
// one, and, if any of them is not Moi's own, has first stopped the vault's approver or rotated its key. While the
// alarm stands, every claim and purchase approval on that vault is refused; clearing it lets them go on, so a clear
// made too early hands a stolen approver key its next signature. The full list is also in the platform log, one
// alarm_unlogged_purchase line per purchase, from the first block shown to the last.
// What it touches: only the alarm key of the vault named, under the production prefix. --clear deletes the key only
// while it still holds exactly the value shown, so an alarm raised again in between is never cleared unseen. It
// prints the chain, the vault, block numbers, gift ids, transaction hashes and the reason word, each read back through
// a strict parser; settings come from the project .env through the project's own loaders and none is printed.
import { pathToFileURL } from 'node:url'
import type { Address, Hex } from 'viem'
import { loadStoreEnv } from '@moi/base/env'
import { makeStore, type Store } from '@moi/base/store'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import { readProjectEnv } from '../../../chains/base/core/scripts/project-env.ts'
import { alarmKey } from '../src/server/escrow/purchaseAlarm.ts'

/** Deletes the alarm key only while it holds the value the person was shown. */
export const CLEAR_ALARM_SCRIPT = `#!lua flags=allow-key-locking
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`

const EXPLORER_TX: Readonly<Record<number, string>> = { 8453: 'https://basescan.org/tx/', 56: 'https://bscscan.com/tx/' }
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/
const HASH = /^0x[0-9a-f]{64}$/
const REASON = /^[a-z]+(?:_[a-z]+)*$/
const MAX_LISTED = 25

export type ListedPurchase = Readonly<{ giftId: bigint | null; transactionHash: Hex | null }>

/** The stored alarm as the person sees it. `raw` is kept only to compare against at delete time, never printed. */
export type StoredAlarm = Readonly<{
  raw: string
  readable: boolean
  fromBlock: bigint | null
  toBlock: bigint | null
  count: number | null
  reason: string | null
  purchases: readonly ListedPurchase[]
}>

const decimal = (value: unknown): bigint | null => (typeof value === 'string' && DECIMAL.test(value) ? BigInt(value) : null)
const hash = (value: unknown): Hex | null => (typeof value === 'string' && HASH.test(value.toLowerCase()) ? (value.toLowerCase() as Hex) : null)

// The value is read like input: only fields with the shape the alarm writes are kept, so nothing else is ever printed.
function parseAlarm(raw: string): StoredAlarm {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { raw, readable: false, fromBlock: null, toBlock: null, count: null, reason: null, purchases: [] }
  }
  const fields = parsed as Record<string, unknown>
  const listed = Array.isArray(fields.purchases) ? fields.purchases.slice(0, MAX_LISTED) : []
  const purchases: ListedPurchase[] = listed.map((entry: unknown) => {
    const item = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {}
    return { giftId: decimal(item.giftId), transactionHash: hash(item.transactionHash) }
  })
  // An alarm written before the list existed names its first purchase only.
  if (purchases.length === 0 && (decimal(fields.giftId) !== null || hash(fields.transactionHash) !== null)) {
    purchases.push({ giftId: decimal(fields.giftId), transactionHash: hash(fields.transactionHash) })
  }
  const count = fields.count
  return {
    raw,
    readable: true,
    fromBlock: decimal(fields.fromBlock),
    toBlock: decimal(fields.toBlock),
    count: typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : null,
    reason: typeof fields.reason === 'string' && fields.reason.length <= 40 && REASON.test(fields.reason) ? fields.reason : null,
    purchases,
  }
}

/** The alarm stored for `vault` on `chainId`: null when none is raised, 'store_unavailable' when the store does not say. */
export async function readStoredAlarm(store: Store, chainId: number, vault: Address): Promise<StoredAlarm | null | 'store_unavailable'> {
  let value: unknown
  try {
    value = await store.redis.get(alarmKey(store, chainId, vault))
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return null
  return typeof value === 'string' ? parseAlarm(value) : 'store_unavailable'
}

export type ClearResult = 'cleared' | 'changed' | 'store_unavailable'

/**
 * Deletes the alarm only while it still holds `shown.raw`. 'cleared' when it is gone, a lost reply settled by reading
 * the key back; 'changed' when it now holds another value, which stays; 'store_unavailable' when the store does not say.
 */
export async function clearStoredAlarm(store: Store, chainId: number, vault: Address, shown: StoredAlarm): Promise<ClearResult> {
  const key = alarmKey(store, chainId, vault)
  try {
    if ((await store.redis.eval(CLEAR_ALARM_SCRIPT, [key], [shown.raw])) === 1) return 'cleared'
  } catch {
    // Settled below by reading the key.
  }
  let now: unknown
  try {
    now = await store.redis.get(key)
  } catch {
    return 'store_unavailable'
  }
  if (now === null) return 'cleared'
  return now === shown.raw ? 'store_unavailable' : 'changed'
}

/** The lines the person reads before deciding. */
export function alarmLines(chainId: number, vault: Address, alarm: StoredAlarm): string[] {
  const lines = [`Purchase alarm raised on chain ${chainId}, vault ${vault}.`]
  if (!alarm.readable) {
    lines.push('The stored value is not in the shape the alarm writes, so nothing from it is shown. Read the platform log for alarm_unlogged_purchase lines.')
    return lines
  }
  const blocks = alarm.fromBlock !== null && alarm.toBlock !== null ? `blocks ${alarm.fromBlock} to ${alarm.toBlock}` : 'blocks not recorded'
  lines.push(`Purchases with no logged approval: ${alarm.count ?? 'count not recorded'}, found in ${blocks}. Reason: ${alarm.reason ?? 'not recorded'}.`)
  const explorer = EXPLORER_TX[chainId] ?? ''
  for (const { giftId, transactionHash } of alarm.purchases) {
    lines.push(`  gift ${giftId ?? 'unknown'}, ${transactionHash === null ? 'transaction unknown' : `${explorer}${transactionHash}`}`)
  }
  if (alarm.count !== null && alarm.count > alarm.purchases.length) {
    lines.push(`  and ${alarm.count - alarm.purchases.length} more, each in the platform log as alarm_unlogged_purchase.`)
  }
  return lines
}

const MESSAGES: Readonly<Record<ClearResult, string>> = {
  cleared: 'The alarm is cleared. Claims and purchase approvals on this vault go on from now.',
  changed: 'The alarm changed since it was read, so nothing was deleted. Run the script again and check what it shows.',
  store_unavailable: 'The store did not answer clearly, so the alarm may still be there. Run the script again.',
}

const USAGE = 'Usage: npx tsx scripts/clear-purchase-alarm.ts <chainId> <vault> [--clear], for a version 3 Moi vault.'

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [chainText = '', vaultText = '', ...rest] = process.argv.slice(2)
  const chainId = /^[1-9][0-9]{0,9}$/.test(chainText) ? Number(chainText) : null
  const vault = parseAddress(vaultText)
  const record = chainId === null || vault === null ? null : vaultByAddress(chainId, vault)
  const clear = rest.length === 1 && rest[0] === '--clear'
  if (chainId === null || record === null || record.generation !== 'v3' || (rest.length > 0 && !clear)) {
    console.log(USAGE)
    process.exitCode = 2
  } else {
    const store = makeStore(loadStoreEnv(readProjectEnv()))
    const alarm = await readStoredAlarm(store, chainId, record.address)
    if (alarm === 'store_unavailable') {
      console.log(MESSAGES.store_unavailable)
      process.exitCode = 1
    } else if (alarm === null) {
      console.log(`No purchase alarm is raised on chain ${chainId}, vault ${record.address}. Nothing to clear.`)
    } else {
      for (const line of alarmLines(chainId, record.address, alarm)) console.log(line)
      if (!clear) console.log('Not cleared. Check every purchase above on the explorer first, then run again with --clear.')
      else {
        const result = await clearStoredAlarm(store, chainId, record.address, alarm)
        console.log(MESSAGES[result])
        if (result !== 'cleared') process.exitCode = 1
      }
    }
  }
}
