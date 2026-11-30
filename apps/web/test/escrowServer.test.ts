// Not covered here: the Lua scripts themselves (the fake store below runs a copy of each in TypeScript; the live run
// of scratchpad/s12a/common/store-live.mjs runs the real ones on Upstash), Next.js and Vercel, the route files that
// will use this frame (S12a-Base and S12a-BNB), each chain's own event reader and vault reader, and a real smart
// wallet (the ERC-1271 and ERC-6492 tests answer through viem's own client over a scripted node that stands in for
// the wallet and the validator; scratchpad/s12e/erc6492-live.mjs checks a real undeployed wallet on Base).
import {
  createPublicClient,
  custom,
  decodeAbiParameters,
  decodeFunctionData,
  erc6492SignatureValidatorByteCode,
  getAddress,
  hashTypedData,
  keccak256,
  parseAbi,
  serializeErc6492Signature,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { escrowSlotStore } from '@moi/base/escrow/slotStore'
import { SCRIPTS, type Store, type StoreRedis } from '@moi/base/store'
import { issuePayerProof, takePayerProof, type PayerProofDeps } from '@moi/escrow/payerProof'
import { loadBaseEscrowRecord, type BaseEscrowRecord } from '@moi/escrow/records'
import { currentVault, vaultsOn } from '@moi/escrow/registry'
import { venueCheck, type GiftBoughtEvent, type GiftCreatedEvent, type ServerOkLogEntry } from '@moi/escrow/serverOk'
import { CLEAR_ALARM_SCRIPT, alarmLines, clearStoredAlarm, readStoredAlarm } from '../scripts/clear-purchase-alarm.ts'
import { markStoreHistory } from '../scripts/mark-store-history.ts'
import { MAX_BODY_BYTES } from '../src/server/http.ts'
import { HELD_KEY_SETTINGS, checkVaultApprover, type VaultRoleReader } from '../src/server/escrow/approverKeys.ts'
import { BUY_SESSION_COOKIE, buySession, readBuySession } from '../src/server/escrow/buySession.ts'
import { ERC1271_MAGIC_VALUE, makeErc1271Verifier } from '../src/server/escrow/erc1271.ts'
import { DEPS_RETRY_MS, escrowGet, escrowPost, escrowReply, lazyDeps } from '../src/server/escrow/frame.ts'
import { PAYER_PROOF_SCRIPTS, payerProofStore } from '../src/server/escrow/payerProofStore.ts'
import { alarmCursorKey, alarmKey, runPurchaseAlarm, type AlarmEvents, type ReceiptEvents } from '../src/server/escrow/purchaseAlarm.ts'
import { SIGNATURE_LOG_PAGE, SIGNATURE_LOG_RETENTION_SECONDS, SIGNATURE_LOG_SCRIPTS, signatureLog } from '../src/server/escrow/signatureLog.ts'
import { venueReviews } from '../src/server/escrow/venueReview.ts'

vi.mock('server-only', () => ({}))

afterEach(() => {
  vi.restoreAllMocks()
})

type Op = 'get' | 'set' | 'eval'

// The store's three commands, with each script's logic copied in TypeScript under its exported name. `failNext`
// throws before a command runs; `loseNext` runs it and then throws, the reply lost on the way back.
class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly hashes = new Map<string, Map<string, string>>()
  readonly expiries = new Map<string, number>()
  readonly calls: Array<Readonly<{ op: Op; script?: string; keys: readonly string[] }>> = []
  failNext: Op[] = []
  loseNext: Op[] = []

  private run<T>(op: Op, keys: readonly string[], work: () => T, script?: string): Promise<T> {
    this.calls.push({ op, keys, ...(script === undefined ? {} : { script }) })
    if (this.failNext[0] === op) {
      this.failNext.shift()
      return Promise.reject(new Error('store unreachable'))
    }
    const value = work()
    if (this.loseNext[0] === op) {
      this.loseNext.shift()
      return Promise.reject(new Error('reply lost'))
    }
    return Promise.resolve(value)
  }

  get(key: string): Promise<string | null> {
    return this.run('get', [key], () => this.strings.get(key) ?? null)
  }

  set(key: string, value: string, options?: { nx?: boolean; ex?: number; px?: number }): Promise<'OK' | null> {
    return this.run('set', [key], () => {
      if (options?.nx === true && this.strings.has(key)) return null
      this.strings.set(key, value)
      if (options?.ex !== undefined) this.expiries.set(key, options.ex)
      return 'OK'
    })
  }

  eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    return this.run('eval', keys, () => this.script(script, keys, args), script)
  }

  private script(script: string, keys: string[], args: string[]): unknown {
    const [k1 = '', k2 = ''] = keys
    const [a1 = '', a2 = '', a3 = ''] = args
    switch (script) {
      case PAYER_PROOF_SCRIPTS.take: {
        const value = this.strings.get(k1)
        if (value !== undefined) {
          this.strings.delete(k1)
          this.strings.set(k2, value)
          this.expiries.set(k2, Number(a1))
          return value
        }
        return this.strings.get(k2) ?? null
      }
      case SIGNATURE_LOG_SCRIPTS.record: {
        const hash = this.hashes.get(k1) ?? new Map<string, string>()
        hash.set(a1, a2)
        this.hashes.set(k1, hash)
        this.expiries.set(k1, Number(a3))
        return 'recorded'
      }
      case SIGNATURE_LOG_SCRIPTS.read:
        return this.hashes.get(k1)?.get(a1) ?? null
      case SIGNATURE_LOG_SCRIPTS.has:
        return this.hashes.get(k1)?.has(a1) === true ? 1 : 0
      case SIGNATURE_LOG_SCRIPTS.page: {
        const pairs = [...(this.hashes.get(k1) ?? new Map<string, string>()).entries()]
        const from = Number(a1)
        const page = pairs.slice(from, from + Number(a2))
        const next = from + Number(a2) >= pairs.length ? '0' : String(from + Number(a2))
        return [next, page.flat()]
      }
      case SCRIPTS.cursor: {
        const current = this.strings.get(k1)
        if (current === undefined || a1.length > current.length || (a1.length === current.length && a1 > current)) this.strings.set(k1, a1)
        return this.strings.get(k1) ?? null
      }
      case CLEAR_ALARM_SCRIPT:
        if (this.strings.get(k1) !== a1) return 0
        this.strings.delete(k1)
        return 1
      default:
        throw new Error('The fake store does not know this script.')
    }
  }

  evalCalls(script: string): number {
    return this.calls.filter((call) => call.op === 'eval' && call.script === script).length
  }
}

function fakeStore(prefix = 'moi:test:'): { redis: FakeRedis; store: Store } {
  const redis = new FakeRedis()
  return { redis, store: Object.freeze({ redis: redis as unknown as StoreRedis, prefix }) }
}

const baseVault = currentVault(8453)
if (baseVault === null) throw new Error('The registry has no version 3 Base vault.')
const BASE_VAULT = baseVault.address
const OLD_BASE_VAULT = vaultsOn(8453).find((vault) => vault.generation !== 'v3')?.address ?? zeroAddress

const addressOf = (seed: string): Address => getAddress(keccak256(toHex(seed)).slice(0, 42))
const hashOf = (seed: string): Hex => keccak256(toHex(seed))

function entryFor(over: Partial<ServerOkLogEntry> = {}): ServerOkLogEntry {
  return {
    chainId: 8453,
    vault: BASE_VAULT,
    approver: addressOf('approver'),
    digest: hashOf('digest'),
    signatureHash: hashOf('signature'),
    payer: addressOf('payer'),
    terms: hashOf('terms'),
    token: addressOf('token'),
    slots: 1,
    opensAt: 0n,
    expiry: 1_900_000_000n,
    gateToken: zeroAddress,
    gateMin: 0n,
    claimKey: addressOf('claim key'),
    noteHash: keccak256('0x'),
    amountIn: 5_000_000n,
    minStockOut: 990n,
    route: hashOf('route'),
    deadline: 1_800_000_300n,
    blockNumber: 40_000_000n,
    blockTimestamp: 1_800_000_000n,
    signedAt: 1_800_000_001n,
    quote: { provider: 'aero', stockOut: 1_000n },
    secondPrice: { provider: 'chainlink', usd8PerToken: 500_000_000n, tokenDecimals: 18, updatedAt: 1_799_999_000n, basis: 'within_24h' },
    venue: { venue: addressOf('pool'), codeHash: hashOf('code'), settingsHash: hashOf('settings'), feePpm: 300 },
    ...over,
  }
}

const post = (body: string, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  new Request('https://moigift.site/api/base/buy-challenge', { method: 'POST', body, headers })

describe('escrow frame', () => {
  it('frame answers a thrown error as a refusal with no detail', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const deps = lazyDeps('test', async () => ({ ready: true }))
    const secret = 'rpc https://node.example/v1/key-8f3a failed for 0xabc'
    const thrown = escrowPost(deps, async () => {
      throw new Error(secret)
    })
    const response = await thrown(post('{"a":1}'))
    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ kind: 'refused', code: 'server_error' })
    expect(text).not.toContain('node.example')
    const lines = logged.mock.calls.map((call) => String(call[0]))
    expect(lines).toEqual([JSON.stringify({ event: 'escrow_route_failed', name: 'Error' })])

    // A handler's own refusal code that could carry upstream text is never passed on either.
    const leaky = escrowPost(deps, async () => ({ kind: 'refused', code: `upstream: ${secret}` }))
    const leaked = await leaky(post('{"a":1}'))
    expect(leaked.status).toBe(500)
    expect(await leaked.json()).toEqual({ kind: 'refused', code: 'server_error' })

    const getThrown = escrowGet(deps, async () => {
      throw new TypeError(secret)
    })
    const got = await getThrown(new Request('https://moigift.site/api/bnb/stocks'))
    expect(got.status).toBe(500)
    expect(await got.text()).toBe('{"kind":"refused","code":"server_error"}')
  })

  it('a prefixed rate limit answers 429', async () => {
    const statuses = (codes: readonly string[]) => codes.map((code) => escrowReply({ kind: 'refused', code }).status)
    expect(statuses(['quote:rate_limited', 'approval:rate_limited', 'rate_limited'])).toEqual([429, 429, 429])
    // The part after the step decides; a whole code with its own status keeps it, and an unknown one stays 409.
    expect(statuses(['quote:blocked_place', 'approval:store_unavailable', 'quote:chain_unavailable', 'quote:insufficient_balance'])).toEqual([403, 503, 503, 409])
    expect(statuses(['relay_failed:timeout', 'relay_failed:rate_limited'])).toEqual([502, 502])
    const reply = await escrowReply({ kind: 'refused', code: 'quote:rate_limited' }).json()
    expect(reply).toEqual({ kind: 'refused', code: 'quote:rate_limited' })
  })

  it('frame refuses a body over 16,384 bytes', async () => {
    let builds = 0
    let handled = 0
    const route = escrowPost(
      lazyDeps('test', async () => {
        builds += 1
        return {}
      }),
      async (_deps, body) => {
        handled += 1
        return { kind: 'ok', length: String(body).length }
      },
    )
    const over = await route(post(`"${'a'.repeat(MAX_BODY_BYTES - 1)}"`))
    expect(MAX_BODY_BYTES).toBe(16_384)
    expect(over.status).toBe(413)
    expect(await over.json()).toEqual({ kind: 'refused', code: 'bad_request' })
    expect(builds).toBe(0)
    expect(handled).toBe(0)

    const atCap = await route(post(`"${'a'.repeat(MAX_BODY_BYTES - 2)}"`))
    expect(atCap.status).toBe(200)
    expect(await atCap.json()).toEqual({ kind: 'ok', length: MAX_BODY_BYTES - 2 })
  })

  it('answers 503 unavailable while its deps cannot be built, and tries again only after 30 seconds', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    let clock = 1_000_000
    let builds = 0
    const deps = lazyDeps(
      'test',
      async () => {
        builds += 1
        if (builds === 1) throw new Error('BASE_VAULT_APPROVER_KEY=0x1234')
        return { built: builds }
      },
      () => clock,
    )
    const route = escrowPost(deps, async (built) => ({ kind: 'ok', built: built.built }))
    const first = await route(post('{}'))
    expect(first.status).toBe(503)
    expect(await first.json()).toEqual({ kind: 'refused', code: 'unavailable' })
    clock += DEPS_RETRY_MS - 1
    expect((await route(post('{}'))).status).toBe(503)
    expect(builds).toBe(1)
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([JSON.stringify({ event: 'escrow_deps_failed', route: 'test', name: 'Error' })])
    clock += 1
    const later = await route(post('{}'))
    expect(await later.json()).toEqual({ kind: 'ok', built: 2 })
    expect(builds).toBe(2)
  })

  it('carries every Set-Cookie line, and a GET with a bearer check refuses before building', async () => {
    const route = escrowPost(lazyDeps('test', async () => ({})), async () => ({
      result: { kind: 'challenge', expires: 5n },
      setCookies: ['a=1; Path=/api', 'b=2; Path=/api'],
    }))
    const answered = await route(post('{}'))
    expect(answered.headers.getSetCookie()).toEqual(['a=1; Path=/api', 'b=2; Path=/api'])
    expect(await answered.json()).toEqual({ kind: 'challenge', expires: '5' })

    let builds = 0
    const secret = 's'.repeat(24)
    const keeper = escrowGet(
      lazyDeps('keeper', async () => {
        builds += 1
        return {}
      }),
      async () => ({ kind: 'keeper' }),
      { bearerSecret: () => secret },
    )
    const anyone = await keeper(new Request('https://moigift.site/api/bnb/keeper'))
    expect(anyone.status).toBe(401)
    expect(await anyone.json()).toEqual({ kind: 'refused', code: 'sign_in_required' })
    expect(builds).toBe(0)
    const cron = await keeper(new Request('https://moigift.site/api/bnb/keeper', { headers: { authorization: `Bearer ${secret}` } }))
    expect(await cron.json()).toEqual({ kind: 'keeper' })
    expect(builds).toBe(1)
  })
})

describe('buy session', () => {
  const attributes = (line: string) => line.split('; ')

  it('a missing session cookie is issued with HttpOnly, Secure, SameSite=Strict, Path=/api, Max-Age=1800', () => {
    const issued = buySession(new Request('https://moigift.site/api/base/buy-challenge'), { VERCEL: '1' })
    expect(issued.session).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(issued.session, 'base64url')).toHaveLength(32)
    expect(issued.setCookie).not.toBeNull()
    expect(attributes(issued.setCookie ?? '')).toEqual([
      `${BUY_SESSION_COOKIE}=${issued.session}`,
      'Path=/api',
      'Max-Age=1800',
      'HttpOnly',
      'Secure',
      'SameSite=Strict',
    ])

    // The browser sends it back and the same session is read, with nothing new to set.
    const back = new Request('https://moigift.site/api/bnb/buy-quote', { headers: { cookie: `theme=dark; ${BUY_SESSION_COOKIE}=${issued.session}` } })
    expect(readBuySession(back)).toBe(issued.session)
    expect(buySession(back, { VERCEL: '1' })).toEqual({ session: issued.session, setCookie: null })

    // Only the dev server on this machine gets a cookie without Secure; a forged Host on Vercel never does.
    const local = buySession(new Request('http://localhost:3000/api/base/buy-challenge'), {})
    expect(attributes(local.setCookie ?? '')).not.toContain('Secure')
    expect(attributes(local.setCookie ?? '')).toContain('HttpOnly')
    expect(attributes(buySession(new Request('http://localhost:3000/api/base/buy-challenge'), { VERCEL: '1' }).setCookie ?? '')).toContain('Secure')
  })

  it('a malformed session cookie is replaced, never trusted', () => {
    const good = 'A'.repeat(43)
    const cookies = [
      `${BUY_SESSION_COOKIE}=short`,
      `${BUY_SESSION_COOKIE}=${'A'.repeat(42)}=`,
      `${BUY_SESSION_COOKIE}=${'A'.repeat(42)}+`,
      `${BUY_SESSION_COOKIE}=${good}x`,
      `${BUY_SESSION_COOKIE}="${good}"`,
      `${BUY_SESSION_COOKIE}=${good}; ${BUY_SESSION_COOKIE}=${'B'.repeat(43)}`,
      `${BUY_SESSION_COOKIE}=`,
      `x${BUY_SESSION_COOKIE}=${good}`,
    ]
    for (const cookie of cookies) {
      const request = new Request('https://moigift.site/api/base/buy-challenge', { headers: { cookie } })
      expect(readBuySession(request)).toBeNull()
      const replaced = buySession(request, { VERCEL: '1' })
      expect(replaced.session).not.toBe(good)
      expect(cookie).not.toContain(replaced.session)
      expect(replaced.setCookie).toMatch(new RegExp(`^${BUY_SESSION_COOKIE}=${replaced.session}; Path=/api;`))
    }
  })
})

describe('payer proof store', () => {
  const nonce = hashOf('nonce').toLowerCase()
  const key = `payer_proof:${nonce}`

  it('payer proof take is one use', async () => {
    const { store, redis } = fakeStore()
    const proofs = payerProofStore(store)
    expect(await proofs.putNew(key, '{"a":1}', 300)).toBe('stored')
    expect(redis.expiries.get(`moi:test:{${key}}`)).toBe(300)
    expect(await proofs.putNew(key, '{"a":2}', 300)).toBe('exists')
    expect(await proofs.take(key)).toBe('{"a":1}')
    expect(await proofs.take(key)).toBeNull()

    // Two takes racing on one challenge: exactly one gets it.
    expect(await proofs.putNew(key, '{"b":1}', 300)).toBe('stored')
    const raced = await Promise.all([proofs.take(key), proofs.take(key)])
    expect(raced.filter((value) => value === '{"b":1}')).toHaveLength(1)
    expect(raced.filter((value) => value === null)).toHaveLength(1)

    // Through the real payer proof: issued once, answered once.
    const payer = privateKeyToAccount(generatePrivateKey())
    const deps: PayerProofDeps = {
      payerProofStore: proofs,
      verifyErc1271: async () => false,
      identityHashKey: generatePrivateKey(),
      serverClock: () => 1_800_000_000n,
    }
    const session = 'S'.repeat(43)
    const typed = await issuePayerProof(deps, { chainId: 8453, vault: BASE_VAULT, payer: payer.address, session })
    if (typeof typed === 'string') throw new Error(`issuePayerProof answered ${typed}`)
    const signature = await payer.signTypedData(typed)
    const answer = { chainId: 8453, vault: BASE_VAULT, payer: payer.address, session, nonce: typed.message.nonce, signature }
    expect(await takePayerProof(deps, answer)).toBe('ok')
    expect(await takePayerProof(deps, answer)).toBe('unknown_or_used')

    await expect(proofs.putNew('payer_proof:0xABC', 'x', 300)).rejects.toThrow(TypeError)
    await expect(proofs.putNew(key, 'x', 601)).rejects.toThrow(TypeError)
    await expect(proofs.take(`moi:v1:${key}`)).rejects.toThrow(TypeError)
  })

  it('a lost take reply is read back, not replayed', async () => {
    const { store, redis } = fakeStore()
    const proofs = payerProofStore(store)
    await proofs.putNew(key, 'record', 300)
    redis.loseNext = ['eval']
    expect(await proofs.take(key)).toBe('record')
    expect(redis.evalCalls(PAYER_PROOF_SCRIPTS.take)).toBe(1)
    const readBack = redis.calls.at(-1)
    expect(readBack?.op).toBe('get')
    expect(readBack?.keys[0]).toMatch(new RegExp(`^moi:test:\\{${key}\\}:taken:[0-9a-f]{32}$`))
    expect(redis.strings.has(`moi:test:{${key}}`)).toBe(false)
    expect(await proofs.take(key)).toBeNull()

    // A take that never ran leaves the challenge for a retry, and says it cannot tell rather than "none".
    await proofs.putNew(key, 'again', 300)
    redis.failNext = ['eval']
    expect(await proofs.take(key)).toBe('store_unavailable')
    expect(redis.strings.get(`moi:test:{${key}}`)).toBe('again')
    // A lost reply whose read-back also fails is never taken as either answer.
    redis.loseNext = ['eval']
    redis.failNext = ['get']
    expect(await proofs.take(key)).toBe('store_unavailable')
    expect(redis.evalCalls(PAYER_PROOF_SCRIPTS.take)).toBe(4)

    // putNew settles a lost reply the same way, by what the key holds.
    redis.loseNext = ['set']
    expect(await proofs.putNew(`payer_proof:${hashOf('other').toLowerCase()}`, 'mine', 300)).toBe('stored')
  })
})

describe('signature log', () => {
  it('the signature log finds a recorded digest and not an unrecorded one', async () => {
    const { store, redis } = fakeStore()
    const log = signatureLog(store)
    const entry = entryFor()
    expect(await log.record(entry)).toBe('recorded')
    const key = `moi:test:serverok:{8453:${BASE_VAULT.toLowerCase()}}`
    expect(redis.hashes.get(key)?.has(entry.digest.toLowerCase())).toBe(true)
    expect(redis.expiries.get(key)).toBe(SIGNATURE_LOG_RETENTION_SECONDS)
    expect(SIGNATURE_LOG_RETENTION_SECONDS).toBe(34_560_000)

    expect(await log.isLogged(8453, BASE_VAULT, entry.digest)).toBe(true)
    expect(await log.isLogged(8453, BASE_VAULT, entry.digest.toUpperCase().replace('0X', '0x') as Hex)).toBe(true)
    expect(await log.isLogged(8453, BASE_VAULT, hashOf('never signed'))).toBe(false)
    expect(await log.entriesFor(8453, BASE_VAULT)).toEqual([entry])

    // Another vault's log is its own, and an old vault has none.
    await expect(log.isLogged(8453, OLD_BASE_VAULT, entry.digest)).rejects.toThrow(TypeError)
    expect(await log.record(entryFor({ vault: OLD_BASE_VAULT }))).toBe('store_unavailable')
    expect(await log.record(entryFor({ digest: '0x1234' }))).toBe('store_unavailable')

    // A lost reply is settled by the field read back; a failed store says so.
    redis.loseNext = ['eval']
    expect(await log.record(entryFor({ digest: hashOf('second') }))).toBe('recorded')
    redis.failNext = ['eval']
    expect(await log.isLogged(8453, BASE_VAULT, entry.digest)).toBe('store_unavailable')

    // Read page by page; an entry stored under another field, or that does not parse, clears nothing and is left out.
    for (let i = 0; i < SIGNATURE_LOG_PAGE + 5; i += 1) await log.record(entryFor({ digest: hashOf(`page ${i}`) }))
    redis.hashes.get(key)?.set(hashOf('misfiled').toLowerCase(), redis.hashes.get(key)?.get(entry.digest.toLowerCase()) ?? '')
    redis.hashes.get(key)?.set(hashOf('broken').toLowerCase(), '{"chainId":8453}')
    const all = await log.entriesFor(8453, BASE_VAULT)
    expect(Array.isArray(all) ? all.length : all).toBe(SIGNATURE_LOG_PAGE + 7)
    expect(redis.evalCalls(SIGNATURE_LOG_SCRIPTS.page)).toBeGreaterThan(2)
  })
})

describe('ERC-1271', () => {
  type Node = (method: string, params: readonly unknown[]) => unknown
  const clientOn = (chainId: number, node: Node) =>
    createPublicClient({
      transport: custom({ request: async ({ method, params }) => (method === 'eth_chainId' ? toHex(chainId) : node(method, params as unknown[])) }, { retryCount: 0 }),
    })
  const wallet = addressOf('smart wallet')
  const check = { chainId: 8453, payer: wallet, digest: hashOf('payer proof'), signature: `0x${'ab'.repeat(100)}` as Hex }
  const magic = `${ERC1271_MAGIC_VALUE}${'0'.repeat(56)}`

  it('ERC-1271: no code is false, the magic value is true, a revert is false', async () => {
    const asked: string[] = []
    const noCode = makeErc1271Verifier(
      8453,
      clientOn(8453, (method) => {
        asked.push(method)
        return '0x'
      }),
    )
    expect(await noCode(check)).toBe(false)
    expect(asked).toEqual(['eth_getCode'])

    const answering = (answer: Hex) =>
      makeErc1271Verifier(8453, clientOn(8453, (method) => (method === 'eth_getCode' ? '0x6080604052' : answer)))
    expect(await answering(magic as Hex)(check)).toBe(true)
    expect(await answering(`0x${'0'.repeat(64)}`)(check)).toBe(false)
    expect(await answering(ERC1271_MAGIC_VALUE)(check)).toBe(false)
    expect(await answering(`0x1626ba7e${'0'.repeat(55)}1`)(check)).toBe(false)
    expect(await answering('0x')(check)).toBe(false)

    const reverting = makeErc1271Verifier(
      8453,
      clientOn(8453, (method) => {
        if (method === 'eth_getCode') return '0x6080604052'
        throw Object.assign(new Error('execution reverted'), { code: 3, data: '0x' })
      }),
    )
    expect(await reverting(check)).toBe(false)

    // A node that does not answer is not a "no": it throws, which the payer proof reports as verifier_unavailable.
    const down = makeErc1271Verifier(
      8453,
      clientOn(8453, (method) => {
        if (method === 'eth_getCode') return '0x6080604052'
        throw new Error('socket hang up')
      }),
    )
    await expect(down(check)).rejects.toThrow()
    await expect(makeErc1271Verifier(8453, clientOn(56, () => '0x6080604052'))(check)).rejects.toThrow('another chain')
    expect(await answering(magic as Hex)({ ...check, chainId: 56 })).toBe(false)
    expect(await answering(magic as Hex)({ ...check, signature: '0xabc' as Hex })).toBe(false)
  })

  type Call = Readonly<{ to?: string; data: Hex }>
  const callOf = (params: readonly unknown[]) => params[0] as Call
  const isValidSignatureAbi = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)'])
  const inner = `0x${'cd'.repeat(120)}` as Hex
  const wrap = (signature: Hex) => serializeErc6492Signature({ address: addressOf('wallet factory'), data: '0x3ffba36f0000000000000000', signature })
  const TRUE_WORD = `0x${'0'.repeat(63)}1`
  const FALSE_WORD = `0x${'0'.repeat(64)}`
  // What the deployless validator is built with: viem's own bytecode, then (signer, hash, signature) as its arguments.
  const validatorArgs = (data: Hex) =>
    data.startsWith(erc6492SignatureValidatorByteCode)
      ? decodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }, { type: 'bytes' }], `0x${data.slice(erc6492SignatureValidatorByteCode.length)}`)
      : undefined

  it("an undeployed smart wallet's ERC-6492 payer proof passes", async () => {
    const asked: Array<Readonly<{ method: string; call?: Call }>> = []
    const signed = wrap(inner)
    let digest: Hex = '0x'
    // The node stands in for the validator: true only for this wallet, this digest and this exact wrapper.
    const node: Node = (method, params) => {
      asked.push(method === 'eth_call' ? { method, call: callOf(params) } : { method })
      if (method === 'eth_getCode') return '0x'
      const args = validatorArgs(callOf(params).data)
      return args !== undefined && args[0] === wallet && args[1] === digest && args[2] === signed.toLowerCase() ? TRUE_WORD : FALSE_WORD
    }
    const { store } = fakeStore()
    const deps: PayerProofDeps = {
      payerProofStore: payerProofStore(store),
      verifyErc1271: makeErc1271Verifier(8453, clientOn(8453, node)),
      identityHashKey: generatePrivateKey(),
      serverClock: () => 1_800_000_000n,
    }
    const session = 'S'.repeat(43)
    const answerWith = async (signature: Hex) => {
      const typed = await issuePayerProof(deps, { chainId: 8453, vault: BASE_VAULT, payer: wallet, session })
      if (typeof typed === 'string') throw new Error(`issuePayerProof answered ${typed}`)
      digest = hashTypedData(typed)
      return takePayerProof(deps, { chainId: 8453, vault: BASE_VAULT, payer: wallet, session, nonce: typed.message.nonce, signature })
    }
    expect(await answerWith(signed)).toBe('ok')
    expect(asked.map((a) => a.method)).toEqual(['eth_getCode', 'eth_call'])
    expect(asked[1]?.call?.to).toBeUndefined()

    // The same wrapper around another signature is what the wallet would refuse.
    expect(await answerWith(wrap(`0x${'ce'.repeat(120)}`))).toBe('bad_signature')
  })

  it('a 6492 signature whose factory call fails is refused', async () => {
    const undeployed = (reply: () => unknown) =>
      makeErc1271Verifier(
        8453,
        clientOn(8453, (method) => (method === 'eth_getCode' ? '0x' : reply())),
      )
    const wrapped = { ...check, signature: wrap(inner) }
    expect(await undeployed(() => TRUE_WORD)(wrapped)).toBe(true)
    const revert = () => {
      throw Object.assign(new Error('execution reverted'), { code: 3, data: '0x' })
    }
    expect(await undeployed(revert)(wrapped)).toBe(false)
    expect(await undeployed(() => FALSE_WORD)(wrapped)).toBe(false)
    expect(await undeployed(() => '0x1234')(wrapped)).toBe(false)
    expect(await undeployed(() => '0x')(wrapped)).toBe(false)
    // The chain check comes before any wrapper is run.
    expect(await undeployed(() => TRUE_WORD)({ ...wrapped, chainId: 56 })).toBe(false)
    await expect(makeErc1271Verifier(8453, clientOn(56, () => '0x'))(wrapped)).rejects.toThrow('another chain')
  })

  it('a deployed wallet still uses isValidSignature', async () => {
    const calls: Call[] = []
    const deployed = (accepts: Hex) =>
      makeErc1271Verifier(
        8453,
        clientOn(8453, (method, params) => {
          if (method === 'eth_getCode') return '0x6080604052'
          const call = callOf(params)
          calls.push(call)
          if (call.to?.toLowerCase() !== wallet.toLowerCase()) return FALSE_WORD
          const { args } = decodeFunctionData({ abi: isValidSignatureAbi, data: call.data })
          return args[0] === check.digest && args[1].toLowerCase() === accepts.toLowerCase() ? magic : FALSE_WORD
        }),
      )
    expect(await deployed(check.signature)(check)).toBe(true)
    // A wallet deployed since it signed is asked about the signature inside its ERC-6492 wrapper, and only that.
    expect(await deployed(inner)({ ...check, signature: wrap(inner) })).toBe(true)
    expect(await deployed(`0x${'ef'.repeat(65)}`)({ ...check, signature: wrap(inner) })).toBe(false)
    expect(calls).toHaveLength(3)
    expect(calls.every((call) => call.to?.toLowerCase() === wallet.toLowerCase())).toBe(true)
  })
})

describe('approver keys', () => {
  const approverKey = generatePrivateKey()
  const approver = privateKeyToAccount(approverKey)
  const owner = addressOf('owner')
  const record: BaseEscrowRecord = { ...loadBaseEscrowRecord(), approver: approver.address }
  const env = { BASE_VAULT_APPROVER_KEY: approverKey, BASE_VAULT_APPROVER: approver.address.toLowerCase() }
  const reader = (over: Partial<Record<'chainId' | 'approver' | 'owner', unknown>> = {}): VaultRoleReader => ({
    chainId: async () => (over.chainId ?? 8453) as number,
    approver: async (vault) => {
      if (vault !== record.address) throw new Error('read another vault')
      return over.approver ?? approver.address
    },
    owner: async () => over.owner ?? owner,
  })
  const leaks = (problems: readonly string[], values: readonly string[]) =>
    problems.some((line) => values.some((value) => line.toLowerCase().includes(value.toLowerCase().replace(/^0x/, ''))))

  it('boot refuses when the approver key, its setting, the record and the chain disagree', async () => {
    const agreed = await checkVaultApprover('base', reader(), env, record)
    expect(agreed.ok).toBe(true)
    if (agreed.ok) {
      expect(agreed.approver.account.address).toBe(approver.address)
      expect(agreed.approver.vault).toBe(record.address)
      expect(agreed.approver.chainId).toBe(8453)
    }

    const other = privateKeyToAccount(generatePrivateKey())
    const cases: Array<[string, Awaited<ReturnType<typeof checkVaultApprover>>, string]> = [
      [
        'the setting names another address',
        await checkVaultApprover('base', reader(), { ...env, BASE_VAULT_APPROVER: other.address }, record),
        'BASE_VAULT_APPROVER_KEY is not the key of the address BASE_VAULT_APPROVER names.',
      ],
      [
        'the record names another approver',
        await checkVaultApprover('base', reader(), env, { ...record, approver: other.address }),
        `BASE_VAULT_APPROVER is not the approver ${record.file} names.`,
      ],
      [
        'the vault on chain has another approver',
        await checkVaultApprover('base', reader({ approver: other.address }), env, record),
        "The Base vault's approver() is not the key in BASE_VAULT_APPROVER_KEY.",
      ],
      ['the RPC is on another chain', await checkVaultApprover('base', reader({ chainId: 56 }), env, record), 'The Base RPC the escrow routes read is not on chain 8453.'],
      ['the owner is a key we hold', await checkVaultApprover('base', reader({ owner: approver.address }), env, record), "The Base vault's owner is a key this server holds."],
      ['the key is missing', await checkVaultApprover('base', reader(), { ...env, BASE_VAULT_APPROVER_KEY: '' }, record), 'BASE_VAULT_APPROVER_KEY is missing.'],
      ['the setting is malformed', await checkVaultApprover('base', reader(), { ...env, BASE_VAULT_APPROVER: '0x1234' }, record), 'BASE_VAULT_APPROVER is malformed.'],
      [
        'the vault does not answer',
        await checkVaultApprover('base', { ...reader(), approver: async () => Promise.reject(new Error(`https://rpc.example/${approverKey}`)) }, env, record),
        'The Base RPC the escrow routes read did not answer for its chain id and the vault.',
      ],
    ]
    for (const [what, result, problem] of cases) {
      expect(result.ok, what).toBe(false)
      if (!result.ok) {
        expect(result.problems, what).toContain(problem)
        expect(leaks(result.problems, [approverKey, approver.address, other.address]), what).toBe(false)
      }
    }
  })

  it('boot refuses an approver key equal to any other key the server holds', async () => {
    for (const name of HELD_KEY_SETTINGS.filter((held) => held !== 'BASE_VAULT_APPROVER_KEY')) {
      // The same key written in another case and without 0x is still the same key.
      for (const written of [approverKey, approverKey.toUpperCase().replace('0X', '0x'), approverKey.slice(2)]) {
        const result = await checkVaultApprover('base', reader(), { ...env, [name]: written }, record)
        expect(result.ok, name).toBe(false)
        if (!result.ok) {
          expect(result.problems, name).toContain(`BASE_VAULT_APPROVER_KEY and ${name} must be different keys.`)
          expect(leaks(result.problems, [approverKey, approver.address]), name).toBe(false)
        }
      }
    }
    const distinct = Object.fromEntries(HELD_KEY_SETTINGS.map((name) => [name, generatePrivateKey()]))
    expect((await checkVaultApprover('base', reader(), { ...distinct, ...env }, record)).ok).toBe(true)
  })

  it('any env value shaped like a private key counts as held', async () => {
    // The approver key under a name no list knows, written either way, is still the same key.
    for (const written of [approverKey, approverKey.slice(2).toUpperCase()]) {
      const result = await checkVaultApprover('base', reader(), { ...env, PAYOUT_SIGNER: written }, record)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.problems).toContain('BASE_VAULT_APPROVER_KEY and PAYOUT_SIGNER must be different keys.')
        expect(leaks(result.problems, [approverKey, approver.address])).toBe(false)
      }
    }
    // A name that is not a plain setting name is never printed.
    const odd = await checkVaultApprover('base', reader(), { ...env, 'key\nINJECTED': approverKey }, record)
    expect(odd.ok).toBe(false)
    if (!odd.ok) expect(odd.problems).toEqual(['BASE_VAULT_APPROVER_KEY and a setting with an unusual name must be different keys.'])

    // An owner whose key the server holds under any name is refused.
    const ownerKey = generatePrivateKey()
    const ownerAddress = privateKeyToAccount(ownerKey).address
    const owned = await checkVaultApprover('base', reader({ owner: ownerAddress }), { ...env, OLD_TREASURY_SIGNER: ownerKey.slice(2) }, record)
    expect(owned.ok).toBe(false)
    if (!owned.ok) {
      expect(owned.problems).toEqual(["The Base vault's owner is a key this server holds."])
      expect(leaks(owned.problems, [ownerKey])).toBe(false)
    }

    // Other keys, and values that only look like hex, are no problem.
    const harmless = {
      ...env,
      ANOTHER_SIGNER: generatePrivateKey(),
      ZERO: `0x${'0'.repeat(64)}`,
      ABOVE_THE_CURVE_ORDER: 'f'.repeat(64),
      TOO_SHORT: approverKey.slice(0, 64),
      TOO_LONG: `${approverKey}00`,
      WITH_SPACE: ` ${approverKey}`,
    }
    expect((await checkVaultApprover('base', reader(), harmless, record)).ok).toBe(true)
  })
})

describe('venue reviews', () => {
  it('records a review, reads it back through the comparing parser, and refuses what it did not write', async () => {
    const { store, redis } = fakeStore()
    const reviews = venueReviews(store)
    const pool = addressOf('pool')
    const fingerprint = { venue: pool, codeHash: hashOf('code').toUpperCase().replace('0X', '0x') as Hex, settingsHash: hashOf('settings'), feePpm: 251 }
    expect(await reviews.readReviewed(8453, pool)).toBeNull()
    expect(await reviews.record(8453, pool, fingerprint)).toBe('recorded')
    const key = `moi:test:venue_review:{8453}:${pool.toLowerCase()}`
    expect(JSON.parse(redis.strings.get(key) ?? '')).toEqual({ venue: pool, codeHash: hashOf('code'), settingsHash: hashOf('settings') })
    const reviewed = await reviews.readReviewed(8453, pool.toLowerCase())
    expect(reviewed).toEqual({ venue: pool, codeHash: hashOf('code'), settingsHash: hashOf('settings') })
    expect(venueCheck({ reviewed, current: { ...fingerprint, feePpm: 399 } }).verdict).toBe('unchanged')
    expect(venueCheck({ reviewed, current: { ...fingerprint, settingsHash: hashOf('moved') } }).verdict).toBe('changed')

    redis.strings.set(key, '{"venue":"nope"}')
    expect(await reviews.readReviewed(8453, pool)).toBe('store_unavailable')
    await expect(reviews.readReviewed(8453, 'Pool')).rejects.toThrow(TypeError)
  })
})

describe('purchase alarm', () => {
  const tx = (seed: string) => hashOf(`tx ${seed}`)
  const deployBlock = baseVault.deployBlock
  const ALARM_WINDOW_BLOCKS = 5_000n

  function purchase(giftId: bigint, claimKey: Address, block: bigint): Readonly<{ bought: GiftBoughtEvent; created: GiftCreatedEvent }> {
    const signed = entryFor()
    const transactionHash = tx(String(giftId))
    return {
      bought: { giftId, payer: signed.payer, amountIn: signed.amountIn, received: 1_000n, transactionHash, blockNumber: block, blockTimestamp: signed.deadline - 10n },
      created: {
        giftId,
        token: signed.token,
        sender: signed.payer,
        claimKey,
        slots: signed.slots,
        opensAt: signed.opensAt,
        expiry: signed.expiry,
        gateToken: signed.gateToken,
        gateMin: signed.gateMin,
        transactionHash,
      },
    }
  }

  it('the alarm reports a GiftBought with no logged ServerOk and moves its cursor only forward', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { store, redis } = fakeStore()
    const log = signatureLog(store)
    await expect(
      runPurchaseAlarm({ chainId: 8453, vault: BASE_VAULT, readEvents: async () => ({ created: [] }), readReceipt: async () => ({ createdIds: [], bought: [] }), latestBlock: async () => 1n, windowBlocks: 100_001n, nextGiftIdAt: async () => 1n, store, signatureLog: log }),
    ).rejects.toThrow(TypeError)
    expect(await log.record(entryFor())).toBe('recorded')
    const latest = deployBlock + 2n * ALARM_WINDOW_BLOCKS + 7n
    const logged = purchase(1n, entryFor().claimKey, deployBlock + 3n)
    const stolen = purchase(2n, addressOf('a key Moi never signed for'), deployBlock + ALARM_WINDOW_BLOCKS + 1n)
    const windows: Array<[bigint, bigint]> = []
    const readEvents = async (from: bigint, to: bigint): Promise<AlarmEvents> => {
      windows.push([from, to])
      const inRange = [logged, stolen].filter((p) => p.bought.blockNumber >= from && p.bought.blockNumber <= to)
      return { created: inRange.map((p) => p.created) }
    }
    // The chain's own node: each purchase's receipt holds its GiftCreated and its GiftBought.
    const readReceipt = async (hash: Hex): Promise<ReceiptEvents> => {
      const inTx = [logged, stolen].filter((p) => p.created.transactionHash === hash)
      return { createdIds: inTx.map((p) => p.created.giftId), bought: inTx.map((p) => p.bought) }
    }
    // The vault's own counter: one more for each gift made by the end of the block.
    const nextGiftIdAt = async (block: bigint) => 1n + BigInt([logged, stolen].filter((p) => p.bought.blockNumber <= block).length)
    const input = { chainId: 8453, vault: BASE_VAULT, readEvents, readReceipt, latestBlock: async () => latest, windowBlocks: ALARM_WINDOW_BLOCKS, nextGiftIdAt, store, signatureLog: log }

    const run = await runPurchaseAlarm(input)
    expect(run.kind).toBe('scanned')
    if (run.kind !== 'scanned') return
    expect(run.purchases).toBe(2)
    expect(run.unlogged).toEqual([{ giftId: 2n, transactionHash: tx('2'), payer: entryFor().payer, amountIn: entryFor().amountIn, reason: 'not_logged' }])
    expect(windows).toEqual([
      [deployBlock, deployBlock + ALARM_WINDOW_BLOCKS - 1n],
      [deployBlock + ALARM_WINDOW_BLOCKS, deployBlock + 2n * ALARM_WINDOW_BLOCKS - 1n],
      [deployBlock + 2n * ALARM_WINDOW_BLOCKS, latest],
    ])
    expect(errors).toHaveBeenCalledTimes(1)
    const line = JSON.parse(String(errors.mock.calls[0]?.[0]))
    expect(line).toMatchObject({ event: 'alarm_unlogged_purchase', chainId: 8453, vault: BASE_VAULT, giftId: '2', transactionHash: tx('2'), reason: 'not_logged' })
    expect(JSON.parse(redis.strings.get(alarmKey(store, 8453, BASE_VAULT)) ?? '')).toMatchObject({ count: 1, giftId: '2', reason: 'not_logged', purchases: [{ giftId: '2', transactionHash: tx('2') }] })
    const cursorKey = alarmCursorKey(store, 8453, BASE_VAULT)
    expect(cursorKey).toBe(`moi:test:alarm_cursor:{8453:${BASE_VAULT.toLowerCase()}}`)
    expect(redis.strings.get(cursorKey)).toBe((latest + 1n).toString())

    // Nothing new: nothing read.
    expect(await runPurchaseAlarm(input)).toEqual({ kind: 'up_to_date', nextBlock: latest + 1n })

    // A run whose events fail leaves the cursor where it was.
    const failing = await runPurchaseAlarm({ ...input, latestBlock: async () => latest + 50n, readEvents: async () => Promise.reject(new Error('logs down')) })
    expect(failing).toMatchObject({ kind: 'failed', step: 'events', nextBlock: latest + 1n })
    expect(redis.strings.get(cursorKey)).toBe((latest + 1n).toString())

    // Another run that went further while this one read: this one never winds the cursor back.
    const ahead = (latest + 40_000n).toString()
    const overlapping = await runPurchaseAlarm({
      ...input,
      latestBlock: async () => latest + 50n,
      readEvents: async () => {
        redis.strings.set(cursorKey, ahead)
        return { created: [] }
      },
    })
    expect(overlapping.kind).toBe('scanned')
    expect(redis.strings.get(cursorKey)).toBe(ahead)

    // A cursor that cannot be advanced stops the run, so the window is read again next time.
    redis.strings.delete(cursorKey)
    const quiet = { ...input, readEvents: async () => ({ created: [] }), latestBlock: async () => deployBlock + 1n }
    redis.failNext = ['eval']
    expect(await runPurchaseAlarm({ ...quiet, signatureLog: { entriesFor: async () => [] } })).toMatchObject({ kind: 'failed', step: 'advance', nextBlock: deployBlock })
    expect(redis.strings.has(cursorKey)).toBe(false)
    // A log that cannot be read stops the run before any event is read.
    redis.failNext = ['eval']
    expect(await runPurchaseAlarm(quiet)).toMatchObject({ kind: 'failed', step: 'signature_log', nextBlock: deployBlock })
    expect(redis.strings.has(cursorKey)).toBe(false)
  })
})

describe('clearing a purchase alarm', () => {
  it('the clear script shows the alarm and deletes only the value it showed', async () => {
    const { store, redis } = fakeStore('moi:v1:')
    expect(await readStoredAlarm(store, 8453, BASE_VAULT)).toBeNull()
    const key = alarmKey(store, 8453, BASE_VAULT)
    const first = hashOf('first unlogged')
    const second = hashOf('second unlogged')
    const raw = JSON.stringify({
      chainId: 8453,
      vault: BASE_VAULT,
      fromBlock: '100',
      toBlock: '199',
      count: 3,
      giftId: '7',
      transactionHash: first,
      reason: 'not_logged',
      purchases: [
        { giftId: '7', transactionHash: first },
        { giftId: '9', transactionHash: second },
      ],
    })
    redis.strings.set(key, raw)
    const shown = await readStoredAlarm(store, 8453, BASE_VAULT)
    if (shown === null || shown === 'store_unavailable') throw new Error('The alarm was not read.')
    expect(alarmLines(8453, BASE_VAULT, shown)).toEqual([
      `Purchase alarm raised on chain 8453, vault ${BASE_VAULT}.`,
      'Purchases with no logged approval: 3, found in blocks 100 to 199. Reason: not_logged.',
      `  gift 7, https://basescan.org/tx/${first}`,
      `  gift 9, https://basescan.org/tx/${second}`,
      '  and 1 more, each in the platform log as alarm_unlogged_purchase.',
    ])
    // Reading it writes nothing.
    expect(redis.strings.get(key)).toBe(raw)

    // An alarm that changed after it was shown is never deleted unseen.
    const later = JSON.stringify({ ...JSON.parse(raw), count: 4 })
    redis.strings.set(key, later)
    expect(await clearStoredAlarm(store, 8453, BASE_VAULT, shown)).toBe('changed')
    expect(redis.strings.get(key)).toBe(later)
    const again = await readStoredAlarm(store, 8453, BASE_VAULT)
    if (again === null || again === 'store_unavailable') throw new Error('The alarm was not read.')
    expect(await clearStoredAlarm(store, 8453, BASE_VAULT, again)).toBe('cleared')
    expect(redis.strings.has(key)).toBe(false)

    // A lost reply is settled by reading the key back; a store that answers nothing clears nothing.
    redis.strings.set(key, raw)
    redis.loseNext = ['eval']
    expect(await clearStoredAlarm(store, 8453, BASE_VAULT, shown)).toBe('cleared')
    redis.strings.set(key, raw)
    redis.failNext = ['eval', 'get']
    expect(await clearStoredAlarm(store, 8453, BASE_VAULT, shown)).toBe('store_unavailable')
    expect(redis.strings.get(key)).toBe(raw)

    // A value not in the alarm's shape is shown by nothing it holds.
    redis.strings.set(key, '{"reason":"https://node.example/key","purchases":[{"giftId":"<b>","transactionHash":"0x12"}]}')
    const odd = await readStoredAlarm(store, 8453, BASE_VAULT)
    if (odd === null || odd === 'store_unavailable') throw new Error('The alarm was not read.')
    expect(odd).toMatchObject({ reason: null, purchases: [{ giftId: null, transactionHash: null }] })
    expect(alarmLines(8453, BASE_VAULT, odd).join(' ')).not.toMatch(/node\.example|<b>/)
    redis.strings.set(key, 'not json')
    const unreadable = await readStoredAlarm(store, 8453, BASE_VAULT)
    if (unreadable === null || unreadable === 'store_unavailable') throw new Error('The alarm was not read.')
    expect(unreadable.readable).toBe(false)
  })
})

describe('history marker', () => {
  it('the history marker script writes once', async () => {
    const { store, redis } = fakeStore('moi:v1:')
    const slots = escrowSlotStore({
      store,
      chainId: 8453,
      vault: BASE_VAULT,
      reads: { chainId: async () => 8453, latestBlock: async () => ({ number: 1n, timestamp: 1n }), hasClaimed: async () => false },
    })
    expect(await slots.historyIntact()).toBe('lost')
    expect(await markStoreHistory(store, new Date('2026-11-30T12:00:00Z'))).toBe('written')
    const marker = redis.strings.get('moi:v1:history')
    expect(marker).toMatch(/^moi-history:2026-11-30T12:00:00\.000Z:[0-9a-f]{16}$/)
    expect(redis.expiries.has('moi:v1:history')).toBe(false)
    expect(await slots.historyIntact()).toBe('intact')

    expect(await markStoreHistory(store)).toBe('already_there')
    expect(redis.strings.get('moi:v1:history')).toBe(marker)

    // A lost reply to the first write is settled by reading the marker back.
    const fresh = fakeStore('moi:v1:')
    fresh.redis.loseNext = ['set']
    expect(await markStoreHistory(fresh.store)).toBe('written')
    fresh.redis.failNext = ['set', 'get']
    expect(await markStoreHistory(fresh.store)).toBe('store_unavailable')
  })
})
