import { randomBytes } from 'node:crypto'

// The buy session ties a payer proof to the browser that asked for it (V3-C88): the challenge is stored under this
// session's HMAC, and only a request carrying the same cookie can answer it. The value is Moi's own random id and
// never comes from a request body. One cookie serves both chains (ruling 5).

export const BUY_SESSION_COOKIE = 'moi_buy_session'
export const BUY_SESSION_MAX_AGE_SECONDS = 1_800

// 32 random bytes in base64url with no padding is exactly 43 characters. Anything else was not written by us.
const SESSION_VALUE = /^[A-Za-z0-9_-]{43}$/
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The buy session the request's Cookie header carries, or null when there is none, when its value is not exactly the
 * shape Moi issues, or when the header names the cookie more than once, since then which one the browser meant is a
 * guess. A null is never trusted as a session: the caller issues a new one.
 */
export function readBuySession(request: Request): string | null {
  const header = request.headers.get('cookie')
  if (header === null) return null
  const values: string[] = []
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at < 0 || part.slice(0, at).trim() !== BUY_SESSION_COOKIE) continue
    values.push(part.slice(at + 1).trim())
  }
  const [only] = values
  return values.length === 1 && only !== undefined && SESSION_VALUE.test(only) ? only : null
}

/**
 * The Set-Cookie line for `session`: HttpOnly so page scripts never read it, SameSite=Strict so another site's page
 * never sends it, Path=/api so pages never carry it, 30 minutes. Secure unless `secure` is false, which only a
 * request to this machine gets. Throws for a value that is not the issued shape.
 */
export function buySessionCookie(session: string, secure: boolean): string {
  if (typeof session !== 'string' || !SESSION_VALUE.test(session)) throw new TypeError('The buy session is malformed.')
  const parts = [`${BUY_SESSION_COOKIE}=${session}`, 'Path=/api', `Max-Age=${BUY_SESSION_MAX_AGE_SECONDS}`, 'HttpOnly']
  if (secure) parts.push('Secure')
  parts.push('SameSite=Strict')
  return parts.join('; ')
}

/**
 * Whether the cookie for this request is marked Secure: always on Vercel (`VERCEL=1`), and anywhere else unless the
 * request is to localhost or a loopback address, where the dev server speaks plain http.
 */
export function secureCookieFor(request: Request, env: Record<string, string | undefined> = process.env): boolean {
  if (env.VERCEL === '1') return true
  let host = ''
  try {
    host = new URL(request.url).hostname
  } catch {
    return true
  }
  return !LOCAL_HOSTS.has(host)
}

export type BuySession = Readonly<{ session: string; setCookie: string | null }>

/**
 * The request's buy session, or a fresh one: 32 random bytes in base64url, with the Set-Cookie line that stores it.
 * A cookie that is missing, malformed or ambiguous is replaced by the fresh one under the same name and path, so a
 * value Moi did not issue is never used. `setCookie` is null when the request already held a good session.
 */
export function buySession(request: Request, env: Record<string, string | undefined> = process.env): BuySession {
  const held = readBuySession(request)
  if (held !== null) return { session: held, setCookie: null }
  const session = randomBytes(32).toString('base64url')
  return { session, setCookie: buySessionCookie(session, secureCookieFor(request, env)) }
}
