import { handleWalletChallengeRequest } from '@moi/base/walletChallenge'
import { postRoute } from '@/server/route.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function POST(request: Request): Promise<Response> {
  return postRoute(request, (deps, body, meta) => handleWalletChallengeRequest(deps.challenge, body, meta))
}
