// Calls every route of a running Moi site over HTTP and checks each answer: bodies, methods, the keeper's
// secret, the start-up check, each handler's first refusals in order, and the send ceiling.
//   npm run prove:routes -w apps/web -- <base url> <dev|prod>     (default: http://localhost:3000 dev)
// dev: the dev server, with MOI_DEV_COUNTRY set to an allowed country in the root .env. Its last check uses up
//   this machine's send allowance, so wait two minutes before running it again.
// prod: a production build started with `next start` on this machine, off Vercel, where no country can be
//   proven and every gated route must refuse. CRON_SECRET (16 characters or more) must be set to the same
//   value for the server and for this script; the keeper then really runs once on Base Sepolia.
// Reads no key and prints no secret. Sends nothing on chain itself.
// Not covered: Vercel's own proxy and country headers, a real sign-in, a real claim or decline.
import { randomBytes } from 'node:crypto'
import { zeroAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { DECLARATION_V1_HASH } from '@moi/base/declaration'
import { LAUNCH_STOCKS } from '@moi/base/stocks'

const [base = 'http://localhost:3000', mode = 'dev'] = process.argv.slice(2)
if (mode !== 'dev' && mode !== 'prod') throw new Error('usage: prove-routes.ts <base url> <dev|prod>')

let failed = 0
function check(ok: boolean, label: string): void {
  if (!ok) failed += 1
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}`)
}

type Answer = { status: number; json: unknown; headers: Headers }
async function call(path: string, init: RequestInit = {}): Promise<Answer> {
  const response = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(280_000) })
  const text = await response.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, json, headers: response.headers }
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })

async function refuses(label: string, answer: Promise<Answer>, status: number, code: string): Promise<void> {
  const got = await answer
  const body = got.json as { kind?: unknown; code?: unknown } | null
  const exact = body !== null && Object.keys(body).sort().join() === 'code,kind'
  check(
    got.status === status && body?.kind === 'refused' && body.code === code && exact && got.headers.get('cache-control') === 'no-store',
    `${label}: HTTP ${got.status} ${JSON.stringify(got.json)} (expected ${status} ${code})`,
  )
}

const b64 = (value: object | Buffer) => (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))).toString('base64url')
const junkToken = 'not-a-token'
// Shaped like a real sign-in token, so it passes our local shape check and only Privy's real keys refuse it.
const forgedToken = [b64({ alg: 'ES256', typ: 'JWT' }), b64({ sub: 'nobody', exp: Math.floor(Date.now() / 1000) + 600 }), b64(randomBytes(64))].join('.')
const signature = `0x${randomBytes(65).toString('hex')}`
const someone = privateKeyToAccount(generatePrivateKey()).address
const claim = (over: object = {}) => ({
  chainId: 84532,
  giftId: '987654321',
  recipient: someone,
  keySignature: signature,
  identityToken: junkToken,
  declarationHash: DECLARATION_V1_HASH,
  path: 'relayer',
  ...over,
})
const challenge = (over: object = {}) => ({ chainId: 84532, giftId: '987654321', wallet: someone, identityToken: junkToken, ...over })
const decline = { chainId: 84532, giftId: '987654321', keySignature: signature }
const stock = LAUNCH_STOCKS[0]
if (stock === undefined) throw new Error('no launch stock')
const send = (over: object = {}) => ({
  chainId: 8453,
  stock: stock.token,
  usdcIn: '20000000',
  buyer: someone,
  slots: 1,
  claimKey: privateKeyToAccount(generatePrivateKey()).address,
  keyProof: signature,
  opensAt: '0',
  expiry: String(Math.floor(Date.now() / 1000) + 7 * 86_400),
  gateToken: zeroAddress,
  gateMin: '0',
  sealedNote: '0x',
  declarationHash: DECLARATION_V1_HASH,
  ...over,
})
const WRONG_HASH = `0x${'11'.repeat(32)}`
const ROUTES = ['/api/base/claim', '/api/base/decline', '/api/base/wallet-challenge', '/api/base/send']

console.log(`\n${mode} site at ${base}`)

console.log('\n1. The page and its headers')
const page = await call('/')
check(page.status === 200, `GET / is HTTP ${page.status}`)
check(page.headers.get('referrer-policy') === 'no-referrer', 'Referrer-Policy is no-referrer')
check(page.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options is DENY')
check((page.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"), 'the page cannot be framed (frame-ancestors none)')
check(page.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options is nosniff')
check(page.headers.get('x-powered-by') === null, 'no X-Powered-By header')

console.log('\n2. Bodies are refused before the server builds anything')
for (const path of ROUTES) {
  await refuses(`${path} with a plain-text body`, call(path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }), 415, 'bad_request')
  await refuses(`${path} with broken JSON`, post(path, '{"giftId":'), 400, 'bad_request')
  await refuses(`${path} with 17 KB`, post(path, JSON.stringify({ pad: 'a'.repeat(17_000) })), 413, 'bad_request')
}

console.log('\n3. The old paths with no chain in them are not ours: they are kept free for the BNB routes')
for (const path of ['/api/claim', '/api/decline', '/api/wallet-challenge', '/api/send', '/api/keeper']) {
  const got = await post(path, {})
  check(got.status === 404, `POST ${path} is HTTP ${got.status} (expected 404)`)
}

console.log('\n3b. Methods')
for (const path of ROUTES) {
  const got = await call(path)
  check(got.status === 405, `GET ${path} is HTTP ${got.status} (expected 405)`)
}
const keeperPost = await call('/api/base/keeper', { method: 'POST' })
check(keeperPost.status === 405, `POST /api/keeper is HTTP ${keeperPost.status} (expected 405)`)

console.log('\n4. The keeper is closed to everyone without the secret')
await refuses('no Authorization header', call('/api/base/keeper'), 401, 'sign_in_required')
await refuses('a wrong bearer secret', call('/api/base/keeper', { headers: { authorization: `Bearer ${randomBytes(24).toString('hex')}` } }), 401, 'sign_in_required')

console.log('\n5. An empty request reaches the real handler, so the start-up check passed')
for (const path of ROUTES) await refuses(`${path} with {}`, post(path, {}), 400, 'bad_request')

if (mode === 'dev') {
  console.log('\n6. Claim, in handler order')
  await refuses('a wrong declaration', post('/api/base/claim', claim({ declarationHash: WRONG_HASH })), 403, 'declaration_required')
  await refuses('a token that is not a token', post('/api/base/claim', claim()), 401, 'sign_in_required')
  await refuses("a forged token, refused against Privy's real keys", post('/api/base/claim', claim({ identityToken: forgedToken })), 401, 'sign_in_required')
  await refuses('mainnet, which this server does not serve yet', post('/api/base/claim', claim({ chainId: 8453 })), 400, 'bad_request')

  console.log('\n7. Wallet challenge')
  await refuses('a token that is not a token', post('/api/base/wallet-challenge', challenge()), 401, 'sign_in_required')
  await refuses("a forged token, refused against Privy's real keys", post('/api/base/wallet-challenge', challenge({ identityToken: forgedToken })), 401, 'sign_in_required')
  await refuses('a caller-written US country header changes nothing in development', post('/api/base/wallet-challenge', challenge(), { 'x-vercel-ip-country': 'US' }), 401, 'sign_in_required')

  console.log('\n8. Decline reads Base Sepolia')
  await refuses('a gift that does not exist', post('/api/base/decline', decline), 409, 'gift_not_open')

  console.log('\n9. Send reads Base mainnet and the store')
  await refuses('a wrong declaration', post('/api/base/send', send({ declarationHash: WRONG_HASH })), 403, 'declaration_required')
  // The ten launch stocks carry a recorded review, so a good request runs the whole simulated purchase. The
  // market decides between the full answer and a price or pool refusal; anything else is a failure.
  const sent = await post('/api/base/send', send())
  const sentBody = sent.json as { kind?: unknown; code?: unknown } | null
  const market = ['price_unavailable', 'pool_unfair', 'pricing_hold', 'quote_refused:impact_too_high', 'quote_refused:partial_fill', 'quote_refused:multiplier_change']
  const full = sent.status === 503 && sentBody?.code === 'vault_not_deployed'
  const refusedByMarket = sent.status === 409 && typeof sentBody?.code === 'string' && market.includes(sentBody.code)
  check(sentBody?.kind === 'refused' && (full || refusedByMarket), `a $20 ${stock.ticker} gift: HTTP ${sent.status} ${JSON.stringify(sent.json)} (expected 503 vault_not_deployed after a full simulation, or a market refusal)`)

  // Last on purpose: it uses up this machine's send allowance, so wait two minutes before running this again.
  console.log('\n10. The send ceiling through the route: 16 sends at once from this machine, 12 a minute allowed')
  const burst = await Promise.all(Array.from({ length: 16 }, () => post('/api/base/send', send({ usdcIn: '1000000' }))))
  const codes = burst.map((answer) => `${answer.status} ${(answer.json as { code?: unknown } | null)?.code}`)
  const limitedCount = codes.filter((code) => code === '429 rate_limited').length
  const tally = [...new Set(codes)].map((code) => `${codes.filter((c) => c === code).length} x ${code}`).join(', ')
  check(limitedCount >= 4 && limitedCount <= 8 && burst.every((answer) => (answer.json as { kind?: unknown } | null)?.kind === 'refused'), `answers: ${tally}`)
} else {
  console.log('\n6. Off Vercel no country can be proven, so every gated route refuses, whatever header a caller writes')
  const spoof = { 'x-vercel-ip-country': 'IN', 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7' }
  await refuses('claim', post('/api/base/claim', claim(), spoof), 403, 'blocked_place')
  await refuses('wallet challenge', post('/api/base/wallet-challenge', challenge(), spoof), 403, 'blocked_place')
  await refuses('send', post('/api/base/send', send(), spoof), 403, 'blocked_place')
  await refuses('decline, which has no caller address to count', post('/api/base/decline', decline, spoof), 429, 'rate_limited')

  console.log('\n7. The keeper runs for the right secret')
  const secret = process.env.CRON_SECRET
  if (secret === undefined || secret.length < 16) {
    check(false, 'CRON_SECRET is not in this process, so the authorised run was not made')
  } else {
    const started = Date.now()
    const got = await call('/api/base/keeper', { headers: { authorization: `Bearer ${secret}` } })
    const body = got.json as { kind?: unknown; runs?: Array<{ chainId?: unknown; run?: unknown }> } | null
    check(got.status === 200 && body?.kind === 'keeper' && body.runs?.length === 1 && body.runs[0]?.chainId === 84532, `HTTP ${got.status} after ${Math.round((Date.now() - started) / 1000)} s`)
    console.log(`  keeper report: ${JSON.stringify(body?.runs?.[0]?.run)}`)
  }
}

console.log(failed === 0 ? '\nevery route answered as expected' : `\n${failed} check(s) FAILED`)
process.exit(failed === 0 ? 0 : 1)
