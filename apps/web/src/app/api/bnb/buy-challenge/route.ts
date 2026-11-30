import { handleBnbBuyChallenge } from '@/server/escrow/bnbBuy.ts'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const POST = escrowPost(bnbDeps, (deps, body, context) => handleBnbBuyChallenge(deps.buy, body, context))
