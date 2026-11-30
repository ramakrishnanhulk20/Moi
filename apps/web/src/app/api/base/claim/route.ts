import { handleClaimRequest } from '@moi/base/gate'
import { handleClaimRequest as handleEscrowClaim } from '@moi/escrow/gate'
import { baseEscrowDeps, bodyNamesVault } from '@/server/escrow/baseDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'
import { alarmHalt } from '@/server/escrow/purchaseAlarm.ts'
import { postRoute } from '@/server/route.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// A relayed claim waits for its receipt, up to two minutes.
export const maxDuration = 180

// A claim on the version 3 vault names its vault; a claim on the first vault never did (ruling 21). The version 3
// approver signs no claim while that vault's purchase alarm is raised, or cannot be read.
const escrowClaim = escrowPost(
  baseEscrowDeps,
  async (deps, body, { meta }) => (await alarmHalt(deps.store, deps.adapter.chainId, deps.adapter.vault, 'claim')) ?? handleEscrowClaim(deps.gate, body, meta),
)

export async function POST(request: Request): Promise<Response> {
  if (await bodyNamesVault(request)) return escrowClaim(request)
  return postRoute(request, (deps, body, meta) => handleClaimRequest(deps.gate, body, meta))
}
