import { runKeeper } from '@moi/base/keeper'
import { serverDeps } from '@/server/deps.ts'
import { hasBearerSecret, refusal, toJson } from '@/server/http.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

// Called once a day by the platform's schedule (vercel.json), which sends CRON_SECRET as a bearer token. Anyone
// else gets 401 before anything is built or read (C30).
export async function GET(request: Request): Promise<Response> {
  if (!hasBearerSecret(request, process.env.CRON_SECRET)) return refusal('sign_in_required', 401)
  try {
    const deps = await serverDeps()
    const runs = []
    for (const chainId of deps.chains) runs.push({ chainId, run: await runKeeper(deps.keeper, { chainId }) })
    return new Response(toJson({ kind: 'keeper', runs }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  } catch (error) {
    console.log(JSON.stringify({ event: 'keeper_route_failed', name: error instanceof Error ? error.name : 'unknown' }))
    return refusal('server_error')
  }
}
