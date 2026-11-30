import { handleClaimRequest } from '@moi/escrow/gate'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// A relayed claim waits for the relayer's send lock and then its receipt.
export const maxDuration = 150

export const POST = escrowPost(bnbDeps, (deps, body, { meta }) => handleClaimRequest(deps.gate, body, meta))
