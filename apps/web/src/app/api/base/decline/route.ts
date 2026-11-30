import { handleDeclineRequest } from '@moi/base/decline'
import { handleDeclineRequest as handleEscrowDecline } from '@moi/escrow/decline'
import { baseEscrowDeps, bodyNamesVault } from '@/server/escrow/baseDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'
import { postRoute } from '@/server/route.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 180

// A decline on the version 3 vault names its vault; a decline on the first vault never did (ruling 21).
const escrowDecline = escrowPost(baseEscrowDeps, (deps, body, { meta }) => handleEscrowDecline(deps.decline, body, { clientIp: meta.clientIp }))

export async function POST(request: Request): Promise<Response> {
  if (await bodyNamesVault(request)) return escrowDecline(request)
  return postRoute(request, (deps, body, meta) => handleDeclineRequest(deps.decline, body, { clientIp: meta.clientIp }))
}
