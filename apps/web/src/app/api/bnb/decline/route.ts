import { handleDeclineRequest } from '@moi/escrow/decline'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// A relayed decline waits for the relayer's send lock and then its receipt.
export const maxDuration = 150

export const POST = escrowPost(bnbDeps, (deps, body, { meta }) => handleDeclineRequest(deps.decline, body, meta))
