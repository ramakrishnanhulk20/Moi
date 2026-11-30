import { createHmac } from 'node:crypto'
import { isAddressEqual, maxUint256, maxUint64, zeroAddress, type Address, type Hex } from 'viem'
import type { ChainAdapter, ChainBlock, SharedServices } from '@moi/escrow/adapter'
import { adapterFor, clientKeysOf, isPublicCode, loggableDetail, regionDecision } from '@moi/escrow/gate'
import { issuePayerProof, type PayerProofDeps } from '@moi/escrow/payerProof'
import { parseAddress } from '@moi/escrow/registry'
import { decideServerOk, type ServerOkChain } from '@moi/escrow/serverOk'
import { keyProofDigest, moiDomain, poolRoute, recoverStrict, serverOkDigest, termsHash, type GiftTerms } from '@moi/escrow/typedData'
import { allowanceBatch, signedPurchase, type AllowanceBatch, type BuyOrder, type BuySimulation } from '@moi/base/escrow/buyCalls'
import type { BuyQuote, BuyQuoteResult } from '@moi/base/escrow/buyQuote'
import type { EscrowRelayer, PurchaseToRelay } from '@moi/base/escrow/relay'
import { checkLimits, type Limiters } from '@moi/base/ratelimit'
import { RELAYER_LOCK_WAIT_MS } from '@moi/base/relayer'
import { stockByToken } from '@moi/base/stocks'
import { buySession, readBuySession } from './buySession.ts'
import type { Handled, RouteContext } from './frame.ts'
import type { SignatureLog } from './signatureLog.ts'

// The three purchase routes of Moi's version 3 vault on Base. buy-challenge hands a session the one-time message that
// proves it controls the paying wallet; buy-quote prices the purchase, has the approver sign its ServerOk at the very
// block the price came from (ruling 1), and hands back exactly what the wallet sends or signs; buy-relay sends a signed
// purchase through Moi's relayer, and only one whose ServerOk Moi itself logged (ruling 14). Each refuses a blocked
// or unknown place first (ruling 12) and counts the caller on the send ceiling (ruling 15).

/** The chain reads the purchase routes make beyond the adapter's. baseDeps.ts builds them on the Base client. */
export type BaseBuyChain = Readonly<{
  /** The USDC the payer holds at the latest block, in its 6-decimal units. */
  usdcBalance: (payer: Address) => Promise<bigint>
  /** Whether the vault has ever used this claim key, at the latest block. */
  keyUsed: (claimKey: Address) => Promise<boolean>
  /** quoteBuy on Moi's version 3 vault at the latest block. */
  quote: (q: Readonly<{ token: Address; slots: number; amountIn: bigint }>) => Promise<BuyQuoteResult>
  /** The number and time of one block. Throws when the RPC answers for another block. */
  block: (blockNumber: bigint) => Promise<ChainBlock>
  /** simulateBuy for an allowance batch, at the latest block. */
  simulate: (shape: AllowanceBatch) => Promise<BuySimulation>
}>

export type BaseBuyDeps = Readonly<{
  shared: Pick<SharedServices, 'platformCountry' | 'clientAddress' | 'failureKind' | 'identityHashKey'>
  limiters: Limiters
  adapter: Pick<ChainAdapter, 'chainId' | 'vault' | 'rules' | 'approverAccount' | 'tokenWatch'>
  payerProof: PayerProofDeps
  signatureLog: Pick<SignatureLog, 'record' | 'isLogged'>
  chain: BaseBuyChain
  /** The ServerOkChain pinned to one quote and its block (baseDeps.ts baseServerOkChain). */
  serverOkChain: (quote: BuyQuote, block: ChainBlock) => ServerOkChain
  relayer: Pick<EscrowRelayer, 'withRelayerLock' | 'relayBuy'>
  log: (line: object) => void
}>

/**
 * S7 ruling 2: the quote block must be recent. Base adds a block every second or less, so a quote block older than this
 * by the server's clock means a node that has fallen behind. A ServerOk then runs out 300 seconds after that block,
 * so this bound leaves at least four minutes to send it, which also clears the paymaster's 60-second margin.
 */
export const QUOTE_BLOCK_MAX_AGE_SECONDS = 60n
/** How long a relayed purchase waits for the Base relayer's lock: the longest relayer.ts allows. */
export const BUY_RELAY_WAIT_MS = RELAYER_LOCK_WAIT_MS

const MAX_SLOTS = 500
const HEX32 = /^0x[0-9a-fA-F]{64}$/
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/

/**
 * The caller's rate-limit key (an IP address or prefix) as a log line may carry it: HMAC-SHA256 under the identity
 * hashing key, the key the claim gate hashes identities with, of "client|" and the key, as 64 hex characters. One
 * caller always gives one value, so the lines still group by caller, and nobody without the key can turn it back into
 * an address. Undefined with no client key or a key that is not 32 bytes of hex, so the line simply leaves it out.
 */
export function clientLogHash(identityHashKey: string, clientKey: string | undefined): string | undefined {
  if (clientKey === undefined || typeof identityHashKey !== 'string' || !HEX32.test(identityHashKey)) return undefined
  return createHmac('sha256', Buffer.from(identityHashKey.slice(2), 'hex')).update(`client|${clientKey}`, 'utf8').digest('hex')
}
const DECIMAL = /^(0|[1-9][0-9]*)$/
const POSITIVE = /^[1-9][0-9]*$/
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/
const SOME_HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})+$/
const MAX_NOTE_LENGTH = 2 + 2 * 512
const MAX_PROOF_SIGNATURE_LENGTH = 2 + 2 * 8_192
const MAX_PAYMENT_LENGTH = 2 + 2 * 8_192

type Fields = Readonly<Record<string, unknown>>

// The routes' strict schema: exactly the named keys, each its own shape, so a field the schema does not know is a
// refusal rather than something passed along unread.
function exactly(value: unknown, required: readonly string[], optional: readonly string[] = []): Fields | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const allowed = new Set([...required, ...optional])
  const keys = Object.keys(value)
  if (keys.some((key) => !allowed.has(key)) || required.some((key) => !Object.hasOwn(value, key))) return undefined
  return value as Fields
}

function text(value: unknown, pattern: RegExp, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length <= maxLength && pattern.test(value) ? value : undefined
}

function whole(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined
}

function amount(value: unknown, pattern: RegExp, maxLength: number, max: bigint): bigint | undefined {
  const digits = text(value, pattern, maxLength)
  if (digits === undefined) return undefined
  const parsed = BigInt(digits)
  return parsed <= max ? parsed : undefined
}

// Every address through the registry's one parser, the one decideServerOk and the relayer use.
function address(value: unknown, nonZero = false): Address | undefined {
  if (typeof value !== 'string' || value.length > 42) return undefined
  const parsed = parseAddress(value)
  return parsed === null || (nonZero && parsed === zeroAddress) ? undefined : parsed
}

// decideServerOk's own terms schema, field for field, so the terms checked here are the terms it signs.
function parseTerms(value: unknown): GiftTerms | undefined {
  const t = exactly(value, ['token', 'slots', 'opensAt', 'expiry', 'gateToken', 'gateMin', 'claimKey'])
  if (t === undefined) return undefined
  const token = address(t.token, true)
  const slots = whole(t.slots, 1, MAX_SLOTS)
  const opensAt = amount(t.opensAt, DECIMAL, 20, maxUint64)
  const expiry = amount(t.expiry, POSITIVE, 20, maxUint64)
  const gateToken = address(t.gateToken)
  const gateMin = amount(t.gateMin, DECIMAL, 78, maxUint256)
  const claimKey = address(t.claimKey, true)
  if (token === undefined || slots === undefined || opensAt === undefined || expiry === undefined) return undefined
  if (gateToken === undefined || gateMin === undefined || claimKey === undefined) return undefined
  return { token, slots, opensAt, expiry, gateToken, gateMin, claimKey }
}

type Trail = { onThrow: string; detail?: string; clientKey?: string; aggregateKey?: string; blockNumber?: bigint; deadline?: bigint }

function placeRefusal(deps: BaseBuyDeps, headers: Headers, trail: Trail): boolean {
  const place = deps.shared.platformCountry(headers)
  const decision = regionDecision(deps.adapter.rules.regions, place.country, place.region)
  if (!decision.allowed) trail.detail = decision.reason
  return !decision.allowed
}

// The send ceiling on the platform-set address and the block around it, never on anything the caller sets.
async function limitRefusal(deps: BaseBuyDeps, trail: Trail): Promise<'rate_limited' | 'store_unavailable' | undefined> {
  const { clientKey, aggregateKey } = trail
  if (clientKey === undefined) {
    trail.detail = 'no_client_address'
    return 'rate_limited'
  }
  const answer = await checkLimits(deps.limiters, { clientKey, ...(aggregateKey === undefined ? {} : { aggregateKey }), counting: 'send' })
  if (answer === 'ok') return undefined
  trail.detail = answer === 'limited' ? 'client_address' : 'rate_limit'
  return answer === 'limited' ? 'rate_limited' : 'store_unavailable'
}

type Refused = Readonly<{ kind: 'refused'; code: string }>
type Outcome = Readonly<{ kind: string; [field: string]: unknown }>

function startTrail(deps: BaseBuyDeps, context: RouteContext, onThrow: string): Trail {
  const keys = clientKeysOf(deps.shared.clientAddress, context.meta.clientIp, true)
  return { onThrow, clientKey: keys?.address, aggregateKey: keys?.aggregate }
}

// One answer and one log line per request. A thrown error answers the code of the step it happened in, and a code
// without the public shape becomes that code too; the log names the failure's class, never its message.
async function settle(
  deps: BaseBuyDeps,
  trail: Trail,
  route: 'challenge' | 'quote' | 'relay',
  run: () => Promise<Outcome>,
  extra: () => Record<string, string | undefined> = () => ({}),
): Promise<Outcome> {
  let result: Outcome
  try {
    result = await run()
  } catch (error) {
    trail.detail = `unexpected_failure: ${loggableDetail(deps.shared.failureKind(error))}`
    result = { kind: 'refused', code: trail.onThrow }
  }
  if (result.kind === 'refused' && !isPublicCode(result.code)) {
    trail.detail = 'unpublished_code'
    result = { kind: 'refused', code: trail.onThrow }
  }
  const fields: Record<string, string | undefined> = {
    event: result.kind === 'refused' ? `buy_${route}_refused` : `buy_${result.kind}`,
    code: result.kind === 'refused' ? String(result.code) : undefined,
    detail: trail.detail,
    clientHash: clientLogHash(deps.shared.identityHashKey, trail.clientKey),
    blockNumber: trail.blockNumber?.toString(),
    deadline: trail.deadline?.toString(),
    ...extra(),
  }
  deps.log(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)))
  return result
}

function refuse(trail: Trail, code: string, detail?: string): Refused {
  if (detail !== undefined) trail.detail = detail
  return { kind: 'refused', code }
}

/**
 * POST /api/base/buy-challenge { chainId: 8453, vault, payer }. In order: the platform's country and region against
 * Base's rules ('blocked_place', also with no country); the send ceiling on the caller's address ('rate_limited',
 * 'store_unavailable'); a strict body naming Moi's version 3 Base vault and a non-zero payer ('bad_request'); the
 * request's buy session, or a fresh one with its Set-Cookie line; then issuePayerProof for this session, vault and
 * payer ('bad_request', 'store_unavailable'). Answers { kind: 'challenge', typedData }: the PayerProof the payer's
 * wallet signs. A session issued here rides on the reply whatever it says.
 */
export async function baseBuyChallenge(deps: BaseBuyDeps, body: unknown, context: RouteContext): Promise<Handled> {
  const trail = startTrail(deps, context, 'blocked_place')
  let setCookie: string | null = null
  const result = await settle(deps, trail, 'challenge', async () => {
    if (placeRefusal(deps, context.meta.headers, trail)) return refuse(trail, 'blocked_place')
    trail.onThrow = 'rate_limited'
    const limited = await limitRefusal(deps, trail)
    if (limited !== undefined) return refuse(trail, limited)

    trail.onThrow = 'bad_request'
    const b = exactly(body, ['chainId', 'vault', 'payer'])
    const chainId = whole(b?.chainId, 1, Number.MAX_SAFE_INTEGER)
    const vault = address(b?.vault)
    const payer = address(b?.payer, true)
    if (chainId === undefined || vault === undefined || payer === undefined) return refuse(trail, 'bad_request')
    const served = adapterFor([deps.adapter], chainId, vault)
    if (typeof served === 'string') return refuse(trail, 'bad_request', served)

    trail.onThrow = 'store_unavailable'
    const session = buySession(context.request)
    setCookie = session.setCookie
    const typedData = await issuePayerProof(deps.payerProof, { chainId, vault: served.vault, payer, session: session.session })
    if (typeof typedData === 'string') return refuse(trail, typedData)
    return { kind: 'challenge', typedData }
  })
  return { result, setCookies: setCookie === null ? [] : [setCookie] }
}

type QuoteBody = Readonly<{
  chainId: number
  vault: Address
  payer: Address
  terms: GiftTerms
  note: Hex
  amountIn: bigint
  keyProof: Hex
  path: 'allowance' | 'signed'
  /** The body decideServerOk parses: the caller's own fields, less keyProof and path, plus the quote's. */
  serverOkFields: Fields
}>

function parseQuoteBody(body: unknown): QuoteBody | undefined {
  const b = exactly(
    body,
    ['chainId', 'vault', 'payer', 'terms', 'note', 'amountIn', 'declarationHash', 'keyProof', 'path'],
    ['payerProof'],
  )
  if (b === undefined) return undefined
  const chainId = whole(b.chainId, 1, Number.MAX_SAFE_INTEGER)
  const vault = address(b.vault)
  const payer = address(b.payer, true)
  const terms = parseTerms(b.terms)
  const note = text(b.note, HEX_BYTES, MAX_NOTE_LENGTH)
  const amountIn = amount(b.amountIn, POSITIVE, 78, maxUint256)
  const keyProof = text(b.keyProof, SIGNATURE, 132)
  const path = b.path === 'allowance' || b.path === 'signed' ? b.path : undefined
  if (chainId === undefined || vault === undefined || payer === undefined || terms === undefined || note === undefined) return undefined
  if (amountIn === undefined || keyProof === undefined || path === undefined || text(b.declarationHash, HEX32, 66) === undefined) return undefined
  if (b.payerProof !== undefined) {
    const proof = exactly(b.payerProof, ['nonce', 'signature'])
    if (proof === undefined || text(proof.nonce, HEX32, 66) === undefined) return undefined
    if (text(proof.signature, SOME_HEX_BYTES, MAX_PROOF_SIGNATURE_LENGTH) === undefined) return undefined
  }
  const serverOkFields = Object.fromEntries(Object.entries(b).filter(([key]) => key !== 'keyProof' && key !== 'path'))
  return {
    chainId,
    vault,
    payer,
    terms,
    note: note.toLowerCase() as Hex,
    amountIn,
    keyProof: keyProof.toLowerCase() as Hex,
    path,
    serverOkFields,
  }
}

const WATCH_CODES: Readonly<Record<string, string>> = {
  under_review: 'token_under_review',
  pricing_hold: 'pricing_hold',
  store_unavailable: 'store_unavailable',
  upstream_error: 'upstream_error',
}

/**
 * POST /api/base/buy-quote: the ServerOk body without minStockOut and route, plus `keyProof` (the claim key's
 * KeyProof over the payer, 65 bytes) and `path` ('allowance' or 'signed'). Refuses at the first failure, every code
 * prefixed by its step (ruling 13):
 * quote: the place ('quote:blocked_place'); the send ceiling ('quote:rate_limited'); the buy session cookie, never a
 * new one here ('quote:no_session'); the strict body for this vault ('quote:bad_request'); the payer holds amountIn
 * USDC at the latest block ('quote:insufficient_balance'); the key proof recovers to terms.claimKey for this vault and
 * payer ('quote:bad_key_proof'); the claim key is unused ('quote:key_used'); quoteBuy at the latest block
 * ('quote:<its code>'); the quote block is at most QUOTE_BLOCK_MAX_AGE_SECONDS old ('quote:stale_block'); the
 * vault's token watch at the quote block ('quote:token_under_review', 'quote:pricing_hold');
 * approval: decideServerOk with a ServerOkChain pinned to the quote's own block, so the price the minimum came from
 * is the price the approver checks ('approval:<its code>'); the signature it hands out recovers to the approver over
 * exactly the purchase this route builds ('approval:bad_signature');
 * simulate: 'allowance' builds the two-call batch and runs it whole against Base ('simulate:<its failure>');
 * 'signed' builds the USDC authorization the payer signs.
 * Answers { kind: 'order', path, blockNumber, deadline, amountIn, minStockOut, stockOut, priceImpactBps, route,
 * termsHash, serverOk } with `calls` and `gas` for 'allowance', `typedData` and `nonce` for 'signed'. Nothing here
 * sends a transaction. Not covered: the plain words behind a simulation failure, which go to the log, because a
 * refusal carries its code alone.
 */
export async function baseBuyQuote(deps: BaseBuyDeps, body: unknown, context: RouteContext): Promise<Handled> {
  const trail = startTrail(deps, context, 'quote:blocked_place')
  let path: string | undefined
  return settle(
    deps,
    trail,
    'quote',
    async () => {
      if (placeRefusal(deps, context.meta.headers, trail)) return refuse(trail, 'quote:blocked_place')
      trail.onThrow = 'quote:rate_limited'
      const limited = await limitRefusal(deps, trail)
      if (limited !== undefined) return refuse(trail, `quote:${limited}`)
      const session = readBuySession(context.request)
      if (session === null) return refuse(trail, 'quote:no_session')

      trail.onThrow = 'quote:bad_request'
      const request = parseQuoteBody(body)
      if (request === undefined) return refuse(trail, 'quote:bad_request')
      const served = adapterFor([deps.adapter], request.chainId, request.vault)
      if (typeof served === 'string') return refuse(trail, 'quote:bad_request', served)
      const { vault } = served
      const { payer, terms, note, amountIn } = request
      path = request.path

      trail.onThrow = 'quote:upstream_error'
      if ((await deps.chain.usdcBalance(payer)) < amountIn) return refuse(trail, 'quote:insufficient_balance')
      trail.onThrow = 'quote:bad_key_proof'
      const keySigner = await recoverStrict(keyProofDigest(moiDomain(request.chainId, vault), payer), request.keyProof)
      if (keySigner === null || !isAddressEqual(keySigner, terms.claimKey)) return refuse(trail, 'quote:bad_key_proof')
      trail.onThrow = 'quote:upstream_error'
      if ((await deps.chain.keyUsed(terms.claimKey)) !== false) return refuse(trail, 'quote:key_used')

      const quote = await deps.chain.quote({ token: terms.token, slots: terms.slots, amountIn })
      if (quote.kind !== 'quote') return refuse(trail, `quote:${quote.code}`)
      trail.blockNumber = quote.blockNumber
      const block = await deps.chain.block(quote.blockNumber)
      if (block.number !== quote.blockNumber) return refuse(trail, 'quote:upstream_error', 'quote_block')
      if (deps.payerProof.serverClock() - block.timestamp > QUOTE_BLOCK_MAX_AGE_SECONDS) return refuse(trail, 'quote:stale_block')
      const watch = await deps.adapter.tokenWatch.checkToken(quote.token, block)
      if (watch !== 'ok') return refuse(trail, `quote:${WATCH_CODES[watch] ?? 'upstream_error'}`)

      trail.onThrow = 'approval:upstream_error'
      const signed = await decideServerOk(
        {
          body: { ...request.serverOkFields, minStockOut: quote.minStockOut.toString(), route: quote.route },
          session,
          headers: context.meta.headers,
        },
        {
          platformCountry: deps.shared.platformCountry,
          failureKind: deps.shared.failureKind,
          ...deps.payerProof,
          chains: [deps.serverOkChain(quote, block)],
          signatureLog: deps.signatureLog,
          log: deps.log,
        },
      )
      if (signed.kind !== 'signed') return refuse(trail, `approval:${signed.code}`)
      trail.deadline = signed.deadline
      // The ServerOk is checked like an input before it leaves: it must be the approver's over exactly the purchase
      // the calls below carry, so a drift between what was signed and what is sent stops here, not on chain.
      const terms32 = termsHash(terms, note)
      const purchase = { payer, terms: terms32, amountIn, minStockOut: quote.minStockOut, route: quote.route, deadline: signed.deadline }
      const signer = await recoverStrict(serverOkDigest(moiDomain(request.chainId, vault), purchase), signed.serverOk)
      if (signed.route !== quote.route || signer === null || !isAddressEqual(signer, deps.adapter.approverAccount.address)) {
        return refuse(trail, 'approval:bad_signature')
      }

      trail.onThrow = 'simulate:not_a_purchase'
      const order: BuyOrder = {
        vault,
        terms,
        note,
        keyProof: request.keyProof,
        payer,
        amountIn,
        minStockOut: quote.minStockOut,
        route: quote.route,
        deadline: signed.deadline,
        serverOk: signed.serverOk,
      }
      const reply = {
        kind: 'order',
        path: request.path,
        blockNumber: quote.blockNumber,
        deadline: signed.deadline,
        amountIn,
        minStockOut: quote.minStockOut,
        stockOut: quote.stockOut,
        priceImpactBps: quote.priceImpactBps,
        route: quote.route,
        termsHash: terms32,
        serverOk: signed.serverOk,
      }
      if (request.path === 'signed') {
        const shape = signedPurchase(order)
        return { ...reply, typedData: shape.typedData, nonce: shape.nonce }
      }
      const batch = allowanceBatch(order)
      trail.onThrow = 'simulate:upstream_error'
      const simulation = await deps.chain.simulate(batch)
      if (!simulation.ok) return refuse(trail, `simulate:${simulation.failure}`, simulation.revert === undefined ? undefined : loggableDetail(simulation.revert))
      return { ...reply, calls: batch.calls, gas: simulation.gas }
    },
    () => ({ path }),
  )
}

type RelayBody = Readonly<{ vault: Address; purchase: PurchaseToRelay; route: Hex }>

function parseRelayBody(deps: BaseBuyDeps, body: unknown, trail: Trail): RelayBody | undefined {
  const b = exactly(body, ['chainId', 'vault', 'terms', 'note', 'keyProof', 'buy', 'payment', 'serverOk'])
  if (b === undefined) return undefined
  const chainId = whole(b.chainId, 1, Number.MAX_SAFE_INTEGER)
  const vault = address(b.vault)
  const terms = parseTerms(b.terms)
  const note = text(b.note, HEX_BYTES, MAX_NOTE_LENGTH)
  const keyProof = text(b.keyProof, SIGNATURE, 132)
  const payment = text(b.payment, SOME_HEX_BYTES, MAX_PAYMENT_LENGTH)
  const serverOk = text(b.serverOk, SIGNATURE, 132)
  const buy = exactly(b.buy, ['payer', 'amountIn', 'minStockOut', 'deadline'])
  const payer = address(buy?.payer, true)
  const amountIn = amount(buy?.amountIn, POSITIVE, 78, maxUint256)
  const minStockOut = amount(buy?.minStockOut, POSITIVE, 78, maxUint256)
  const deadline = amount(buy?.deadline, POSITIVE, 20, maxUint64)
  if (chainId === undefined || vault === undefined || terms === undefined || note === undefined || keyProof === undefined) return undefined
  if (payment === undefined || serverOk === undefined || payer === undefined || amountIn === undefined) return undefined
  if (minStockOut === undefined || deadline === undefined) return undefined
  const served = adapterFor([deps.adapter], chainId, vault)
  if (typeof served === 'string') {
    trail.detail = served
    return undefined
  }
  // A Base route is poolRoute of the pinned pool's tick spacing; buy-quote signs only that route (quoteBuy checks the
  // vault's own answer against it), so every logged ServerOk was made with exactly this value.
  const stock = stockByToken(terms.token)
  if (stock === undefined) return undefined
  return {
    vault: served.vault,
    route: poolRoute(stock.tickSpacing),
    purchase: {
      terms,
      note: note.toLowerCase() as Hex,
      keyProof: keyProof.toLowerCase() as Hex,
      buy: { payer, amountIn, minStockOut, deadline },
      payment: payment.toLowerCase() as Hex,
      serverOk: serverOk.toLowerCase() as Hex,
    },
  }
}

/**
 * POST /api/base/buy-relay { chainId, vault, terms, note, keyProof, buy, payment, serverOk }: Moi's relayer sends a
 * purchase the payer signed for on the signed path. In order: the place ('blocked_place'); the send ceiling
 * ('rate_limited', 'store_unavailable'); a strict body for Moi's version 3 Base vault and a launch stock
 * ('bad_request'); the ServerOk digest rebuilt from the body is in Moi's signature log for this vault, so the relayer
 * pays only for purchases Moi itself approved ('not_approved', 'store_unavailable'); the Base relayer's lock, waited
 * on for up to BUY_RELAY_WAIT_MS ('relayer_busy'); then relayBuy, with its one relay per claim key, its simulation and
 * its day caps ('relay_failed:<its code>'). Answers { kind: 'relayed', hash, blockNumber, giftId, amountIn } or
 * { kind: 'relayed_before', status, hash? } for a purchase already handed on.
 */
export async function baseBuyRelay(deps: BaseBuyDeps, body: unknown, context: RouteContext): Promise<Handled> {
  const trail = startTrail(deps, context, 'blocked_place')
  return settle(deps, trail, 'relay', async () => {
    if (placeRefusal(deps, context.meta.headers, trail)) return refuse(trail, 'blocked_place')
    trail.onThrow = 'rate_limited'
    const limited = await limitRefusal(deps, trail)
    if (limited !== undefined) return refuse(trail, limited)

    trail.onThrow = 'bad_request'
    const request = parseRelayBody(deps, body, trail)
    if (request === undefined) return refuse(trail, 'bad_request')
    const { vault, purchase, route } = request
    const { buy } = purchase

    trail.onThrow = 'store_unavailable'
    const digest = serverOkDigest(moiDomain(deps.adapter.chainId, vault), {
      payer: buy.payer,
      terms: termsHash(purchase.terms, purchase.note),
      amountIn: buy.amountIn,
      minStockOut: buy.minStockOut,
      route,
      deadline: buy.deadline,
    })
    const logged = await deps.signatureLog.isLogged(deps.adapter.chainId, vault, digest)
    if (logged === 'store_unavailable') return refuse(trail, 'store_unavailable', 'signature_log')
    if (logged !== true) return refuse(trail, 'not_approved')

    trail.onThrow = 'relay_failed:timeout'
    trail.deadline = buy.deadline
    const relayer = deps.relayer
    const relay = await relayer.withRelayerLock((lock) => relayer.relayBuy(lock, purchase), { waitMs: BUY_RELAY_WAIT_MS })
    if (!relay.ran) return relay.reason === 'busy' ? refuse(trail, 'relayer_busy') : refuse(trail, 'store_unavailable', 'relayer_lock')
    const sent = relay.value
    if (sent.kind === 'relayed_before') return sent.hash === undefined ? { kind: 'relayed_before', status: sent.status } : { kind: 'relayed_before', status: sent.status, hash: sent.hash }
    if (sent.kind !== 'sent') return refuse(trail, `relay_failed:${sent.code}`, sent.detail === undefined ? undefined : loggableDetail(sent.detail))
    if (relay.lost) trail.detail = 'relayer_lock_lost'
    trail.blockNumber = sent.blockNumber
    return { kind: 'relayed', hash: sent.hash, blockNumber: sent.blockNumber, giftId: sent.bought.giftId, amountIn: sent.bought.amountIn }
  })
}
