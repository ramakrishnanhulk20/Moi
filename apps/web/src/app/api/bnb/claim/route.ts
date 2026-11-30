import { handleClaimRequest } from '@moi/escrow/gate'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowPost } from '@/server/escrow/frame.ts'
import { alarmHalt } from '@/server/escrow/purchaseAlarm.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// A relayed claim waits for the relayer's send lock and then its receipt.
export const maxDuration = 150

// The approver signs no claim while the vault's purchase alarm is raised, or cannot be read.
export const POST = escrowPost(
  bnbDeps,
  async (deps, body, { meta }) => (await alarmHalt(deps.services.store, deps.adapter.chainId, deps.adapter.vault, 'claim')) ?? handleClaimRequest(deps.gate, body, meta),
)
