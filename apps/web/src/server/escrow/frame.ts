import 'server-only'
import { isPublicCode } from '@moi/escrow/gate'
import { hasBearerSecret, readJsonBody, statusFor, toJson } from '../http.ts'
import { platformMeta, type PlatformMeta } from '../platform.ts'

// The frame the version 3 vault routes share. It is apart from route.ts because that one always builds the old
// server, whose start-up check needs the Base Sepolia settings; a route here builds only its own deps, so one chain's
// failed start never takes down another chain's routes or the old ones.

/** A handler's result, shaped as the escrow handlers return them. */
export type EscrowOutcome = Readonly<{ kind: string; code?: unknown }>
/** The statuses a handler may set itself: a job that ran but failed in part, and a part of its deps not built. */
export type AnswerStatus = 500 | 503
/** A result with the Set-Cookie lines its reply carries, and the status it goes out with when the handler sets one. */
export type EscrowAnswer = Readonly<{ result: EscrowOutcome; setCookies: readonly string[]; status?: AnswerStatus }>
export type Handled = EscrowOutcome | EscrowAnswer
export type RouteContext = Readonly<{ request: Request; meta: PlatformMeta }>

/** A route's deps, built on first use. null while the last build failed and its retry wait has not passed. */
export type LazyDeps<D> = () => Promise<D | null>

/** How long a failed build is kept before a later request tries again, as the BNB catch-all route does. */
export const DEPS_RETRY_MS = 30_000

/**
 * A start-up failure whose problems were written from setting names and fixed text only, never a value, so the
 * frame may log them. Any other error is logged by its class name alone.
 */
export class EscrowBootError extends Error {
  readonly problems: readonly string[]
  constructor(problems: readonly string[]) {
    super(problems.join(' '))
    this.name = 'EscrowBootError'
    this.problems = Object.freeze([...problems])
  }
}

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } as const

function log(line: object): void {
  console.log(JSON.stringify(line))
}

function failureOf(error: unknown): Readonly<{ problems: readonly string[] } | { name: string }> {
  if (error instanceof EscrowBootError) return { problems: error.problems }
  return { name: error instanceof Error ? error.name : 'unknown' }
}

/**
 * The deps getter for one route: `build` runs on the first request, and its result is kept for the instance's life.
 * A failed build answers null and is logged once; requests in the next DEPS_RETRY_MS get null at once, so a burst of
 * requests is never a burst of builds, and the first request after that tries again. `now` is for tests.
 */
export function lazyDeps<D>(route: string, build: () => Promise<D> | D, now: () => number = Date.now): LazyDeps<D> {
  let attempt: { deps: Promise<D>; failedAt: number | null } | null = null
  const start = () => {
    const next: { deps: Promise<D>; failedAt: number | null } = { deps: Promise.resolve().then(build), failedAt: null }
    next.deps.catch((error: unknown) => {
      next.failedAt = now()
      log({ event: 'escrow_deps_failed', route, ...failureOf(error) })
    })
    return next
  }
  return async () => {
    if (attempt === null || (attempt.failedAt !== null && now() - attempt.failedAt >= DEPS_RETRY_MS)) attempt = start()
    try {
      return await attempt.deps
    } catch {
      return null
    }
  }
}

function refused(code: string, status: number, setCookies: readonly string[] = []): Response {
  const headers = new Headers(HEADERS)
  for (const line of setCookies) headers.append('set-cookie', line)
  return new Response(toJson({ kind: 'refused', code }), { status, headers })
}

// A step prefix ('quote:', 'approval:') says where a refusal came from and the code after it what it is, so that code
// decides the status. A whole code with a status of its own ('relay_failed:<code>' is 502) keeps it.
function statusOf(code: string): number {
  const own = statusFor(code)
  const at = code.indexOf(':')
  return at < 0 || own !== statusFor('') ? own : statusFor(code.slice(at + 1))
}

function isAnswer(handled: Handled): handled is EscrowAnswer {
  return typeof handled === 'object' && handled !== null && !('kind' in handled) && 'result' in handled
}

/** A part of a route's deps that could not be built, answered exactly as the frame answers deps it cannot build. */
export const UNAVAILABLE_ANSWER: EscrowAnswer = Object.freeze({ result: Object.freeze({ kind: 'refused', code: 'unavailable' }), setCookies: [], status: 503 })

/**
 * The HTTP reply for a handler's result. A refusal goes out as `{ kind: 'refused', code }` with statusFor's status,
 * a prefixed code taking the status of its part after the colon unless the whole code has its own (statusOf),
 * and a code that does not have the shape of one of our fixed codes goes out as 'server_error', so no upstream text
 * can leave in a reply. Anything else goes out as 200 with its own fields, bigints as decimal text. An answer that
 * sets 500 or 503 goes out with that status instead; any other value it sets is ignored. Every Set-Cookie line given
 * is added. Replies are never cached.
 */
export function escrowReply(handled: Handled): Response {
  const answer = isAnswer(handled) ? handled : { result: handled, setCookies: [] as readonly string[], status: undefined }
  const { result, setCookies } = answer
  const own = answer.status === 500 || answer.status === 503 ? answer.status : undefined
  if (typeof result !== 'object' || result === null || typeof result.kind !== 'string') return refused('server_error', 500, setCookies)
  if (result.kind === 'refused' || result.kind === 'refuse') {
    const code = isPublicCode(result.code) ? (result.code as string) : 'server_error'
    return refused(code, own ?? statusOf(code), setCookies)
  }
  const headers = new Headers(HEADERS)
  for (const line of setCookies) headers.append('set-cookie', line)
  return new Response(toJson(result), { status: own ?? 200, headers })
}

/**
 * A POST route on the escrow frame: the JSON body, at most http.ts's MAX_BODY_BYTES (16,384), is read before
 * anything is built ('bad_request' with 413 over the cap, 415 for another content type, 400 when it does not parse);
 * then the route's deps ('unavailable' with 503 while they cannot be built); then `handle` with the body and what
 * the platform says about the caller. Anything that throws answers 'server_error' with 500 and one log line naming
 * only the error's class.
 */
export function escrowPost<D>(
  deps: LazyDeps<D>,
  handle: (deps: D, body: unknown, context: RouteContext) => Promise<Handled>,
): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    try {
      const read = await readJsonBody(request)
      if (!read.ok) return refused(read.code, read.status)
      const built = await deps()
      if (built === null) return refused('unavailable', 503)
      return escrowReply(await handle(built, read.body, { request, meta: platformMeta(request) }))
    } catch (error) {
      log({ event: 'escrow_route_failed', name: error instanceof Error ? error.name : 'unknown' })
      return refused('server_error', 500)
    }
  }
}

/**
 * A GET route on the escrow frame. With `bearerSecret`, a request without `Authorization: Bearer <that secret>` is
 * refused 'sign_in_required' with 401 before anything is built or read (hasBearerSecret, which also refuses when the
 * secret is unset or under 16 characters). Then as escrowPost, without a body.
 */
export function escrowGet<D>(
  deps: LazyDeps<D>,
  handle: (deps: D, context: RouteContext) => Promise<Handled>,
  options: Readonly<{ bearerSecret?: () => string | undefined }> = {},
): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    try {
      if (options.bearerSecret !== undefined && !hasBearerSecret(request, options.bearerSecret())) return refused('sign_in_required', 401)
      const built = await deps()
      if (built === null) return refused('unavailable', 503)
      return escrowReply(await handle(built, { request, meta: platformMeta(request) }))
    } catch (error) {
      log({ event: 'escrow_route_failed', name: error instanceof Error ? error.name : 'unknown' })
      return refused('server_error', 500)
    }
  }
}
