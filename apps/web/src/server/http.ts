import { createHash, timingSafeEqual } from 'node:crypto'

/** The largest request body a route reads. The biggest real one, a send with a 512-byte note, is under 3 KB. */
export const MAX_BODY_BYTES = 16_384

export type BodyResult = { ok: true; body: unknown } | { ok: false; status: number; code: 'bad_request' }

/**
 * Reads a JSON request body, never more than `maxBytes` of it. Refuses a body that is not declared as JSON, is
 * over the cap (by its declared length, or as it streams in), or does not parse.
 */
export async function readJsonBody(request: Request, maxBytes = MAX_BODY_BYTES): Promise<BodyResult> {
  const type = request.headers.get('content-type') ?? ''
  if (type.split(';')[0]?.trim().toLowerCase() !== 'application/json') return { ok: false, status: 415, code: 'bad_request' }
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > maxBytes)) {
    return { ok: false, status: 413, code: 'bad_request' }
  }
  if (request.body === null) return { ok: false, status: 400, code: 'bad_request' }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      return { ok: false, status: 413, code: 'bad_request' }
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return { ok: true, body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  } catch {
    return { ok: false, status: 400, code: 'bad_request' }
  }
}

/** JSON text with every bigint written as decimal digits, the one form the browser reads them in. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? item.toString() : item))
}

// The HTTP status for a refusal code. The code is the answer; the status only helps tools that look at nothing
// else, so anything not named here is 409: the request was understood and the gift's rules refuse it.
const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  bad_request: 400,
  sign_in_required: 401,
  blocked_place: 403,
  declaration_required: 403,
  linked_account_unsupported: 403,
  rate_limited: 429,
  cooling_down: 429,
  store_unavailable: 503,
  chain_unavailable: 503,
  upstream_error: 503,
  relayer_busy: 503,
  vault_not_deployed: 503,
  server_error: 500,
}

export function statusFor(code: string): number {
  if (code.startsWith('relay_failed:')) return 502
  return Object.hasOwn(STATUS_BY_CODE, code) ? (STATUS_BY_CODE[code] ?? 409) : 409
}

type Outcome = Readonly<{ kind: string; code?: unknown }>

/**
 * The HTTP reply for a handler's result. A refusal goes out as `{ kind: 'refused', code }` whatever the handler
 * called it, with the status for its code; anything else as 200 with its own fields. Replies are never cached.
 */
export function reply(result: Outcome): Response {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  if (result.kind === 'refused' || result.kind === 'refuse') {
    const code = typeof result.code === 'string' ? result.code : 'server_error'
    return new Response(toJson({ kind: 'refused', code }), { status: statusFor(code), headers })
  }
  return new Response(toJson(result), { status: 200, headers })
}

/** A refusal built by a route itself, before any handler ran. */
export function refusal(code: string, status = statusFor(code)): Response {
  return new Response(toJson({ kind: 'refused', code }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Whether a request carries `Authorization: Bearer <secret>`. Both sides are hashed first, so the comparison
 * takes the same time whatever was sent. False when no secret is configured, or it is shorter than 16
 * characters, the least Vercel asks of a CRON_SECRET.
 */
export function hasBearerSecret(request: Request, secret: string | undefined): boolean {
  if (typeof secret !== 'string' || secret.length < 16) return false
  const sent = request.headers.get('authorization') ?? ''
  const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest()
  return timingSafeEqual(digest(sent), digest(`Bearer ${secret}`))
}
