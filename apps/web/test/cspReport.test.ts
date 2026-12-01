// Not covered here: a real browser posting a report, the live store and its limiter scripts (a stand-in limiter
// answers instead, behind the real checkLimits), and Vercel's own address header beyond the one it is read from.
// These tests hold the report route to its rules: the two report formats it reads, the 32 KB cap, the per-caller
// limit on counters of its own, and that one log line per violation carries only whether it was blocked or only
// reported, the page's group, the directive, two origins, a line number and 40 characters of sample, never a page's
// path, query or fragment.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/server/http.ts', () => import('../src/server/http.ts'))
vi.mock('@/server/platform.ts', () => import('../src/server/platform.ts'))

const limits = vi.hoisted(() => ({ answer: 'ok' as 'ok' | 'limited' | 'down', identifiers: [] as string[], prefixes: [] as string[] }))

vi.mock('@moi/base/store', async (importOriginal) => {
  const real = await importOriginal<typeof import('@moi/base/store')>()
  return {
    ...real,
    makeStore: (_env: unknown, options: { prefix?: string } = {}) => {
      const prefix = options.prefix ?? real.STORE_PREFIX
      limits.prefixes.push(prefix)
      return { redis: {}, prefix }
    },
  }
})

vi.mock('@moi/base/ratelimit', async (importOriginal) => {
  const real = await importOriginal<typeof import('@moi/base/ratelimit')>()
  const limiter = {
    limit: async (identifier: string) => {
      limits.identifiers.push(identifier)
      if (limits.answer === 'down') throw new Error('store down')
      return { success: limits.answer === 'ok', limit: 30, remaining: 0, reset: 0, pending: Promise.resolve() }
    },
  }
  return { ...real, makeLimiters: () => ({ client: limiter, clientAggregate: limiter, clientIpv4Aggregate: limiter, identity: limiter, gift: limiter, send: limiter }) }
})

const CALLER = '203.0.113.7'
const GIFT_URL = `https://moigift.site/g/base/1?q=${'longquery'.repeat(40)}#k=FRAGMENTSECRET`
const LEAKS = ['/g/base', 'longquery', 'FRAGMENTSECRET', 'QUERYSECRET', 'PATHSECRET', 'REFERRERSECRET', 'nonce-']

let lines: string[]

async function post(body: string | Uint8Array<ArrayBuffer>, type = 'application/csp-report', headers: Record<string, string> = {}): Promise<Response> {
  const { POST } = await import('../src/app/api/csp-report/route.ts')
  return POST(new Request('https://moigift.site/api/csp-report', { method: 'POST', body, headers: { 'content-type': type, 'x-real-ip': CALLER, ...headers } }))
}

function cspReport(fields: Record<string, unknown>): string {
  return JSON.stringify({
    'csp-report': {
      'document-uri': GIFT_URL,
      referrer: 'https://moigift.site/send?from=REFERRERSECRET',
      'original-policy': "script-src 'self' 'nonce-q0f3XJ9t6m2sVb8kR1yZ4w=='",
      disposition: 'enforce',
      'status-code': 200,
      ...fields,
    },
  })
}

function reportsJson(bodies: Array<Record<string, unknown>>, type = 'csp-violation'): string {
  return JSON.stringify(
    bodies.map((body) => ({
      type,
      age: 3,
      url: GIFT_URL,
      user_agent: 'Mozilla/5.0',
      body: { documentURL: GIFT_URL, referrer: '', originalPolicy: "script-src 'nonce-q0f3XJ9t6m2sVb8kR1yZ4w=='", disposition: 'report', statusCode: 200, ...body },
    })),
  )
}

const logged = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>)
const violations = () => logged().filter((line) => line.event === 'csp_violation')

beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('VERCEL', '1')
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io')
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token')
  limits.answer = 'ok'
  limits.identifiers = []
  limits.prefixes = []
  lines = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    lines.push(String(line))
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('POST /api/csp-report', () => {
  it('reads a report-uri report and logs one line with the directive, the origins, the line and the sample', async () => {
    const response = await post(
      cspReport({
        'effective-directive': 'script-src-elem',
        'violated-directive': 'script-src-elem',
        'blocked-uri': 'https://cca-lite.coinbase.com/assets/PATHSECRET.js?x=QUERYSECRET#FRAGMENTSECRET',
        'source-file': GIFT_URL,
        'line-number': 12,
        'column-number': 7,
        'script-sample': 'window.ClientAnalytics = function () { return 1 }',
      }),
    )
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(logged()).toEqual([
      {
        event: 'csp_violation',
        disposition: 'enforce',
        page: 'gift',
        directive: 'script-src-elem',
        blockedOrigin: 'https://cca-lite.coinbase.com',
        sourceOrigin: 'https://moigift.site',
        sourceLine: 12,
        sample: 'window.ClientAnalytics = function () { r',
      },
    ])
  })

  it('reads a Reporting API batch, one line per CSP violation, and skips reports of other kinds', async () => {
    const batch = JSON.parse(reportsJson([{ effectiveDirective: 'script-src-elem', blockedURL: 'inline', sourceFile: GIFT_URL, lineNumber: 3 }, { effectiveDirective: 'connect-src', blockedURL: 'wss://relay.walletconnect.org/?projectId=QUERYSECRET' }])) as unknown[]
    batch.push({ type: 'deprecation', age: 1, url: GIFT_URL, body: { id: 'x', message: 'PATHSECRET' } })
    const response = await post(JSON.stringify(batch), 'application/reports+json')
    expect(response.status).toBe(204)
    expect(violations()).toEqual([
      { event: 'csp_violation', disposition: 'report', page: 'gift', directive: 'script-src-elem', blockedOrigin: 'inline', sourceOrigin: 'https://moigift.site', sourceLine: 3 },
      { event: 'csp_violation', disposition: 'report', page: 'gift', directive: 'connect-src', blockedOrigin: 'wss://relay.walletconnect.org' },
    ])
  })

  it("never logs a gift page's path, query or fragment, from any field of either format", async () => {
    await post(cspReport({ 'violated-directive': "script-src 'self' 'nonce-q0f3XJ9t6m2sVb8kR1yZ4w=='", 'blocked-uri': GIFT_URL, 'source-file': GIFT_URL, 'line-number': 1 }))
    await post(reportsJson([{ effectiveDirective: 'img-src', blockedURL: `${GIFT_URL}&QUERYSECRET`, sourceFile: `blob:${GIFT_URL}`, sample: '' }]), 'application/reports+json')
    await post(cspReport({ 'effective-directive': 'img-src', 'blocked-uri': 'data:image/png;base64,PATHSECRET', 'source-file': 'about:blank#FRAGMENTSECRET' }))
    const text = lines.join('\n')
    for (const leak of LEAKS) expect(text, leak).not.toContain(leak)
    expect(violations().map((line) => [line.directive, line.blockedOrigin, line.sourceOrigin])).toEqual([
      ['script-src', 'https://moigift.site', 'https://moigift.site'],
      ['img-src', 'https://moigift.site', 'https://moigift.site'],
      ['img-src', 'data:', 'about:'],
    ])
  })

  it('says whether each violation was blocked or only reported, from the disposition each format carries', async () => {
    await post(cspReport({ 'effective-directive': 'script-src-elem', 'blocked-uri': 'inline' }))
    await post(cspReport({ 'effective-directive': 'script-src-elem', 'blocked-uri': 'inline', disposition: 'report' }))
    await post(reportsJson([{ effectiveDirective: 'connect-src', disposition: 'enforce' }, { effectiveDirective: 'connect-src' }]), 'application/reports+json')
    expect(violations().map((line) => line.disposition)).toEqual(['enforce', 'report', 'enforce', 'report'])
  })

  it('logs a missing or made-up disposition as unreadable, never as blocked or reported', async () => {
    await post(cspReport({ 'effective-directive': 'img-src', disposition: undefined }))
    await post(reportsJson([{ effectiveDirective: 'img-src', disposition: 'Enforce' }, { effectiveDirective: 'img-src', disposition: ['report'] }, { effectiveDirective: 'img-src', disposition: 'report\n' }]), 'application/reports+json')
    expect(violations().map((line) => line.disposition)).toEqual(['unreadable', 'unreadable', 'unreadable', 'unreadable'])
  })

  it("names the page a violation came from by its group only, worked out from the report's own page address", async () => {
    const pages = [
      ['https://moigift.site/send?chain=base&stock=PATHSECRET', 'send'],
      ['https://moigift.site/sent', 'sent'],
      [GIFT_URL, 'gift'],
      ['https://moigift.site/open#FRAGMENTSECRET', 'open'],
      ['https://moigift.site/docs', 'docs'],
      ['https://moigift.site/docs/security', 'docs'],
      ['https://moigift.site/', 'landing'],
      ['https://moigift.site/proof', 'other'],
      ['https://moigift.site/sendPATHSECRET', 'other'],
      ['https://moigift.site/docsPATHSECRET', 'other'],
    ] as const
    await post(reportsJson(pages.map(([documentURL]) => ({ effectiveDirective: 'script-src-elem', documentURL }))), 'application/reports+json')
    await post(cspReport({ 'effective-directive': 'script-src-elem', 'document-uri': 'https://moigift.site/sent?QUERYSECRET' }))
    await post(cspReport({ 'effective-directive': 'script-src-elem', 'document-uri': 'not a page PATHSECRET' }))
    await post(cspReport({ 'effective-directive': 'script-src-elem', 'document-uri': 42 }))
    await post(cspReport({ 'effective-directive': 'script-src-elem', 'document-uri': 'https://moigift.site/send/../g/base/PATHSECRET' }))
    expect(violations().map((line) => line.page)).toEqual([...pages.map(([, page]) => page), 'sent', 'other', 'other', 'gift'])
    const text = lines.join('\n')
    for (const leak of LEAKS) expect(text, leak).not.toContain(leak)
    expect(text).not.toContain('chain=base')
  })

  it('keeps the first 40 characters of a sample and writes anything unprintable as a question mark', async () => {
    await post(cspReport({ 'effective-directive': 'script-src-elem', 'blocked-uri': 'inline', 'script-sample': `a‮b\nc${'d'.repeat(60)}` }))
    const [line] = violations()
    expect(line?.sample).toBe(`a?b?c${'d'.repeat(35)}`)
  })

  it('logs an unreadable directive or address as unreadable, never as sent', async () => {
    await post(cspReport({ 'effective-directive': 'script-src<img src=x>', 'blocked-uri': 'https://exa mple.com/PATHSECRET', 'source-file': 42, 'line-number': -1 }))
    expect(violations()).toEqual([{ event: 'csp_violation', disposition: 'enforce', page: 'gift', directive: 'unreadable', blockedOrigin: 'unreadable' }])
  })

  it('refuses any other content type before reading the body', async () => {
    for (const type of ['application/json', 'text/plain', 'application/csp-report-x', '']) {
      const response = await post(cspReport({ 'effective-directive': 'script-src' }), type)
      expect(response.status, type).toBe(415)
    }
    expect(lines).toEqual([])
    expect(limits.identifiers).toEqual([])
  })

  it('refuses a body over 32 KB, by its declared length or as it streams in', async () => {
    const big = cspReport({ 'effective-directive': 'script-src', 'script-sample': 'x'.repeat(32_768) })
    expect((await post(big)).status).toBe(413)
    expect((await post('{}', 'application/csp-report', { 'content-length': '33000' })).status).toBe(413)
    expect(violations()).toEqual([])
    const fits = cspReport({ 'effective-directive': 'script-src', 'script-sample': 'x'.repeat(7_000) })
    expect((await post(fits)).status).toBe(204)
  })

  it('refuses a body that is not the format its type names', async () => {
    for (const [body, type] of [
      ['{', 'application/csp-report'],
      ['[]', 'application/csp-report'],
      [JSON.stringify({ 'csp-report': 'x' }), 'application/csp-report'],
      [reportsJson([{ effectiveDirective: 'script-src' }]), 'application/csp-report'],
      [cspReport({ 'effective-directive': 'script-src' }), 'application/reports+json'],
      [new Uint8Array([0x7b, 0xff, 0x7d]), 'application/csp-report'],
      ['', 'application/reports+json'],
    ] as const) {
      expect((await post(body, type)).status).toBe(400)
    }
    expect(lines).toEqual([])
  })

  it('logs at most ten violations from one request, and how many it left out', async () => {
    const many = Array.from({ length: 14 }, () => ({ type: 'csp-violation', body: { effectiveDirective: 'img-src', blockedURL: 'https://a.example/x' } }))
    expect((await post(JSON.stringify(many), 'application/reports+json')).status).toBe(204)
    expect(violations()).toHaveLength(10)
    expect(logged().filter((line) => line.event === 'csp_report_overflow')).toEqual([{ event: 'csp_report_overflow', dropped: 4 }])
  })

  it("limits each caller on counters of its own, so reports never spend a visitor's claim or send allowance", async () => {
    expect((await post(cspReport({ 'effective-directive': 'script-src' }))).status).toBe(204)
    expect(limits.prefixes).toEqual(['moi:v1:csp:'])
    expect(limits.identifiers).toEqual([`ip:${CALLER}`, 'net:203.0.113.0/24'])

    limits.answer = 'limited'
    const limited = await post(cspReport({ 'effective-directive': 'script-src' }))
    expect(limited.status).toBe(429)

    limits.answer = 'down'
    expect((await post(cspReport({ 'effective-directive': 'script-src' }))).status).toBe(503)
    expect(violations()).toHaveLength(1)
    expect(logged().filter((line) => line.event === 'csp_report_refused')).toEqual([
      { event: 'csp_report_refused', code: 'rate_limited', detail: 'client_address' },
      { event: 'csp_report_refused', code: 'store_unavailable', detail: 'rate_limit' },
    ])
  })

  it('refuses a caller the platform gives no address for, and answers 503 when the store is not set up', async () => {
    const { POST } = await import('../src/app/api/csp-report/route.ts')
    const anonymous = await POST(new Request('https://moigift.site/api/csp-report', { method: 'POST', body: cspReport({}), headers: { 'content-type': 'application/csp-report' } }))
    expect(anonymous.status).toBe(429)
    expect(limits.identifiers).toEqual([])

    vi.resetModules()
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '')
    expect((await post(cspReport({ 'effective-directive': 'script-src' }))).status).toBe(503)
    expect(violations()).toEqual([])
    expect(logged()).toEqual([
      { event: 'csp_report_refused', code: 'rate_limited', detail: 'no_client_address' },
      { event: 'csp_report_refused', code: 'store_unavailable', detail: 'store_not_configured' },
    ])
  })
})
