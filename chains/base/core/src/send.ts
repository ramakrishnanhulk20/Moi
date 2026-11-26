import {
  BaseError,
  encodeFunctionData,
  getAddress,
  isAddress,
  isAddressEqual,
  maxUint256,
  maxUint64,
  parseEventLogs,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type Log,
} from 'viem'
import { z } from 'zod'
import { clPoolAbi } from './abi/aero.ts'
import { erc20Abi } from './abi/erc20.ts'
import { giftVaultAbi } from './abi/giftVault.ts'
import { BASE_MAINNET_CHAIN_ID, BASE_USDC, usd8FromSqrtPriceX96, type MainnetReader } from './aero.ts'
import { withBuilderCode } from './builderCode.ts'
import { clientAddressKeys, type ClientAddressKeys } from './clientAddress.ts'
import { countryDecision, readPlatformCountry } from './country.ts'
import { DECLARATION_V1_HASH } from './declaration.ts'
import { keyProofDigest, moiDomain, recoverStrict } from './eip712.ts'
import { failureKind } from './failure.ts'
import { isGateToken } from './gateTokens.ts'
import {
  POOL_GAP_LIMIT_BPS,
  giftValueUsd8,
  judgeGiftPrice,
  poolAgrees,
  readPriceInputs,
  type PriceBasis,
  type PriceInputs,
} from './price.ts'
import { gasWithMargin, quoteBuy, usdcBalanceSlot, type QuoteCall, type QuoteRefusal } from './quote.ts'
import { checkLimits, type Limiters } from './ratelimit.ts'
import { stockByToken } from './stocks.ts'
import type { Store } from './store.ts'
import { checkToken, type WatchBlock } from './tokenWatch.ts'
import { capsDecision } from './value.ts'

/** The vault's own cap on a sealed note (GiftVault.MAX_NOTE_BYTES). */
export const MAX_NOTE_BYTES = 512
/**
 * C24 values a gift at its creation block, which comes after this quote, so the gift must fit its cap with 5
 * percent to spare: a price that rises a little before the sender's transaction lands still leaves a gift
 * the approver can sign for.
 */
export const SEND_HEADROOM_PERCENT = 105n
/**
 * On the 96 hour basis the pool must still agree with the feed when the gift is created, after the sender's own
 * swap and any other trades before it lands, so the send asks for 5 percent of C24's 500 bps to spare: 475 bps.
 */
export const SEND_POOL_GAP_LIMIT_BPS = (POOL_GAP_LIMIT_BPS * 95n) / 100n
/**
 * Base mainnet has no Moi vault until its deploy. There the stock approval is simulated to this stand-in spender, only
 * to prove the bought amount can be approved, and nothing is handed out.
 */
export const NO_VAULT_SPENDER: Address = '0x000000000000000000000000000000000000dEaD'
/**
 * The least USDC a drop carries for each person, in USDC units: $1, the total divided by the people and cut
 * down. After the swap's fees and the quote's 1 percent margin each slot still holds far more than the $0.50
 * a claim needs for Moi to pay its fee (C24), so a drop is not made too small to open from Moi's page, where
 * the relayer is the only way to open it.
 */
export const DROP_LEAST_EACH_USDC = 1_000_000n

export type SendRefusal =
  | 'bad_request'
  | 'blocked_place'
  | 'declaration_required'
  | 'gate_token_not_listed'
  | 'bad_key_proof'
  | 'rate_limited'
  | 'token_under_review'
  | 'pricing_hold'
  | 'store_unavailable'
  | `quote_refused:${QuoteRefusal}`
  | 'price_unavailable'
  | 'pool_unfair'
  | 'bad_amount'
  | 'too_little_each'
  | 'too_close_to_cap'
  | 'simulation_failed'
  | 'upstream_error'
  | 'vault_not_deployed'

/** One call the sender signs: Moi's Builder Code ends its data and the gas limit is ours (C31, C43). */
export type GiftCall = QuoteCall

/** The whole send, in the order the sender signs it, proven by one simulation at exactly these gas limits. */
export type GiftBundle = Readonly<{
  kind: 'bundle'
  blockNumber: bigint
  deadline: bigint
  amountOut: bigint
  minOut: bigint
  amountPerSlot: bigint
  slots: number
  total: bigint
  valueUsd8: Readonly<{ total: bigint; perSlot: bigint }>
  calls: readonly [GiftCall, GiftCall, GiftCall, GiftCall]
}>

/** Only fixed codes leave this module. Upstream text goes to the log line, never into a result (standard 3). */
export type SendResult = GiftBundle | Readonly<{ kind: 'refuse'; code: SendRefusal }>

/** One line per request, for the server's own log. `detail` may hold RPC or router text and is never returned. */
export type SendLogLine = Readonly<{
  event: 'send_refused' | 'send_bundled' | 'send_no_vault'
  code?: SendRefusal
  detail?: string
  stock?: string
  blockNumber?: string
  simulated?: Readonly<Record<string, string>>
}>

/**
 * The send path on Base mainnet. Quotes, prices, the token watch and the bundle simulation all read
 * `mainnetClient`. `vault` is Moi's vault there, or null until it is deployed. `limiters` come from makeLimiters.
 */
export type SendDeps = Readonly<{
  mainnetClient: MainnetReader
  vault: Address | null
  store: Store
  limiters: Limiters
  log: (line: SendLogLine) => void
}>

/** What the platform says about the caller: the request's own headers, and the address it saw (C22, C29). */
export type SendMeta = Readonly<{ headers: Headers; clientIp: string }>

const HEX32 = /^0x[0-9a-fA-F]{64}$/
const DECIMAL = /^(0|[1-9][0-9]*)$/
const address = z.string().max(42).refine((value) => isAddress(value))

const requestSchema = z.strictObject({
  chainId: z.literal(BASE_MAINNET_CHAIN_ID),
  stock: address,
  usdcIn: z.string().max(10).regex(/^[1-9][0-9]*$/),
  buyer: address,
  slots: z.number().int().min(1).max(500),
  claimKey: address,
  keyProof: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  opensAt: z.string().max(20).regex(DECIMAL),
  expiry: z.string().max(20).regex(/^[1-9][0-9]*$/),
  gateToken: address,
  gateMin: z.string().max(78).regex(DECIMAL),
  sealedNote: z
    .string()
    .max(2 + 2 * MAX_NOTE_BYTES)
    .regex(/^0x(?:[0-9a-fA-F]{2})*$/),
  declarationHash: z.string().regex(HEX32),
})

/** The createGift fields that come from the sender, every one parsed. amountPerSlot is ours, from the quote. */
export type GiftTerms = Readonly<{
  slots: number
  claimKey: Address
  opensAt: bigint
  expiry: bigint
  gateToken: Address
  gateMin: bigint
  sealedNote: Hex
}>

type SendRequest = Readonly<{
  stock: Address
  usdcIn: bigint
  buyer: Address
  keyProof: Hex
  declarationHash: Hex
  terms: GiftTerms
}>

// One parse for every value that reaches the chain (C41): addresses checksummed, hex lowercased, numbers as
// range-checked bigints.
function parseRequest(input: unknown): SendRequest | undefined {
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) return undefined
  const r = parsed.data
  const opensAt = BigInt(r.opensAt)
  const expiry = BigInt(r.expiry)
  const gateMin = BigInt(r.gateMin)
  if (opensAt > maxUint64 || expiry > maxUint64 || gateMin > maxUint256) return undefined
  const claimKey = getAddress(r.claimKey)
  if (isAddressEqual(claimKey, zeroAddress)) return undefined
  return {
    stock: getAddress(r.stock),
    usdcIn: BigInt(r.usdcIn),
    buyer: getAddress(r.buyer),
    keyProof: r.keyProof.toLowerCase() as Hex,
    declarationHash: r.declarationHash.toLowerCase() as Hex,
    terms: {
      slots: r.slots,
      claimKey,
      opensAt,
      expiry,
      gateToken: getAddress(r.gateToken),
      gateMin,
      sealedNote: r.sealedNote.toLowerCase() as Hex,
    },
  }
}

/** Each slot's share of the quote's minimum out, rounded down, so the gift never needs more than was bought. */
export function amountPerSlotFor(minOut: bigint, slots: number): bigint {
  if (!Number.isInteger(slots) || slots < 1 || slots > 500) throw new RangeError('slots must be 1 to 500.')
  if (minOut < 0n) throw new RangeError('minOut cannot be negative.')
  return minOut / BigInt(slots)
}

/**
 * The C24 caps on a gift worth `perSlotUsd8` a slot and `totalUsd8` in all, after raising both by
 * SEND_HEADROOM_PERCENT and rounding up: true only when the gift would still fit with 5 percent to spare.
 */
export function fitsWithHeadroom(slots: number, perSlotUsd8: bigint, totalUsd8: bigint): boolean {
  const raised = (usd8: bigint) => (usd8 * SEND_HEADROOM_PERCENT + 99n) / 100n
  // capsDecision never reads the basis; the caller has already required a fresh price.
  const caps = capsDecision(
    { slots },
    { kind: 'priced', perSlotUsd8: raised(perSlotUsd8), totalUsd8: raised(totalUsd8), basis: 'within_24h' },
  )
  return caps.allowed
}

export type CreationJudgement =
  | Readonly<{ kind: 'fresh'; answer: bigint; basis: PriceBasis }>
  | Readonly<{ kind: 'refuse'; code: 'price_unavailable' | 'pool_unfair'; detail: string }>

/**
 * The C24 verdict the value rule can still reach when the gift is created, from `inputs` read at the quote block.
 * The swap lands by `deadline` at the latest, so the feed's age is taken there: an answer more than 24 hours old
 * by then needs the pool's agreement, and one more than 96 hours old is 'price_unavailable'. `poolMidUsd8` is the
 * pool as the gift will find it; on the 96 hour basis it must sit within `gapLimitBps` of the answer, else
 * 'pool_unfair'. Every other check is judgeGiftPrice's, in its order, with pool_disagrees as 'pool_unfair' and the
 * rest as 'price_unavailable'. A deadline before the quote block is 'price_unavailable'.
 */
export function judgeAtCreation(
  inputs: PriceInputs,
  deadline: bigint,
  poolMidUsd8: bigint,
  gapLimitBps: bigint,
): CreationJudgement {
  if (deadline < inputs.blockTimestamp) return { kind: 'refuse', code: 'price_unavailable', detail: 'deadline_before_quote' }
  const judged = judgeGiftPrice({ ...inputs, blockTimestamp: deadline, poolMidUsd8 })
  if (judged.kind === 'refuse') {
    const code = judged.reason === 'pool_disagrees' ? 'pool_unfair' : 'price_unavailable'
    return { kind: 'refuse', code, detail: `at_creation_${judged.reason}` }
  }
  if (judged.basis === 'within_96h_pool_agrees' && !poolAgrees(poolMidUsd8, judged.answer, gapLimitBps)) {
    return { kind: 'refuse', code: 'pool_unfair', detail: 'at_creation_pool_headroom' }
  }
  return { kind: 'fresh', answer: judged.answer, basis: judged.basis }
}

/**
 * Builds and proves everything a sender signs to buy a listed stock with USDC and gift it (C19, C22, C24, C31,
 * C43, C46). In this order, and the first failure is the answer:
 * 1. the request parses under a strict schema ('bad_request');
 * 2. the platform's country and region pass countryDecision ('blocked_place');
 * 3. the declaration hash is DECLARATION_V1_HASH ('declaration_required');
 * 4. the stock is a launch stock ('quote_refused:stock_unverified'), a holder gate names a token on our list
 *    ('gate_token_not_listed', C12), a drop carries at least DROP_LEAST_EACH_USDC of USDC for each person
 *    ('too_little_each'), and where the vault exists the key proof recovers to the claim key for this
 *    buyer, vault and chain ('bad_key_proof', C18); the claim key's private half never reaches the server;
 *    everything up to here is local, so a request refused above costs no store command and no chain read;
 *    then the caller's send ceiling on the platform-set client address, and the ceiling of the block around
 *    it, its IPv4 /24 or IPv6 /48 ('rate_limited', also when the platform gave no address;
 *    'store_unavailable', C29);
 * 5. checkToken at the latest block ('token_under_review'; 'pricing_hold' while a multiplier change waits for the
 *    feed; 'store_unavailable', 'upstream_error');
 * 6. quoteBuy for the buyer ('quote_refused:<its reason>');
 * 7. at the quote block: the feed price is fresh by C24 ('price_unavailable'), the pool's mid price is within
 *    500 bps of the feed whatever the freshness basis ('pool_unfair'), and judgeAtCreation at the quote's
 *    deadline on that pool passes, so the feed cannot go stale or leave its basis before the swap lands
 *    ('price_unavailable', 'pool_unfair'); amountPerSlot (minimum out divided by slots, rounded down) is above
 *    zero ('bad_amount'), and the value the minimum out buys at the feed fits its cap with 5 percent headroom
 *    ('too_close_to_cap');
 * 8. the bundle: the quote's USDC approval and swap, a stock approval to the vault for exactly amountPerSlot
 *    times slots, and createGift, every call ending with DATA_SUFFIX, then a read of the pool's slot0, run by
 *    simulateCalls in one simulated block on the quote block with only the buyer's USDC overridden. It must show
 *    exactly the quoted USDC leaving, at least the minimum out arriving, the vault's balance and liabilities
 *    rising by exactly the gift and its GiftCreated for this buyer; the stock approval and createGift get 1.2
 *    times their simulated gas and the whole bundle is simulated again at exactly those limits
 *    ('simulation_failed', 'upstream_error');
 * 9. on the pool as that final run leaves it: judgeAtCreation at the deadline with SEND_POOL_GAP_LIMIT_BPS
 *    ('pool_unfair', 'price_unavailable'), then the cap with 5 percent headroom on the value at the higher of
 *    the feed and that pool mid ('too_close_to_cap'), so a gift handed over can still be approved later.
 * With no vault (Base mainnet, until its deploy) step 8 runs through the stock approval only, to NO_VAULT_SPENDER, step 9
 * runs on its pool read, and a request that passes logs what it proved as 'send_no_vault' and answers
 * 'vault_not_deployed'. Every request is logged once; only fixed codes are returned. Nothing here signs or sends a
 * transaction.
 */
export async function prepareGift(deps: SendDeps, input: unknown, meta: SendMeta): Promise<SendResult> {
  const trail: Trail = {}
  let result: SendResult
  try {
    result = await prepare(deps, input, meta, trail)
  } catch (error) {
    // The kind of failure only, for whoever reads the log: never its message, which can carry an RPC address.
    trail.detail = `unexpected_failure: ${failureKind(error)}`
    result = { kind: 'refuse', code: 'upstream_error' }
  }
  const event = result.kind === 'bundle' ? 'send_bundled' : result.code === 'vault_not_deployed' ? 'send_no_vault' : 'send_refused'
  const line: Record<string, unknown> = {
    event,
    code: result.kind === 'refuse' ? result.code : undefined,
    detail: trail.detail,
    stock: trail.stock,
    blockNumber: trail.blockNumber?.toString(),
    simulated: trail.simulated,
  }
  deps.log(Object.fromEntries(Object.entries(line).filter(([, value]) => value !== undefined)) as SendLogLine)
  return result
}

type Trail = { detail?: string; stock?: string; blockNumber?: bigint; simulated?: Readonly<Record<string, string>> }

async function prepare(deps: SendDeps, input: unknown, meta: SendMeta, trail: Trail): Promise<SendResult> {
  const refuse = (code: SendRefusal, detail?: string): SendResult => {
    if (detail !== undefined) trail.detail = detail
    return { kind: 'refuse', code }
  }
  const note = (detail: string) => {
    trail.detail = detail
  }
  const { mainnetClient: client, vault, store } = deps

  const request = parseRequest(input)
  if (request === undefined) return refuse('bad_request')
  const { buyer, terms } = request

  const place = readPlatformCountry(meta.headers)
  const placeDecision = countryDecision(place.country, place.region)
  if (!placeDecision.allowed) return refuse('blocked_place', placeDecision.reason)
  if (request.declarationHash !== DECLARATION_V1_HASH) return refuse('declaration_required')

  const stock = stockByToken(request.stock)
  if (stock === undefined) return refuse('quote_refused:stock_unverified', 'not_a_launch_stock')
  trail.stock = stock.ticker
  const gated = !isAddressEqual(terms.gateToken, zeroAddress)
  if (gated && !isGateToken(BASE_MAINNET_CHAIN_ID, terms.gateToken)) return refuse('gate_token_not_listed')
  if (terms.slots > 1 && request.usdcIn / BigInt(terms.slots) < DROP_LEAST_EACH_USDC) return refuse('too_little_each')
  if (vault !== null) {
    const signer = await recoverStrict(keyProofDigest(moiDomain(BASE_MAINNET_CHAIN_ID, vault), buyer), request.keyProof)
    if (signer === null || !isAddressEqual(signer, terms.claimKey)) return refuse('bad_key_proof')
  }

  // C29: everything from here reads the chain and the store for seconds, with no sign-in in front of it, so
  // it sits behind a ceiling counted on the address the platform saw, never on anything the caller sets.
  let keys: ClientAddressKeys
  try {
    keys = clientAddressKeys(meta.clientIp, { ipv4Aggregate: true })
  } catch {
    return refuse('rate_limited', 'no_client_address')
  }
  const aggregate = keys.aggregate === undefined ? {} : { aggregateKey: keys.aggregate }
  const limited = await checkLimits(deps.limiters, { clientKey: keys.address, ...aggregate, counting: 'send' })
  if (limited === 'limited') return refuse('rate_limited', 'client_address')
  if (limited !== 'ok') return refuse('store_unavailable', 'rate_limit')

  let latest: WatchBlock
  try {
    const head = await client.getBlock({ blockTag: 'latest' })
    latest = { number: head.number, timestamp: head.timestamp }
  } catch (error) {
    return refuse('upstream_error', reasonOf(error))
  }
  // A pricing hold stops this path too: a send is priced, and the feed has not caught up with the multiplier.
  const watch = await checkToken({ client, chainId: BASE_MAINNET_CHAIN_ID, vault, store }, stock.token, latest)
  if (watch === 'under_review') return refuse('token_under_review')
  if (watch !== 'ok') return refuse(watch)

  const quote = await quoteBuy(client, { stock, usdcIn: request.usdcIn, buyer, recipient: buyer }, (line) => note(line.detail))
  if (quote.kind === 'refuse') return refuse(`quote_refused:${quote.reason}`)
  trail.blockNumber = quote.blockNumber

  let inputs: PriceInputs
  try {
    inputs = await readPriceInputs(client, stock, quote.blockNumber)
  } catch (error) {
    return refuse('upstream_error', reasonOf(error))
  }
  const price = judgeGiftPrice(inputs)
  if (price.kind === 'refuse') return refuse(price.reason === 'pool_disagrees' ? 'pool_unfair' : 'price_unavailable', price.reason)
  // C31 fairness: a feed can be fresh while the pool trades far from it, and the sender would overpay.
  if (!poolAgrees(inputs.poolMidUsd8, price.answer)) return refuse('pool_unfair')
  const byDeadline = judgeAtCreation(inputs, quote.deadline, inputs.poolMidUsd8, POOL_GAP_LIMIT_BPS)
  if (byDeadline.kind === 'refuse') return refuse(byDeadline.code, byDeadline.detail)

  const amountPerSlot = amountPerSlotFor(quote.minOut, terms.slots)
  if (amountPerSlot === 0n) return refuse('bad_amount')
  const total = amountPerSlot * BigInt(terms.slots)
  // Valued on the minimum out, which is never below what the gift will hold.
  const valueAt = (usd8: bigint) => ({ total: giftValueUsd8(quote.minOut, usd8), perSlot: giftValueUsd8(amountPerSlot, usd8) })
  const valueUsd8 = valueAt(price.answer)
  if (!fitsWithHeadroom(terms.slots, valueUsd8.perSlot, valueUsd8.total)) return refuse('too_close_to_cap')

  const plan = {
    chainId: BASE_MAINNET_CHAIN_ID,
    buyer,
    token: stock.token,
    terms,
    amountPerSlot,
    keyProof: request.keyProof,
    purchase: { usdcIn: request.usdcIn, minOut: quote.minOut, calls: quote.calls },
    onTopOf: quote.blockNumber,
  }
  let fitted: FittedGift | undefined
  let poolAfter: bigint | undefined
  if (vault === null) {
    const proven = await simulateWithoutVault(client, plan, note)
    if (typeof proven === 'string') return refuse(proven)
    trail.simulated = proven.simulated
    poolAfter = proven.poolMidAfterUsd8
  } else {
    const bundled = await bundleGift(client, { ...plan, vault }, note)
    if (typeof bundled === 'string') return refuse(bundled)
    trail.simulated = bundled.simulated
    fitted = bundled
    poolAfter = bundled.poolMidAfterUsd8
  }
  if (poolAfter === undefined) return refuse('simulation_failed', 'the bundle read no pool price after the swap')

  // The value rule judges the gift on the pool its own swap leaves behind, not the one the quote saw.
  const atCreation = judgeAtCreation(inputs, quote.deadline, poolAfter, SEND_POOL_GAP_LIMIT_BPS)
  if (atCreation.kind === 'refuse') return refuse(atCreation.code, atCreation.detail)
  // A feed update before creation can move the answer toward the market, so the cap must hold at both prices.
  const capped = valueAt(poolAfter > atCreation.answer ? poolAfter : atCreation.answer)
  if (!fitsWithHeadroom(terms.slots, capped.perSlot, capped.total)) return refuse('too_close_to_cap', 'at the pool price after the swap')

  if (fitted === undefined) {
    return refuse('vault_not_deployed', 'simulated through the stock approval and judged after the swap; no vault on Base mainnet yet')
  }
  const [usdcApprove, swap] = quote.calls
  const [stockApprove, create] = fitted.calls
  return Object.freeze({
    kind: 'bundle',
    blockNumber: quote.blockNumber,
    deadline: quote.deadline,
    amountOut: quote.amountOut,
    minOut: quote.minOut,
    amountPerSlot,
    slots: terms.slots,
    total,
    valueUsd8: Object.freeze(valueUsd8),
    calls: Object.freeze([usdcApprove, swap, stockApprove, create] as const),
  })
}

/**
 * A gift to bundle on network `chainId`. `purchase` is the quote's two calls, Base mainnet only; without it the
 * buyer must already hold the stock.
 */
export type GiftPlan = Readonly<{
  chainId: number
  buyer: Address
  token: Address
  vault: Address
  terms: GiftTerms
  amountPerSlot: bigint
  keyProof: Hex
  purchase?: Readonly<{ usdcIn: bigint; minOut: bigint; calls: readonly [QuoteCall, QuoteCall] }>
  onTopOf?: bigint
}>

/** The simulation reads the bundle needs. Any viem public client for the gift's network answers them. */
export type BundleReader = Pick<MainnetReader, 'getChainId' | 'simulateCalls'>

export type FittedGift = Readonly<{
  /** The stock approval and createGift, each with its Builder Code and a gas limit the final simulation used. */
  calls: readonly [GiftCall, GiftCall]
  /** What the final simulation showed, as decimal strings for the log. */
  simulated: Readonly<Record<string, string>>
  /** With a purchase, the pool's mid price in dollars with 8 decimals as the final simulation left it. */
  poolMidAfterUsd8?: bigint
}>

type BundleFailure = 'simulation_failed' | 'upstream_error'

/** The stock approval to `spender` for exactly amountPerSlot times slots, and createGift, each ending with DATA_SUFFIX (C43). */
export function giftCallData(
  plan: Pick<GiftPlan, 'token' | 'terms' | 'amountPerSlot' | 'keyProof'>,
  spender: Address,
): Readonly<{ approve: Hex; create: Hex }> {
  const total = plan.amountPerSlot * BigInt(plan.terms.slots)
  const approve = withBuilderCode(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, total] }))
  const create = withBuilderCode(
    encodeFunctionData({
      abi: giftVaultAbi,
      functionName: 'createGift',
      args: [
        {
          token: plan.token,
          amountPerSlot: plan.amountPerSlot,
          slots: plan.terms.slots,
          claimKey: plan.terms.claimKey,
          opensAt: plan.terms.opensAt,
          expiry: plan.terms.expiry,
          gateToken: plan.terms.gateToken,
          gateMin: plan.terms.gateMin,
          sealedNote: plan.terms.sealedNote,
        },
        plan.keyProof,
      ],
    }),
  )
  return { approve, create }
}

/**
 * Proves a gift's bundle on a chain with a vault and sets the gas of its last two calls (C31). The bundle (the
 * purchase calls when `plan.purchase` is given, then the stock approval and createGift) runs in one simulated
 * block on top of `plan.onTopOf` from the buyer, with only the buyer's USDC balance overridden when there is a
 * purchase, and with balance and liability reads before and after. It must show: every call succeeding; with
 * a purchase, exactly usdcIn leaving and at least minOut arriving, else the buyer's balance falling by exactly
 * the gift; the vault's balance and liabilities rising by exactly amountPerSlot times slots; and the vault's
 * GiftCreated naming this buyer, token, claim key, amount and slots. The approval and createGift then get 1.2
 * times their simulated gas, and the bundle is simulated again at exactly those limits under the same checks.
 * With a purchase each run ends by reading the stock's pinned pool, and the final run's mid price comes back as
 * poolMidAfterUsd8. 'simulation_failed' when a check fails and 'upstream_error' when the RPC fails or reports
 * another chain than `plan.chainId`, the reason going to `log`. Nothing is sent.
 */
export async function bundleGift(
  client: BundleReader,
  plan: GiftPlan,
  log: (detail: string) => void,
): Promise<FittedGift | BundleFailure> {
  const { approve, create } = giftCallData(plan, plan.vault)
  const first = await runBundle(client, plan, plan.vault, [
    { to: plan.token, data: approve },
    { to: plan.vault, data: create },
  ])
  if ('failure' in first) return failed(first, log)
  const firstCheck = checkWithVault(plan, first)
  if (firstCheck !== undefined) return failed({ failure: 'simulation_failed', detail: firstCheck }, log)
  const [approveUsed = 0n, createUsed = 0n] = first.gasUsed.slice(-2)
  const calls = [
    Object.freeze({ to: plan.token, data: approve, gas: gasWithMargin(approveUsed) }),
    Object.freeze({ to: plan.vault, data: create, gas: gasWithMargin(createUsed) }),
  ] as const
  const final = await runBundle(client, plan, plan.vault, calls)
  if ('failure' in final) return failed(final, log)
  const finalCheck = checkWithVault(plan, final)
  if (finalCheck !== undefined) return failed({ failure: 'simulation_failed', detail: `at the set gas limits: ${finalCheck}` }, log)
  return Object.freeze({
    calls: Object.freeze(calls),
    simulated: Object.freeze({
      ...(final.usdcSpent === undefined ? {} : { usdcSpent: final.usdcSpent.toString() }),
      buyerStockChange: final.buyerDelta.toString(),
      vaultStockChange: String(final.vaultDelta),
      liabilitiesChange: String(final.owedDelta),
      giftId: String(final.giftCreated?.giftId),
      approveGas: calls[0].gas.toString(),
      createGiftGas: calls[1].gas.toString(),
      ...(final.poolMidAfterUsd8 === undefined ? {} : { poolMidAfterUsd8: final.poolMidAfterUsd8.toString() }),
    }),
    ...(final.poolMidAfterUsd8 === undefined ? {} : { poolMidAfterUsd8: final.poolMidAfterUsd8 }),
  })
}

type ProvenWithoutVault = Readonly<{ simulated: Readonly<Record<string, string>>; poolMidAfterUsd8: bigint }>

// Base mainnet before its vault exists: the purchase and a stock approval to a stand-in spender, proving the buyer ends up
// holding at least the minimum out and can approve the whole gift. Nothing from here is ever handed out.
async function simulateWithoutVault(
  client: BundleReader,
  plan: Omit<GiftPlan, 'vault'>,
  log: (detail: string) => void,
): Promise<ProvenWithoutVault | BundleFailure> {
  const { approve } = giftCallData(plan, NO_VAULT_SPENDER)
  const run = await runBundle(client, plan, null, [{ to: plan.token, data: approve }])
  if ('failure' in run) return failed(run, log)
  const purchase = plan.purchase
  if (purchase === undefined || run.usdcSpent !== purchase.usdcIn || run.buyerDelta < purchase.minOut) {
    const detail = `spent ${run.usdcSpent} of ${purchase?.usdcIn}, received ${run.buyerDelta} for a minimum of ${purchase?.minOut}`
    return failed({ failure: 'simulation_failed', detail }, log)
  }
  if (run.poolMidAfterUsd8 === undefined) return failed({ failure: 'simulation_failed', detail: 'no pool read after the swap' }, log)
  return Object.freeze({
    simulated: Object.freeze({
      usdcSpent: run.usdcSpent.toString(),
      stockReceived: run.buyerDelta.toString(),
      stockApproveGasUsed: String(run.gasUsed.at(-1)),
      poolMidAfterUsd8: run.poolMidAfterUsd8.toString(),
    }),
    poolMidAfterUsd8: run.poolMidAfterUsd8,
  })
}

type Failed = Readonly<{ failure: BundleFailure; detail: string }>

function failed(why: Failed, log: (detail: string) => void): BundleFailure {
  log(why.detail)
  return why.failure
}

type CreatedEvent = Readonly<{ giftId: bigint; sender: Address; token: Address; claimKey: Address; amountPerSlot: bigint; slots: number }>

type BundleRun = Readonly<{
  usdcSpent?: bigint
  buyerDelta: bigint
  vaultDelta?: bigint
  owedDelta?: bigint
  gasUsed: readonly bigint[]
  giftCreated?: CreatedEvent
  poolMidAfterUsd8?: bigint
}>

type Reading = Readonly<{ name: 'usdc' | 'buyer' | 'vault' | 'owed'; to: Address; abi: typeof erc20Abi | typeof giftVaultAbi; functionName: string; args: readonly unknown[] }>

type SimulatedCall = Readonly<{ status: string; result?: unknown; gasUsed: bigint; logs?: Log[]; error?: unknown }>

async function runBundle(
  client: BundleReader,
  plan: Omit<GiftPlan, 'vault'>,
  vault: Address | null,
  giftCalls: ReadonlyArray<Readonly<{ to: Address; data: Hex; gas?: bigint }>>,
): Promise<BundleRun | Failed> {
  const { buyer, token, purchase } = plan
  const reads: Reading[] = [
    ...(purchase === undefined ? [] : [{ name: 'usdc', to: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [buyer] } as const]),
    { name: 'buyer', to: token, abi: erc20Abi, functionName: 'balanceOf', args: [buyer] },
    ...(vault === null
      ? []
      : ([
          { name: 'vault', to: token, abi: erc20Abi, functionName: 'balanceOf', args: [vault] },
          { name: 'owed', to: vault, abi: giftVaultAbi, functionName: 'liabilities', args: [token] },
        ] as const)),
  ]
  const sent = [...(purchase?.calls ?? []), ...giftCalls]
  const labels = [...(purchase === undefined ? [] : ['USDC approval', 'swap']), 'stock approval', 'createGift']
  const asCall = ({ to, abi, functionName, args }: Reading) => ({ to, abi, functionName, args })
  // The pinned record's pool, never one the caller names, so the price read back is the one the value rule reads.
  const pool = purchase === undefined ? undefined : stockByToken(token)?.pool
  const poolRead = pool === undefined ? [] : [{ to: pool, abi: clPoolAbi, functionName: 'slot0', args: [] }]
  let results: readonly SimulatedCall[]
  try {
    if ((await client.getChainId()) !== plan.chainId) return { failure: 'upstream_error', detail: `the RPC is not chain ${plan.chainId}` }
    if (purchase !== undefined && plan.chainId !== BASE_MAINNET_CHAIN_ID) {
      return { failure: 'simulation_failed', detail: 'a purchase runs only on Base mainnet' }
    }
    if (purchase !== undefined && pool === undefined) return { failure: 'simulation_failed', detail: 'a purchase needs a launch stock' }
    const run = await client.simulateCalls({
      account: buyer,
      blockNumber: plan.onTopOf,
      calls: [...reads.map(asCall), ...sent, ...reads.map(asCall), ...poolRead] as Parameters<BundleReader['simulateCalls']>[0]['calls'],
      ...(purchase === undefined
        ? {}
        : {
            stateOverrides: [
              { address: BASE_USDC, stateDiff: [{ slot: usdcBalanceSlot(buyer), value: toHex(purchase.usdcIn, { size: 32 }) }] },
            ],
          }),
    })
    results = run.results as readonly SimulatedCall[]
  } catch (error) {
    return { failure: 'upstream_error', detail: reasonOf(error) }
  }
  const after = reads.length + sent.length
  if (results.length !== after + reads.length + poolRead.length) {
    return { failure: 'upstream_error', detail: 'the simulation returned the wrong number of results' }
  }
  for (const [index, result] of results.entries()) {
    if (result.status === 'success') continue
    const inSent = index - reads.length
    const what = inSent >= 0 && inSent < sent.length ? labels[inSent] : index >= after + reads.length ? 'the pool read' : 'a balance read'
    return { failure: 'simulation_failed', detail: `${what} reverted: ${reasonOf(result.error)}` }
  }
  let poolMidAfterUsd8: bigint | undefined
  if (poolRead.length > 0) {
    const sqrtPriceX96 = (results.at(-1)?.result as readonly unknown[] | undefined)?.[0]
    if (typeof sqrtPriceX96 !== 'bigint' || sqrtPriceX96 <= 0n) {
      return { failure: 'simulation_failed', detail: 'the pool read after the swap returned no price' }
    }
    poolMidAfterUsd8 = usd8FromSqrtPriceX96(sqrtPriceX96)
  }
  const change = (name: Reading['name']): bigint | undefined => {
    const index = reads.findIndex((read) => read.name === name)
    if (index < 0) return undefined
    return (results[after + index]?.result as bigint) - (results[index]?.result as bigint)
  }
  const usdcChange = change('usdc')
  const created =
    vault === null
      ? undefined
      : parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftCreated', logs: results[after - 1]?.logs ?? [] }).find((log) =>
          isAddressEqual(log.address, vault),
        )
  return {
    ...(usdcChange === undefined ? {} : { usdcSpent: -usdcChange }),
    buyerDelta: change('buyer') ?? 0n,
    ...(vault === null ? {} : { vaultDelta: change('vault'), owedDelta: change('owed') }),
    gasUsed: results.slice(reads.length, after).map((result) => result.gasUsed),
    ...(poolMidAfterUsd8 === undefined ? {} : { poolMidAfterUsd8 }),
    ...(created === undefined
      ? {}
      : {
          giftCreated: {
            giftId: created.args.giftId,
            sender: created.args.sender,
            token: created.args.token,
            claimKey: created.args.claimKey,
            amountPerSlot: created.args.amountPerSlot,
            slots: created.args.slots,
          },
        }),
  }
}

// C31: nothing moves but USDC out of the buyer and the gift into the vault. Returns why not, or undefined.
function checkWithVault(plan: GiftPlan, run: BundleRun): string | undefined {
  const total = plan.amountPerSlot * BigInt(plan.terms.slots)
  const { purchase } = plan
  if (purchase !== undefined) {
    if (run.usdcSpent !== purchase.usdcIn) return `USDC spent ${run.usdcSpent}, quoted ${purchase.usdcIn}`
    if (run.buyerDelta + total < purchase.minOut) return `the buyer received ${run.buyerDelta + total}, minimum ${purchase.minOut}`
  } else if (run.buyerDelta !== -total) {
    return `the buyer's stock moved by ${run.buyerDelta}, expected -${total}`
  }
  if (run.vaultDelta !== total || run.owedDelta !== total) {
    return `the vault's balance moved by ${run.vaultDelta} and its liabilities by ${run.owedDelta}, expected ${total}`
  }
  const g = run.giftCreated
  if (
    g === undefined ||
    !isAddressEqual(g.sender, plan.buyer) ||
    !isAddressEqual(g.token, plan.token) ||
    !isAddressEqual(g.claimKey, plan.terms.claimKey) ||
    g.amountPerSlot !== plan.amountPerSlot ||
    g.slots !== plan.terms.slots
  ) {
    return 'no GiftCreated from the vault for this buyer, token, claim key, amount and slots'
  }
  return undefined
}

function reasonOf(error: unknown): string {
  if (error instanceof BaseError) return error.shortMessage
  return error instanceof Error ? error.message : String(error)
}
