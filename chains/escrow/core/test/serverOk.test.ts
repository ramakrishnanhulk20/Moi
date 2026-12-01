// Not covered here: a live chain, a real Aero or Binance quote, a real Chainlink feed, the real venue review store,
// and a real signature log. Fakes answer every read by the contracts serverOk.ts states, while the real serverOk.ts,
// payerProof.ts, gate.ts's region rule, registry.ts and typedData.ts run over them. So this file proves the order of
// the checks, every refusal, the bounds and the freshness rule, what is signed and logged, and the alarm reader's
// matching; chains/base/core/test/escrowBuyQuote.test.ts, chains/bnb/core/test/escrowRouteQuote.test.ts and the
// website's escrow tests in apps/web/test prove the real quote, price and venue readers keep the same contracts.
import { getAddress, keccak256, zeroAddress, type Address, type Hash, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { DROP_CAP_USD8, PERSONAL_GIFT_CAP_USD8 } from '../src/gate.ts'
import { issuePayerProof, type PayerProofStore } from '../src/payerProof.ts'
import { loadBnbEscrowRecord, loadBaseEscrowRecord } from '../src/records.ts'
import {
  decideServerOk,
  DROP_BUY_CAP_USD8,
  findUnloggedPurchases,
  minStockOutFloor,
  NO_INDEPENDENT_PRICE,
  PERSONAL_BUY_CAP_USD8,
  type GiftBoughtEvent,
  type GiftCreatedEvent,
  type SecondPrice,
  type ServerOkChain,
  type ServerOkDeps,
  type ServerOkLogEntry,
  type ServerOkLogLine,
  type ServerOkResult,
  type VenueFingerprint,
  type VenueReading,
} from '../src/serverOk.ts'
import { moiDomain, poolRoute, recoverStrict, routeHash, serverOkDigest, termsHash, type GiftTerms } from '../src/typedData.ts'
import {
  approver,
  BASE,
  BASE_DECLARATION,
  BASE_REGIONS,
  BASE_VAULT,
  BNB,
  BNB_DECLARATION,
  BNB_REGIONS,
  BNB_VAULT,
  claimKey,
  hashKey,
  IN,
  NOW,
  OLD_BASE_VAULT,
  OLD_BNB_VAULT,
} from './fakeAdapter.ts'

const payer = privateKeyToAccount(`0x${'66'.repeat(32)}`)
const thief = privateKeyToAccount(`0x${'99'.repeat(32)}`)
const freshKey = privateKeyToAccount(`0x${'45'.repeat(32)}`)
const SESSION = 'sess_Ab3dEf6hIj9kLm2nOp5qRs8t'
const STRANGER_SESSION = 'sess_Zz9yXw8vUt7sRq6pOn5mLk4j'
const LATEST = 9_000n
const BASE_STOCK = loadBaseEscrowRecord().tokens[0] as Address
const BNB_TOKENS = loadBnbEscrowRecord().tokens
// The nine bStocks in the deploy script's order: AAPLB, NVDAB, TSLAB, MSFTB, AMZNB, GOOGLB, METAB, SPYB, QQQB.
const SPYB = getAddress('0x7138b48df7D98D7e3cc221BfE7192D0a178182D8')
const QQQB = getAddress('0x205812CdBed920aFf76C6580abD681a46D11efc7')
const POOL = getAddress('0x00000000000000000000000000000000000a0e00')
const ROUTER = getAddress('0xb300000b72deaeb607a12d5f54773d1c19c7028d')
const BASE_ROUTE = poolRoute(10)
const BNB_ROUTE = routeHash(`0xad43f73d${'00'.repeat(160)}`)
const PRICE_USD8 = 20_000_000_000n
const DAY = 86_400n
const HOUR = 3_600n

type World = {
  chainId: number
  vault: Address
  token: Address
  route: Hex
  slots: number
  amountIn: bigint
  payDecimals: number
  rpcChainId: number
  blockTime: bigint
  serverNow: bigint
  approverInEffect: Address
  stopped: boolean
  venue: VenueReading
  quoteProvider: string
  feePpm: bigint
  quoteOut?: bigint
  quoteOver?: Record<string, unknown>
  usd8PerToken: bigint
  priceUpdatedAt: bigint
  price?: SecondPrice | Record<string, unknown>
  failOn?: string
  signer?: (args: Parameters<typeof approver.signTypedData>[0]) => Promise<Hex>
  reads: string[]
  signedCount: number
  logged: ServerOkLogEntry[]
  logDown?: boolean
  lines: ServerOkLogLine[]
  store: MapStore
}

class MapStore implements PayerProofStore {
  readonly records = new Map<string, string>()
  down = false
  putNew = async (key: string, value: string) => {
    if (this.down) return 'store_unavailable' as const
    this.records.set(key, value)
    return 'stored' as const
  }
  take = async (key: string) => {
    if (this.down) return 'store_unavailable' as const
    const value = this.records.get(key) ?? null
    this.records.delete(key)
    return value
  }
}

const venueAt = (over: Partial<VenueFingerprint> = {}): VenueFingerprint => ({
  venue: POOL,
  codeHash: `0x${'aa'.repeat(32)}`,
  settingsHash: `0x${'bb'.repeat(32)}`,
  feePpm: 218,
  ...over,
})

function world(over: Partial<World> = {}): World {
  return {
    chainId: BASE,
    vault: BASE_VAULT,
    token: BASE_STOCK,
    route: BASE_ROUTE,
    slots: 1,
    amountIn: 50_000_000n,
    payDecimals: 6,
    rpcChainId: BASE,
    blockTime: NOW,
    serverNow: NOW,
    approverInEffect: approver.address,
    stopped: false,
    venue: { reviewed: venueAt(), current: venueAt() },
    quoteProvider: 'aero',
    feePpm: 300n,
    usd8PerToken: PRICE_USD8,
    priceUpdatedAt: NOW - HOUR,
    reads: [],
    signedCount: 0,
    logged: [],
    lines: [],
    store: new MapStore(),
    ...over,
  }
}

function bnbWorld(over: Partial<World> = {}): World {
  return world({
    chainId: BNB,
    vault: BNB_VAULT,
    token: BNB_TOKENS[0] as Address,
    route: BNB_ROUTE,
    amountIn: 50n * 10n ** 18n,
    payDecimals: 18,
    rpcChainId: BNB,
    quoteProvider: 'binance',
    feePpm: 0n,
    venue: { reviewed: venueAt({ venue: ROUTER, feePpm: undefined }), current: venueAt({ venue: ROUTER, feePpm: undefined }) },
    ...over,
  })
}

/** What `amountIn` buys at the second price, less the venue's fee: what the fake venue quotes. */
function expectedOut(w: World, amountIn = w.amountIn): bigint {
  if (w.quoteOut !== undefined) return w.quoteOut
  const gross = (amountIn * 100_000_000n * 10n ** 18n) / (10n ** BigInt(w.payDecimals) * w.usd8PerToken)
  return (gross * (1_000_000n - w.feePpm)) / 1_000_000n
}

function chainOf(w: World): ServerOkChain {
  const read = async <T>(name: string, answer: () => T): Promise<T> => {
    w.reads.push(name)
    await Promise.resolve()
    if (w.failOn === name) throw new Error('HTTP request failed. Status: 429')
    return answer()
  }
  return {
    chainId: w.chainId,
    vault: w.vault,
    rules: w.chainId === BNB ? { regions: BNB_REGIONS, declarationHash: BNB_DECLARATION } : { regions: BASE_REGIONS, declarationHash: BASE_DECLARATION },
    approverAccount: {
      address: approver.address,
      signTypedData: (async (args: Parameters<typeof approver.signTypedData>[0]) => {
        w.signedCount += 1
        return (w.signer ?? approver.signTypedData)(args)
      }) as typeof approver.signTypedData,
    },
    reads: {
      chainId: () => read('chainId', () => w.rpcChainId),
      latestBlock: () => read('latestBlock', () => ({ number: LATEST, timestamp: w.blockTime })),
      approverState: () => read('approverState', () => ({ approver: w.approverInEffect, epoch: 3n, stopped: w.stopped })),
    },
    readVenue: () => read('readVenue', () => w.venue),
    quoteTrade: (q) =>
      read('quoteTrade', () => ({ provider: w.quoteProvider, token: q.token, amountIn: q.amountIn, route: q.route, stockOut: expectedOut(w, q.amountIn), ...w.quoteOver }) as never),
    readSecondPrice: (token) =>
      read(
        'readSecondPrice',
        () => (w.price ?? { kind: 'price', provider: 'chainlink', token, usd8PerToken: w.usd8PerToken, tokenDecimals: 18, updatedAt: w.priceUpdatedAt }) as never,
      ),
  }
}

const RAW_COUNTRY = /^[A-Za-z]{2}$/
const RAW_REGION = /^[A-Za-z0-9]{1,3}$/

function depsOf(w: World, chains: readonly ServerOkChain[] = [chainOf(w)]): ServerOkDeps {
  return {
    platformCountry: (headers) => {
      const code = (value: string | null, raw: RegExp) => (value !== null && raw.test(value) ? value.toUpperCase() : null)
      return { country: code(headers.get('x-vercel-ip-country'), RAW_COUNTRY), region: code(headers.get('x-vercel-ip-country-region'), RAW_REGION) }
    },
    failureKind: (error) => (error instanceof Error ? error.constructor.name : 'unknown'),
    payerProofStore: w.store,
    verifyErc1271: async () => false,
    identityHashKey: hashKey,
    serverClock: () => w.serverNow,
    chains,
    signatureLog: {
      record: async (entry) => {
        if (w.logDown === true) return 'store_unavailable'
        w.logged.push(entry)
        return 'recorded'
      },
    },
    log: (line) => w.lines.push(line),
  }
}

type ProofFor = Readonly<{ signer?: typeof payer; payer?: Address; session?: string; chainId?: number; vault?: Address }>

async function proofFor(w: World, p: ProofFor = {}) {
  const signer = p.signer ?? payer
  const typed = await issuePayerProof(depsOf(w), {
    chainId: p.chainId ?? w.chainId,
    vault: p.vault ?? w.vault,
    payer: p.payer ?? signer.address,
    session: p.session ?? SESSION,
  })
  if (typeof typed === 'string') throw new Error(`no challenge: ${typed}`)
  return { nonce: typed.message.nonce, signature: await signer.signTypedData(typed) }
}

const EXPIRY = NOW + 30n * DAY

function termsOf(w: World, over: Partial<Record<string, unknown>> = {}) {
  return { token: w.token, slots: w.slots, opensAt: '0', expiry: String(EXPIRY), gateToken: zeroAddress, gateMin: '0', claimKey: claimKey.address, ...over }
}

function giftTerms(w: World, key: Address = claimKey.address): GiftTerms {
  return { token: w.token, slots: w.slots, opensAt: 0n, expiry: EXPIRY, gateToken: zeroAddress, gateMin: 0n, claimKey: key }
}

function bodyOf(w: World, over: Record<string, unknown> = {}) {
  return {
    chainId: w.chainId,
    vault: w.vault,
    payer: payer.address,
    terms: termsOf(w),
    note: '0x',
    amountIn: String(w.amountIn),
    minStockOut: String(minStockOutFloor(expectedOut(w))),
    route: w.route,
    declarationHash: w.chainId === BNB ? BNB_DECLARATION : BASE_DECLARATION,
    ...over,
  }
}

async function run(w: World, over: Record<string, unknown> = {}, meta: Readonly<{ session?: string; headers?: Headers }> = {}) {
  const proof = 'payerProof' in over ? {} : { payerProof: await proofFor(w) }
  const body = { ...bodyOf(w), ...proof, ...over }
  return decideServerOk({ body, session: meta.session ?? SESSION, headers: meta.headers ?? IN }, depsOf(w))
}

const refusedWith = (code: string) => ({ kind: 'refused', code })
const lastLine = (w: World) => w.lines.at(-1)

/** The purchase a default request in `w` asks for, as the vault will check its ServerOk. */
const purchaseOf = (w: World) => ({
  payer: payer.address,
  terms: termsHash(giftTerms(w), '0x'),
  amountIn: w.amountIn,
  minStockOut: minStockOutFloor(expectedOut(w)),
  route: w.route,
  deadline: w.blockTime + 300n,
})

async function signed(w: World, over: Record<string, unknown> = {}) {
  const result = await run(w, over)
  if (result.kind !== 'signed') throw new Error(`refused: ${result.code} (${lastLine(w)?.detail ?? ''})`)
  return result
}

describe('decideServerOk: a ServerOk that is signed', () => {
  it('is signed by the approver over exactly (payer, termsHash, amountIn, minStockOut, route, deadline), 300 s past block time', async () => {
    const w = world()
    const result = await signed(w)
    expect(Object.keys(result).sort()).toEqual(['deadline', 'kind', 'route', 'serverOk'])
    expect(result).toMatchObject({ deadline: NOW + 300n, route: BASE_ROUTE })
    expect(await recoverStrict(serverOkDigest(moiDomain(BASE, BASE_VAULT), purchaseOf(w)), result.serverOk)).toBe(approver.address)
    // Any field changed by one unit is another purchase, which this signature does not cover.
    const changed = { ...purchaseOf(w), minStockOut: purchaseOf(w).minStockOut - 1n }
    expect(await recoverStrict(serverOkDigest(moiDomain(BASE, BASE_VAULT), changed), result.serverOk)).not.toBe(approver.address)
  })

  it('logs the signature with everything it covered before it leaves; the request line holds no session, signature or proof', async () => {
    const w = world()
    const proof = await proofFor(w)
    const result = await signed(w, { payerProof: proof })
    if (result.kind !== 'signed') return
    const [entry] = w.logged
    expect(w.logged).toHaveLength(1)
    expect(entry).toMatchObject({
      chainId: BASE,
      vault: BASE_VAULT,
      approver: approver.address,
      signatureHash: keccak256(result.serverOk),
      payer: payer.address,
      terms: termsHash(giftTerms(w), '0x'),
      token: BASE_STOCK,
      slots: 1,
      claimKey: claimKey.address,
      noteHash: keccak256('0x'),
      amountIn: w.amountIn,
      minStockOut: minStockOutFloor(expectedOut(w)),
      route: BASE_ROUTE,
      deadline: NOW + 300n,
      blockNumber: LATEST,
      blockTimestamp: NOW,
      signedAt: NOW,
      quote: { provider: 'aero', stockOut: expectedOut(w) },
      secondPrice: { provider: 'chainlink', usd8PerToken: PRICE_USD8, tokenDecimals: 18, updatedAt: NOW - HOUR, basis: 'within_24h' },
      venue: venueAt(),
    })
    expect(entry?.digest).toBe(serverOkDigest(moiDomain(BASE, BASE_VAULT), purchaseOf(w)))
    expect(w.lines).toEqual([
      { event: 'server_ok_signed', chainId: BASE, vault: BASE_VAULT, blockNumber: String(LATEST), deadline: String(NOW + 300n), digest: entry?.digest },
    ])
    const written = JSON.stringify(w.lines)
    for (const secret of [SESSION, result.serverOk, proof.signature, proof.nonce]) expect(written).not.toContain(secret)
  })

  it("signs on BNB Chain too, in BSC-USD's 18 decimals, under BNB Chain's own rules and Binance as the trade's provider", async () => {
    const w = bnbWorld()
    const result = await signed(w)
    expect(result).toMatchObject({ deadline: NOW + 300n, route: BNB_ROUTE })
    expect(w.logged[0]).toMatchObject({ chainId: BNB, vault: BNB_VAULT, quote: { provider: 'binance' } })
  })
})

describe('decideServerOk: the vault', () => {
  it.each([
    ['old_vault', "Base's old vault", BASE, OLD_BASE_VAULT],
    ['old_vault', "BNB Chain's old vault", BNB, OLD_BNB_VAULT],
    ['unknown_vault', 'an address that is no Moi vault', BASE, getAddress('0x00000000000000000000000000000000000c0ffe')],
    ['unknown_vault', "the Base vault's address named on BNB Chain", BNB, BASE_VAULT],
  ])('%s: %s, before the proof is used or anything is read', async (code, _, chainId, vault) => {
    const w = world()
    const proof = await proofFor(w)
    expect(await run(w, { chainId, vault, payerProof: proof })).toEqual(refusedWith(code))
    expect(w.store.records.size).toBe(1)
    expect(w.reads).toEqual([])
    expect(w.signedCount).toBe(0)
  })

  it('bad_request: a version 3 vault this server does not serve', async () => {
    const w = world()
    expect(await run(w, { chainId: BNB, vault: BNB_VAULT, declarationHash: BNB_DECLARATION })).toEqual(refusedWith('bad_request'))
    expect(lastLine(w)?.detail).toBe('network_not_served')
  })
})

describe('decideServerOk: the payer proof (V3-C88)', () => {
  it('payer_not_proven: no proof, and nothing is read or signed', async () => {
    const w = world()
    expect(await run(w, { payerProof: undefined })).toEqual(refusedWith('payer_not_proven'))
    expect(lastLine(w)?.detail).toBe('no_proof')
    expect(w.reads).toEqual([])
    expect(w.signedCount).toBe(0)
  })

  it('payer_not_proven: a proof used once already, so one proof gets one ServerOk', async () => {
    const w = world()
    const proof = await proofFor(w)
    expect((await run(w, { payerProof: proof })).kind).toBe('signed')
    expect(await run(w, { payerProof: proof })).toEqual(refusedWith('payer_not_proven'))
    expect(lastLine(w)?.detail).toBe('proof_unknown_or_used')
    expect(w.signedCount).toBe(1)
  })

  it.each([
    ['proof_wrong_session', "a phished proof presented in a stranger's session", {}, { session: STRANGER_SESSION }],
    ['proof_wrong_payer', 'a proof one wallet signed, asked for as another payer', { signer: thief }, {}],
    ['proof_wrong_vault', 'a proof for the BNB vault', { chainId: BNB, vault: BNB_VAULT }, {}],
  ])('payer_not_proven (%s): %s, with nothing read or signed', async (detail, _, proofOver, meta) => {
    const w = world()
    const proof = await proofFor(w, proofOver)
    const result = await decideServerOk(
      { body: { ...bodyOf(w), payerProof: proof }, session: (meta as { session?: string }).session ?? SESSION, headers: IN },
      depsOf(w),
    )
    expect(result).toEqual(refusedWith('payer_not_proven'))
    expect(lastLine(w)?.detail).toBe(detail)
    expect(w.reads).toEqual([])
    expect(w.signedCount).toBe(0)
  })

  it("payer_not_proven: a proof whose signature is not the payer's", async () => {
    const w = world()
    const proof = await proofFor(w)
    expect(await run(w, { payerProof: { ...proof, signature: await thief.signMessage({ message: 'hello' }) } })).toEqual(refusedWith('payer_not_proven'))
    expect(lastLine(w)?.detail).toBe('proof_bad_signature')
  })

  it('store_unavailable: the proof store is down', async () => {
    const w = world()
    const proof = await proofFor(w)
    w.store.down = true
    expect(await run(w, { payerProof: proof })).toEqual(refusedWith('store_unavailable'))
  })
})

describe('decideServerOk: the place and the declaration (V3-C26, V3-C49)', () => {
  it.each([
    ['a blocked country', new Headers({ 'x-vercel-ip-country': 'US' })],
    ['a blocked region', new Headers({ 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' })],
    ['a missing region where some regions are blocked', new Headers({ 'x-vercel-ip-country': 'UA' })],
    ['no country at all', new Headers()],
  ])('blocked_place: %s, before the proof is used', async (_, headers) => {
    const w = world()
    const proof = await proofFor(w)
    const result = await decideServerOk({ body: { ...bodyOf(w), payerProof: proof }, session: SESSION, headers }, depsOf(w))
    expect(result).toEqual(refusedWith('blocked_place'))
    expect(w.store.records.size).toBe(1)
  })

  it("each chain is judged on its own list: the Netherlands is refused on BNB Chain and not on Base", async () => {
    const nl = new Headers({ 'x-vercel-ip-country': 'NL' })
    const bnb = bnbWorld()
    expect(await run(bnb, {}, { headers: nl })).toEqual(refusedWith('blocked_place'))
    const base = world()
    expect((await run(base, {}, { headers: nl })).kind).toBe('signed')
  })

  it("declaration_required: another chain's wording, or none", async () => {
    expect(await run(world(), { declarationHash: BNB_DECLARATION })).toEqual(refusedWith('declaration_required'))
    expect(await run(world(), { declarationHash: `0x${'00'.repeat(32)}` })).toEqual(refusedWith('declaration_required'))
  })
})

describe('decideServerOk: the value bounds on amountIn (V3-C47)', () => {
  it('a personal gift buys with at most $100: $100 signs, one raw unit more is over_cap', async () => {
    expect((await run(world({ amountIn: 100_000_000n }))).kind).toBe('signed')
    const over = world({ amountIn: 100_000_001n })
    expect(await run(over)).toEqual(refusedWith('over_cap'))
    expect(lastLine(over)?.detail).toBe('over_personal_cap')
    expect(over.reads).toEqual([])
  })

  it('a drop buys with at most $1,000 and at least $1 a person', async () => {
    expect((await run(world({ slots: 3, amountIn: 1_000_000_000n }))).kind).toBe('signed')
    expect(await run(world({ slots: 3, amountIn: 1_000_000_001n }))).toEqual(refusedWith('over_cap'))
    expect((await run(world({ slots: 500, amountIn: 500_000_000n }))).kind).toBe('signed')
    expect(await run(world({ slots: 500, amountIn: 499_999_999n }))).toEqual(refusedWith('too_little_each'))
  })

  it("the same dollar bounds hold in BSC-USD's 18 decimals", async () => {
    expect((await run(bnbWorld({ amountIn: 100n * 10n ** 18n }))).kind).toBe('signed')
    expect(await run(bnbWorld({ amountIn: 100n * 10n ** 18n + 1n }))).toEqual(refusedWith('over_cap'))
    expect(await run(bnbWorld({ slots: 2, amountIn: 2n * 10n ** 18n - 1n }))).toEqual(refusedWith('too_little_each'))
  })

  it("the buy caps sit 5 percent under the gate's caps, so a bought gift can always be approved", () => {
    expect((PERSONAL_BUY_CAP_USD8 * 105n) / 100n).toBe(PERSONAL_GIFT_CAP_USD8)
    expect((DROP_BUY_CAP_USD8 * 105n) / 100n).toBe(DROP_CAP_USD8)
  })
})

describe('decideServerOk: the second price (V3-C22, V3-C84)', () => {
  // $50 buys 0.25 of a $200 token. 0.2625 is worth exactly 5 percent more and 0.2375 exactly 5 percent less.
  it.each([
    ['5 percent more stock than the second price allows, exactly', 262_500_000_000_000_000n, 'signed'],
    ['one unit past 5 percent more', 262_500_000_000_000_001n, 'price_off'],
    ['5 percent less, exactly', 237_500_000_000_000_000n, 'signed'],
    ['one unit past 5 percent less', 237_499_999_999_999_999n, 'price_off'],
  ])('a quote of %s: %s', async (_, quoteOut, outcome) => {
    const result = await run(world({ quoteOut }))
    expect(result.kind === 'signed' ? 'signed' : result.code).toBe(outcome)
  })

  it("second_price_not_independent: the second price comes from the trade's own provider, on either chain", async () => {
    const base = world()
    base.price = { kind: 'price', provider: 'aero', token: base.token, usd8PerToken: PRICE_USD8, tokenDecimals: 18, updatedAt: NOW - HOUR }
    expect(await run(base)).toEqual(refusedWith('second_price_not_independent'))
    const bnb = bnbWorld()
    bnb.price = { kind: 'price', provider: 'binance', token: bnb.token, usd8PerToken: PRICE_USD8, tokenDecimals: 18, updatedAt: NOW - HOUR }
    expect(await run(bnb)).toEqual(refusedWith('second_price_not_independent'))
    expect(base.signedCount + bnb.signedCount).toBe(0)
  })

  it.each([
    ['no reading for the token', { kind: 'none', detail: 'no feed pinned' }],
    ['a provider id nobody pinned', { kind: 'price', provider: 'chainlink-ish', usd8PerToken: PRICE_USD8, tokenDecimals: 18, updatedAt: NOW - HOUR }],
    ['a price for another token', { kind: 'price', provider: 'chainlink', token: SPYB, usd8PerToken: PRICE_USD8, tokenDecimals: 18, updatedAt: NOW - HOUR }],
    ['a price of zero', { kind: 'price', provider: 'chainlink', usd8PerToken: 0n, tokenDecimals: 18, updatedAt: NOW - HOUR }],
    ['a price dated after the block', { kind: 'price', provider: 'chainlink', usd8PerToken: PRICE_USD8, tokenDecimals: 18, updatedAt: NOW + 1n }],
  ])('second_price_unavailable: %s', async (_, price) => {
    const w = world()
    w.price = { token: w.token, ...price }
    expect(await run(w)).toEqual(refusedWith('second_price_unavailable'))
  })

  it.each([
    ['an hour old, while markets are open', NOW - HOUR, 'within_24h'],
    ["Friday's close, read on Saturday afternoon", NOW - 40n * HOUR, 'closed_market'],
    ["a holiday weekend's close, 89 hours on", NOW - 89n * HOUR, 'closed_market'],
    ['exactly 96 hours old at the deadline', NOW + 300n - 96n * HOUR, 'closed_market'],
  ])('the freshness rule at the deadline: a price %s signs on %s', async (_, updatedAt, basis) => {
    const w = world({ priceUpdatedAt: updatedAt })
    expect((await run(w)).kind).toBe('signed')
    expect(w.logged[0]?.secondPrice.basis).toBe(basis)
  })

  it('second_price_stale: one second past 96 hours old at the deadline, though it was inside them at the block', async () => {
    const w = world({ priceUpdatedAt: NOW + 300n - 96n * HOUR - 1n })
    expect(await run(w)).toEqual(refusedWith('second_price_stale'))
    expect(w.signedCount).toBe(0)
  })

  it('SPYB and QQQB, the last two bStocks, are refused on BNB Chain even with a second price wired in; the other seven sign', async () => {
    expect(BNB_TOKENS.slice(7)).toEqual([SPYB, QQQB])
    expect([...(NO_INDEPENDENT_PRICE.get(BNB) ?? [])]).toEqual([SPYB, QQQB])
    for (const token of [SPYB, QQQB]) {
      const w = bnbWorld({ token })
      expect(await run(w)).toEqual(refusedWith('no_independent_price'))
      expect(w.reads).toEqual([])
    }
    for (const token of BNB_TOKENS.slice(0, 7)) expect((await run(bnbWorld({ token }))).kind).toBe('signed')
  })
})

describe('decideServerOk: the venue (V3-C83)', () => {
  it.each([
    ['its code changed', { reviewed: venueAt(), current: venueAt({ codeHash: `0x${'ac'.repeat(32)}` }) }, 'venue_changed'],
    ['a setting changed', { reviewed: venueAt(), current: venueAt({ settingsHash: `0x${'bc'.repeat(32)}` }) }, 'venue_changed'],
    ['the route now trades in another pool', { reviewed: venueAt(), current: venueAt({ venue: ROUTER }) }, 'venue_changed'],
    ['nobody has reviewed it', { reviewed: null, current: venueAt() }, 'venue_not_reviewed'],
  ])('%s: %s, before any quote is asked for', async (_, venue, code) => {
    const w = world({ venue: venue as VenueReading })
    expect(await run(w)).toEqual(refusedWith(code))
    expect(w.reads).not.toContain('quoteTrade')
    expect(w.signedCount).toBe(0)
  })

  it("Aero's fee moving from 218 to 399 ppm is no venue change, and the 1 percent floor covers a fill at 399 after a quote at 218", async () => {
    const w = world({ venue: { reviewed: venueAt({ feePpm: 218 }), current: venueAt({ feePpm: 399 }) }, feePpm: 218n })
    expect((await run(w)).kind).toBe('signed')
    expect(w.logged[0]?.venue.feePpm).toBe(399)
    const gross = 250_000_000_000_000_000n
    const quotedAt218 = (gross * (1_000_000n - 218n)) / 1_000_000n
    const filledAt399 = (gross * (1_000_000n - 399n)) / 1_000_000n
    const floor = minStockOutFloor(quotedAt218)
    expect(filledAt399).toBeGreaterThanOrEqual(floor)
    expect((quotedAt218 - floor) / (quotedAt218 - filledAt399)).toBeGreaterThanOrEqual(50n)
  })
})

describe('decideServerOk: minStockOut', () => {
  it('min_out_too_loose: one unit below 99 percent of the quote, rounded up; the floor itself signs', async () => {
    const w = world()
    const floor = minStockOutFloor(expectedOut(w))
    expect(floor).toBe((expectedOut(w) * 9_900n + 9_999n) / 10_000n)
    expect(await run(w, { minStockOut: String(floor - 1n) })).toEqual(refusedWith('min_out_too_loose'))
    expect(w.signedCount).toBe(0)
    expect((await run(world(), { minStockOut: String(floor) })).kind).toBe('signed')
  })
})

describe('decideServerOk: the deadline (V3-C89)', () => {
  it('deadline_too_far: a latest block more than 300 s ahead of the server clock; 300 s ahead signs at exactly 10 minutes', async () => {
    const ahead = world({ blockTime: NOW + 301n })
    ahead.priceUpdatedAt = NOW
    expect(await run(ahead)).toEqual(refusedWith('deadline_too_far'))
    expect(ahead.signedCount).toBe(0)
    const atLimit = world({ blockTime: NOW + 300n, priceUpdatedAt: NOW })
    expect(await signed(atLimit)).toMatchObject({ deadline: NOW + 600n })
  })
})

describe('decideServerOk: the approver', () => {
  it("a stopped approver still gets its ServerOk signed, by Ram's pick: a stop shuts claims only", async () => {
    const w = world({ stopped: true })
    expect((await run(w)).kind).toBe('signed')
  })

  it('approver_mismatch: the vault answers to another approver, so nothing is signed', async () => {
    const w = world({ approverInEffect: thief.address })
    expect(await run(w)).toEqual(refusedWith('approver_mismatch'))
    expect(w.signedCount).toBe(0)
  })

  it('bad_signature: a signer that answers v as 0 or 1, or with another key, hands nothing out and logs nothing', async () => {
    const lowV = world({
      signer: async (args) => {
        const sig = await approver.signTypedData(args)
        return `${sig.slice(0, 130)}${sig.endsWith('1b') ? '00' : '01'}` as Hex
      },
    })
    expect(await run(lowV)).toEqual(refusedWith('bad_signature'))
    const other = world({ signer: (args) => thief.signTypedData(args) })
    expect(await run(other)).toEqual(refusedWith('bad_signature'))
    expect([...lowV.logged, ...other.logged]).toEqual([])
  })
})

describe('decideServerOk: failing closed', () => {
  it.each([
    ['chainId', 'upstream_error'],
    ['latestBlock', 'upstream_error'],
    ['approverState', 'upstream_error'],
    ['readVenue', 'upstream_error'],
    ['quoteTrade', 'quote_unavailable'],
    ['readSecondPrice', 'second_price_unavailable'],
  ])('the %s read fails: %s, and nothing is signed', async (failOn, code) => {
    const w = world({ failOn })
    expect(await run(w)).toEqual(refusedWith(code))
    expect(w.signedCount).toBe(0)
    expect(lastLine(w)?.detail).toBe('unexpected_failure: Error')
  })

  it('wrong_chain: the RPC reports another chain', async () => {
    expect(await run(world({ rpcChainId: BNB }))).toEqual(refusedWith('wrong_chain'))
  })

  it.each([
    ['another amount', { amountIn: 1n }],
    ['another route', { route: `0x${'01'.repeat(32)}` }],
    ['another token', { token: SPYB }],
    ['no stock out', { stockOut: 0n }],
    ['a provider id nobody pinned', { provider: 'aerodrome' }],
  ])('quote_unavailable: a quote for %s', async (_, quoteOver) => {
    expect(await run(world({ quoteOver }))).toEqual(refusedWith('quote_unavailable'))
  })

  it('upstream_error: a venue reading that does not parse', async () => {
    expect(await run(world({ venue: { reviewed: venueAt(), current: { venue: 'pool' } } as never }))).toEqual(refusedWith('upstream_error'))
  })

  it('store_unavailable: a signature log that cannot record keeps the ServerOk from leaving', async () => {
    const w = world({ logDown: true })
    const result: ServerOkResult = await run(w)
    expect(result).toEqual(refusedWith('store_unavailable'))
    expect(w.signedCount).toBe(1)
    expect(lastLine(w)?.detail).toBe('signature_log')
  })

  it.each([
    ['an unknown field', { extra: 1 }],
    ['a zero payer', { payer: zeroAddress }],
    ['a payer with a wrong checksum', { payer: payer.address.replace(/[a-f]/, (c) => c.toUpperCase()) }],
    ['a zero claim key', { terms: { ...termsOf(world()), claimKey: zeroAddress } }],
    ['a note over 512 bytes', { note: `0x${'ab'.repeat(513)}` }],
    ['an amount of zero', { amountIn: '0' }],
    ['a short route', { route: '0x1234' }],
  ])('bad_request: %s', async (_, over) => {
    const w = world()
    expect(await run(w, over)).toEqual(refusedWith('bad_request'))
    expect(w.reads).toEqual([])
  })
})

describe('findUnloggedPurchases: the stolen-key alarm (V3-C86)', () => {
  const TX: Hash = `0x${'cd'.repeat(32)}`

  function eventsFor(entry: ServerOkLogEntry, over: Partial<GiftBoughtEvent> = {}, created: Partial<GiftCreatedEvent> = {}) {
    const bought: GiftBoughtEvent = {
      giftId: 7n,
      payer: entry.payer,
      amountIn: entry.amountIn,
      received: entry.minStockOut,
      transactionHash: TX,
      blockNumber: entry.blockNumber + 3n,
      blockTimestamp: entry.blockTimestamp + 6n,
      ...over,
    }
    const gift: GiftCreatedEvent = {
      giftId: bought.giftId,
      token: entry.token,
      sender: entry.payer,
      claimKey: entry.claimKey,
      slots: entry.slots,
      opensAt: entry.opensAt,
      expiry: entry.expiry,
      gateToken: entry.gateToken,
      gateMin: entry.gateMin,
      transactionHash: bought.transactionHash,
      ...created,
    }
    return { bought, gift }
  }

  async function loggedEntry(): Promise<ServerOkLogEntry> {
    const w = world()
    await signed(w)
    const [entry] = w.logged
    if (entry === undefined) throw new Error('nothing was logged')
    return entry
  }

  const scan = (bought: GiftBoughtEvent[], created: GiftCreatedEvent[], signedEntries: ServerOkLogEntry[], vault: Address = BASE_VAULT) =>
    findUnloggedPurchases({ chainId: BASE, vault, bought, created, signed: signedEntries })

  it('a purchase Moi signed and logged raises no alarm, and neither does a partial fill that spent less', async () => {
    const entry = await loggedEntry()
    const { bought, gift } = eventsFor(entry)
    expect(scan([bought], [gift], [entry])).toEqual([])
    const partial = eventsFor(entry, { amountIn: entry.amountIn - 1n })
    expect(scan([partial.bought], [partial.gift], [entry])).toEqual([])
  })

  it("not_logged: a purchase made with a ServerOk the approver key signed outside Moi's server is listed", async () => {
    const entry = await loggedEntry()
    // The holder of the stolen key buys for itself under a fresh claim key, with a minimum of 1; the server never
    // saw that ServerOk, so nothing in the log names its claim key.
    const stolen = eventsFor(
      { ...entry, payer: thief.address, claimKey: freshKey.address, amountIn: 90_000_000n, minStockOut: 1n },
      { giftId: 8n, transactionHash: `0x${'ef'.repeat(32)}` },
    )
    const honest = eventsFor(entry)
    expect(scan([honest.bought, stolen.bought], [honest.gift, stolen.gift], [entry])).toEqual([
      { giftId: 8n, transactionHash: `0x${'ef'.repeat(32)}`, payer: thief.address, amountIn: 90_000_000n, reason: 'not_logged' },
    ])
  })

  it.each([
    ['another payer', { payer: thief.address }, {}],
    ['more spent than it allowed', { amountIn: 50_000_001n }, {}],
    ['less received than its minimum', { received: 1n }, {}],
    ['a block after its deadline', { blockTimestamp: NOW + 301n }, {}],
    ['a block more than 10 minutes before its deadline', { blockTimestamp: NOW - 301n }, {}],
    ['another token', {}, { token: SPYB }],
    ['more slots', {}, { slots: 2 }],
    ['a later expiry', {}, { expiry: EXPIRY + 1n }],
    ['a gift sender other than the payer', {}, { sender: thief.address }],
  ])('logged_terms_differ: a logged claim key with %s is listed', async (_, bought, created) => {
    const entry = await loggedEntry()
    const events = eventsFor(entry, bought, created)
    expect(scan([events.bought], [events.gift], [entry]).map((u) => u.reason)).toEqual(['logged_terms_differ'])
  })

  it('no_gift_created, duplicate_event and malformed_event are listed, never cleared', async () => {
    const entry = await loggedEntry()
    const { bought, gift } = eventsFor(entry)
    expect(scan([bought], [], [entry]).map((u) => u.reason)).toEqual(['no_gift_created'])
    expect(scan([bought], [{ ...gift, transactionHash: `0x${'01'.repeat(32)}` }], [entry]).map((u) => u.reason)).toEqual(['no_gift_created'])
    expect(scan([bought, bought], [gift], [entry]).map((u) => u.reason)).toEqual(['duplicate_event'])
    expect(scan([{ ...bought, payer: 'nobody' as Address }], [gift], [entry]).map((u) => u.reason)).toEqual(['malformed_event'])
  })

  it('one logged ServerOk clears one purchase, and an entry for another vault clears nothing', async () => {
    const entry = await loggedEntry()
    const first = eventsFor(entry)
    const second = eventsFor(entry, { giftId: 9n, transactionHash: `0x${'02'.repeat(32)}` })
    expect(scan([first.bought, second.bought], [first.gift, second.gift], [entry]).map((u) => [u.giftId, u.reason])).toEqual([
      [9n, 'logged_terms_differ'],
    ])
    expect(scan([first.bought], [first.gift], [{ ...entry, vault: OLD_BASE_VAULT }]).map((u) => u.reason)).toEqual(['not_logged'])
  })

  it('refuses a list past its cap and a vault that does not parse, so a scan pages instead of skipping', async () => {
    const entry = await loggedEntry()
    const { bought } = eventsFor(entry)
    expect(() => scan(new Array(100_001).fill(bought), [], [])).toThrow(RangeError)
    expect(() => scan([], [], [], 'vault' as Address)).toThrow(TypeError)
  })
})
