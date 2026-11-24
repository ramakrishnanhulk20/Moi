// Writes the launch stocks as a JSON file the Base mainnet deploy script reads, so the vault's starting token
// list is never typed twice: it comes from LAUNCH_STOCKS, the same list the server prices and buys from.
// Run from chains/base/core:  npm run gen:launch
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BASE_MAINNET_CHAIN_ID } from '../src/aero.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'

/** Where the deploy script reads the list from. Foundry lets its scripts read only ./deployments. */
export const launchListPath = fileURLToPath(new URL('../../contracts/deployments/base-launch-stocks.json', import.meta.url))

/**
 * The file's exact text: each stock's ticker, token and Aero pool, in LAUNCH_STOCKS order. The pools are there
 * for the deploy rehearsal, which funds its test gifts from them; the deploy itself lists the tokens only.
 */
export function renderLaunchList(): string {
  const list = {
    chainId: BASE_MAINNET_CHAIN_ID,
    tickers: LAUNCH_STOCKS.map((stock) => stock.ticker),
    tokens: LAUNCH_STOCKS.map((stock) => stock.token),
    pools: LAUNCH_STOCKS.map((stock) => stock.pool),
  }
  return `${JSON.stringify(list, null, 2)}\n`
}

// The drift test imports renderLaunchList, so the file is written only when this script is run directly.
// Windows paths can differ in drive-letter case between argv and import.meta.url.
const entry = process.argv[1]
if (entry !== undefined && resolve(entry).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  writeFileSync(launchListPath, renderLaunchList())
  console.log(`wrote ${LAUNCH_STOCKS.length} launch stocks to ${launchListPath}`)
}
