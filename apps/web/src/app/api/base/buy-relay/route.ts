import { baseBuyRelay } from '@/server/escrow/baseBuy.ts'
import { baseEscrowDeps } from '@/server/escrow/baseDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// A relayed purchase waits for its receipt, up to two minutes.
export const maxDuration = 180

export const POST = escrowPost(baseEscrowDeps, (deps, body, context) => baseBuyRelay(deps.buy, body, context))
