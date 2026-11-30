// Writes the store's history marker once (V3-C82, ruling 9).
//   npx tsx scripts/mark-store-history.ts       (from apps/web)
// The version 3 slot store answers historyIntact() as 'intact' only while this key exists, and the claim gate
// refuses every approval until then. A flush, or a restore from a copy older than the marker, loses it, and every
// approval stops again, because the one-slot-per-person memory can no longer be trusted. So it is written once, while
// neither new vault has an approval in the store, which holds before this first run because the gate approves nothing
// without it. Never run it again after the marker goes missing: a missing marker means the store lost its history,
// and writing a new one would hide that.
// What it writes: only `moi:v1:history`, with SET NX and no expiry, so an existing marker is never replaced.
// It prints only whether the marker was written or already there. Settings come from the project .env through the
// project's own loaders, in memory, and none is printed.
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { loadStoreEnv } from '@moi/base/env'
import { historyMarkerKey } from '@moi/base/escrow/slotStore'
import { makeStore, type Store } from '@moi/base/store'
import { readProjectEnv } from '../../../chains/base/core/scripts/project-env.ts'

export type MarkResult = 'written' | 'already_there' | 'store_unavailable'

/**
 * Writes the history marker key slotStore.ts reads, once, with SET NX and no expiry. The marker is printable text with
 * no spaces, the shape slotStore.ts accepts. 'written' when this call wrote it, a lost reply settled by reading the key
 * back; 'already_there' when another marker was there, which stays; 'store_unavailable' when the store does not say.
 */
export async function markStoreHistory(store: Store, now: Date = new Date()): Promise<MarkResult> {
  const key = historyMarkerKey(store)
  const marker = `moi-history:${now.toISOString()}:${randomBytes(8).toString('hex')}`
  let reply: unknown
  try {
    reply = await store.redis.set(key, marker, { nx: true })
  } catch {
    reply = undefined
  }
  if (reply === 'OK') return 'written'
  let current: unknown
  try {
    current = await store.redis.get(key)
  } catch {
    return 'store_unavailable'
  }
  if (current === marker) return 'written'
  return typeof current === 'string' ? 'already_there' : 'store_unavailable'
}

const MESSAGES: Readonly<Record<MarkResult, string>> = {
  written: 'The history marker was written.',
  already_there: 'The history marker was already there. Nothing was written.',
  store_unavailable: 'The store did not answer clearly, so whether the marker was written is not known. Run it again.',
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await markStoreHistory(makeStore(loadStoreEnv(readProjectEnv())))
  console.log(MESSAGES[result])
  if (result === 'store_unavailable') process.exitCode = 1
}
