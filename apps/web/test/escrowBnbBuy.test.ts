// Not covered here: BNB Chain, Binance's API, Base's Chainlink feeds, the real store and Next.js. The quote is a real
// captured Binance route (chains/bnb/core/test/fixtures/escrow-routes/nvdab-1.json) handed back by a stub, the chain
// reads, the second price, the venue, the simulation and the relayer are fakes, and the store is a fake that runs a
// copy of each script it is sent. The payer proof, the ServerOk decision and signature, the signature log, the
// route check and the route bytes store are the real modules. scratchpad/s12a/bnb/routes-live.mjs walks the routes
// on the deployed site.
import { readFileSync } from 'node:fs'
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it, vi } from 'vitest'
import { baseSharedServices } from '@moi/base/escrow/shared'
import type { Limiters } from '@moi/base/ratelimit'
import type { Store, StoreRedis } from '@moi/base/store'
import { bnbChainRules } from '@moi/bnb/escrow/region'
import type { VaultBuyQuote, VaultBuyRequest, VaultBuyResult } from '@moi/bnb/escrow/routeQuote'
import { currentVault } from '@moi/escrow/registry'
import { minStockOutFloor } from '@moi/escrow/serverOk'
import { keyProofTypedData, moiDomain, recoverStrict, serverOkDigest, serverOkTypedData, termsHash, type Purchase } from '@moi/escrow/typedData'
import { toJson } from '../src/server/http.ts'
import { buyAndGiftCallData } from '@moi/bnb/escrow/relayer'
import {
  handleBnbBuyChallenge,
  handleBnbBuyQuote,
  handleBnbBuyRelay,
  PERMIT2_ROUTE_MAX_BYTES,
  QUOTE_BLOCK_MAX_AGE_SECONDS,
  routeBytesKey,
  ROUTE_BYTES_TTL_SECONDS,
  type BnbBuyDeps,
} from '../src/server/escrow/bnbBuy.ts'
import { bnbServerOkChain } from '../src/server/escrow/bnbDeps.ts'
import { BNB_VENUE } from '../src/server/escrow/bnbVenue.ts'
import type { Handled, RouteContext } from '../src/server/escrow/frame.ts'
import { PAYER_PROOF_SCRIPTS, payerProofStore } from '../src/server/escrow/payerProofStore.ts'
import { SIGNATURE_LOG_SCRIPTS, signatureLog } from '../src/server/escrow/signatureLog.ts'

vi.mock('server-only', () => ({}))

const fixture = JSON.parse(readFileSync(new URL('../../../chains/bnb/core/test/fixtures/escrow-routes/nvdab-1.json', import.meta.url), 'utf8'))
const VAULT = currentVault(56)?.address as Address
const ROUTE = (fixture.swap.tx.data as string).toLowerCase() as Hex
const ROUTE_HASH = keccak256(ROUTE)
const NVDAB = getAddress(fixture.token)
const SPYB = getAddress('0x7138b48df7D98D7e3cc221BfE7192D0a178182D8')
const QQQB = getAddress('0x205812CdBed920aFf76C6580abD681a46D11efc7')
const AMOUNT_IN = BigInt(fixture.amountIn)
const STOCK_OUT = 6_610_307_176_409_894n
const BLOCK = Object.freeze({ number: BigInt(fixture.block.number), timestamp: BigInt(fixture.block.timestamp) })
// The route's own last second, which checkRoute reads from these bytes.
const ROUTE_DEADLINE = 1_796_020_069n
const USD8_PER_TOKEN = (AMOUNT_IN * 100_000_000n) / STOCK_OUT
const IDENTITY_KEY = keccak256(toHex('bnb buy test identity key'))
const FINGERPRINT = Object.freeze({ venue: BNB_VENUE, codeHash: keccak256('0x01'), settingsHash: keccak256('0x02') })

// The store's three commands, with each script the modules send run as a copy in TypeScript under its own name.
class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly hashes = new Map<string, Map<string, string>>()
  readonly expiries = new Map<string, number>()

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null
  }

  async set(key: string, value: string, options?: { nx?: boolean; ex?: number }): Promise<'OK' | null> {
    if (options?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    if (options?.ex !== undefined) this.expiries.set(key, options.ex)
    return 'OK'
  }

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    const [k1 = '', k2 = ''] = keys
    const [a1 = '', a2 = ''] = args
    switch (script) {
      case PAYER_PROOF_SCRIPTS.take: {
        const value = this.strings.get(k1)
        if (value === undefined) return this.strings.get(k2) ?? null
        this.strings.delete(k1)
        this.strings.set(k2, value)
        return value
      }
      case SIGNATURE_LOG_SCRIPTS.record: {
        const hash = this.hashes.get(k1) ?? new Map<string, string>()
        hash.set(a1, a2)
        this.hashes.set(k1, hash)
        return 'recorded'
      }
      case SIGNATURE_LOG_SCRIPTS.read:
        return this.hashes.get(k1)?.get(a1) ?? null
      case SIGNATURE_LOG_SCRIPTS.has:
        return this.hashes.get(k1)?.has(a1) === true ? 1 : 0
      case SIGNATURE_LOG_SCRIPTS.page:
        return ['0', [...(this.hashes.get(k1) ?? new Map<string, string>()).entries()].flat()]
      default:
        throw new Error('The fake store does not know this script.')
    }
  }
}

type Calls = { limits: string[]; quotes: VaultBuyRequest[]; approverAt: bigint[]; simulations: number; relayed: unknown[] }

function harness(over: Partial<{ block: typeof BLOCK; balance: bigint; route: Hex; clock: bigint }> = {}) {
  const block = over.block ?? BLOCK
  const route = over.route ?? ROUTE
  const routeHash = keccak256(route)
  const redis = new FakeRedis()
  const store: Store = Object.freeze({ redis: redis as unknown as StoreRedis, prefix: 'moi:test:' })
  const calls: Calls = { limits: [], quotes: [], approverAt: [], simulations: 0, relayed: [] }
  const pass = { limit: async (id: string) => (calls.limits.push(id), { success: true, limit: 12, remaining: 11, reset: 0, pending: Promise.resolve() }) }
  const limiters = { client: pass, clientAggregate: pass, clientIpv4Aggregate: pass, identity: pass, gift: pass, send: pass } as unknown as Limiters
  const shared = baseSharedServices({ privy: { verifyIdentityToken: () => Promise.reject(new Error('no sign-in here')) }, limiters, identityHashKey: IDENTITY_KEY })
  const approver = privateKeyToAccount(generatePrivateKey())
  const payer = privateKeyToAccount(generatePrivateKey())
  const claimKey = privateKeyToAccount(generatePrivateKey())
  const log = signatureLog(store)
  const quote = async (request: VaultBuyRequest): Promise<VaultBuyResult> => {
    calls.quotes.push(request)
    const stub = {
      token: NVDAB,
      amountIn: AMOUNT_IN,
      vault: VAULT,
      payer: request.payer,
      builtFor: 'vault',
      vaultRefusal: null,
      block,
      serverOkDeadline: block.timestamp + 300n,
      routerCallData: route,
      routeHash,
      stockOut: STOCK_OUT,
      minStockOut: minStockOutFloor(STOCK_OUT),
      routeDeadline: ROUTE_DEADLINE,
      priceBasis: { quote: { provider: 'binance', token: NVDAB, amountIn: AMOUNT_IN, route: routeHash, stockOut: STOCK_OUT } },
    }
    return { kind: 'quoted', quote: stub as unknown as VaultBuyQuote }
  }
  const serverOkChain = bnbServerOkChain({
    adapter: {
      chainId: 56,
      vault: VAULT,
      rules: bnbChainRules,
      approverAccount: approver,
      reads: {
        chainId: async () => 56,
        approverState: async (_vault, blockNumber) => {
          calls.approverAt.push(blockNumber)
          return { approver: approver.address, epoch: 0n, stopped: false }
        },
      },
    },
    readSecondPrice: async (token, at) => ({ kind: 'price', provider: 'chainlink', token, usd8PerToken: USD8_PER_TOKEN, tokenDecimals: 18, updatedAt: at.timestamp - 600n }),
    readVenue: async () => ({ reviewed: FINGERPRINT, current: FINGERPRINT }),
  })
  const relayer = {
    withRelayerLock: async (fn: (lock: unknown) => Promise<unknown>) => ({ ran: true, value: await fn({}), lost: false }),
    relayBuy: async (_lock: unknown, buy: { buy: { amountIn: bigint } }) => {
      calls.relayed.push(buy)
      return { kind: 'sent', hash: `0x${'ab'.repeat(32)}`, blockNumber: block.number + 3n, bought: { giftId: 9n, amountIn: buy.buy.amountIn, received: STOCK_OUT }, reused: false }
    },
  }
  const lines: object[] = []
  const deps: BnbBuyDeps = {
    vault: VAULT,
    store,
    limiters,
    shared,
    rules: bnbChainRules,
    payerProof: { payerProofStore: payerProofStore(store), verifyErc1271: async () => false, identityHashKey: IDENTITY_KEY, serverClock: () => over.clock ?? block.timestamp + 2n },
    signatureLog: log,
    reader: { bscUsdBalance: async () => over.balance ?? 5n * AMOUNT_IN, keyUsed: async () => false, permit2Allowance: async () => 0n, permit2Nonce: async () => 42n },
    tokenWatch: { checkToken: async () => 'ok' },
    approver: approver.address,
    quote,
    serverOkChain,
    simulate: async () => {
      calls.simulations += 1
      return { ok: true, blockNumber: block.number, gas: { estimate: 700_000n, limit: 910_000n, used: 690_000n, approveUsed: 46_000n }, giftId: 9n, spent: AMOUNT_IN, received: STOCK_OUT, remainder: 0n, stockToVault: STOCK_OUT }
    },
    relayer: relayer as unknown as BnbBuyDeps['relayer'],
    log: (line) => lines.push(line),
  }
  return { deps, redis, store, calls, approver, payer, claimKey, log, lines }
}

type Harness = ReturnType<typeof harness>

function context(over: Partial<{ cookie: string; country: string | null; region: string }> = {}): RouteContext {
  const headers = new Headers()
  const country = over.country === undefined ? 'IN' : over.country
  if (country !== null) headers.set('x-vercel-ip-country', country)
  if (over.region !== undefined) headers.set('x-vercel-ip-country-region', over.region)
  const request = new Request('https://moi.example/api/bnb/buy-quote', { method: 'POST', headers: over.cookie === undefined ? {} : { cookie: over.cookie } })
  return { request, meta: { headers, clientIp: '203.0.113.7' } }
}

function outcome(handled: Handled): Record<string, unknown> {
  return ('result' in handled ? handled.result : handled) as Record<string, unknown>
}

const termsOf = (h: Harness, token: Address = NVDAB) => ({
  token,
  slots: 1,
  opensAt: '0',
  expiry: String(BLOCK.timestamp + 7n * 86_400n),
  gateToken: zeroAddress,
  gateMin: '0',
  claimKey: h.claimKey.address,
})

// A challenge answered by the payer's wallet, then a quote body carrying that proof, with the session cookie.
async function signedQuote(h: Harness, path: 'allowance' | 'permit2', token: Address = NVDAB) {
  const challenge = (await handleBnbBuyChallenge(h.deps, { chainId: 56, vault: VAULT, payer: h.payer.address }, context())) as Readonly<{ result: Record<string, unknown>; setCookies: readonly string[] }>
  expect(challenge.result.kind).toBe('challenge')
  const cookie = (challenge.setCookies[0] ?? '').split(';')[0] ?? ''
  const typedData = challenge.result.typedData as Parameters<typeof h.payer.signTypedData>[0] & { message: { nonce: Hex } }
  const body = {
    chainId: 56,
    vault: VAULT,
    payer: h.payer.address,
    terms: termsOf(h, token),
    note: '0x',
    amountIn: AMOUNT_IN.toString(),
    declarationHash: bnbChainRules.declarationHash,
    payerProof: { nonce: typedData.message.nonce, signature: await h.payer.signTypedData(typedData) },
    keyProof: await h.claimKey.signTypedData(keyProofTypedData(moiDomain(56, VAULT), h.payer.address)),
    path,
  }
  return { body, cookie }
}

async function order(h: Harness, path: 'allowance' | 'permit2') {
  const { body, cookie } = await signedQuote(h, path)
  return outcome(await handleBnbBuyQuote(h.deps, body, context({ cookie })))
}

function purchaseOf(h: Harness, reply: Record<string, unknown>, route: Hex = ROUTE_HASH): Purchase {
  const t = termsOf(h)
  const terms = { ...t, opensAt: BigInt(t.opensAt), expiry: BigInt(t.expiry), gateMin: 0n }
  return { payer: h.payer.address, terms: termsHash(terms, '0x'), amountIn: AMOUNT_IN, minStockOut: reply.minStockOut as bigint, route, deadline: reply.deadline as bigint }
}

async function relayBody(h: Harness, reply: Record<string, unknown>, over: Partial<{ routeHash: Hex; serverOk: Hex; minStockOut: bigint }> = {}) {
  return {
    chainId: 56,
    vault: VAULT,
    terms: termsOf(h),
    note: '0x',
    keyProof: await h.claimKey.signTypedData(keyProofTypedData(moiDomain(56, VAULT), h.payer.address)),
    buy: { payer: h.payer.address, amountIn: AMOUNT_IN.toString(), minStockOut: String(over.minStockOut ?? reply.minStockOut), deadline: String(reply.deadline) },
    routeHash: over.routeHash ?? ROUTE_HASH,
    permitNonce: '42',
    permitSignature: await h.payer.signTypedData(reply.typedData as Parameters<typeof h.payer.signTypedData>[0]),
    serverOk: over.serverOk ?? reply.serverOk,
  }
}

describe('the BNB purchase routes', () => {
  it('buy-quote refuses SPYB and QQQB', async () => {
    for (const token of [SPYB, QQQB]) {
      const h = harness()
      const { body, cookie } = await signedQuote(h, 'permit2', token)
      expect(outcome(await handleBnbBuyQuote(h.deps, body, context({ cookie })))).toEqual({ kind: 'refused', code: 'quote:no_independent_price' })
      expect(h.calls.quotes).toEqual([])
      expect(h.calls.approverAt).toEqual([])
    }
  })

  it('buy-quote refuses without a session cookie', async () => {
    const h = harness()
    const { body } = await signedQuote(h, 'permit2')
    for (const cookie of [undefined, 'moi_buy_session=not-one-moi-issued', 'other=1']) {
      const reply = outcome(await handleBnbBuyQuote(h.deps, body, context(cookie === undefined ? {} : { cookie })))
      expect(reply).toEqual({ kind: 'refused', code: 'no_buy_session' })
    }
    expect(h.calls.quotes).toEqual([])
  })

  it("buy-quote signs ServerOk at the quote's own block", async () => {
    const h = harness()
    const reply = await order(h, 'permit2')
    expect(reply).toMatchObject({ kind: 'order', path: 'permit2', block: BLOCK.number, deadline: BLOCK.timestamp + 300n, amountIn: AMOUNT_IN, stockOut: STOCK_OUT, routeHash: ROUTE_HASH })
    // The approver in effect was read at the quote's block and no other, and the ServerOk covers that block's route.
    expect(h.calls.approverAt).toEqual([BLOCK.number])
    const signer = await recoverStrict(serverOkDigest(moiDomain(56, VAULT), purchaseOf(h, reply)), reply.serverOk)
    expect(signer).toBe(h.approver.address)
    const entries = await h.log.entriesFor(56, VAULT)
    expect(entries).toHaveLength(1)
    expect(entries).toMatchObject([{ blockNumber: BLOCK.number, blockTimestamp: BLOCK.timestamp, deadline: BLOCK.timestamp + 300n, route: ROUTE_HASH, quote: { provider: 'binance', stockOut: STOCK_OUT } }])
    const key = routeBytesKey(h.store, VAULT, ROUTE_HASH)
    expect(h.redis.strings.get(key)).toBe(ROUTE)
    expect(h.redis.expiries.get(key)).toBe(ROUTE_BYTES_TTL_SECONDS)
    expect(h.calls.simulations).toBe(0)
  })

  it('BNB buy-quote refuses the allowance path', async () => {
    const h = harness()
    const { body, cookie } = await signedQuote(h, 'allowance')
    expect(outcome(await handleBnbBuyQuote(h.deps, body, context({ cookie })))).toEqual({ kind: 'refused', code: 'quote:bad_request' })
    // Refused before Moi read the chain, asked Binance, signed, stored or tried anything for it.
    expect(h.calls.quotes).toEqual([])
    expect(h.calls.approverAt).toEqual([])
    expect(h.calls.simulations).toBe(0)
    expect(await h.log.entriesFor(56, VAULT)).toEqual([])
    expect(h.redis.strings.has(routeBytesKey(h.store, VAULT, ROUTE_HASH))).toBe(false)
    expect(h.lines).toContainEqual(expect.objectContaining({ event: 'bnb_buy_quote', outcome: 'refused', code: 'quote:bad_request', path: 'allowance' }))
    // Any other path is a body the route cannot read at all.
    for (const path of ['two_transactions', 'PERMIT2', '']) {
      expect(outcome(await handleBnbBuyQuote(h.deps, { ...body, path }, context({ cookie })))).toEqual({ kind: 'refused', code: 'bad_request' })
    }
    // The same request on the Permit2 path goes through.
    expect(outcome(await handleBnbBuyQuote(h.deps, { ...body, path: 'permit2' }, context({ cookie })))).toMatchObject({ kind: 'order', path: 'permit2' })
  })

  it('buy-quote checks the route again against the signed deadline', async () => {
    // The route's bytes end at ROUTE_DEADLINE; a quote block this late gives a ServerOk that runs past them.
    const late = Object.freeze({ number: BLOCK.number + 700n, timestamp: ROUTE_DEADLINE - 200n })
    const h = harness({ block: late })
    expect(await order(h, 'permit2')).toEqual({ kind: 'refused', code: 'quote:route_refused' })
    const [entry] = (await h.log.entriesFor(56, VAULT)) as ReadonlyArray<{ deadline: bigint }>
    expect(entry?.deadline).toBe(late.timestamp + 300n)
    expect(entry !== undefined && entry.deadline > ROUTE_DEADLINE).toBe(true)
    expect(h.redis.strings.has(routeBytesKey(h.store, VAULT, ROUTE_HASH))).toBe(false)
    expect(h.calls.simulations).toBe(0)
    expect(h.lines).toContainEqual(expect.objectContaining({ event: 'bnb_buy_quote', code: 'quote:route_refused', detail: 'deadline_too_early' }))
  })

  it('a BNB quote older than 60 s refuses quote:stale_block', async () => {
    expect(QUOTE_BLOCK_MAX_AGE_SECONDS).toBe(60n)
    const late = harness({ clock: BLOCK.timestamp + 61n })
    expect(await order(late, 'permit2')).toEqual({ kind: 'refused', code: 'quote:stale_block' })
    // Refused before Moi signed or stored anything for it.
    expect(late.calls.approverAt).toEqual([])
    expect(await late.log.entriesFor(56, VAULT)).toEqual([])
    expect(late.redis.strings.has(routeBytesKey(late.store, VAULT, ROUTE_HASH))).toBe(false)
    expect(late.lines).toContainEqual(expect.objectContaining({ event: 'bnb_buy_quote', code: 'quote:stale_block', block: BLOCK.number.toString() }))
    // A block exactly 60 seconds old is still recent enough.
    expect(await order(harness({ clock: BLOCK.timestamp + 60n }), 'permit2')).toMatchObject({ kind: 'order', block: BLOCK.number })
  })

  it('buy-quote never returns the route bytes', async () => {
    const h = harness()
    const tail = ROUTE.slice(10)
    const signed = await order(h, 'permit2')
    expect(signed).toMatchObject({ kind: 'order', path: 'permit2', nonce: 42n, permit2Allowance: { needed: AMOUNT_IN, current: 0n } })
    expect((signed.typedData as { message: { witness: { route: Hex } } }).message.witness.route).toBe(ROUTE_HASH)
    expect(toJson(signed)).not.toContain(tail)
    expect(Object.keys(signed)).not.toContain('routerCallData')
  })

  it('buy-relay refuses an unknown or expired routeHash', async () => {
    const h = harness()
    const reply = await order(h, 'permit2')
    const key = routeBytesKey(h.store, VAULT, ROUTE_HASH)
    h.redis.strings.delete(key)
    expect(outcome(await handleBnbBuyRelay(h.deps, await relayBody(h, reply), context()))).toEqual({ kind: 'refused', code: 'route_expired' })

    // A route hash whose ServerOk Moi did log, but whose bytes this server never held.
    const unknown = keccak256('0x1234')
    const purchase = purchaseOf(h, reply, unknown)
    const serverOk = await h.approver.signTypedData(serverOkTypedData(moiDomain(56, VAULT), purchase))
    const [entry] = (await h.log.entriesFor(56, VAULT)) as Array<Parameters<typeof h.log.record>[0]>
    if (entry === undefined) throw new Error('The quote logged no ServerOk.')
    expect(await h.log.record({ ...entry, route: unknown, digest: serverOkDigest(moiDomain(56, VAULT), purchase), signatureHash: keccak256(serverOk) })).toBe('recorded')
    expect(outcome(await handleBnbBuyRelay(h.deps, await relayBody(h, reply, { routeHash: unknown, serverOk }), context()))).toEqual({ kind: 'refused', code: 'route_expired' })

    // Bytes under the hash that are not the bytes it names are never sent.
    h.redis.strings.set(key, `${ROUTE}00`)
    expect(outcome(await handleBnbBuyRelay(h.deps, await relayBody(h, reply), context()))).toEqual({ kind: 'refused', code: 'store_unavailable' })
    expect(h.calls.relayed).toEqual([])

    h.redis.strings.set(key, ROUTE)
    expect(outcome(await handleBnbBuyRelay(h.deps, await relayBody(h, reply), context()))).toMatchObject({ kind: 'sent', bought: { giftId: 9n } })
    expect(h.calls.relayed).toMatchObject([{ routerCallData: ROUTE, permitNonce: 42n }])
  })

  it("buy-relay refuses a ServerOk not in Moi's log", async () => {
    const h = harness()
    const reply = await order(h, 'permit2')
    // Signed by the vault's own approver, but for a looser minimum Moi never approved or logged.
    const looser = (reply.minStockOut as bigint) - 1_000n
    const unlogged = await h.approver.signTypedData(serverOkTypedData(moiDomain(56, VAULT), { ...purchaseOf(h, reply), minStockOut: looser }))
    expect(outcome(await handleBnbBuyRelay(h.deps, await relayBody(h, reply, { minStockOut: looser, serverOk: unlogged }), context()))).toEqual({ kind: 'refused', code: 'not_approved' })
    // The logged purchase, but a signature from some other key.
    const stranger = await privateKeyToAccount(generatePrivateKey()).signTypedData(serverOkTypedData(moiDomain(56, VAULT), purchaseOf(h, reply)))
    expect(outcome(await handleBnbBuyRelay(h.deps, await relayBody(h, reply, { serverOk: stranger }), context()))).toEqual({ kind: 'refused', code: 'not_approved' })
    expect(h.calls.relayed).toEqual([])
  })

  it('a permit2 quote refuses route bytes over 8,192', async () => {
    // Trading-function bytes of exactly the cap, and one byte over it.
    const longest = `0xad43f73d${'00'.repeat(PERMIT2_ROUTE_MAX_BYTES - 4)}` as Hex
    const tooLong = `${longest}00` as Hex
    // The cap is the relayer's own: it builds a purchase with the longest bytes and refuses one byte more.
    const signer = privateKeyToAccount(generatePrivateKey())
    const sig = await signer.signMessage({ message: 'a strict signature' })
    const relayed = {
      terms: { token: NVDAB, slots: 1, opensAt: 0n, expiry: BLOCK.timestamp + 86_400n, gateToken: zeroAddress, gateMin: 0n, claimKey: signer.address },
      note: '0x' as Hex,
      keyProof: sig,
      buy: { payer: signer.address, amountIn: AMOUNT_IN, minStockOut: 1n, deadline: BLOCK.timestamp + 300n },
      permitNonce: 42n,
      permitSignature: sig,
      serverOk: sig,
    }
    expect(() => buyAndGiftCallData({ ...relayed, routerCallData: longest })).not.toThrow()
    expect(() => buyAndGiftCallData({ ...relayed, routerCallData: tooLong })).toThrow(RangeError)

    const h = harness({ route: tooLong })
    expect(await order(h, 'permit2')).toEqual({ kind: 'refused', code: 'quote:route_too_long' })
    // Refused before Moi signed anything for it.
    expect(await h.log.entriesFor(56, VAULT)).toEqual([])
    expect(await order(harness({ route: longest }), 'permit2')).toEqual({ kind: 'refused', code: 'quote:route_refused' })
  })

  it('every buy route refuses a blocked or missing country', async () => {
    const h = harness()
    const { body } = await signedQuote(h, 'permit2')
    h.calls.limits.length = 0
    const places = [{ country: 'US' }, { country: 'SG' }, { country: null }, { country: 'UA', region: '43' }, { country: 'UA' }, { country: 'XX' }]
    const routes = [
      (ctx: RouteContext) => handleBnbBuyChallenge(h.deps, { chainId: 56, vault: VAULT, payer: h.payer.address }, ctx),
      (ctx: RouteContext) => handleBnbBuyQuote(h.deps, body, ctx),
      (ctx: RouteContext) => handleBnbBuyRelay(h.deps, body, ctx),
    ]
    for (const route of routes) {
      for (const place of places) expect(outcome(await route(context(place)))).toEqual({ kind: 'refused', code: 'blocked_place' })
    }
    expect(h.calls.limits).toEqual([])
    expect(h.calls.quotes).toEqual([])
  })
})
