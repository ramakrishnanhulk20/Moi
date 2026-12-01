import { clientAddressKeys, type ClientAddressKeys } from '@moi/base/clientAddress'
import { loadStoreEnv } from '@moi/base/env'
import { checkLimits, makeLimiters, type Limiters } from '@moi/base/ratelimit'
import { makeStore, STORE_PREFIX } from '@moi/base/store'
import { refusal } from '@/server/http.ts'
import { platformMeta } from '@/server/platform.ts'

// Where browsers report what the site policy (src/lib/sitePolicy.ts) refused, or on /send and /sent would have
// refused. A report quotes the page's own address, and a gift page's address can carry a claim key in its
// fragment, so only the parts named in lineFor ever reach the log: never a page's path, query or fragment.
// Not covered: a report is the browser's word, so anyone can post a made-up one; it only adds a line to the log.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// A report-uri report quotes the whole policy and comes to about 1.5 KB.
// Chrome batches reports, about 1.3 KB each with the policy quoted, so 32 KB holds a busy page's batch.
const MAX_REPORT_BYTES = 32_768
const MAX_LINES_PER_REQUEST = 10
const SAMPLE_CHARS = 40

// report-uri posts one report as application/csp-report; the Reporting API (report-to) posts a batch as
// application/reports+json.
type Format = 'csp-report' | 'reports+json'

function formatOf(contentType: string | null): Format | undefined {
  const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase()
  if (type === 'application/csp-report') return 'csp-report'
  if (type === 'application/reports+json') return 'reports+json'
  return undefined
}

// Counters of their own under moi:v1:csp:, at the same ceilings as every other route, so a page that reports a lot
// never spends the allowance its visitor needs to claim or send.
const REPORT_STORE_PREFIX = `${STORE_PREFIX}csp:`
const blockedCallers = new Map<string, number>()
let limiters: Limiters | undefined

function reportLimiters(): Limiters | undefined {
  try {
    limiters ??= makeLimiters(makeStore(loadStoreEnv(process.env), { prefix: REPORT_STORE_PREFIX }), blockedCallers)
  } catch {
    return undefined
  }
  return limiters
}

type Limited = { code: 'rate_limited' | 'store_unavailable'; detail: string }

async function limit(request: Request): Promise<Limited | undefined> {
  let keys: ClientAddressKeys
  try {
    keys = clientAddressKeys(platformMeta(request).clientIp, { ipv4Aggregate: true })
  } catch {
    return { code: 'rate_limited', detail: 'no_client_address' }
  }
  const counters = reportLimiters()
  if (counters === undefined) return { code: 'store_unavailable', detail: 'store_not_configured' }
  const answer = await checkLimits(counters, { clientKey: keys.address, ...(keys.aggregate === undefined ? {} : { aggregateKey: keys.aggregate }) })
  if (answer === 'ok') return undefined
  return answer === 'limited' ? { code: 'rate_limited', detail: 'client_address' } : { code: 'store_unavailable', detail: 'rate_limit' }
}

// Stops one byte past the cap, so an oversized body is never read in full. 'too_large' or 'not_text' refuse it.
async function readCapped(request: Request): Promise<string | 'too_large' | 'not_text'> {
  if (request.body === null) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_REPORT_BYTES) return 'too_large'
      chunks.push(value)
    }
  } finally {
    reader.cancel().catch(() => undefined)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
  } catch {
    return 'not_text'
  }
}

type Fields = Readonly<Record<string, unknown>>
type Violation = Readonly<{ disposition: unknown; page: unknown; directive: unknown; blocked: unknown; source: unknown; line: unknown; sample: unknown }>

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Only a field the report itself holds, never one inherited, whatever name a made-up report uses.
function own(fields: Fields, name: string): unknown {
  return Object.hasOwn(fields, name) ? fields[name] : undefined
}

/** The violations in a parsed body, or undefined when the body is not the format its content type names. */
function violationsIn(format: Format, body: unknown): Violation[] | undefined {
  if (format === 'csp-report') {
    const report = isFields(body) ? own(body, 'csp-report') : undefined
    if (!isFields(report)) return undefined
    return [
      {
        disposition: own(report, 'disposition'),
        page: own(report, 'document-uri'),
        directive: own(report, 'effective-directive') ?? own(report, 'violated-directive'),
        blocked: own(report, 'blocked-uri'),
        source: own(report, 'source-file'),
        line: own(report, 'line-number'),
        sample: own(report, 'script-sample'),
      },
    ]
  }
  if (!Array.isArray(body)) return undefined
  return body.flatMap((item: unknown) => {
    const report = isFields(item) && own(item, 'type') === 'csp-violation' ? own(item, 'body') : undefined
    if (!isFields(report)) return []
    return [
      {
        disposition: own(report, 'disposition'),
        page: own(report, 'documentURL'),
        directive: own(report, 'effectiveDirective'),
        blocked: own(report, 'blockedURL'),
        source: own(report, 'sourceFile'),
        line: own(report, 'lineNumber'),
        sample: own(report, 'sample'),
      },
    ]
  })
}

// A directive name is lowercase words joined by "-". Firefox sends the whole directive with its sources, so only
// the first word is kept, and a nonce in the rest never reaches the log.
function directiveOf(value: unknown): string {
  const first = typeof value === 'string' ? value.trim().split(/\s+/)[0] : undefined
  return first !== undefined && /^[a-z][a-z-]{1,39}$/.test(first) ? first : 'unreadable'
}

// 'enforce' when the browser refused the load, 'report' when the page's policy only reports and the load went ahead.
// Any other value is a made-up report's own word, so it is never logged as either.
function dispositionOf(value: unknown): 'enforce' | 'report' | 'unreadable' {
  return value === 'enforce' || value === 'report' ? value : 'unreadable'
}

type PageGroup = 'send' | 'sent' | 'gift' | 'open' | 'docs' | 'landing' | 'other'

/**
 * The kind of page a report came from, as one fixed word, so the log tells the report-only pages' violations from
 * the enforced pages' without ever holding a page's path. The path comes from the standard URL parser, so
 * "/send/../g/1" counts as a gift page as it does in the browser. /send and /sent match whole, as the proxy's
 * report-only rule does. An address that is not http or https, or does not parse, or names no known page, is 'other'.
 */
function pageGroupOf(value: unknown): PageGroup {
  if (typeof value !== 'string') return 'other'
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'other'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'other'
  const path = url.pathname
  if (path === '/') return 'landing'
  if (path === '/send') return 'send'
  if (path === '/sent') return 'sent'
  if (path === '/open') return 'open'
  if (path.startsWith('/g/')) return 'gift'
  if (path === '/docs' || path.startsWith('/docs/')) return 'docs'
  return 'other'
}

/**
 * Where a blocked or reporting address came from, as the log may hold it: scheme and host (and port) from the
 * standard URL parser, so no path, query, fragment or sign-in part survives; the scheme alone for an address that
 * has no origin (data:, about:); or a browser's own word such as inline or eval. Anything else is 'unreadable'.
 */
function originOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  if (/^[a-z][a-z0-9-]{0,31}$/.test(value)) return value
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'unreadable'
  }
  return url.origin !== 'null' ? url.origin : url.protocol
}

function lineOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

// Characters, not UTF-16 units, so a cut never splits one in half. Anything outside printable ASCII is written as
// "?", so a sample cannot break a log line or turn the text around for whoever reads it.
function sampleOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  return Array.from(value).slice(0, SAMPLE_CHARS).join('').replace(/[^\x20-\x7e]/g, '?')
}

function lineFor(violation: Violation): object {
  return {
    event: 'csp_violation',
    disposition: dispositionOf(violation.disposition),
    page: pageGroupOf(violation.page),
    directive: directiveOf(violation.directive),
    blockedOrigin: originOf(violation.blocked),
    sourceOrigin: originOf(violation.source),
    sourceLine: lineOf(violation.line),
    sample: sampleOf(violation.sample),
  }
}

function log(line: object): void {
  console.log(JSON.stringify(line))
}

/**
 * POST /api/csp-report. Takes a browser's violation report and logs one line per violation, then answers 204 with
 * no body. In order, the first refusal being the answer: a content type other than application/csp-report or
 * application/reports+json (415); a declared length over 32 KB (413); no caller address from the platform, or the
 * caller over the per-address ceiling (429, logged); the store not set up or not answering (503, logged); a body
 * over 32 KB as it arrives (413); a body that is not UTF-8 JSON in the format its type names (400). At most ten
 * violations from one request are logged, then one line with how many were left out.
 */
export async function POST(request: Request): Promise<Response> {
  const format = formatOf(request.headers.get('content-type'))
  if (format === undefined) return refusal('bad_request', 415)
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > MAX_REPORT_BYTES)) return refusal('bad_request', 413)

  const limited = await limit(request)
  if (limited !== undefined) {
    log({ event: 'csp_report_refused', code: limited.code, detail: limited.detail })
    return refusal(limited.code)
  }

  const text = await readCapped(request)
  if (text === 'too_large') return refusal('bad_request', 413)
  let body: unknown
  try {
    body = text === 'not_text' ? undefined : JSON.parse(text)
  } catch {
    body = undefined
  }
  const violations = body === undefined ? undefined : violationsIn(format, body)
  if (violations === undefined) return refusal('bad_request', 400)

  for (const violation of violations.slice(0, MAX_LINES_PER_REQUEST)) log(lineFor(violation))
  if (violations.length > MAX_LINES_PER_REQUEST) log({ event: 'csp_report_overflow', dropped: violations.length - MAX_LINES_PER_REQUEST })
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
}
