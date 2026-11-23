import { getAddress, isAddress, isAddressEqual, type Address, type Hex } from 'viem'
import { z } from 'zod'
import { b20TokenAbi, policyRegistryAbi } from './abi/b20.ts'
import { aggregatorV3Abi } from './abi/chainlink.ts'
import { erc20Abi } from './abi/erc20.ts'
import { giftVaultAbi } from './abi/giftVault.ts'
import { BASE_MAINNET_CHAIN_ID } from './aero.ts'
import { POLICY_REGISTRY_ADDRESS, POLICY_SCOPES, TRANSFER_FEATURE } from './b20.ts'
import type { ChainReader } from './chain.ts'
import { stockByToken } from './stocks.ts'
import type { Store } from './store.ts'

/**
 * keccak256("SEIZE_EXEMPT_POLICY"). The issuer may seize from any address this
 * policy does not authorize, so a change to it, or to the vault's place in it, is watched before any seizure.
 */
export const SEIZE_EXEMPT_SCOPE: Hex = '0xedb5da348cfb67af08746d3afd1be81034b50d5c8576f31aff688f39dfd540ed'

/** Every policy scope the watch reads: the three transfer scopes the payout passes and the seize exemption. */
export const WATCHED_SCOPES = { ...POLICY_SCOPES, seizeExempt: SEIZE_EXEMPT_SCOPE } as const

export type WatchedScope = keyof typeof WATCHED_SCOPES

/**
 * Everything C46 watches on one stock token at one block: the policy id behind each watched scope, the transfer
 * pause, the multiplier now, the one scheduled and when it takes effect, and, on a chain with a vault, whether
 * each scope's policy authorizes the vault. Reading uiMultiplier itself is what catches the instant multiplier
 * setter, which leaves effectiveAt at 0.
 */
export type TokenState = Readonly<{
  vault: Address | null
  policyIds: Readonly<Record<WatchedScope, bigint>>
  paused: boolean
  uiMultiplier: bigint
  newUIMultiplier: bigint
  effectiveAt: bigint
  vaultAllowed: Readonly<Record<WatchedScope, boolean>> | null
}>

/** A reviewed TokenState and the block it was read at. */
export type ReviewedSnapshot = Readonly<{ chainId: number; token: Address; block: bigint; state: TokenState }>

export type HoldReason = 'no_review' | 'unreadable_review' | 'changed' | 'reserve_short'

/** Why a token is held for review. `changed` names the watched values that differ from the reviewed snapshot. */
export type Hold = Readonly<{ reason: HoldReason; block: bigint; changed: readonly string[] }>

type Multiplier = Readonly<{ uiMultiplier: bigint; newUIMultiplier: bigint; effectiveAt: bigint }>

/**
 * A multiplier change waiting for the token's price feed: the chain time it was first seen, and the multiplier
 * state it was seen in. It lifts by itself once the feed has an answer dated after `since`.
 */
export type PricingHold = Readonly<{ since: bigint; block: bigint; multiplier: Multiplier }>

/**
 * The token watch for one network. `vault` is Moi's vault there, or null where none is deployed yet (Base
 * mainnet, until its deploy); a snapshot reviewed for one vault never passes for another.
 */
export type TokenWatchDeps = Readonly<{ client: ChainReader; chainId: number; vault: Address | null; store: Store }>

/** The block every read is pinned to; its timestamp is the chain time a multiplier change is first seen at. */
export type WatchBlock = Readonly<{ number: bigint; timestamp: bigint }>

/**
 * 'ok': quotes, sends and approvals may go on. 'pricing_hold': a multiplier change the feed has not caught up
 * with, so pricing stops (sends and quotes) while claims, which pay raw units, go on. 'under_review': everything
 * stops until review-token.ts records a review. 'store_unavailable' and 'upstream_error' refuse everything.
 */
export type TokenCheck = 'ok' | 'pricing_hold' | 'under_review' | 'store_unavailable' | 'upstream_error'

export type ReviewResult =
  | Readonly<{
      kind: 'recorded'
      snapshot: ReviewedSnapshot
      previous: ReviewedSnapshot | 'unreadable' | undefined
      clearedHold: Hold | undefined
    }>
  | Readonly<{ kind: 'store_unavailable' | 'upstream_error' }>

const SCOPES = Object.keys(WATCHED_SCOPES) as WatchedScope[]
const MULTIPLIER_FIELDS: ReadonlySet<string> = new Set(['uiMultiplier', 'newUIMultiplier', 'effectiveAt'])

/**
 * The scripts the watch runs on the store, exported so a test fake can run the same logic under the same
 * names. Every key of one token shares the hash tag {t:<chainId>:<token>}, so one script may touch them all.
 */
export const TOKEN_WATCH_SCRIPTS = {
  // A review replaces the snapshot and lifts both holds in one step, so no check can see the new snapshot with
  // an old hold or the reverse. KEYS: reviewed, hold, pricing.
  review: `#!lua flags=allow-key-locking
local hold = redis.call('GET', KEYS[2])
redis.call('SET', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2], KEYS[3])
if hold then return hold end
return ''`,
  // Lifts a pricing hold only if neither the snapshot nor the pricing hold changed since they were read, so a
  // review or a newer multiplier change in between is never overwritten. KEYS: reviewed, pricing.
  lift: `#!lua flags=allow-key-locking
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 'changed' end
if redis.call('GET', KEYS[2]) ~= ARGV[2] then return 'changed' end
redis.call('SET', KEYS[1], ARGV[3])
redis.call('DEL', KEYS[2])
return 'lifted'`,
} as const

function tokenTag(store: Store, chainId: number, token: Address): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new TypeError('chainId must be a positive integer.')
  if (typeof token !== 'string' || !isAddress(token)) throw new TypeError('token must be an address.')
  return `${store.prefix}token:{t:${chainId}:${token.toLowerCase()}}`
}

/** `<prefix>token:{t:<chainId>:<token lowercase>}:reviewed`, the key a reviewed snapshot lives under. */
export function reviewedKey(store: Store, chainId: number, token: Address): string {
  return `${tokenTag(store, chainId, token)}:reviewed`
}

/** `<prefix>token:{t:<chainId>:<token lowercase>}:hold`, set while a token is held for review. */
export function holdKey(store: Store, chainId: number, token: Address): string {
  return `${tokenTag(store, chainId, token)}:hold`
}

/** `<prefix>token:{t:<chainId>:<token lowercase>}:pricing`, set while a multiplier change waits for the feed. */
export function pricingKey(store: Store, chainId: number, token: Address): string {
  return `${tokenTag(store, chainId, token)}:pricing`
}

/**
 * The Chainlink feed that prices `token` on chain `chainId`, read on that same chain, or undefined where there is
 * none: on Base mainnet a launch stock's pinned feed; the Base Sepolia stand-ins have no feed of their own.
 */
export function priceFeedFor(chainId: number, token: Address): Address | undefined {
  return chainId === BASE_MAINNET_CHAIN_ID ? stockByToken(token)?.feed : undefined
}

/**
 * Reads TokenState for `token` at `blockNumber`: each watched scope's policy id, the transfer pause and the three
 * multiplier values from the token, then, when `vault` is given, the Policy Registry's answer for the vault
 * under each of those policy ids, at the same block. Any failed read throws.
 */
export async function readTokenState(
  client: ChainReader,
  token: Address,
  vault: Address | null,
  blockNumber: bigint,
): Promise<TokenState> {
  const read = <T>(parameters: object) =>
    client.readContract({ ...parameters, blockNumber } as Parameters<ChainReader['readContract']>[0]) as Promise<T>
  const [ids, paused, uiMultiplier, newUIMultiplier, effectiveAt] = await Promise.all([
    Promise.all(
      SCOPES.map((scope) =>
        read<bigint>({ address: token, abi: b20TokenAbi, functionName: 'policyId', args: [WATCHED_SCOPES[scope]] }),
      ),
    ),
    read<boolean>({ address: token, abi: b20TokenAbi, functionName: 'isPaused', args: [TRANSFER_FEATURE] }),
    read<bigint>({ address: token, abi: b20TokenAbi, functionName: 'uiMultiplier' }),
    read<bigint>({ address: token, abi: b20TokenAbi, functionName: 'newUIMultiplier' }),
    read<bigint>({ address: token, abi: b20TokenAbi, functionName: 'effectiveAt' }),
  ])
  const policyIds = Object.fromEntries(SCOPES.map((scope, i) => [scope, ids[i] as bigint])) as Record<WatchedScope, bigint>
  let vaultAllowed: Record<WatchedScope, boolean> | null = null
  if (vault !== null) {
    const answers = await Promise.all(
      SCOPES.map((scope) =>
        read<boolean>({
          address: POLICY_REGISTRY_ADDRESS,
          abi: policyRegistryAbi,
          functionName: 'isAuthorized',
          args: [policyIds[scope], vault],
        }),
      ),
    )
    vaultAllowed = Object.fromEntries(SCOPES.map((scope, i) => [scope, answers[i] === true])) as Record<WatchedScope, boolean>
  }
  return Object.freeze({
    vault: vault === null ? null : getAddress(vault),
    policyIds: Object.freeze(policyIds),
    paused: paused !== false,
    uiMultiplier,
    newUIMultiplier,
    effectiveAt,
    vaultAllowed: vaultAllowed === null ? null : Object.freeze(vaultAllowed),
  })
}

/** The names of every watched value that differs between two states, in a fixed order. Empty means equal. */
export function changedFields(reviewed: TokenState, live: TokenState): string[] {
  const changed: string[] = []
  const sameVault =
    reviewed.vault === null || live.vault === null ? reviewed.vault === live.vault : isAddressEqual(reviewed.vault, live.vault)
  if (!sameVault) changed.push('vault')
  for (const scope of SCOPES) {
    if (reviewed.policyIds[scope] !== live.policyIds[scope]) changed.push(`policyId.${scope}`)
  }
  if (reviewed.paused !== live.paused) changed.push('paused')
  if (reviewed.uiMultiplier !== live.uiMultiplier) changed.push('uiMultiplier')
  if (reviewed.newUIMultiplier !== live.newUIMultiplier) changed.push('newUIMultiplier')
  if (reviewed.effectiveAt !== live.effectiveAt) changed.push('effectiveAt')
  for (const scope of SCOPES) {
    if (reviewed.vaultAllowed?.[scope] !== live.vaultAllowed?.[scope]) changed.push(`vaultAllowed.${scope}`)
  }
  return changed
}

/**
 * Whether new quotes, sends and approvals may go on in `token` at `block` (C46). Every read is at `block.number`.
 * - 'under_review', setting the hold (the first reason is kept), when the token is held, when no readable
 *   reviewed snapshot exists, when a policy id, the pause, the vault or the vault's authorization under any
 *   watched scope differs from the snapshot, or when the vault holds less of the token than its open gifts owe
 *   (balanceOf(vault) below liabilities(token)). Only review-token.ts lifts this hold.
 * - 'pricing_hold' when only the multiplier values differ (uiMultiplier, newUIMultiplier or effectiveAt), or a
 *   pricing hold is still open. Payouts are raw units and never read the multiplier, but a feed answer from
 *   before the change prices the token wrongly. The chain time the multiplier state is first seen in is stored;
 *   once the token's feed (priceFeedFor) has an answer dated after it, and not after the block, the hold lifts by
 *   itself and the live state becomes the reviewed one. A further change before that starts the wait again.
 *   A token with no feed on this chain has nothing to wait for, so a multiplier change there is 'under_review'.
 * - 'ok' only when none of these applies.
 * 'store_unavailable' or 'upstream_error' when the store or the chain cannot answer, the RPC's chain id included
 * (C32); a caller treats both as a refusal. Throws on a malformed chain id or token, before any request.
 */
export async function checkToken(deps: TokenWatchDeps, token: Address, block: WatchBlock): Promise<TokenCheck> {
  const { client, chainId, vault, store } = deps
  const keys = { hold: holdKey(store, chainId, token), reviewed: reviewedKey(store, chainId, token), pricing: pricingKey(store, chainId, token) }
  const setHold = (reason: HoldReason, changed: readonly string[] = []) =>
    writeHold(store, keys.hold, { reason, block: block.number, changed }).then(() => 'under_review' as const)

  let stored: { reviewed: unknown; pricing: unknown }
  try {
    if ((await store.redis.get(keys.hold)) !== null) return 'under_review'
    const [reviewed, pricing] = await Promise.all([store.redis.get(keys.reviewed), store.redis.get(keys.pricing)])
    stored = { reviewed, pricing }
  } catch {
    return 'store_unavailable'
  }
  if (stored.reviewed === null) return setHold('no_review')
  const snapshot = parseSnapshot(stored.reviewed)
  if (snapshot === undefined || snapshot.chainId !== chainId || !isAddressEqual(snapshot.token, token)) {
    return setHold('unreadable_review')
  }

  let read: [TokenState, Reserve | undefined]
  try {
    if ((await client.getChainId()) !== chainId) return 'upstream_error'
    read = await Promise.all([
      readTokenState(client, token, vault, block.number),
      vault === null ? Promise.resolve(undefined) : readReserve(client, token, vault, block.number),
    ])
  } catch {
    return 'upstream_error'
  }
  const [live, reserve] = read
  const changed = changedFields(snapshot.state, live)
  if (changed.some((field) => !MULTIPLIER_FIELDS.has(field))) return setHold('changed', changed)
  // C46: after a seizure or a blocked burn the vault holds less than it owes, and later claims would fail.
  if (reserve !== undefined && reserve.balance < reserve.owed) return setHold('reserve_short')

  const pending = stored.pricing === null ? undefined : parsePricing(stored.pricing)
  if (changed.length === 0 && stored.pricing === null) return 'ok'
  const feed = priceFeedFor(chainId, token)
  if (feed === undefined) return setHold('changed', changed)
  const multiplier = multiplierOf(live)
  if (pending === undefined || !sameMultiplier(pending.multiplier, multiplier)) {
    await writePricing(store, keys.pricing, { since: block.timestamp, block: block.number, multiplier })
    return 'pricing_hold'
  }

  let updatedAt: bigint
  try {
    const [, , , feedUpdatedAt] = await client.readContract({
      address: feed,
      abi: aggregatorV3Abi,
      functionName: 'latestRoundData',
      blockNumber: block.number,
    })
    updatedAt = feedUpdatedAt
  } catch {
    return 'upstream_error'
  }
  if (updatedAt <= pending.since || updatedAt > block.timestamp) return 'pricing_hold'
  const next = serializeSnapshot({ chainId, token: getAddress(token), block: block.number, state: live })
  try {
    const lifted = await store.redis.eval(TOKEN_WATCH_SCRIPTS.lift, [keys.reviewed, keys.pricing], [
      String(stored.reviewed),
      String(stored.pricing),
      next,
    ])
    return lifted === 'lifted' ? 'ok' : 'pricing_hold'
  } catch {
    return 'pricing_hold'
  }
}

export type Reserve = Readonly<{ balance: bigint; owed: bigint }>

/** The vault's balance of `token` and what its open gifts owe in it, both in raw units at one block. */
export async function readReserve(client: ChainReader, token: Address, vault: Address, blockNumber: bigint): Promise<Reserve> {
  const [balance, owed] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [vault], blockNumber }),
    client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'liabilities', args: [token], blockNumber }),
  ])
  return { balance, owed }
}

/**
 * Records the human review of `token` at `block` (a deliberate step, run only from review-token.ts): reads
 * TokenState there and, in one atomic script, stores it as the reviewed snapshot and lifts any hold, a pricing
 * hold included. A lost reply is settled by reading the snapshot back. 'upstream_error' when the chain cannot
 * answer or reports another chain id; 'store_unavailable' when the store fails. Throws on a malformed chain id
 * or token.
 */
export async function recordReview(deps: TokenWatchDeps, token: Address, block: bigint): Promise<ReviewResult> {
  const { client, chainId, vault, store } = deps
  const keys = [reviewedKey(store, chainId, token), holdKey(store, chainId, token), pricingKey(store, chainId, token)]
  let state: TokenState
  try {
    if ((await client.getChainId()) !== chainId) return { kind: 'upstream_error' }
    state = await readTokenState(client, token, vault, block)
  } catch {
    return { kind: 'upstream_error' }
  }
  // A snapshot that no longer parses is replaced like any other: reviewing is how a broken record is mended.
  const previous = await readReviewed(store, chainId, token)
  if (previous === 'store_unavailable') return { kind: 'store_unavailable' }
  const snapshot: ReviewedSnapshot = Object.freeze({ chainId, token: getAddress(token), block, state })
  const value = serializeSnapshot(snapshot)
  let reply: unknown
  try {
    reply = await store.redis.eval(TOKEN_WATCH_SCRIPTS.review, keys, [value])
  } catch {
    reply = undefined
  }
  if (typeof reply !== 'string') {
    try {
      if ((await store.redis.get(keys[0] as string)) !== value) return { kind: 'store_unavailable' }
    } catch {
      return { kind: 'store_unavailable' }
    }
  }
  const clearedHold = typeof reply === 'string' && reply !== '' ? parseHold(reply) : undefined
  return { kind: 'recorded', snapshot, previous, clearedHold }
}

/** The reviewed snapshot for `token`: undefined when none, 'unreadable' when it does not parse, 'store_unavailable' when the store fails. */
export async function readReviewed(
  store: Store,
  chainId: number,
  token: Address,
): Promise<ReviewedSnapshot | undefined | 'unreadable' | 'store_unavailable'> {
  let stored: unknown
  try {
    stored = await store.redis.get(reviewedKey(store, chainId, token))
  } catch {
    return 'store_unavailable'
  }
  if (stored === null) return undefined
  return parseSnapshot(stored) ?? 'unreadable'
}

/**
 * Why `token` is held for review, for the status page (C46), or undefined when it is not. A hold that does not
 * parse is still a hold and comes back with reason 'unreadable_review'. 'store_unavailable' when the store fails.
 */
export async function readHold(store: Store, chainId: number, token: Address): Promise<Hold | undefined | 'store_unavailable'> {
  let stored: unknown
  try {
    stored = await store.redis.get(holdKey(store, chainId, token))
  } catch {
    return 'store_unavailable'
  }
  if (stored === null) return undefined
  return parseHold(stored)
}

/**
 * The open pricing hold on `token`, for the status page, or undefined when there is none. 'unreadable' when it
 * does not parse (checkToken then starts the wait again); 'store_unavailable' when the store fails.
 */
export async function readPricingHold(
  store: Store,
  chainId: number,
  token: Address,
): Promise<PricingHold | undefined | 'unreadable' | 'store_unavailable'> {
  let stored: unknown
  try {
    stored = await store.redis.get(pricingKey(store, chainId, token))
  } catch {
    return 'store_unavailable'
  }
  if (stored === null) return undefined
  return parsePricing(stored) ?? 'unreadable'
}

// SET NX keeps the first reason. A failed write still refuses: the caller already answers 'under_review'.
async function writeHold(store: Store, key: string, hold: Hold): Promise<void> {
  try {
    await store.redis.set(key, JSON.stringify({ reason: hold.reason, block: hold.block.toString(), changed: hold.changed }), {
      nx: true,
    })
  } catch {
    return
  }
}

// A plain SET: a pricing hold for an older multiplier state is replaced, so the wait always matches what is live.
// A failed write still holds pricing: the caller already answers 'pricing_hold'.
async function writePricing(store: Store, key: string, hold: PricingHold): Promise<void> {
  try {
    await store.redis.set(key, serializePricing(hold))
  } catch {
    return
  }
}

function multiplierOf(state: TokenState): Multiplier {
  return { uiMultiplier: state.uiMultiplier, newUIMultiplier: state.newUIMultiplier, effectiveAt: state.effectiveAt }
}

function sameMultiplier(a: Multiplier, b: Multiplier): boolean {
  return a.uiMultiplier === b.uiMultiplier && a.newUIMultiplier === b.newUIMultiplier && a.effectiveAt === b.effectiveAt
}

const DECIMAL = z.string().max(78).regex(/^(0|[1-9][0-9]*)$/)
const ADDRESS = z.string().refine((value) => isAddress(value, { strict: false }))
const scopeRecord = <T extends z.ZodType>(value: T) =>
  z.strictObject({ sender: value, receiver: value, executor: value, seizeExempt: value })
const multiplierSchema = z.strictObject({ uiMultiplier: DECIMAL, newUIMultiplier: DECIMAL, effectiveAt: DECIMAL })

// Version 2 added the seize exemption. A version 1 snapshot no longer parses, so its token is held until reviewed.
const snapshotSchema = z.strictObject({
  v: z.literal(2),
  chainId: z.number().int().positive(),
  token: ADDRESS,
  block: DECIMAL,
  state: z.strictObject({
    vault: ADDRESS.nullable(),
    policyIds: scopeRecord(DECIMAL),
    paused: z.boolean(),
    uiMultiplier: DECIMAL,
    newUIMultiplier: DECIMAL,
    effectiveAt: DECIMAL,
    vaultAllowed: scopeRecord(z.boolean()).nullable(),
  }),
})

const holdSchema = z.strictObject({
  reason: z.enum(['no_review', 'unreadable_review', 'changed', 'reserve_short']),
  block: DECIMAL,
  changed: z.array(z.string().max(32)).max(24),
})

const pricingSchema = z.strictObject({ v: z.literal(1), since: DECIMAL, block: DECIMAL, multiplier: multiplierSchema })

// One writer and one parser for each stored record, so the stored side and the live side of every comparison come
// out of the same normalizer (standard 2): addresses checksummed, numbers as bigints.
function serializeSnapshot(s: ReviewedSnapshot): string {
  const scopes = <T>(record: Readonly<Record<WatchedScope, T>>, map: (value: T) => unknown) =>
    Object.fromEntries(SCOPES.map((scope) => [scope, map(record[scope])]))
  return JSON.stringify({
    v: 2,
    chainId: s.chainId,
    token: getAddress(s.token).toLowerCase(),
    block: s.block.toString(),
    state: {
      vault: s.state.vault === null ? null : s.state.vault.toLowerCase(),
      policyIds: scopes(s.state.policyIds, (id) => id.toString()),
      paused: s.state.paused,
      uiMultiplier: s.state.uiMultiplier.toString(),
      newUIMultiplier: s.state.newUIMultiplier.toString(),
      effectiveAt: s.state.effectiveAt.toString(),
      vaultAllowed: s.state.vaultAllowed === null ? null : scopes(s.state.vaultAllowed, (allowed) => allowed),
    },
  })
}

function parseJson(stored: unknown): unknown {
  if (typeof stored !== 'string' || stored.length > 4_096) return undefined
  try {
    return JSON.parse(stored)
  } catch {
    return undefined
  }
}

function parseSnapshot(stored: unknown): ReviewedSnapshot | undefined {
  const parsed = snapshotSchema.safeParse(parseJson(stored))
  if (!parsed.success) return undefined
  const { state } = parsed.data
  const ids = (record: Record<WatchedScope, string>) =>
    Object.freeze(Object.fromEntries(SCOPES.map((scope) => [scope, BigInt(record[scope])])) as Record<WatchedScope, bigint>)
  return Object.freeze({
    chainId: parsed.data.chainId,
    token: getAddress(parsed.data.token),
    block: BigInt(parsed.data.block),
    state: Object.freeze({
      vault: state.vault === null ? null : getAddress(state.vault),
      policyIds: ids(state.policyIds),
      paused: state.paused,
      uiMultiplier: BigInt(state.uiMultiplier),
      newUIMultiplier: BigInt(state.newUIMultiplier),
      effectiveAt: BigInt(state.effectiveAt),
      vaultAllowed: state.vaultAllowed === null ? null : Object.freeze({ ...state.vaultAllowed }),
    }),
  })
}

function serializePricing(hold: PricingHold): string {
  const m = hold.multiplier
  return JSON.stringify({
    v: 1,
    since: hold.since.toString(),
    block: hold.block.toString(),
    multiplier: { uiMultiplier: m.uiMultiplier.toString(), newUIMultiplier: m.newUIMultiplier.toString(), effectiveAt: m.effectiveAt.toString() },
  })
}

function parsePricing(stored: unknown): PricingHold | undefined {
  const parsed = pricingSchema.safeParse(parseJson(stored))
  if (!parsed.success) return undefined
  const m = parsed.data.multiplier
  return Object.freeze({
    since: BigInt(parsed.data.since),
    block: BigInt(parsed.data.block),
    multiplier: Object.freeze({
      uiMultiplier: BigInt(m.uiMultiplier),
      newUIMultiplier: BigInt(m.newUIMultiplier),
      effectiveAt: BigInt(m.effectiveAt),
    }),
  })
}

function parseHold(stored: unknown): Hold {
  const parsed = holdSchema.safeParse(parseJson(stored))
  if (parsed.success) {
    return Object.freeze({ reason: parsed.data.reason, block: BigInt(parsed.data.block), changed: Object.freeze(parsed.data.changed) })
  }
  // An unparsable hold is still a hold.
  return Object.freeze({ reason: 'unreadable_review', block: 0n, changed: Object.freeze([]) })
}
