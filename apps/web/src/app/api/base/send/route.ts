import { prepareGift } from '@moi/base/send'
import { postRoute } from '@/server/route.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

export function POST(request: Request): Promise<Response> {
  return postRoute(request, (deps, body, meta) => prepareGift(deps.send, body, meta))
}
