// Not covered here: Next.js itself, Vercel, or any handler from chains/base/core. These tests prove the small
// pieces every route shares: how a body is read and capped, how results become replies, and how the keeper's
// bearer secret is checked. The routes are wired to the real handlers and checked live in the app.
import { describe, expect, it } from 'vitest'
import { MAX_BODY_BYTES, hasBearerSecret, readJsonBody, refusal, reply, statusFor, toJson } from '../src/server/http.ts'

const post = (body: BodyInit | null, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  new Request('https://moi.example/api/claim', { method: 'POST', body, headers })

describe('readJsonBody', () => {
  it('reads a JSON body', async () => {
    expect(await readJsonBody(post('{"giftId":"7"}'))).toEqual({ ok: true, body: { giftId: '7' } })
  })

  it('accepts a charset on the content type', async () => {
    const request = post('{"a":1}', { 'content-type': 'application/json; charset=utf-8' })
    expect(await readJsonBody(request)).toEqual({ ok: true, body: { a: 1 } })
  })

  it.each([
    ['form data', 'application/x-www-form-urlencoded'],
    ['plain text', 'text/plain'],
    ['a type that only starts like JSON', 'application/jsonp'],
  ])('refuses %s with 415', async (_, type) => {
    expect(await readJsonBody(post('{"a":1}', { 'content-type': type }))).toEqual({ ok: false, status: 415, code: 'bad_request' })
  })

  it('refuses a body that does not parse, or is not UTF-8', async () => {
    expect(await readJsonBody(post('{"a":'))).toEqual({ ok: false, status: 400, code: 'bad_request' })
    expect(await readJsonBody(post(new Uint8Array([0x22, 0xff, 0x22])))).toEqual({ ok: false, status: 400, code: 'bad_request' })
  })

  it('refuses no body at all', async () => {
    expect(await readJsonBody(post(null))).toEqual({ ok: false, status: 400, code: 'bad_request' })
  })

  it('reads a body exactly at the cap and refuses one byte more with 413', async () => {
    const atCap = `"${'a'.repeat(MAX_BODY_BYTES - 2)}"`
    expect((await readJsonBody(post(atCap))).ok).toBe(true)
    expect(await readJsonBody(post(`"${'a'.repeat(MAX_BODY_BYTES - 1)}"`))).toEqual({ ok: false, status: 413, code: 'bad_request' })
  })

  it('stops reading a stream that runs past the cap, whatever length it declared', async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(4_096).fill(0x61))
      },
    })
    const request = new Request('https://moi.example/api/claim', {
      method: 'POST',
      body: endless,
      headers: { 'content-type': 'application/json' },
      // @ts-expect-error Node needs this to send a stream; the DOM types do not list it.
      duplex: 'half',
    })
    expect(await readJsonBody(request)).toEqual({ ok: false, status: 413, code: 'bad_request' })
    expect(pulled).toBeLessThan(10)
  })

  it('refuses a declared length over the cap without reading, and one that is not a number', async () => {
    const big = post('{}', { 'content-type': 'application/json', 'content-length': String(MAX_BODY_BYTES + 1) })
    expect(await readJsonBody(big)).toEqual({ ok: false, status: 413, code: 'bad_request' })
    const odd = post('{}', { 'content-type': 'application/json', 'content-length': '2e3' })
    expect(await readJsonBody(odd)).toEqual({ ok: false, status: 413, code: 'bad_request' })
  })
})

describe('toJson', () => {
  it('writes bigints as decimal digits at any depth, past 2^53 without loss', () => {
    const value = { giftId: 7n, nested: [{ amount: 2n ** 200n }], hash: '0xab', n: 5, none: null }
    expect(JSON.parse(toJson(value))).toEqual({ giftId: '7', nested: [{ amount: (2n ** 200n).toString() }], hash: '0xab', n: 5, none: null })
  })
})

describe('reply and statusFor', () => {
  it.each([
    ['bad_request', 400],
    ['sign_in_required', 401],
    ['blocked_place', 403],
    ['declaration_required', 403],
    ['rate_limited', 429],
    ['cooling_down', 429],
    ['store_unavailable', 503],
    ['relayer_busy', 503],
    ['relay_failed:timeout', 502],
    ['slot_taken', 409],
    ['chain_refused:not_a_holder', 409],
    ['a_code_added_later', 409],
    ['constructor', 409],
  ])('%s is HTTP %i', (code, status) => {
    expect(statusFor(code)).toBe(status)
  })

  it('answers a refusal as { kind: refused, code } whichever word the handler used, never cached', async () => {
    for (const kind of ['refused', 'refuse']) {
      const response = reply({ kind, code: 'slot_taken' })
      expect(response.status).toBe(409)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({ kind: 'refused', code: 'slot_taken' })
    }
  })

  it('a refusal with no usable code is a server error, not an empty reply', async () => {
    const response = reply({ kind: 'refused', code: undefined })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ kind: 'refused', code: 'server_error' })
  })

  it('answers any other result with 200 and its own fields, bigints as digits', async () => {
    const response = reply({ kind: 'relayed', hash: '0xab', blockNumber: 60_000_000n, amount: 1_000_000n } as { kind: string })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ kind: 'relayed', hash: '0xab', blockNumber: '60000000', amount: '1000000' })
  })

  it('refusal builds the same shape for a route that refuses before any handler', async () => {
    const response = refusal('bad_request', 413)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ kind: 'refused', code: 'bad_request' })
  })
})

describe('hasBearerSecret', () => {
  const secret = 'a-long-random-cron-secret'
  const get = (authorization?: string) =>
    new Request('https://moi.example/api/keeper', authorization === undefined ? {} : { headers: { authorization } })

  it('accepts exactly Bearer <secret>', () => {
    expect(hasBearerSecret(get(`Bearer ${secret}`), secret)).toBe(true)
  })

  it.each([
    ['no header', undefined],
    ['the secret without Bearer', secret],
    ['another secret', 'Bearer a-long-random-cron-secreT'],
    ['a prefix of the secret', `Bearer ${secret.slice(0, -1)}`],
    ['the secret with more after it', `Bearer ${secret}x`],
    ['a lowercase scheme', `bearer ${secret}`],
  ])('refuses %s', (_, authorization) => {
    expect(hasBearerSecret(get(authorization), secret)).toBe(false)
  })

  it('refuses everything when no secret is set, or it is under 16 characters', () => {
    expect(hasBearerSecret(get('Bearer undefined'), undefined)).toBe(false)
    expect(hasBearerSecret(get('Bearer '), '')).toBe(false)
    expect(hasBearerSecret(get('Bearer short'), 'short')).toBe(false)
  })
})
