import { runBaseEscrowKeeper } from '@moi/base/escrow/keeper'
import { runKeeper } from '@moi/base/keeper'
import { serverDeps } from '@/server/deps.ts'
import { runBaseAlarm } from '@/server/escrow/baseAlarm.ts'
import { baseEscrowDeps } from '@/server/escrow/baseDeps.ts'
import { hasBearerSecret, refusal, toJson } from '@/server/http.ts'
import { markKeeperOk } from '@/server/keeperHealth.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

function failedPart(event: string, error: unknown): void {
  console.log(JSON.stringify({ event, name: error instanceof Error ? error.name : 'unknown' }))
}

// Called once a day by the platform's schedule (vercel.json), which sends CRON_SECRET as a bearer token. Anyone
// else gets 401 before anything is built or read (C30). One schedule runs three parts in turn (ruling 18): the first
// vaults' keeper as before, then the version 3 vault's refund keeper, then its purchase alarm. Each part's failure is
// its own, so a version 3 start-up problem never stops the first vaults' refunds, nor the reverse; the reply lists
// every part, and is a 500 while any of them did not run, the alarm failed at any step, or the alarm found a purchase
// Moi never approved ('unlogged_purchase'), so the platform's schedule shows that run as failed. A run with no failed
// part records its finish time for Base (markKeeperOk), whose failure is logged and changes nothing the reply says.
export async function GET(request: Request): Promise<Response> {
  if (!hasBearerSecret(request, process.env.CRON_SECRET)) return refusal('sign_in_required', 401)
  const failed: string[] = []

  const runs = []
  try {
    const deps = await serverDeps()
    for (const chainId of deps.chains) runs.push({ chainId, run: await runKeeper(deps.keeper, { chainId }) })
  } catch (error) {
    failed.push('keeper')
    failedPart('keeper_route_failed', error)
  }

  let escrowKeeper: Awaited<ReturnType<typeof runBaseEscrowKeeper>> | null = null
  let purchaseAlarm: Awaited<ReturnType<typeof runBaseAlarm>> | null = null
  const escrow = await baseEscrowDeps()
  if (escrow === null) failed.push('escrow_keeper', 'purchase_alarm')
  else {
    try {
      escrowKeeper = await runBaseEscrowKeeper({ client: escrow.client, relayer: escrow.relayerDeps, store: escrow.store, log: escrow.log })
    } catch (error) {
      failed.push('escrow_keeper')
      failedPart('escrow_keeper_failed', error)
    }
    try {
      purchaseAlarm = await runBaseAlarm({ client: escrow.client, store: escrow.store, signatureLog: escrow.signatureLog })
      if (purchaseAlarm.kind === 'failed') failed.push('purchase_alarm')
      if (purchaseAlarm.kind !== 'up_to_date' && purchaseAlarm.unlogged.length > 0) failed.push('unlogged_purchase')
    } catch (error) {
      failed.push('purchase_alarm')
      failedPart('purchase_alarm_failed', error)
    }
  }

  if (failed.length === 0 && escrow !== null) {
    await markKeeperOk(escrow.store, 8453, Math.floor(Date.now() / 1000), (line) => console.log(JSON.stringify(line)))
  }

  return new Response(toJson({ kind: 'keeper', runs, escrowKeeper, purchaseAlarm, failed }), {
    status: failed.length === 0 ? 200 : 500,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
