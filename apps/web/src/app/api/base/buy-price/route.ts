import { baseBuyPrice, basePriceDeps } from '@/server/escrow/basePrice.ts'
import { baseEscrowDeps } from '@/server/escrow/baseDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const POST = escrowPost(baseEscrowDeps, (deps, body, context) => baseBuyPrice(basePriceDeps(deps), body, context))
