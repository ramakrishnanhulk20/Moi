import { runBaseEscrowKeeper } from '@moi/base/escrow/keeper'
import { runKeeper } from '@moi/base/keeper'
import { serverDeps } from '@/server/deps.ts'
import { runBaseAlarm } from '@/server/escrow/baseAlarm.ts'
import { baseEscrowDeps } from '@/server/escrow/baseDeps.ts'
import { hasBearerSecret, refusal, toJson } from '@/server/http.ts'
import { alarmRunFinished, keeperRunFinished, markKeeperOk } from '@/server/keeperHealth.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const BASE_MAINNET_CHAIN_ID = 8453
const BASE_SEPOLIA_CHAIN_ID = 84532

function failedPart(event: string, error: unknown): void {
  console.log(JSON.stringify({ event, name: error instanceof Error ? error.name : 'unknown' }))
}

// Called once a day by the platform's schedule (vercel.json), which sends CRON_SECRET as a bearer token. Anyone
// else gets 401 before anything is built or read (C30). One schedule runs three parts in turn (ruling 18): the first
// vaults' keeper as before, then the version 3 vault's refund keeper, then its purchase alarm. Each part's failure is
// its own, so a version 3 start-up problem never stops the first vaults' refunds, nor the reverse; the reply lists
// every part, and is a 500 while any of them did not run, the alarm failed at any step, or the alarm found a purchase
// Moi never approved ('unlogged_purchase'), so the platform's schedule shows that run as failed. Only a whole Base
// mainnet run records its finish time for Base (markKeeperOk): no failed part outside Base Sepolia, the first vault's
// Base mainnet run whole (keeperRunFinished), the version 3 keeper whole and the alarm caught up (alarmRunFinished).
// The first vault's Base Sepolia run, whole, cut short or thrown, never decides it. Any other run logs
// 'keeper_ok_withheld' instead. Neither the record nor its failure changes anything the reply says.
export async function GET(request: Request): Promise<Response> {
  if (!hasBearerSecret(request, process.env.CRON_SECRET)) return refusal('sign_in_required', 401)
  const failed: string[] = []
  // Every failed part but the first vault's run on Base Sepolia: the reply reports that one too, but a test network
  // never decides whether the Base mainnet promise holds.
  const mainnetFailed: string[] = []
  const fail = (part: string, testnet = false) => {
    if (!failed.includes(part)) failed.push(part)
    if (!testnet) mainnetFailed.push(part)
  }

  const runs = []
  try {
    const deps = await serverDeps()
    // Each network's run is its own, so a test network that throws never keeps Base mainnet's first vault from its refunds.
    for (const chainId of deps.chains) {
      try {
        runs.push({ chainId, run: await runKeeper(deps.keeper, { chainId }) })
      } catch (error) {
        fail('keeper', chainId === BASE_SEPOLIA_CHAIN_ID)
        failedPart('keeper_route_failed', error)
      }
    }
  } catch (error) {
    fail('keeper')
    failedPart('keeper_route_failed', error)
  }

  let escrowKeeper: Awaited<ReturnType<typeof runBaseEscrowKeeper>> | null = null
  let purchaseAlarm: Awaited<ReturnType<typeof runBaseAlarm>> | null = null
  const escrow = await baseEscrowDeps()
  if (escrow === null) {
    fail('escrow_keeper')
    fail('purchase_alarm')
  } else {
    try {
      escrowKeeper = await runBaseEscrowKeeper({ client: escrow.client, relayer: escrow.relayerDeps, store: escrow.store, log: escrow.log })
    } catch (error) {
      fail('escrow_keeper')
      failedPart('escrow_keeper_failed', error)
    }
    try {
      purchaseAlarm = await runBaseAlarm({ client: escrow.client, store: escrow.store, signatureLog: escrow.signatureLog })
      if (purchaseAlarm.kind === 'failed') fail('purchase_alarm')
      if (purchaseAlarm.kind !== 'up_to_date' && purchaseAlarm.unlogged.length > 0) fail('unlogged_purchase')
    } catch (error) {
      fail('purchase_alarm')
      failedPart('purchase_alarm_failed', error)
    }
  }

  if (mainnetFailed.length === 0 && escrow !== null) {
    const log = (line: object) => console.log(JSON.stringify(line))
    // Base mainnet's first vault must have had its own whole run: a server that skipped it served only the test network.
    const whole =
      keeperRunFinished(runs.find((entry) => entry.chainId === BASE_MAINNET_CHAIN_ID)?.run) &&
      keeperRunFinished(escrowKeeper) &&
      alarmRunFinished(purchaseAlarm)
    if (whole) await markKeeperOk(escrow.store, 8453, Math.floor(Date.now() / 1000), log)
    else log({ event: 'keeper_ok_withheld', chainId: 8453 })
  }

  return new Response(toJson({ kind: 'keeper', runs, escrowKeeper, purchaseAlarm, failed }), {
    status: failed.length === 0 ? 200 : 500,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
