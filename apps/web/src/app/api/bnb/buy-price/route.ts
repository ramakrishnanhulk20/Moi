import { bnbBuyPrice, bnbPriceDeps } from '@/server/escrow/bnbPrice.ts'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Binance's quote and swap and the Chainlink read on Base, each with its own time limit.
export const maxDuration = 60

export const POST = escrowPost(bnbDeps, (deps, body, context) => bnbBuyPrice(bnbPriceDeps(deps), body, context))
