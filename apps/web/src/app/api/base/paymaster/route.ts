import { platformMeta } from '@/server/platform.ts'
import { answerPaymaster, answerSponsorStatus, paymasterSetup, printLine } from '@/server/paymaster.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Coinbase has ten seconds to answer, and the store and the limiter a second each at most.
export const maxDuration = 30

// The URL a Base passkey wallet is given as its paymaster: it passes a Moi gift's request on to Coinbase's
// paymaster and refuses everything else.
export function POST(request: Request): Promise<Response> {
  return answerPaymaster(request, paymasterSetup(), platformMeta(request), printLine)
}

// The send page asks here whether Moi can pay the fee today, and how many sponsored gifts a sender has left.
export function GET(request: Request): Promise<Response> {
  return answerSponsorStatus(request, paymasterSetup(), printLine)
}
