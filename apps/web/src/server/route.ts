import 'server-only'
import { serverDeps, type ServerDeps } from './deps.ts'
import { readJsonBody, refusal, reply } from './http.ts'
import { platformMeta, type PlatformMeta } from './platform.ts'

type Outcome = Readonly<{ kind: string; code?: unknown }>

/**
 * The frame every POST route shares: read a small JSON body, take what the platform says about the caller,
 * build the server once, run the one handler, and answer with its result. Anything that throws answers
 * 'server_error' and one log line with no request data in it.
 */
export async function postRoute(
  request: Request,
  handle: (deps: ServerDeps, body: unknown, meta: PlatformMeta) => Promise<Outcome>,
): Promise<Response> {
  const read = await readJsonBody(request)
  if (!read.ok) return refusal(read.code, read.status)
  try {
    const deps = await serverDeps()
    return reply(await handle(deps, read.body, platformMeta(request)))
  } catch (error) {
    console.log(JSON.stringify({ event: 'route_failed', name: error instanceof Error ? error.name : 'unknown' }))
    return refusal('server_error')
  }
}
