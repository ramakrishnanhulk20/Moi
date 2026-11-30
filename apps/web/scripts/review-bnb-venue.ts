// Prints BNB Chain's version 3 venue fingerprint (ruling 4, V3-C83) beside the review on record, and records it only
// when asked to.
//   npx tsx scripts/review-bnb-venue.ts            (from apps/web: prints, writes nothing)
//   npx tsx scripts/review-bnb-venue.ts --record   (records the fingerprint it prints, read at that same block)
// Every BNB ServerOk is refused venue_not_reviewed until a fingerprint is recorded, and venue_changed once the trading
// contract's or the inner router's code, the trading function's facet, the router's implementation or admin, or the
// code at any of them no longer matches it. It prints each of those parts. Record only after a person has looked at
// what changed.
// Reads BSC_RPC_URL (the public node by default) and the store settings from the project .env through the project's
// own loaders, in memory; prints no setting.
import { pathToFileURL } from 'node:url'
import { loadStoreEnv } from '@moi/base/env'
import { makeStore, type Store } from '@moi/base/store'
import { createBscClient, DEFAULT_BSC_RPC_URL } from '@moi/bnb/chain'
import type { VenueFingerprint } from '@moi/escrow/serverOk'
import { readProjectEnv } from '../../../chains/base/core/scripts/project-env.ts'
import { BNB_VENUE, BNB_VENUE_CHAIN_ID, readBnbVenueParts, type BnbVenue } from '../src/server/escrow/bnbVenue.ts'
import { venueReviews } from '../src/server/escrow/venueReview.ts'

export type VenueReview = Readonly<{
  block: bigint
  current: VenueFingerprint
  parts: BnbVenue
  reviewed: 'none' | 'same' | 'different' | 'store_unavailable'
  recorded: 'recorded' | 'store_unavailable' | 'not_asked'
}>

const same = (a: VenueFingerprint, b: VenueFingerprint) =>
  a.venue === b.venue && a.codeHash.toLowerCase() === b.codeHash.toLowerCase() && a.settingsHash.toLowerCase() === b.settingsHash.toLowerCase()

/**
 * Reads the venue at the client's latest block and the review on record, and with `record` stores that very
 * fingerprint as the review. Throws when the node is not BNB Chain or a read fails.
 */
export async function reviewBnbVenue(client: ReturnType<typeof createBscClient>, store: Store, record: boolean): Promise<VenueReview> {
  if ((await client.getChainId()) !== BNB_VENUE_CHAIN_ID) throw new Error('The BSC node is not on BNB Chain.')
  const block = await client.getBlockNumber({ cacheTime: 0 })
  const parts = await readBnbVenueParts(client, block)
  const current = parts.fingerprint
  const reviews = venueReviews(store)
  const onRecord = await reviews.readReviewed(BNB_VENUE_CHAIN_ID, BNB_VENUE)
  const reviewed = onRecord === null ? 'none' : onRecord === 'store_unavailable' ? onRecord : same(onRecord, current) ? 'same' : 'different'
  const recorded = record ? await reviews.record(BNB_VENUE_CHAIN_ID, BNB_VENUE, current) : 'not_asked'
  return { block, current, parts, reviewed, recorded }
}

/** The lines this script prints for a venue reading, also used by the live boot check. */
export function venueLines(parts: BnbVenue): string[] {
  const row = (name: string, part: BnbVenue['trader']) => `  ${name.padEnd(24)} ${part.address} code ${part.codeHash}`
  return [
    row('trading contract', parts.trader),
    row('trading function facet', parts.facet),
    row('inner router', parts.router),
    row('router implementation', parts.implementation),
    row('router admin', parts.admin),
    `  code hash                ${parts.fingerprint.codeHash}`,
    `  settings hash            ${parts.fingerprint.settingsHash}`,
  ]
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = readProjectEnv()
  const rpc = env.BSC_RPC_URL === undefined || env.BSC_RPC_URL === '' ? DEFAULT_BSC_RPC_URL : env.BSC_RPC_URL
  const result = await reviewBnbVenue(createBscClient(rpc), makeStore(loadStoreEnv(env)), process.argv.includes('--record'))
  console.log(`BNB venue at block ${result.block}`)
  for (const line of venueLines(result.parts)) console.log(line)
  console.log(`  review on record         ${result.reviewed}`)
  console.log(`  this run                 ${result.recorded === 'not_asked' ? 'recorded nothing (add --record to record it)' : result.recorded}`)
  if (result.recorded === 'store_unavailable' || result.reviewed === 'store_unavailable') process.exitCode = 1
}
