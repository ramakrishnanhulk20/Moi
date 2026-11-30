import type { Address } from 'viem'
import { checkLimits, type Limiters } from '@moi/base/ratelimit'
import type { VaultBuyRequest, VaultBuyResult } from '@moi/bnb/escrow/routeQuote'
import { offeredForPurchase } from '@moi/bnb/escrow/value'
import type { ChainRules, SharedServices } from '@moi/escrow/adapter'
import { clientKeysOf, isPublicCode, loggableDetail, regionDecision } from '@moi/escrow/gate'
import { parseAddress } from '@moi/escrow/registry'
import { buyBoundsDecision } from '@moi/escrow/serverOk'
import { amountOf, exactKeys, priceCache, slotsOf, tokenOf, type PriceCache } from './basePrice.ts'
import type { BnbDeps } from './bnbDeps.ts'
import { UNAVAILABLE_ANSWER, type Handled, type RouteContext } from './frame.ts'

// The BNB Chain price a sender sees while still typing (RAM 30 Nov): the price part of quoteVaultBuy, for the vault
// itself, before any wallet opens. Binance's route bytes are read and thrown away, never stored, and no payer, payer
// proof, session or signature is involved.

const CHAIN_ID = 56
/**
 * quoteVaultBuy asks Binance for a route built for the vault first, and needs a payer that is neither zero nor the
 * vault for the case where Binance refuses the vault. No sender's wallet is known here, so the payer is this address
 * nobody holds, and a route Binance built for it instead of the vault is refused.
 */
export const PRICE_ONLY_PAYER: Address = '0x000000000000000000000000000000000000dEaD'

export type BnbPriceDeps = Readonly<{
  vault: Address
  shared: Pick<SharedServices, 'clientAddress' | 'platformCountry' | 'failureKind'>
  limiters: Limiters
  rules: ChainRules
  /** quoteVaultBuy on BNB Chain's version 3 vault. */
  quote: (request: VaultBuyRequest) => Promise<VaultBuyResult>
  cache: PriceCache<VaultBuyResult>
  log: (line: object) => void
}>

const bnbCache = priceCache<VaultBuyResult>()

/**
 * The price route's deps from the version 3 BNB deps: the vault, its region rules, the limiters and quoteVaultBuy
 * only. The store, the approver, the relayer, the payer proof and the signature log are never handed on. One cache
 * per instance. Null while the purchase settings are not set up, since the price needs Binance's keys.
 */
export function bnbPriceDeps(deps: BnbDeps, cache: PriceCache<VaultBuyResult> = bnbCache): BnbPriceDeps | null {
  const { buy } = deps
  if (buy === null) return null
  return Object.freeze({ vault: buy.vault, shared: buy.shared, limiters: buy.limiters, rules: buy.rules, quote: buy.quote, cache, log: buy.log })
}

type Outcome = Readonly<{ kind: string; [field: string]: unknown }>
type Trail = { onThrow: string; detail?: string; fields: Record<string, string | number | boolean> }

function refuse(trail: Trail, code: string, detail?: string): Outcome {
  if (detail !== undefined) trail.detail = detail
  return { kind: 'refused', code }
}

/**
 * POST /api/bnb/buy-price { chainId: 56, vault, token, slots, amountIn }: the price quoteVaultBuy finds for this
 * purchase, with no wallet, session or signature. In order, each refusal prefixed 'price:': the platform's place
 * against BNB Chain's rules ('blocked_place'); the request ceiling on the caller's address ('rate_limited',
 * 'store_unavailable'); exactly these five fields for chain 56 and the version 3 BNB vault, a non-zero token, 1 to
 * 500 slots and a positive amount of BSC-USD in its 18-decimal units ('bad_request'); a stock offered for purchase
 * ('bad_token', SPYB and QQQB included); then quoteVaultBuy for the vault with PRICE_ONLY_PAYER ('<its code>'), shared
 * with an identical token and amount for PRICE_CACHE_MS because Binance is the costly call; the answer must be for
 * this token, amount and vault, with bytes built for the vault ('quote_refused'). Answers { kind: 'price', block,
 * stockOut, minStockOut, sharesPerSlotAtLeast }, the last being minStockOut / slots rounded down. Sets no cookie.
 * Answers 'unavailable' with 503 for null deps (bnbPriceDeps).
 */
export async function bnbBuyPrice(deps: BnbPriceDeps | null, body: unknown, context: RouteContext): Promise<Handled> {
  if (deps === null) return UNAVAILABLE_ANSWER
  const trail: Trail = { onThrow: 'price:blocked_place', fields: {} }
  let result: Outcome
  try {
    result = await price(deps, body, context, trail)
  } catch (error) {
    result = refuse(trail, trail.onThrow, `unexpected_failure: ${loggableDetail(deps.shared.failureKind(error))}`)
  }
  if (result.kind === 'refused' && !isPublicCode(result.code)) result = refuse(trail, trail.onThrow, 'unpublished_code')
  const line: Record<string, string | number | boolean> = { event: 'bnb_buy_price', outcome: result.kind, ...trail.fields }
  if (result.kind === 'refused') line.code = String(result.code)
  if (trail.detail !== undefined) line.detail = loggableDetail(trail.detail)
  deps.log(line)
  return result
}

async function price(deps: BnbPriceDeps, body: unknown, { meta }: RouteContext, trail: Trail): Promise<Outcome> {
  const place = deps.shared.platformCountry(meta.headers)
  const decision = regionDecision(deps.rules.regions, place.country, place.region)
  if (!decision.allowed) return refuse(trail, 'price:blocked_place', decision.reason)

  trail.onThrow = 'price:rate_limited'
  const keys = clientKeysOf(deps.shared.clientAddress, meta.clientIp, true)
  if (keys === undefined) return refuse(trail, 'price:rate_limited', 'no_client_address')
  const limited = await checkLimits(deps.limiters, { clientKey: keys.address, ...(keys.aggregate === undefined ? {} : { aggregateKey: keys.aggregate }), counting: 'request' })
  if (limited === 'limited') return refuse(trail, 'price:rate_limited', 'client_address')
  if (limited !== 'ok') return refuse(trail, 'price:store_unavailable', 'rate_limit')

  trail.onThrow = 'price:bad_request'
  const b = exactKeys(body, ['chainId', 'vault', 'token', 'slots', 'amountIn'])
  const vault = typeof b?.vault === 'string' && b.vault.length <= 42 ? parseAddress(b.vault) : null
  const token = tokenOf(b?.token)
  const slots = slotsOf(b?.slots)
  const amountIn = amountOf(b?.amountIn)
  if (b?.chainId !== CHAIN_ID || vault !== deps.vault || token === undefined || slots === undefined || amountIn === undefined) return refuse(trail, 'price:bad_request')
  if (!offeredForPurchase(token)) return refuse(trail, 'price:bad_token')
  // The same bounds the approval applies, so the page never shows a price for a gift Moi would then refuse to sign.
  const bounds = buyBoundsDecision(CHAIN_ID, slots, amountIn)
  if (!bounds.allowed) {
    if (bounds.reason === 'over_personal_cap' || bounds.reason === 'over_drop_cap') return refuse(trail, 'price:over_cap')
    return refuse(trail, bounds.reason === 'too_little_each' ? 'price:too_little_each' : 'price:bad_amount')
  }

  trail.onThrow = 'price:chain_unavailable'
  const key = `${vault}:${token}:${amountIn}`
  const quoted = await deps.cache.answer(key, () => deps.quote({ token, amountIn, payer: PRICE_ONLY_PAYER, vault }), (answer) => answer.kind === 'quoted')
  if (quoted.kind !== 'quoted') {
    const answer = quoted.vaultRefusal === null ? '' : ` binance ${quoted.vaultRefusal.httpStatus} ${quoted.vaultRefusal.code ?? ''}`
    return refuse(trail, `price:${quoted.code}`, `${quoted.detail ?? ''}${answer}`)
  }
  const q = quoted.quote
  trail.fields.block = typeof q.block?.number === 'bigint' ? q.block.number.toString() : 'none'
  // The quote is checked like input: this token, amount and vault, with the bytes Binance built for the vault itself.
  const same = parseAddress(q.token) === token && q.amountIn === amountIn && parseAddress(q.vault) === vault && typeof q.block?.number === 'bigint'
  if (!same) return refuse(trail, 'price:quote_refused', 'quote_mismatch')
  if (q.builtFor !== 'vault') return refuse(trail, 'price:quote_refused', 'built_for_payer')
  return {
    kind: 'price',
    block: q.block.number,
    stockOut: q.stockOut,
    minStockOut: q.minStockOut,
    sharesPerSlotAtLeast: q.minStockOut / BigInt(slots),
  }
}
