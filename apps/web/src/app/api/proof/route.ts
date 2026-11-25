import { refusal, toJson } from '@/server/http.ts'
import { ProofUnavailable, proofDeps, readProofCount } from '@/server/proofCount.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// The proof number for every chain Moi is live on. Public and the same for everyone, and each call first moves
// the scans forward, so a short cache spares the chains and the store on a busy home page.
export async function GET(): Promise<Response> {
  try {
    const count = await readProofCount(proofDeps())
    return new Response(toJson(count), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30, s-maxage=30' },
    })
  } catch (error) {
    if (error instanceof ProofUnavailable) return refusal(error.code)
    console.log(JSON.stringify({ event: 'proof_route_failed', name: error instanceof Error ? error.name : 'unknown' }))
    return refusal('server_error')
  }
}
