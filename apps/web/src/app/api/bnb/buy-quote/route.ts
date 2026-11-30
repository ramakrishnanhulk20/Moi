import { handleBnbBuyQuote } from '@/server/escrow/bnbBuy.ts'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Binance's quote and swap, the two price reads and the whole simulation, each with its own time limit.
export const maxDuration = 90

export const POST = escrowPost(bnbDeps, (deps, body, context) => handleBnbBuyQuote(deps.buy, body, context))
