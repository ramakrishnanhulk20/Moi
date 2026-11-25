// Runs the proof count once, exactly as GET /api/proof does, against the live chains and the real store.
//   npm run prove:count       (from apps/web)
// What it reads: each vault's GiftClaimed events from its stored cursor on (Base through the Coinbase node,
// BNB Chain through BNB_LOGS_RPC, default publicnode, with each live BNB claim checked against the official
// node's receipt), each new gift's sender, and the BNB claims history in chains/bnb/deployments. Settings come
// from the project .env through the project's own loaders, in memory, and none is printed.
// What it writes: only the proof keys in the store (each chain's cursor, latest block seen, claims, recipients
// and gift senders) and, while it scans, that chain's proof lock. It signs and sends nothing.
// Not covered: whether a team wallet is missing from chains/team-wallets.json, a reorganisation deeper than
// each chain's confirmations, and the route's HTTP layer (call /api/proof on a running site for that).
// The server modules are marked server-only for Next, and that marker throws when loaded anywhere else, so it is
// resolved here to the empty file the package itself hands a React server build.
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readProjectEnv } from '../../../chains/base/core/scripts/project-env.ts'

const empty = new URL('./empty.js', pathToFileURL(createRequire(import.meta.url).resolve('server-only'))).href
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'server-only' ? { url: empty, shortCircuit: true } : next(specifier, context)),
})
const { proofDeps, readProofCount, readRecentClaims, readScanCursor } = await import('../src/server/proofCount.ts')
const { vaultOn } = await import('../src/lib/vaults.ts')

const deps = proofDeps(readProjectEnv())
const before = await Promise.all(deps.chains.map((chain) => readScanCursor(deps.store, chain)))
const started = Date.now()
const count = await readProofCount(deps)
console.log(`Proof count as of ${new Date(count.asOf).toISOString()}, in ${Date.now() - started} ms. Team wallets left out: ${count.teamWallets}.`)

for (const [i, chain] of deps.chains.entries()) {
  const entry = count.chains[i]
  if (entry === undefined) continue
  const cursor = before[i]
  const fresh = chain.history === undefined ? `the deploy block ${chain.deployBlock}` : `the claims history, which runs through block ${chain.history.scannedThroughBlock}`
  const from = cursor === null ? fresh : cursor === 'store_unavailable' ? 'an unreadable cursor' : `the stored cursor, block ${cursor}`
  console.log(`\n${entry.chain} (chain ${entry.chainId}), vault ${entry.vault}`)
  console.log(`  people ${entry.people}, of whom from team gifts ${entry.peopleFromTeamGifts}; claims ${entry.claims}`)
  console.log(`  this run began from ${from}; scanned to ${entry.scannedTo} of latest ${entry.latest}`)
  console.log(`  complete: ${entry.complete ? 'yes' : `no (${entry.reason ?? 'unknown'})`}`)
  const recent = await readRecentClaims(deps.store, chain, 5)
  if (recent === 'store_unavailable') {
    console.log('  newest claims: the store did not answer')
    continue
  }
  const explorerTx = vaultOn(entry.chain)?.explorerTx ?? ''
  console.log(`  newest ${recent.length} claims:`)
  for (const claim of recent) {
    console.log(`    gift ${String(claim.giftId).padStart(3)}  ${claim.recipient.slice(0, 6)}...${claim.recipient.slice(-4)}  block ${claim.block}  ${explorerTx}${claim.txHash}`)
  }
}
console.log(`\nPeople across every chain: ${count.people}`)
