import { baseBuyQuote } from '@/server/escrow/baseBuy.ts'
import { baseEscrowDeps } from '@/server/escrow/baseDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'
import { alarmHalt } from '@/server/escrow/purchaseAlarm.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

// The approver signs no ServerOk while the vault's purchase alarm is raised, or cannot be read.
export const POST = escrowPost(
  baseEscrowDeps,
  async (deps, body, context) => (await alarmHalt(deps.store, deps.adapter.chainId, deps.adapter.vault, 'buy_quote')) ?? baseBuyQuote(deps.buy, body, context),
)
