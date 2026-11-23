import { handleClaimRequest } from '@moi/base/gate'
import { postRoute } from '@/server/route.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// A relayed claim waits for its receipt, up to two minutes.
export const maxDuration = 180

export function POST(request: Request): Promise<Response> {
  return postRoute(request, (deps, body, meta) => handleClaimRequest(deps.gate, body, meta))
}
