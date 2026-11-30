import { handleBnbKeeper } from '@/server/escrow/bnbAlarm.ts'
import { bnbDeps } from '@/server/escrow/bnbDeps.ts'
import { escrowGet } from '@/server/escrow/frame.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

// Called once a day by the platform's schedule (vercel.json), which sends CRON_SECRET as a bearer token. Anyone else
// gets 401 before anything is built or read.
export const GET = escrowGet(bnbDeps, (deps, context) => handleBnbKeeper(deps.keeper, context), { bearerSecret: () => process.env.CRON_SECRET })
