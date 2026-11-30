// Records a human review of the stock tokens against Moi's version 3 vault on Base (V3-C68, ruling Q4). That vault
// keeps a token watch of its own, under keys that carry the vault, so a review recorded for the old vault never passes
// for it: each launch stock is reviewed here once before the vault's first approval, and again whenever the watch
// holds it. For each token it reads the state at the latest block, prints it beside the last reviewed one and the hold
// it clears, and stores it as the vault's new reviewed snapshot in the production store. Run it only after reading
// what changed. Narrow it with --token <address>, for example:
//   npx tsx scripts/review-escrow-token.ts --token 0x...
// Reads BASE_MAINNET_RPC, BASE_MAINNET_RPC_FALLBACK and the store settings only; no key. Nothing is sent on chain.
import { getAddress, isAddress, isAddressEqual, type Address } from 'viem'
import { BASE_MAINNET_CHAIN_ID } from '../src/aero.ts'
import { assertChainId, makeMainnetClient } from '../src/chain.ts'
import { loadMainnetReadEnv, loadStoreEnv } from '../src/env.ts'
import { b20GiftVaultAbi } from '../src/escrow/abi.ts'
import { BASE_ESCROW_VAULT } from '../src/escrow/adapter.ts'
import { escrowWatchDeps } from '../src/escrow/tokenWatch.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import { makeStore } from '../src/store.ts'
import { readProjectEnv } from './project-env.ts'
import { reviewToken } from './review-token.ts'

function parseArgs(argv: readonly string[]): { token?: Address } {
  const args: { token?: Address } = {}
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]]
    if (flag === '--token' && value !== undefined && isAddress(value)) args.token = getAddress(value)
    else throw new Error(`Unknown argument ${flag ?? ''}. Use --token <address>.`)
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const source = readProjectEnv()
  const client = makeMainnetClient(loadMainnetReadEnv(source))
  const store = makeStore(loadStoreEnv(source))
  await assertChainId(client, BASE_MAINNET_CHAIN_ID)

  const targets = LAUNCH_STOCKS.filter((stock) => args.token === undefined || isAddressEqual(stock.token, args.token))
  if (targets.length === 0) throw new Error('No launch stock matches that token.')
  const block = await client.getBlockNumber({ cacheTime: 0 })
  const listed = await client.readContract({ address: BASE_ESCROW_VAULT, abi: b20GiftVaultAbi, functionName: 'listedTokens', blockNumber: block })
  const deps = escrowWatchDeps({ client, chainId: BASE_MAINNET_CHAIN_ID, vault: BASE_ESCROW_VAULT, store })

  console.log(`Token review (V3-C68) for the version 3 vault ${BASE_ESCROW_VAULT}, into the production store under ${deps.store.prefix}`)
  console.log(`Nothing is sent on chain. Base mainnet (chain ${BASE_MAINNET_CHAIN_ID}), block ${block}`)
  let recorded = 0
  for (const stock of targets) {
    if (!listed.some((token) => isAddressEqual(token, stock.token))) {
      console.log(`  ${stock.ticker} ${stock.token}: NOT listed on the vault, so not reviewed`)
      continue
    }
    if (await reviewToken(deps, stock.token, stock.ticker, block)) recorded += 1
  }
  console.log(`\n${recorded} of ${targets.length} tokens recorded as reviewed against the version 3 vault.`)
  process.exitCode = recorded === targets.length ? 0 : 1
}

main().catch((error: unknown) => {
  // viem's full message can carry the RPC address, which may hold a key, so only its short form is printed.
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  console.error(`review-escrow-token stopped: ${short ?? (error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
})
