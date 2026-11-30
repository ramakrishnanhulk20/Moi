import { handleBnbBuyQuote } from '@/server/escrow/bnbBuy.ts'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'
import { alarmHalt } from '@/server/escrow/purchaseAlarm.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Binance's quote and swap, the two price reads and the whole simulation, each with its own time limit.
export const maxDuration = 90

// The approver signs no ServerOk while the vault's purchase alarm is raised, or cannot be read.
export const POST = escrowPost(
  bnbDeps,
  async (deps, body, context) =>
    (await alarmHalt(deps.services.store, deps.adapter.chainId, deps.adapter.vault, 'buy_quote')) ?? handleBnbBuyQuote(deps.buy, body, context),
)
