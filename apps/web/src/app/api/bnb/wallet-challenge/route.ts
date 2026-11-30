import { handleWalletChallengeRequest } from '@moi/escrow/walletChallenge'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const POST = escrowPost(bnbDeps, (deps, body, { meta }) => handleWalletChallengeRequest(deps.challenge, body, meta))
