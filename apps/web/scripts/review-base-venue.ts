// Prints the venue fingerprint (V3-C83, ruling 4) of every stock Moi's version 3 Base vault lists, beside the review
// recorded for it, and records the fingerprints as reviewed only when asked.
//   npx tsx scripts/review-base-venue.ts            (from apps/web; reads only)
//   npx tsx scripts/review-base-venue.ts --record   (also stores each fingerprint printed as the reviewed one)
// buy-quote signs a ServerOk only while a stock's fingerprint matches its recorded review, so a pool that moved to
// another hook, a hook whose code changed, or a stock the vault re-listed elsewhere stops purchases until a person has
// looked at what changed and run this with --record. Run --record only after reading the lines it prints.
// Reads BASE_MAINNET_RPC, BASE_MAINNET_RPC_FALLBACK and the store settings through the project's own loaders; holds
// no key and sends nothing on chain. It prints addresses and hashes only, never a setting.
import { pathToFileURL } from 'node:url'
import type { Address } from 'viem'
import { BASE_MAINNET_CHAIN_ID } from '@moi/base/aero'
import { assertChainId, makeMainnetClient } from '@moi/base/chain'
import { loadMainnetReadEnv, loadStoreEnv } from '@moi/base/env'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { BASE_ESCROW_VAULT } from '@moi/base/escrow/adapter'
import { stockByToken } from '@moi/base/stocks'
import { makeStore, type Store } from '@moi/base/store'
import { venueCheck } from '@moi/escrow/serverOk'
import { readProjectEnv } from '../../../chains/base/core/scripts/project-env.ts'
import { readBaseVenue, type BaseVenue, type BaseVenueReader } from '../src/server/escrow/baseVenue.ts'
import { venueReviews } from '../src/server/escrow/venueReview.ts'

export type ReviewState = 'matches' | 'differs' | 'none' | 'store_unavailable'

export type VenueLine = Readonly<{ ticker: string; token: Address; venue?: BaseVenue; reviewed?: ReviewState; problem?: string }>

/** The reads this script makes, typed from the Base mainnet client itself. */
export type VenueListReader = BaseVenueReader & Pick<ReturnType<typeof makeMainnetClient>, 'getBlockNumber'>

function shortReason(error: unknown): string {
  // viem's full message can carry the RPC address, which may hold a key, so only its short form is kept.
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  return short ?? (error instanceof Error ? error.message : 'unknown failure')
}

/**
 * Every token the version 3 Base vault lists at the latest block, each with its venue fingerprint at that same block
 * and how it stands against the review stored for its pool. A token that is not one of Moi's launch stocks, or whose
 * venue cannot be read, is listed with the problem instead. Reads only. Throws when the RPC is not Base mainnet.
 */
export async function listedVenues(client: VenueListReader, store: Store): Promise<Readonly<{ block: bigint; lines: readonly VenueLine[] }>> {
  await assertChainId(client, BASE_MAINNET_CHAIN_ID)
  const block = await client.getBlockNumber({ cacheTime: 0 })
  const listed = await client.readContract({ address: BASE_ESCROW_VAULT, abi: b20GiftVaultAbi, functionName: 'listedTokens', blockNumber: block })
  const reviews = venueReviews(store)
  const lines: VenueLine[] = []
  for (const token of listed) {
    const stock = stockByToken(token)
    if (stock === undefined) {
      lines.push({ ticker: '?', token, problem: 'not one of the launch stocks, so no purchase is ever quoted for it' })
      continue
    }
    let venue: BaseVenue
    try {
      venue = await readBaseVenue(client, token, block)
    } catch (error) {
      lines.push({ ticker: stock.ticker, token, problem: `the venue could not be read: ${shortReason(error)}` })
      continue
    }
    const stored = await reviews.readReviewed(BASE_MAINNET_CHAIN_ID, venue.pool)
    let reviewed: ReviewState
    if (stored === null) reviewed = 'none'
    else if (stored === 'store_unavailable') reviewed = 'store_unavailable'
    else reviewed = venueCheck({ reviewed: stored, current: venue.fingerprint }).verdict === 'unchanged' ? 'matches' : 'differs'
    lines.push({ ticker: stock.ticker, token, venue, reviewed })
  }
  return { block, lines }
}

/** The lines listedVenues found, in plain text. */
export function printVenues(block: bigint, lines: readonly VenueLine[]): void {
  console.log(`Venue fingerprints (V3-C83) for the version 3 vault ${BASE_ESCROW_VAULT} on Base mainnet, block ${block}`)
  for (const line of lines) {
    if (line.venue === undefined) {
      console.log(`  ${line.ticker} ${line.token}: ${line.problem ?? 'no venue'}`)
      continue
    }
    const { pool, factory, hook, route, poolCodeHash, hookCodeHash, fingerprint } = line.venue
    console.log(`  ${line.ticker} ${line.token}`)
    console.log(`    pool ${pool} (code ${poolCodeHash}), factory ${factory}`)
    console.log(`    hook ${hook} (code ${hookCodeHash}), route ${route}`)
    console.log(`    fingerprint codeHash ${fingerprint.codeHash} settingsHash ${fingerprint.settingsHash}`)
    console.log(`    recorded review: ${line.reviewed ?? 'none'}`)
  }
}

function parseArgs(argv: readonly string[]): Readonly<{ record: boolean }> {
  if (argv.length === 0) return { record: false }
  if (argv.length === 1 && argv[0] === '--record') return { record: true }
  throw new Error('The only argument is --record.')
}

async function main(): Promise<void> {
  const { record } = parseArgs(process.argv.slice(2))
  const source = readProjectEnv()
  const client = makeMainnetClient(loadMainnetReadEnv(source))
  const store = makeStore(loadStoreEnv(source))
  const { block, lines } = await listedVenues(client, store)
  printVenues(block, lines)
  const readable = lines.filter((line) => line.venue !== undefined)
  if (!record) {
    console.log(`\n${readable.length} of ${lines.length} venues read. Nothing was recorded; run with --record to store them as reviewed.`)
    process.exitCode = readable.length === lines.length ? 0 : 1
    return
  }
  const reviews = venueReviews(store)
  let recorded = 0
  for (const line of readable) {
    if (line.venue === undefined) continue
    const answer = await reviews.record(BASE_MAINNET_CHAIN_ID, line.venue.pool, line.venue.fingerprint)
    console.log(`  ${line.ticker}: ${answer === 'recorded' ? 'recorded as reviewed' : 'NOT recorded, the store did not confirm it'}`)
    if (answer === 'recorded') recorded += 1
  }
  console.log(`\n${recorded} of ${lines.length} venues recorded as reviewed, into the production store under ${store.prefix}venue_review:`)
  process.exitCode = recorded === lines.length ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(`review-base-venue stopped: ${shortReason(error)}`)
    process.exitCode = 1
  })
}
