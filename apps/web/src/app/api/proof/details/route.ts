import { refusal, toJson } from '@/server/http.ts'
import { ProofUnavailable, proofDeps, readProofDetails } from '@/server/proofCount.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// What the proof page lists besides the count: every stored claim with its team flags, each vault's reserves and
// the team list. Public and the same for everyone; it reads the store and each chain but never scans, so a
// minute's cache is enough to spare both.
export async function GET(): Promise<Response> {
  try {
    const details = await readProofDetails(proofDeps())
    return new Response(toJson(details), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60, s-maxage=60' },
    })
  } catch (error) {
    if (error instanceof ProofUnavailable) return refusal(error.code)
    console.log(JSON.stringify({ event: 'proof_details_route_failed', name: error instanceof Error ? error.name : 'unknown' }))
    return refusal('server_error')
  }
}
