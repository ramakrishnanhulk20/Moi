import { isAddressEqual, isHex, keccak256, maxUint256, maxUint64, zeroAddress, type Address, type Hex } from 'viem'
import { checkLimits, type Limiters } from '@moi/base/ratelimit'
import type { Store } from '@moi/base/store'
import { allowanceBatch, permit2Purchase, type BnbAllowanceBatch, type BnbBuyOrder, type BnbBuySimulation } from '@moi/bnb/escrow/buyCalls'
import type { BuyToRelay, EscrowRelayer } from '@moi/bnb/escrow/relayer'
import { checkRoute } from '@moi/bnb/escrow/routeCheck'
import type { VaultBuyQuote, VaultBuyRequest, VaultBuyResult } from '@moi/bnb/escrow/routeQuote'
import { bStockByToken, offeredForPurchase } from '@moi/bnb/escrow/value'
import type { ChainRules, ClientAddressKeys, SharedServices, TokenCheck, TokenWatch } from '@moi/escrow/adapter'
import { loggableDetail, regionDecision } from '@moi/escrow/gate'
import { issuePayerProof, MAX_PAYER_PROOF_SIGNATURE_BYTES, type PayerProofDeps } from '@moi/escrow/payerProof'
import { parseAddress } from '@moi/escrow/registry'
import { decideServerOk, type ServerOkChain, type ServerOkDeps } from '@moi/escrow/serverOk'
import { keyProofDigest, moiDomain, normaliseSignature, recoverStrict, routeHash, serverOkDigest, termsHash, type GiftTerms } from '@moi/escrow/typedData'
import { buySession, readBuySession } from './buySession.ts'
import { UNAVAILABLE_ANSWER, type Handled, type RouteContext } from './frame.ts'
import type { SignatureLog } from './signatureLog.ts'

// The three purchase routes of BNB Chain's version 3 vault. buy-challenge hands the browser a one-time payer proof
// under its buy session; buy-quote turns one request into a route, Moi's signed ServerOk at the route's own block,
// and either the payer's allowance batch (run first as a whole simulation) or the Permit2 message the payer signs;
// buy-relay sends a signed Permit2 purchase through the private RPC, only for a ServerOk Moi's own log holds. The
// router bytes are kept on the server by their hash: buy-relay names the hash and the server loads the bytes, and
// the only reply that carries them is the allowance batch, inside the buyAndGift call the payer's own wallet sends.
// Each route takes null deps while the purchase settings are not set up (bnbDeps.ts BnbDeps.buy) and answers
// 'unavailable' with 503, so the claims and hand-backs beside them never wait on those settings.

const CHAIN_ID = 56
/** How long the route bytes a quote names stay on the server for buy-relay (ruling 20): longer than the ServerOk's 300 seconds. */
export const ROUTE_BYTES_TTL_SECONDS = 900
/** The longest buy-relay waits for the relayer's send lock. */
export const RELAYER_LOCK_WAIT_MS = 15_000
/**
 * The longest route the relayer sends (relayer.ts MAX_ROUTER_CALL_BYTES, which it does not export; a test holds the
 * two equal through buyAndGiftCallData). A Permit2 purchase over it would be signed here and then refused at relay, so
 * it is refused at the quote. The allowance path is the payer's own send and keeps checkRoute's 16,384.
 */
export const PERMIT2_ROUTE_MAX_BYTES = 8_192
/**
 * The oldest a quote's block may be by the server's clock, as on Base (S7 ruling 2). BNB Chain adds a block about every
 * second or less, so an older one means the node has fallen behind. A ServerOk runs out 300 seconds after its quote's
 * block, so this bound leaves at least four minutes to send it.
 */
export const QUOTE_BLOCK_MAX_AGE_SECONDS = 60n

const MAX_SLOTS = 500
const MAX_NOTE_BYTES = 512
const MAX_ROUTE_HEX = 2 + 2 * 16_384
const MIN_PERMIT_SIGNATURE_BYTES = 64
const MAX_PERMIT_SIGNATURE_BYTES = 2_048
const HEX32 = /^0x[0-9a-fA-F]{64}$/
const DECIMAL = /^(0|[1-9][0-9]*)$/
const POSITIVE = /^[1-9][0-9]*$/
const BYTES = /^0x(?:[0-9a-fA-F]{2})*$/

/** The reads the purchase routes make of BNB Chain, at the latest block. Each throws when the node does not answer. */
export type BnbBuyReader = Readonly<{
  bscUsdBalance: (payer: Address) => Promise<bigint>
  keyUsed: (claimKey: Address) => Promise<boolean>
  permit2Allowance: (payer: Address) => Promise<bigint>
  permit2Nonce: (payer: Address) => Promise<bigint>
}>

/** One log line per request, from parsed values and our own codes only: never a session, signature or proof. */
export type BnbBuyLogLine = Readonly<Record<string, string | number | boolean>>

export type BnbBuyDeps = Readonly<{
  vault: Address
  /** The @moi/base store: the rate limits and the route bytes. */
  store: Store
  limiters: Limiters
  shared: Pick<SharedServices, 'clientAddress' | 'platformCountry' | 'failureKind'>
  rules: ChainRules
  payerProof: PayerProofDeps
  signatureLog: Pick<SignatureLog, 'record' | 'isLogged'>
  reader: BnbBuyReader
  tokenWatch: TokenWatch
  /** The vault approver's address, which every ServerOk buy-relay accepts must recover to. */
  approver: Address
  quote: (request: VaultBuyRequest) => Promise<VaultBuyResult>
  serverOkChain: (quote: VaultBuyQuote) => ServerOkChain
  simulate: (batch: BnbAllowanceBatch) => Promise<BnbBuySimulation>
  relayer: Pick<EscrowRelayer, 'withRelayerLock' | 'relayBuy'>
  log: (line: object) => void
}>

type Refused = Readonly<{ kind: 'refused'; code: string }>
type Trail = { onThrow: string; detail?: string; fields: Record<string, string | number | boolean> }

const refusal = (trail: Trail, code: string, detail?: string): Refused => {
  if (detail !== undefined) trail.detail = detail
  return { kind: 'refused', code }
}

type Plain = Record<string, unknown>

// Exactly these keys and no others, as the shared handlers' strict schemas hold their bodies.
function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): Plain | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  if (!required.every((key) => Object.hasOwn(value, key))) return undefined
  return keys.every((key) => required.includes(key) || optional.includes(key)) ? (value as Plain) : undefined
}

const text = (value: unknown, max: number, pattern: RegExp): string | undefined =>
  typeof value === 'string' && value.length <= max && pattern.test(value) ? value : undefined

function uint(value: unknown, max: bigint, pattern: RegExp = DECIMAL): bigint | undefined {
  const digits = text(value, 78, pattern)
  if (digits === undefined) return undefined
  const parsed = BigInt(digits)
  return parsed <= max ? parsed : undefined
}

// The registry's one address parser for every address, so what is checked here is what the ServerOk check parses.
function address(value: unknown, zeroAllowed = false): Address | undefined {
  const parsed = typeof value === 'string' && value.length <= 42 ? parseAddress(value) : null
  return parsed === null || (!zeroAllowed && parsed === zeroAddress) ? undefined : parsed
}

function parseTerms(value: unknown): GiftTerms | undefined {
  const t = exact(value, ['token', 'slots', 'opensAt', 'expiry', 'gateToken', 'gateMin', 'claimKey'])
  if (t === undefined) return undefined
  const token = address(t.token)
  const gateToken = address(t.gateToken, true)
  const claimKey = address(t.claimKey)
  const opensAt = uint(t.opensAt, maxUint64)
  const expiry = uint(t.expiry, maxUint64, POSITIVE)
  const gateMin = uint(t.gateMin, maxUint256)
  const slots = t.slots
  if (typeof slots !== 'number' || !Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS) return undefined
  if (token === undefined || gateToken === undefined || claimKey === undefined || opensAt === undefined || expiry === undefined || gateMin === undefined) return undefined
  return { token, slots, opensAt, expiry, gateToken, gateMin, claimKey }
}

function parseNote(value: unknown): Hex | undefined {
  const note = text(value, 2 + 2 * MAX_NOTE_BYTES, BYTES)
  return note === undefined ? undefined : (note.toLowerCase() as Hex)
}

/** Only BNB Chain's one version 3 vault, named the way the registry names it. */
function ownVault(deps: Pick<BnbBuyDeps, 'vault'>, chainId: unknown, vault: unknown): boolean {
  return chainId === CHAIN_ID && address(vault) === deps.vault
}

function placeRefusal(deps: Pick<BnbBuyDeps, 'shared' | 'rules'>, meta: RouteContext['meta'], trail: Trail): Refused | null {
  const place = deps.shared.platformCountry(meta.headers)
  const decision = regionDecision(deps.rules.regions, place.country, place.region)
  return decision.allowed ? null : refusal(trail, 'blocked_place', decision.reason)
}

// Ruling 15: the send ceiling, counted on the address the platform saw, never on anything the caller chose.
async function limitRefusal(deps: Pick<BnbBuyDeps, 'shared' | 'limiters'>, meta: RouteContext['meta'], trail: Trail): Promise<Refused | null> {
  let keys: ClientAddressKeys
  try {
    keys = deps.shared.clientAddress(meta.clientIp, { ipv4Aggregate: true })
  } catch {
    return refusal(trail, 'rate_limited', 'no_client_address')
  }
  const limited = await checkLimits(deps.limiters, { clientKey: keys.address, ...(keys.aggregate === undefined ? {} : { aggregateKey: keys.aggregate }), counting: 'send' })
  if (limited === 'limited') return refusal(trail, 'rate_limited', 'client_address')
  return limited === 'ok' ? null : refusal(trail, 'store_unavailable', 'rate_limit')
}

/** The store key of one route's bytes, by the vault and the bytes' own hash. */
export function routeBytesKey(store: Store, vault: Address, hash: Hex): string {
  if (typeof hash !== 'string' || !HEX32.test(hash)) throw new TypeError('A route hash is 32 bytes of hex.')
  return `${store.prefix}bnb_route:{${CHAIN_ID}:${vault.toLowerCase()}}:${hash.toLowerCase()}`
}

// A lost reply is settled by reading the key back: only these very bytes there count as stored.
async function storeRouteBytes(store: Store, vault: Address, hash: Hex, bytes: Hex): Promise<boolean> {
  const key = routeBytesKey(store, vault, hash)
  let reply: unknown
  try {
    reply = await store.redis.set(key, bytes, { ex: ROUTE_BYTES_TTL_SECONDS })
  } catch {
    reply = undefined
  }
  if (reply === 'OK') return true
  try {
    return (await store.redis.get(key)) === bytes
  } catch {
    return false
  }
}

// What the store hands back is checked like input: only bytes whose keccak is the hash they were asked for.
async function loadRouteBytes(store: Store, vault: Address, hash: Hex): Promise<Hex | 'expired' | 'store_unavailable'> {
  let value: unknown
  try {
    value = await store.redis.get(routeBytesKey(store, vault, hash))
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return 'expired'
  if (typeof value !== 'string' || value.length > MAX_ROUTE_HEX || !isHex(value, { strict: true }) || value.length % 2 !== 0) return 'store_unavailable'
  return keccak256(value as Hex) === hash.toLowerCase() ? (value.toLowerCase() as Hex) : 'store_unavailable'
}

function writeLog(deps: Pick<BnbBuyDeps, 'log'>, event: string, result: Readonly<{ kind: string; code?: string }>, trail: Trail): void {
  const line: Record<string, string | number | boolean> = { event, outcome: result.kind, ...trail.fields }
  if (result.code !== undefined) line.code = result.code
  if (trail.detail !== undefined) line.detail = loggableDetail(trail.detail)
  deps.log(line)
}

function failed(deps: Pick<BnbBuyDeps, 'shared'>, error: unknown, trail: Trail): Refused {
  // The kind of failure only: its message can carry a node's address.
  return refusal(trail, trail.onThrow, `unexpected_failure: ${loggableDetail(deps.shared.failureKind(error))}`)
}

/**
 * POST /api/bnb/buy-challenge { chainId, vault, payer }. In order: the platform's place against BNB Chain's region
 * rules ('blocked_place', also for no place at all); the send ceiling on the client address ('rate_limited',
 * 'store_unavailable'); the buy session cookie, issued when absent; the body names chain 56, the version 3 BNB vault
 * and a payer that is an address other than zero ('bad_request'); issuePayerProof for that session ('bad_request',
 * 'store_unavailable'). Answers { kind: 'challenge', typedData } with the Set-Cookie line of a new session.
 */
export async function handleBnbBuyChallenge(deps: BnbBuyDeps | null, body: unknown, context: RouteContext): Promise<Handled> {
  if (deps === null) return UNAVAILABLE_ANSWER
  const trail: Trail = { onThrow: 'blocked_place', fields: {} }
  const setCookies: string[] = []
  let result: Readonly<{ kind: string; code?: string }>
  try {
    result = await challenge(deps, body, context, trail, setCookies)
  } catch (error) {
    result = failed(deps, error, trail)
  }
  writeLog(deps, 'bnb_buy_challenge', result, trail)
  return { result, setCookies }
}

async function challenge(deps: BnbBuyDeps, body: unknown, { request, meta }: RouteContext, trail: Trail, setCookies: string[]) {
  const place = placeRefusal(deps, meta, trail)
  if (place !== null) return place
  trail.onThrow = 'rate_limited'
  const limited = await limitRefusal(deps, meta, trail)
  if (limited !== null) return limited
  trail.onThrow = 'bad_request'
  const { session, setCookie } = buySession(request)
  if (setCookie !== null) setCookies.push(setCookie)
  const b = exact(body, ['chainId', 'vault', 'payer'])
  const payer = address(b?.payer)
  if (b === undefined || !ownVault(deps, b.chainId, b.vault) || payer === undefined) return refusal(trail, 'bad_request')
  trail.onThrow = 'store_unavailable'
  const typedData = await issuePayerProof(deps.payerProof, { chainId: CHAIN_ID, vault: deps.vault, payer, session })
  if (typedData === 'bad_request' || typedData === 'store_unavailable') return refusal(trail, typedData)
  return { kind: 'challenge', typedData }
}

type QuoteBody = Readonly<{
  payer: Address
  terms: GiftTerms
  note: Hex
  amountIn: bigint
  declarationHash: Hex
  payerProof?: Readonly<{ nonce: Hex; signature: Hex }>
  keyProof: Hex
  path: 'allowance' | 'permit2'
}>

function parseQuoteBody(deps: BnbBuyDeps, body: unknown): QuoteBody | undefined {
  const b = exact(body, ['chainId', 'vault', 'payer', 'terms', 'note', 'amountIn', 'declarationHash', 'keyProof', 'path'], ['payerProof'])
  if (b === undefined || !ownVault(deps, b.chainId, b.vault)) return undefined
  const payer = address(b.payer)
  const terms = parseTerms(b.terms)
  const note = parseNote(b.note)
  const amountIn = uint(b.amountIn, maxUint256, POSITIVE)
  const declarationHash = text(b.declarationHash, 66, HEX32)
  const keyProof = normaliseSignature(b.keyProof)
  const path = b.path === 'allowance' || b.path === 'permit2' ? b.path : undefined
  if (payer === undefined || terms === undefined || note === undefined || amountIn === undefined || declarationHash === undefined || keyProof === null || path === undefined) {
    return undefined
  }
  let payerProof: QuoteBody['payerProof']
  if (b.payerProof !== undefined) {
    const p = exact(b.payerProof, ['nonce', 'signature'])
    const nonce = text(p?.nonce, 66, HEX32)
    const signature = text(p?.signature, 2 + 2 * MAX_PAYER_PROOF_SIGNATURE_BYTES, /^0x(?:[0-9a-fA-F]{2})+$/)
    if (nonce === undefined || signature === undefined) return undefined
    payerProof = { nonce: nonce.toLowerCase() as Hex, signature: signature.toLowerCase() as Hex }
  }
  return { payer, terms, note, amountIn, declarationHash: declarationHash.toLowerCase() as Hex, keyProof, path, ...(payerProof === undefined ? {} : { payerProof }) }
}

const TOKEN_CHECKS: Readonly<Record<Exclude<TokenCheck, 'ok'>, string>> = {
  under_review: 'quote:token_under_review',
  pricing_hold: 'quote:token_under_review',
  store_unavailable: 'store_unavailable',
  upstream_error: 'quote:chain_unavailable',
}

// The quote is checked like input: it must answer for exactly the token, amount, payer and vault asked about.
function sameQuote(quote: VaultBuyQuote, want: Readonly<{ token: Address; amountIn: bigint; payer: Address; vault: Address }>): boolean {
  return (
    parseAddress(quote?.token) === want.token &&
    quote.amountIn === want.amountIn &&
    parseAddress(quote.payer) === want.payer &&
    parseAddress(quote.vault) === want.vault &&
    typeof quote.routerCallData === 'string' &&
    routeHash(quote.routerCallData) === quote.routeHash?.toLowerCase() &&
    typeof quote.block?.number === 'bigint' &&
    typeof quote.block.timestamp === 'bigint'
  )
}

/**
 * POST /api/bnb/buy-quote: the ServerOk body without minStockOut and route (Moi picks both), plus `keyProof` and
 * `path` ('allowance' or 'permit2'). Refuses at the first failure, in this order:
 * 1. the place ('blocked_place'), then the send ceiling ('rate_limited', 'store_unavailable');
 * 2. the buy session cookie ('no_buy_session' without one: buy-challenge issues it);
 * 3. the body, strictly, for chain 56 and the version 3 BNB vault ('bad_request');
 * 4. the stock is offered for purchase ('quote:bad_token', 'quote:no_independent_price' for SPYB and QQQB);
 * 5. the payer holds at least amountIn BSC-USD ('quote:insufficient_balance');
 * 6. the key proof recovers to terms.claimKey for this payer ('quote:bad_key_proof'), and the claim key was never used
 *    on the vault ('quote:key_used');
 * 7. quoteVaultBuy ('quote:<its code>'); on the Permit2 path, route bytes no longer than PERMIT2_ROUTE_MAX_BYTES
 *    ('quote:route_too_long'); the quote's block at most QUOTE_BLOCK_MAX_AGE_SECONDS behind the server's clock
 *    ('quote:stale_block'); and the bStock watch at the quote's block ('quote:token_under_review');
 * 8. decideServerOk with a ServerOkChain pinned to the quote's block ('approval:<its code>');
 * 9. checkRoute again on the same bytes against the deadline the ServerOk carries ('quote:route_refused');
 * 10. the route bytes stored by their hash for ROUTE_BYTES_TTL_SECONDS ('store_unavailable');
 * 11. 'allowance': the batch, run as a whole simulation from the payer ('simulate:<failure>'); 'permit2': an unused
 *     random Permit2 nonce, the typed data, and the payer's BSC-USD allowance to Permit2 beside what is needed.
 * A chain read that fails is 'quote:chain_unavailable'. Answers { kind: 'order', path, block, deadline, amountIn,
 * minStockOut, stockOut, routeHash, termsHash, serverOk, then calls and gas, or typedData, nonce and permit2Allowance }.
 * A reply holds no route bytes except inside the batch's buyAndGift call, which the payer's own wallet must send.
 */
export async function handleBnbBuyQuote(deps: BnbBuyDeps | null, body: unknown, context: RouteContext): Promise<Handled> {
  if (deps === null) return UNAVAILABLE_ANSWER
  const trail: Trail = { onThrow: 'blocked_place', fields: {} }
  let result: Readonly<{ kind: string; code?: string }>
  try {
    result = await quote(deps, body, context, trail)
  } catch (error) {
    result = failed(deps, error, trail)
  }
  writeLog(deps, 'bnb_buy_quote', result, trail)
  return result
}

async function quote(deps: BnbBuyDeps, body: unknown, { request, meta }: RouteContext, trail: Trail) {
  const place = placeRefusal(deps, meta, trail)
  if (place !== null) return place
  trail.onThrow = 'rate_limited'
  const limited = await limitRefusal(deps, meta, trail)
  if (limited !== null) return limited

  const session = readBuySession(request)
  if (session === null) return refusal(trail, 'no_buy_session')
  trail.onThrow = 'bad_request'
  const b = parseQuoteBody(deps, body)
  if (b === undefined) return refusal(trail, 'bad_request')
  const { payer, terms, amountIn, path } = b
  const { vault, reader } = deps
  trail.fields.path = path
  if (!offeredForPurchase(terms.token)) return refusal(trail, bStockByToken(terms.token) === undefined ? 'quote:bad_token' : 'quote:no_independent_price')

  trail.onThrow = 'quote:chain_unavailable'
  if ((await reader.bscUsdBalance(payer)) < amountIn) return refusal(trail, 'quote:insufficient_balance')
  const keySigner = await recoverStrict(keyProofDigest(moiDomain(CHAIN_ID, vault), payer), b.keyProof)
  if (keySigner === null || !isAddressEqual(keySigner, terms.claimKey)) return refusal(trail, 'quote:bad_key_proof')
  if ((await reader.keyUsed(terms.claimKey)) !== false) return refusal(trail, 'quote:key_used')

  const quoted = await deps.quote({ token: terms.token, amountIn, payer, vault })
  if (quoted.kind !== 'quoted') {
    const answer = quoted.vaultRefusal === null ? '' : ` binance ${quoted.vaultRefusal.httpStatus} ${quoted.vaultRefusal.code ?? ''}`
    return refusal(trail, `quote:${quoted.code}`, `${quoted.detail ?? ''}${answer}`)
  }
  const q = quoted.quote
  if (!sameQuote(q, { token: terms.token, amountIn, payer, vault })) return refusal(trail, 'quote:quote_refused', 'quote_mismatch')
  if (path === 'permit2' && (q.routerCallData.length - 2) / 2 > PERMIT2_ROUTE_MAX_BYTES) return refusal(trail, 'quote:route_too_long')
  trail.fields.block = q.block.number.toString()
  trail.fields.routeHash = q.routeHash
  if (deps.payerProof.serverClock() - q.block.timestamp > QUOTE_BLOCK_MAX_AGE_SECONDS) return refusal(trail, 'quote:stale_block')
  const watched = await deps.tokenWatch.checkToken(terms.token, { number: q.block.number, timestamp: q.block.timestamp })
  if (watched !== 'ok') return refusal(trail, TOKEN_CHECKS[watched] ?? 'quote:token_under_review', watched)

  trail.onThrow = 'approval:upstream_error'
  const serverOkBody = {
    chainId: CHAIN_ID,
    vault,
    payer,
    terms: { ...terms, opensAt: terms.opensAt.toString(), expiry: terms.expiry.toString(), gateMin: terms.gateMin.toString() },
    note: b.note,
    amountIn: amountIn.toString(),
    minStockOut: q.minStockOut.toString(),
    route: q.routeHash,
    declarationHash: b.declarationHash,
    ...(b.payerProof === undefined ? {} : { payerProof: b.payerProof }),
  }
  const serverOkDeps: ServerOkDeps = {
    platformCountry: deps.shared.platformCountry,
    failureKind: deps.shared.failureKind,
    ...deps.payerProof,
    chains: [deps.serverOkChain(q)],
    signatureLog: deps.signatureLog,
    log: (line) => deps.log(line),
  }
  const signed = await decideServerOk({ body: serverOkBody, session, headers: meta.headers }, serverOkDeps)
  if (signed.kind !== 'signed') return refusal(trail, `approval:${signed.code}`)
  if (signed.route.toLowerCase() !== q.routeHash.toLowerCase()) return refusal(trail, 'approval:bad_signature', 'route_mismatch')

  // Ruling 2: the route must live at least as long as the ServerOk actually signed, checked from the bytes again.
  trail.onThrow = 'quote:route_refused'
  const recheck = checkRoute(q.routerCallData, { stock: terms.token, amountIn, serverOkDeadline: signed.deadline })
  if (!recheck.ok) return refusal(trail, 'quote:route_refused', recheck.reason)

  trail.onThrow = 'store_unavailable'
  if (!(await storeRouteBytes(deps.store, vault, q.routeHash, q.routerCallData))) return refusal(trail, 'store_unavailable', 'route_bytes')

  const order: BnbBuyOrder = {
    vault,
    terms,
    note: b.note,
    keyProof: b.keyProof,
    payer,
    amountIn,
    minStockOut: q.minStockOut,
    deadline: signed.deadline,
    routerCallData: q.routerCallData,
    serverOk: signed.serverOk,
  }
  const reply = {
    kind: 'order',
    path,
    block: q.block.number,
    deadline: signed.deadline,
    amountIn,
    minStockOut: q.minStockOut,
    stockOut: q.stockOut,
    routeHash: q.routeHash,
    termsHash: termsHash(terms, b.note),
    serverOk: signed.serverOk,
  }
  if (path === 'allowance') {
    trail.onThrow = 'simulate:upstream_error'
    const batch = allowanceBatch(order)
    const simulated = await deps.simulate(batch)
    if (!simulated.ok) return refusal(trail, `simulate:${simulated.failure}`, simulated.revert ?? simulated.reason)
    return { ...reply, calls: batch.calls, gas: simulated.gas }
  }
  trail.onThrow = 'quote:chain_unavailable'
  const [nonce, current] = await Promise.all([reader.permit2Nonce(payer), reader.permit2Allowance(payer)])
  const signable = permit2Purchase(order, nonce)
  return { ...reply, typedData: signable.typedData, nonce, permit2Allowance: { needed: amountIn, current } }
}

type RelayBody = BuyToRelay & Readonly<{ routeHash: Hex }>

function parseRelayBody(deps: BnbBuyDeps, body: unknown): Omit<RelayBody, 'routerCallData'> | undefined {
  const b = exact(body, ['chainId', 'vault', 'terms', 'note', 'keyProof', 'buy', 'routeHash', 'permitNonce', 'permitSignature', 'serverOk'])
  if (b === undefined || !ownVault(deps, b.chainId, b.vault)) return undefined
  const terms = parseTerms(b.terms)
  const note = parseNote(b.note)
  const keyProof = normaliseSignature(b.keyProof)
  const serverOk = normaliseSignature(b.serverOk)
  const buy = exact(b.buy, ['payer', 'amountIn', 'minStockOut', 'deadline'])
  const payer = address(buy?.payer)
  const amountIn = uint(buy?.amountIn, maxUint256, POSITIVE)
  const minStockOut = uint(buy?.minStockOut, maxUint256, POSITIVE)
  const deadline = uint(buy?.deadline, maxUint64, POSITIVE)
  const hash = text(b.routeHash, 66, HEX32)
  const permitNonce = uint(b.permitNonce, maxUint256)
  const permitSignature = text(b.permitSignature, 2 + 2 * MAX_PERMIT_SIGNATURE_BYTES, BYTES)
  if (terms === undefined || note === undefined || keyProof === null || serverOk === null || hash === undefined || permitNonce === undefined) return undefined
  if (payer === undefined || amountIn === undefined || minStockOut === undefined || deadline === undefined || permitSignature === undefined) return undefined
  if ((permitSignature.length - 2) / 2 < MIN_PERMIT_SIGNATURE_BYTES) return undefined
  return {
    terms,
    note,
    keyProof,
    buy: { payer, amountIn, minStockOut, deadline },
    routeHash: hash.toLowerCase() as Hex,
    permitNonce,
    permitSignature: permitSignature.toLowerCase() as Hex,
    serverOk,
  }
}

/**
 * POST /api/bnb/buy-relay { chainId, vault, terms, note, keyProof, buy, routeHash, permitNonce, permitSignature,
 * serverOk }. In order: the place ('blocked_place'); the send ceiling ('rate_limited', 'store_unavailable'); the body,
 * strictly, for chain 56 and the version 3 BNB vault ('bad_request'); the ServerOk for exactly this purchase is in
 * Moi's signature log for the vault and recovers to the vault's approver (ruling 14, 'not_approved'); the route
 * bytes stored under routeHash are still there ('route_expired') and hash to it ('store_unavailable'); the relayer's
 * send lock within RELAYER_LOCK_WAIT_MS ('relayer_busy', 'store_unavailable'); then relayBuy, through the private RPC
 * only. Answers relayBuy's own result: { kind: 'sent', hash, blockNumber, bought, reused }, or its refusal code.
 */
export async function handleBnbBuyRelay(deps: BnbBuyDeps | null, body: unknown, context: RouteContext): Promise<Handled> {
  if (deps === null) return UNAVAILABLE_ANSWER
  const trail: Trail = { onThrow: 'blocked_place', fields: {} }
  let result: Readonly<{ kind: string; code?: string }>
  try {
    result = await relay(deps, body, context, trail)
  } catch (error) {
    result = failed(deps, error, trail)
  }
  writeLog(deps, 'bnb_buy_relay', result, trail)
  return result
}

async function relay(deps: BnbBuyDeps, body: unknown, { meta }: RouteContext, trail: Trail) {
  const place = placeRefusal(deps, meta, trail)
  if (place !== null) return place
  trail.onThrow = 'rate_limited'
  const limited = await limitRefusal(deps, meta, trail)
  if (limited !== null) return limited
  trail.onThrow = 'bad_request'
  const b = parseRelayBody(deps, body)
  if (b === undefined) return refusal(trail, 'bad_request')
  const { vault } = deps
  trail.fields.routeHash = b.routeHash

  trail.onThrow = 'store_unavailable'
  const purchase = { payer: b.buy.payer, terms: termsHash(b.terms, b.note), amountIn: b.buy.amountIn, minStockOut: b.buy.minStockOut, route: b.routeHash, deadline: b.buy.deadline }
  const digest = serverOkDigest(moiDomain(CHAIN_ID, vault), purchase)
  const logged = await deps.signatureLog.isLogged(CHAIN_ID, vault, digest)
  if (logged === 'store_unavailable') return refusal(trail, 'store_unavailable', 'signature_log')
  if (logged !== true) return refusal(trail, 'not_approved', 'not_logged')
  const signer = await recoverStrict(digest, b.serverOk)
  if (signer === null || !isAddressEqual(signer, deps.approver)) return refusal(trail, 'not_approved', 'not_the_approver')

  const routerCallData = await loadRouteBytes(deps.store, vault, b.routeHash)
  if (routerCallData === 'expired') return refusal(trail, 'route_expired')
  if (routerCallData === 'store_unavailable') return refusal(trail, 'store_unavailable', 'route_bytes')

  trail.onThrow = 'relay_failed:timeout'
  const { relayer } = deps
  const purchaseToRelay: BuyToRelay = { terms: b.terms, note: b.note, keyProof: b.keyProof, buy: b.buy, routerCallData, permitNonce: b.permitNonce, permitSignature: b.permitSignature, serverOk: b.serverOk }
  const ran = await relayer.withRelayerLock((lock) => relayer.relayBuy(lock, purchaseToRelay), { waitMs: RELAYER_LOCK_WAIT_MS })
  if (!ran.ran) return refusal(trail, ran.reason === 'busy' ? 'relayer_busy' : 'store_unavailable', 'relayer_lock')
  const sent = ran.value
  if (sent.kind !== 'sent') return refusal(trail, sent.code, sent.detail)
  trail.fields.txHash = sent.hash
  return { kind: 'sent', hash: sent.hash, blockNumber: sent.blockNumber, bought: sent.bought, reused: sent.reused }
}
