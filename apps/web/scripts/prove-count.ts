// Runs the proof count once, exactly as GET /api/proof does, then the proof details as GET /api/proof/details
// does, against the live chains and the real store.
//   npm run prove:count       (from apps/web)
// It reads every Moi vault: the two first vaults (BNB Chain, then Base) and the two new ones new gifts go to,
// one on each chain, in the order BNB first vault, BNB new vault, Base first vault, Base new vault.
// What it reads: each vault's GiftClaimed events from its stored cursor on (Base through the Coinbase node,
// BNB Chain through BNB_LOGS_RPC, default publicnode, with each live BNB claim checked against the official
// node's receipt), each new gift's sender, the BNB claims history in chains/bnb/deployments (the first BNB
// vault only), and, after each finished scan, every gift's claims at the block the scan reached (nextGiftId and
// getGift on the vault, through the reserves' endpoint), printed beside the claims counted. Then each vault's
// stored claims (the newest 200), and its reserves at one block: its listed
// tokens, its balance of each, what open gifts owe in each (the vault's own liabilities view), and each token's
// symbol and decimals.
// Settings come from the project .env through the project's own loaders, in memory, and none is printed.
// What it writes: only the proof keys in the store (each vault's cursor, latest block seen, claims, recipients
// and gift senders) and, while it scans, that vault's proof lock. It signs and sends nothing.
// Not covered: whether a team wallet is missing from chains/team-wallets.json, a reorganisation deeper than
// each chain's confirmations, a token the owner delisted while gifts in it are still open (the reserves list
// only what listedTokens names), and the routes' HTTP layer (call them on a running site for that).
// The server modules are marked server-only for Next, and that marker throws when loaded anywhere else, so it is
// resolved here to the empty file the package itself hands a React server build.
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { formatUnits } from 'viem'
import { readProjectEnv } from '../../../chains/base/core/scripts/project-env.ts'

const empty = new URL('./empty.js', pathToFileURL(createRequire(import.meta.url).resolve('server-only'))).href
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'server-only' ? { url: empty, shortCircuit: true } : next(specifier, context)),
})
const { proofDeps, readProofCount, readProofDetails, readScanCursor } = await import('../src/server/proofCount.ts')

const short = (address: string) => `${address.slice(0, 6)}...${address.slice(-4)}`
const yes = (flag: boolean) => (flag ? 'yes' : 'no ')

const deps = proofDeps(readProjectEnv())
const before = await Promise.all(deps.chains.map((chain) => readScanCursor(deps.store, chain)))
const started = Date.now()
const count = await readProofCount(deps)
console.log(`Proof count as of ${new Date(count.asOf).toISOString()}, in ${Date.now() - started} ms. Team wallets left out: ${count.teamWallets}.`)
const detailsStarted = Date.now()
const details = await readProofDetails(deps)
console.log(`Proof details as of ${new Date(details.asOf).toISOString()}, in ${Date.now() - detailsStarted} ms.`)

for (const [i, chain] of deps.chains.entries()) {
  const entry = count.chains[i]
  const shown = details.chains[i]
  if (entry === undefined || shown === undefined) continue
  const cursor = before[i]
  const fresh = chain.history === undefined ? `the deploy block ${chain.deployBlock}` : `the claims history, which runs through block ${chain.history.scannedThroughBlock}`
  const from = cursor === null ? fresh : cursor === 'store_unavailable' ? 'an unreadable cursor' : `the stored cursor, block ${cursor}`
  console.log(`\n${entry.chain} (chain ${entry.chainId}), vault ${entry.vault}`)
  console.log(`  people ${entry.people}, of whom from team gifts ${entry.peopleFromTeamGifts}; claims ${entry.claims}`)
  console.log(`  claims counted ${entry.claims}, claims the vault's own gifts hold ${entry.vaultClaims ?? 'not read'}`)
  console.log(`  this run began from ${from}; scanned to ${entry.scannedTo} of latest ${entry.latest}`)
  console.log(`  complete: ${entry.complete ? 'yes' : `no (${entry.reason ?? 'unknown'})`}`)
  console.log(`  claims listed: ${shown.claims.length} of ${shown.claimsTotal}, newest first`)
  for (const row of shown.claims) {
    const team = `team recipient ${yes(row.recipientIsTeam)}  team sender ${yes(row.senderIsTeam)}`
    console.log(`    gift ${row.giftId.padStart(3)}  to ${short(row.recipient)}  from ${short(row.sender)}  ${team}  block ${row.block}  ${shown.explorer}${row.txHash}`)
  }
  if (shown.reservesError) {
    console.log('  reserves: not read on this chain')
    continue
  }
  console.log(`  reserves at block ${shown.reservesBlock}, raw units with the token's decimals applied after:`)
  for (const reserve of shown.reserves) {
    const held = `held ${reserve.held} (${formatUnits(BigInt(reserve.held), reserve.decimals)})`
    const owed = `owed ${reserve.owed} (${formatUnits(BigInt(reserve.owed), reserve.decimals)})`
    console.log(`    ${reserve.symbol.padEnd(10)} ${reserve.token}  ${held}  ${owed}  covered: ${reserve.covered ? 'yes' : 'NO'}`)
  }
}
console.log(`\nPeople across every chain: ${count.people}, of whom from team gifts ${count.peopleFromTeamGifts}`)
console.log(`Published team wallets: ${details.teamWallets.length}`)
