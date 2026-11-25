// Records a human review of the stock tokens Moi serves (threat model C46). A token whose policy ids (the seize
// exemption included), pause or vault authorization change, or whose vault holds less than it owes, is held by
// the token watch, and quotes, sends and approvals in it stop. A multiplier change only pauses pricing and lifts
// by itself once the price feed catches up. Only this script lifts a full hold: it reads each token's
// state at the latest block, prints it beside the last reviewed one and the hold it clears, and stores it as the
// new reviewed snapshot in the production store. Run it only after reading what changed.
// Without arguments it reviews MOISTc and MOISTBc on Base Sepolia and the ten launch stocks on Base mainnet,
// each against the vault its deploy record names (none on mainnet until that deploy). A review made for one
// vault never passes for another, so the mainnet tokens are reviewed again once the vault exists. Narrow it with --chain base|base-sepolia and
// --token <address>, for example: npm run review:token -w chains/base/core -- --token 0x...
// Reads BASE_SEPOLIA_RPC, BASE_MAINNET_RPC and the store settings only; no key. Run: npm run review:token
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatUnits, getAddress, isAddress, isAddressEqual, type Address } from 'viem'
import { z } from 'zod'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { BASE_MAINNET_CHAIN_ID } from '../src/aero.ts'
import { assertChainId, makeMainnetClient, makePublicClient, type Network } from '../src/chain.ts'
import { loadMainnetDeployment, loadSepoliaDeployment } from '../src/deployment.ts'
import { loadMainnetReadEnv, loadStoreEnv } from '../src/env.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import { makeStore } from '../src/store.ts'
import { changedFields, readReserve, recordReview, type TokenState, type TokenWatchDeps } from '../src/tokenWatch.ts'
import { readProjectEnv } from './project-env.ts'

const SEPOLIA = 84532

const yesNo = (value: boolean) => (value ? 'yes' : 'NO')
const multiplier = (value: bigint) => formatUnits(value, 18)

export function describeState(state: TokenState): string {
  const ids =
    `policy ids sender ${state.policyIds.sender}, receiver ${state.policyIds.receiver}, executor ${state.policyIds.executor}, ` +
    `seize-exempt ${state.policyIds.seizeExempt}`
  const schedule = `multiplier ${multiplier(state.uiMultiplier)}, scheduled ${multiplier(state.newUIMultiplier)}, effectiveAt ${state.effectiveAt}`
  const vault =
    state.vaultAllowed === null
      ? 'no vault on this chain'
      : `vault ${state.vault} allowed as sender ${yesNo(state.vaultAllowed.sender)}, receiver ${yesNo(state.vaultAllowed.receiver)}, ` +
        `executor ${yesNo(state.vaultAllowed.executor)}, seize-exempt ${yesNo(state.vaultAllowed.seizeExempt)}`
  return `${ids}; transfers paused ${state.paused ? 'YES' : 'no'}; ${schedule}; ${vault}`
}

/**
 * Reviews one token at `block` through recordReview and prints what was recorded, what changed since the last
 * review and the hold it lifted. On a chain with a vault it also prints the reserve, since a short vault is held
 * again at the next check. True when the snapshot was recorded.
 */
export async function reviewToken(deps: TokenWatchDeps, token: Address, label: string, block: bigint): Promise<boolean> {
  const result = await recordReview(deps, token, block)
  if (result.kind !== 'recorded') {
    console.log(`  ${label} ${token}: NOT recorded (${result.kind})`)
    return false
  }
  const { previous, clearedHold, snapshot } = result
  console.log(`  ${label} ${token}: reviewed at block ${block}`)
  console.log(`    ${describeState(snapshot.state)}`)
  if (previous === undefined) console.log('    first review of this token')
  else if (previous === 'unreadable') console.log('    the last snapshot did not parse and is replaced')
  else {
    const changed = changedFields(previous.state, snapshot.state)
    console.log(
      changed.length === 0
        ? `    unchanged since the review at block ${previous.block}`
        : `    CHANGED since the review at block ${previous.block}: ${changed.join(', ')}`,
    )
  }
  if (clearedHold !== undefined) {
    const what = clearedHold.changed.length > 0 ? ` (${clearedHold.changed.join(', ')})` : ''
    console.log(`    lifted a hold set at block ${clearedHold.block}: ${clearedHold.reason}${what}`)
  }
  if (deps.vault !== null) {
    const reserve = await readReserve(deps.client, token, deps.vault, block)
    const verdict = reserve.balance >= reserve.owed ? 'covered' : 'SHORT: the next check holds this token again'
    console.log(`    reserve: the vault holds ${reserve.balance} raw and owes ${reserve.owed} raw, ${verdict}`)
  }
  return true
}

type Target = Readonly<{ network: Network; label: string; token: Address }>

function parseArgs(argv: readonly string[]): { chain?: Network; token?: Address } {
  const args: { chain?: Network; token?: Address } = {}
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (flag === '--chain' && (value === 'base' || value === 'base-sepolia')) args.chain = value
    else if (flag === '--token' && value !== undefined && isAddress(value)) args.token = getAddress(value)
    else throw new Error(`Unknown argument ${flag ?? ''}. Use --chain base|base-sepolia and --token <address>.`)
    i += 1
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const source = readProjectEnv()
  const sepoliaRpc = z.url({ protocol: /^https$/ }).safeParse(source.BASE_SEPOLIA_RPC)
  if (!sepoliaRpc.success) throw new Error('Environment variable missing or malformed: BASE_SEPOLIA_RPC.')
  const mainnetEnv = loadMainnetReadEnv(source)
  const store = makeStore(loadStoreEnv(source))
  const deployment = loadSepoliaDeployment()
  const mainnetVault = loadMainnetDeployment()?.vault ?? null

  const served: Target[] = [
    { network: 'base-sepolia', label: 'MOISTc', token: deployment.moistc },
    { network: 'base-sepolia', label: 'MOISTBc', token: deployment.moistbc },
    ...LAUNCH_STOCKS.map((stock) => ({ network: 'base' as const, label: stock.ticker, token: stock.token })),
  ]
  const targets = served.filter(
    (t) => (args.chain === undefined || t.network === args.chain) && (args.token === undefined || isAddressEqual(t.token, args.token)),
  )
  if (targets.length === 0) throw new Error('No served token matches those arguments.')

  console.log(`Token review (C46) into the production store, prefix ${store.prefix}. Nothing is sent on chain.`)
  let recorded = 0
  for (const network of ['base-sepolia', 'base'] as const) {
    const mine = targets.filter((t) => t.network === network)
    if (mine.length === 0) continue
    const chainId = network === 'base' ? BASE_MAINNET_CHAIN_ID : SEPOLIA
    const client = network === 'base' ? makeMainnetClient(mainnetEnv) : makePublicClient(network, sepoliaRpc.data)
    await assertChainId(client, chainId)
    const vault = network === 'base' ? mainnetVault : deployment.vault
    const block = await client.getBlockNumber({ cacheTime: 0 })
    console.log(`\n${network} (chain ${chainId}), block ${block}, vault ${vault ?? 'none yet'}`)
    const deps: TokenWatchDeps = { client, chainId, vault, store }
    for (const target of mine) {
      if (vault !== null) {
        const listed = await client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'isListed', args: [target.token], blockNumber: block })
        if (!listed) {
          console.log(`  ${target.label} ${target.token}: NOT listed on the vault, so not reviewed`)
          continue
        }
      }
      if (await reviewToken(deps, target.token, target.label, block)) recorded += 1
    }
  }
  console.log(`\n${recorded} of ${targets.length} tokens recorded as reviewed.`)
  process.exitCode = recorded === targets.length ? 0 : 1
}

// prove-send imports reviewToken, so the review runs only when this script is run directly.
const entry = process.argv[1]
if (entry !== undefined && resolve(entry).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch((error: unknown) => {
    // viem's full message can carry the RPC address, which may hold a key, so only its short form is printed.
    const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
    console.error(`review-token stopped: ${short ?? (error instanceof Error ? error.message : String(error))}`)
    process.exitCode = 1
  })
}
