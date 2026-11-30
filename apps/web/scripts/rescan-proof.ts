// Moves one vault's proof scan cursor back, so the next proof count reads that vault's claim events again.
//   npx tsx scripts/rescan-proof.ts <chainId> <vault>       (from apps/web)
// For the first BNB vault the cursor goes back to the end of its claims history; for every other vault, to the
// block before its deploy block, so the deploy block itself is read. A cursor already there or behind, or none yet,
// is left as it is. Run it only once BNB_LOGS_RPC (or Base's endpoint) names a node that serves old blocks in full:
// a node that answers an empty list for them would only skip the same claims again, and the count would stay
// incomplete with history_gap.
// What it writes: that vault's cursor key in the store, under the vault's scan lock. It never deletes a stored claim:
// reading a claim again writes the same set and hash entries. It signs and sends nothing.
// What it prints: the cursor before and after, and nothing else. Settings come from the project .env through the
// project's own loaders, in memory, and none is printed.
// The server modules are marked server-only for Next, and that marker throws when loaded anywhere else, so it is
// resolved here to the empty file the package itself hands a React server build.
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { getAddress, isAddress } from 'viem'
import { readProjectEnv } from '../../../chains/base/core/scripts/project-env.ts'

const empty = new URL('./empty.js', pathToFileURL(createRequire(import.meta.url).resolve('server-only'))).href
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'server-only' ? { url: empty, shortCircuit: true } : next(specifier, context)),
})
const { proofDeps, resetScanCursor } = await import('../src/server/proofCount.ts')

function stop(message: string): never {
  console.error(message)
  process.exit(1)
}

const [chainArg, vaultArg] = process.argv.slice(2)
if (chainArg === undefined || !/^[1-9][0-9]{0,9}$/.test(chainArg) || vaultArg === undefined || !isAddress(vaultArg, { strict: false })) {
  stop('Usage: npx tsx scripts/rescan-proof.ts <chainId> <vault address>')
}
const chainId = Number(chainArg)
const vault = getAddress(vaultArg)

const deps = proofDeps(readProjectEnv())
const chain = deps.chains.find((entry) => entry.chainId === chainId && entry.vault === vault)
if (chain === undefined) stop(`No Moi vault ${vault} is counted on chain ${chainId}.`)

const reset = await resetScanCursor(deps.store, chain)
if (reset === 'busy') stop('A proof scan holds this vault now. Run this again in a minute.')
if (reset === 'store_unavailable') stop('The store did not answer, so the cursor was not changed.')
console.log(`cursor before: ${reset.before ?? 'none'}`)
console.log(`cursor after: ${reset.after ?? 'none'}`)
