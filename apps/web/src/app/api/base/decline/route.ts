import { handleDeclineRequest } from '@moi/base/decline'
import { postRoute } from '@/server/route.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 180

export function POST(request: Request): Promise<Response> {
  return postRoute(request, (deps, body, meta) => handleDeclineRequest(deps.decline, body, { clientIp: meta.clientIp }))
}
