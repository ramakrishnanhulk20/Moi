import { handleWalletChallengeRequest } from '@moi/base/walletChallenge'
import { handleWalletChallengeRequest as handleEscrowWalletChallenge } from '@moi/escrow/walletChallenge'
import { baseEscrowDeps, bodyNamesVault } from '@/server/escrow/baseDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'
import { postRoute } from '@/server/route.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// A challenge for the version 3 vault names its vault; one for the first vault never did (ruling 21).
const escrowChallenge = escrowPost(baseEscrowDeps, (deps, body, { meta }) => handleEscrowWalletChallenge(deps.challenge, body, meta))

export async function POST(request: Request): Promise<Response> {
  if (await bodyNamesVault(request)) return escrowChallenge(request)
  return postRoute(request, (deps, body, meta) => handleWalletChallengeRequest(deps.challenge, body, meta))
}
