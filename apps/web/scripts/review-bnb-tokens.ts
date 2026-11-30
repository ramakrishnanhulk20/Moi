// Prints, for each bStock the version 3 BNB vault lists, the snapshot the bStock watch compares (tokenWatch.ts, the
// watch bnbTokenWatch runs for every approval and quote), with the vault's reserve, whether a review is on record and
// any hold; records a review of every one of them only when asked to.
//   npx tsx --conditions=react-server scripts/review-bnb-tokens.ts            (from apps/web: prints, writes nothing)
//   npx tsx --conditions=react-server scripts/review-bnb-tokens.ts --record   (records each review at one block)
// Until a token has a review, every claim approval and every quote in it refuses token_under_review; a review also
// lifts the token's hold. Record only after a person has looked at the snapshot. The condition flag lets this script
// load the server's own store adapter, which is marked server-only. Reads BSC_RPC_URL (the public node by default)
// and the store settings from the project .env through the project's own loaders, in memory; prints no setting.
import { pathToFileURL } from 'node:url'
import type { Address } from 'viem'
import { loadStoreEnv } from '@moi/base/env'
import { makeStore, type Store } from '@moi/base/store'
import { createBscClient, DEFAULT_BSC_RPC_URL } from '@moi/bnb/chain'
import { readBStockState, readHold, readReserve, recordReview, reviewedKey, type BStockState, type Hold, type ReviewResult } from '@moi/bnb/escrow/tokenWatch'
import { bStockByToken } from '@moi/bnb/escrow/value'
import { escrowVault } from '@moi/bnb/escrow/vault'
import type { Reserve } from '@moi/escrow/adapter'
import { currentVault } from '@moi/escrow/registry'
import { readProjectEnv } from '../../../chains/base/core/scripts/project-env.ts'
import { watchStoreOn } from '../src/server/escrow/bnbDeps.ts'

export type TokenSnapshot = Readonly<{
  token: Address
  symbol: string
  state: BStockState
  reserve: Reserve
  reviewed: boolean | 'store_unavailable'
  hold: Hold | undefined | 'store_unavailable'
  recorded: ReviewResult['kind'] | 'not_asked'
}>

/**
 * Every listed bStock's watch snapshot at the client's latest block, read the way the watch reads it, and with `record`
 * its review recorded at that same block (recordReview, which also clears its hold). Throws when the node is not BNB
 * Chain or a chain read fails; a store failure shows as 'store_unavailable' on that token.
 */
export async function bnbTokenSnapshots(client: ReturnType<typeof createBscClient>, store: Store, record: boolean): Promise<Readonly<{ block: bigint; tokens: readonly TokenSnapshot[] }>> {
  const vault = currentVault(56)?.address
  if (vault === undefined) throw new Error('The registry lists no version 3 vault on BNB Chain.')
  if ((await client.getChainId()) !== 56) throw new Error('The BSC node is not on BNB Chain.')
  const watchStore = watchStoreOn(store)
  const block = await client.getBlockNumber({ cacheTime: 0 })
  const listed = await escrowVault(client, vault).listedTokens()
  const tokens: TokenSnapshot[] = []
  for (const token of listed) {
    const [state, reserve] = await Promise.all([readBStockState(client, vault, token, block), readReserve(client, vault, token, block)])
    let reviewed: TokenSnapshot['reviewed']
    try {
      reviewed = (await watchStore.get(reviewedKey(watchStore, vault, token))) !== null
    } catch {
      reviewed = 'store_unavailable'
    }
    const hold = await readHold(watchStore, vault, token)
    const recorded = record ? (await recordReview({ client, vault, store: watchStore }, token, block)).kind : 'not_asked'
    tokens.push({ token, symbol: bStockByToken(token)?.symbol ?? 'not a known bStock', state, reserve, reviewed, hold, recorded })
  }
  return { block, tokens }
}

/** The lines this script prints for one snapshot, also used by the live boot check. */
export function snapshotLines(s: TokenSnapshot): string[] {
  const { state } = s
  const hold = s.hold === undefined ? 'none' : s.hold === 'store_unavailable' ? s.hold : `${s.hold.reason} since block ${s.hold.block} ${s.hold.changed.join(',')}`.trim()
  return [
    `${s.symbol} ${s.token}`,
    `  compliance ${state.compliance ?? 'none'}, pause manager ${state.pauseManager ?? 'none'}`,
    `  code hash ${state.codeHash ?? 'no code'}, beacon ${state.beacon ?? 'none'}, implementation ${state.implementation ?? 'none'}`,
    `  paused ${state.paused}, vault compliant ${state.vaultCompliant}, multiplier ${state.uiMultiplier} next ${state.newUIMultiplier} at ${state.effectiveAt}`,
    `  vault holds ${s.reserve.balance}, owes ${s.reserve.owed}`,
    `  review on record ${s.reviewed}, hold ${hold}, this run ${s.recorded === 'not_asked' ? 'recorded nothing' : s.recorded}`,
  ]
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = readProjectEnv()
  const rpc = env.BSC_RPC_URL === undefined || env.BSC_RPC_URL === '' ? DEFAULT_BSC_RPC_URL : env.BSC_RPC_URL
  const { block, tokens } = await bnbTokenSnapshots(createBscClient(rpc), makeStore(loadStoreEnv(env)), process.argv.includes('--record'))
  console.log(`bStock watch snapshots at block ${block}`)
  for (const snapshot of tokens) for (const line of snapshotLines(snapshot)) console.log(line)
  if (tokens.some((t) => t.reviewed === 'store_unavailable' || t.hold === 'store_unavailable' || t.recorded === 'store_unavailable' || t.recorded === 'upstream_error')) {
    process.exitCode = 1
  }
}
