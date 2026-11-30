import { handleBnbBuyRelay } from '@/server/escrow/bnbBuy.ts'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Up to 15 seconds for the relayer's send lock and a minute for the receipt, so a shorter limit could end a purchase
// after its transaction was sent.
export const maxDuration = 150

export const POST = escrowPost(bnbDeps, (deps, body, context) => handleBnbBuyRelay(deps.buy, body, context))
