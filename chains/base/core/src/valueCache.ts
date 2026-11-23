import { getAddress } from 'viem'
import { z } from 'zod'
import { BASE_MAINNET_CHAIN_ID, type MainnetReader } from './aero.ts'
import { assertChainId } from './chain.ts'
import {
  readCreationBlock,
  readGiftVerdict,
  writeCreationBlock,
  writeGiftVerdict,
  type GiftRef,
  type Store,
} from './store.ts'
import { giftCreationBlock, giftValue, type CreationBlockReader, type GiftValue, type PricedGift } from './value.ts'
import type { Gift } from './vault.ts'

export type ValueCacheDeps = Readonly<{
  store: Store
  mainnetClient: MainnetReader
  /** The gift's own network, read for the creation-block search. */
  client: CreationBlockReader & { getChainId: () => Promise<number> }
  deployBlock: bigint
}>

/**
 * What one gift is worth, or why it cannot be priced. `permanent` is true when no later valuation can answer
 * differently, so the caller may stop asking; false when a retry might price it. `feedBlock` is the block the
 * answer's multiplier was compared at, wherever that check ran, and `priceBlock` the block valued after a
 * multiplier change.
 */
export type GiftVerdict =
  | PricedGift
  | Readonly<{
      kind: 'refuse'
      reason: 'not_a_launch_stock' | 'price_refused'
      detail: string
      permanent: boolean
      feedBlock?: bigint
      priceBlock?: bigint
    }>

export type CachedGiftValue = GiftVerdict | Readonly<{ kind: 'store_unavailable'; detail: string }>

// The two refusals a later valuation can answer differently, so neither is ever stored.
const PASSING_DETAILS: ReadonlySet<string> = new Set(['upstream_error', 'price_pending'])

const DECIMAL = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
// Our own detail texts: a PriceRefusal code, or "token <address> on chain <id>" for a token we do not price.
const PRICE_DETAIL = z.string().regex(/^[a-z_]{1,40}$/).refine((detail) => !PASSING_DETAILS.has(detail))
const TOKEN_DETAIL = z.string().regex(/^[0-9A-Za-z: ]{1,100}$/)

// Every mainnet price passed the multiplier check, so a stored price without its block was not written by us,
// and a price after a multiplier change always names the block it was valued at.
const storedVerdict = z.union([
  z.strictObject({
    kind: z.literal('priced'),
    perSlotUsd8: DECIMAL,
    totalUsd8: DECIMAL,
    basis: z.enum(['within_24h', 'within_96h_pool_agrees']),
    feedBlock: DECIMAL,
  }),
  z.strictObject({
    kind: z.literal('priced'),
    perSlotUsd8: DECIMAL,
    totalUsd8: DECIMAL,
    basis: z.literal('first_price_after_change'),
    feedBlock: DECIMAL,
    priceBlock: DECIMAL,
  }),
  z.strictObject({ kind: z.literal('refuse'), reason: z.literal('not_a_launch_stock'), detail: TOKEN_DETAIL }),
  z.strictObject({
    kind: z.literal('refuse'),
    reason: z.literal('price_refused'),
    detail: PRICE_DETAIL,
    feedBlock: DECIMAL.optional(),
    priceBlock: DECIMAL.optional(),
  }),
])

/**
 * The gift's value verdict (C24), found once and stored under the gift's hash tag, so the gate, the decline
 * route and the keeper all see the same answer and never pay for the same valuation twice (C30).
 * - Base mainnet values a gift at its creation block, whose state never changes, so the first verdict is stored
 *   with SET NX and never recomputed: a price, or a refusal with `permanent` true for every reason except a
 *   failed read ('price_refused' with detail 'upstream_error') and a feed that has not answered since a
 *   multiplier change ('price_pending'), which are returned with `permanent` false and stored nowhere, so the
 *   gate and the keeper value the gift again later. A feed still silent a week after the change is
 *   'price_never_came', permanent and stored, so a retired feed cannot make the keeper value one gift for ever.
 *   The block the multiplier check found (`feedBlock`) is stored
 *   in the same record, so a price always shows where its answer's multiplier was compared, and a
 *   'multiplier_change' refusal where it differed; a gift priced at the first fair answer after a change is
 *   stored with basis 'first_price_after_change' and the block it was valued at (`priceBlock`).
 * - Base Sepolia prices its stand-ins at the latest mainnet block, so a price or a price refusal there can
 *   change and is never stored (`permanent` false); only 'not_a_launch_stock', which depends on the token
 *   alone, is stored and permanent.
 * A stored verdict is read back like any input: anything this module would not have written for that network
 * is 'store_unavailable', and the stored text is left as it is. When two valuations race, the one stored first
 * is returned to both. A store failure at any step is 'store_unavailable', which never reads as priced.
 * On a cache miss the gift's network must report `ref.chainId`, then the creation block is read from the
 * store or found and stored once, as giftCreationBlock finds it.
 * Throws when the gift's network reports another chain id or cannot be read, when the creation-block search
 * fails, and on a malformed ref or gift shape; nothing is stored in those cases.
 */
export async function cachedGiftValue(
  deps: ValueCacheDeps,
  gift: Pick<Gift, 'token' | 'amountPerSlot' | 'slots'>,
  ref: GiftRef,
): Promise<CachedGiftValue> {
  const { store } = deps
  const chainId = ref.chainId
  const stored = await readGiftVerdict(store, ref)
  if (stored === 'store_unavailable') return unavailable('verdict_read')
  if (stored !== undefined) return parseVerdict(stored, chainId) ?? unavailable('verdict_malformed')

  // C32: a verdict stored for good must never come from another chain's answers.
  await assertChainId(deps.client, chainId)
  const cachedBlock = await readCreationBlock(store, ref)
  if (cachedBlock === 'store_unavailable') return unavailable('creation_block')
  let creationBlock = cachedBlock
  if (creationBlock === undefined) {
    creationBlock = await giftCreationBlock(deps.client, getAddress(ref.vault), ref.giftId, deps.deployBlock)
    const written = await writeCreationBlock(store, ref, creationBlock)
    if (written !== 'written') return unavailable(`creation_block_${written}`)
  }

  const verdict = settle(chainId, await giftValue({ chainId, mainnetClient: deps.mainnetClient }, gift, creationBlock))
  const lasting = verdict.kind === 'priced' ? chainId === BASE_MAINNET_CHAIN_ID : verdict.permanent
  if (!lasting) return verdict
  const written = await writeGiftVerdict(store, ref, encode(verdict))
  if (written === 'written') return verdict
  if (written === 'store_unavailable') return unavailable('verdict_write')
  const first = await readGiftVerdict(store, ref)
  if (typeof first !== 'string') return unavailable('verdict_read')
  return parseVerdict(first, chainId) ?? unavailable('verdict_malformed')
}

function settle(chainId: number, value: GiftValue): GiftVerdict {
  if (value.kind === 'priced') return value
  const permanent =
    value.reason === 'not_a_launch_stock' || (chainId === BASE_MAINNET_CHAIN_ID && !PASSING_DETAILS.has(value.detail))
  const feedBlock = value.feedBlock === undefined ? {} : { feedBlock: value.feedBlock }
  const priceBlock = value.priceBlock === undefined ? {} : { priceBlock: value.priceBlock }
  return { kind: 'refuse', reason: value.reason, detail: value.detail, permanent, ...feedBlock, ...priceBlock }
}

function encode(verdict: GiftVerdict): string {
  const feedBlock = verdict.feedBlock === undefined ? {} : { feedBlock: verdict.feedBlock.toString() }
  const priceBlock = verdict.priceBlock === undefined ? {} : { priceBlock: verdict.priceBlock.toString() }
  if (verdict.kind === 'priced') {
    return JSON.stringify({
      kind: 'priced',
      perSlotUsd8: verdict.perSlotUsd8.toString(),
      totalUsd8: verdict.totalUsd8.toString(),
      basis: verdict.basis,
      ...feedBlock,
      ...priceBlock,
    })
  }
  return JSON.stringify({ kind: 'refuse', reason: verdict.reason, detail: verdict.detail, ...feedBlock, ...priceBlock })
}

function parseVerdict(text: string, chainId: number): GiftVerdict | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  const parsed = storedVerdict.safeParse(raw)
  if (!parsed.success) return undefined
  const v = parsed.data
  if (v.kind === 'refuse') {
    if (v.reason === 'not_a_launch_stock') return { kind: 'refuse', reason: v.reason, detail: v.detail, permanent: true }
    // Off mainnet only the token check is ever stored, so a stored price refusal there was not written by us.
    if (chainId !== BASE_MAINNET_CHAIN_ID) return undefined
    const feedBlock = v.feedBlock === undefined ? {} : { feedBlock: BigInt(v.feedBlock) }
    const priceBlock = v.priceBlock === undefined ? {} : { priceBlock: BigInt(v.priceBlock) }
    return { kind: 'refuse', reason: v.reason, detail: v.detail, permanent: true, ...feedBlock, ...priceBlock }
  }
  if (chainId !== BASE_MAINNET_CHAIN_ID) return undefined
  const perSlotUsd8 = BigInt(v.perSlotUsd8)
  const totalUsd8 = BigInt(v.totalUsd8)
  if (perSlotUsd8 > totalUsd8) return undefined
  const priceBlock = 'priceBlock' in v ? { priceBlock: BigInt(v.priceBlock) } : {}
  return { kind: 'priced', perSlotUsd8, totalUsd8, basis: v.basis, feedBlock: BigInt(v.feedBlock), ...priceBlock }
}

function unavailable(detail: string): CachedGiftValue {
  return { kind: 'store_unavailable', detail }
}
