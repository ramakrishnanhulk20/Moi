import { erc20Abi, getAddress, isAddressEqual, keccak256, parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import { z } from 'zod'
import type { ChainBlock, Reserve, TokenCheck, TokenWatch } from '@moi/escrow/adapter'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import { CHAIN_ID } from '../chain.ts'
import { atBlock, compliantUnder, pausedUnder, ruleContract } from './rules.ts'
import { escrowVault } from './vault.ts'

// The bStock watch for one version 3 vault (V3-C68, ruled Q4 on 28 November 2026): @moi/base checkToken's rules for
// BNB Chain's tokens, with keys that carry the vault, so a hold set for one vault never stops another and a review
// recorded against one never passes for another. A bStock's policy is the compliance and pause contracts it names
// and whether the vault passes them; its code is its own proxy code and, because every bStock is a beacon proxy,
// the implementation its beacon hands out, which is where an upgrade shows; its multiplier is ERC-8056's three
// values. Any change to these, a pause, or a vault holding less than it owes, holds the token until a person
// records a review. BNB Chain has no price feed of its own to wait for, so a multiplier change is a hold too, as
// Base rules it for a token with no feed.

/** ERC-1967's beacon slot, keccak256("eip1967.proxy.beacon") - 1, where a beacon proxy keeps its beacon. */
export const BEACON_SLOT: Hex = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50'

/**
 * The store the watch keeps reviews and holds in. Every method throws when the store cannot answer. `prefix` goes
 * in front of every key, so two deployments sharing one store never read each other's reviews.
 */
export type WatchStore = Readonly<{
  prefix: string
  get: (key: string) => Promise<string | null>
  /** Writes only when the key is absent; true when this call wrote it. */
  setIfAbsent: (key: string, value: string) => Promise<boolean>
  set: (key: string, value: string) => Promise<void>
  del: (key: string) => Promise<void>
}>

export type WatchDeps = Readonly<{ client: PublicClient; vault: Address; store: WatchStore }>

/** Everything the watch compares for one bStock at one block, every rule read as the vault reads it. */
export type BStockState = Readonly<{
  vault: Address
  compliance: Address | null
  pauseManager: Address | null
  codeHash: Hex | null
  beacon: Address | null
  implementation: Address | null
  paused: boolean
  vaultCompliant: boolean
  uiMultiplier: bigint
  newUIMultiplier: bigint
  effectiveAt: bigint
}>

export type ReviewedSnapshot = Readonly<{ chainId: number; vault: Address; token: Address; block: bigint; state: BStockState }>

export type HoldReason = 'no_review' | 'unreadable_review' | 'changed' | 'reserve_short'

/** Why a token is held. `changed` names the watched values that differ from the reviewed snapshot. */
export type Hold = Readonly<{ reason: HoldReason; block: bigint; changed: readonly string[] }>

export type ReviewResult =
  | Readonly<{ kind: 'recorded'; snapshot: ReviewedSnapshot; clearedHold: Hold | undefined }>
  | Readonly<{ kind: 'store_unavailable' | 'upstream_error' }>

const multiplierAbi = parseAbi([
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
])
const beaconAbi = parseAbi(['function implementation() view returns (address)'])

function requireAddress(value: unknown, what: string): Address {
  const parsed = parseAddress(value)
  if (parsed === null) throw new TypeError(`The ${what} is not an address, or its checksum is wrong.`)
  return parsed
}

function tag(store: WatchStore, vault: Address, token: Address): string {
  return `${store.prefix}escrow:token:{t:${CHAIN_ID}:${requireAddress(vault, 'vault').toLowerCase()}:${requireAddress(token, 'token').toLowerCase()}}`
}

/** `<prefix>escrow:token:{t:56:<vault>:<token>}:reviewed`, lowercase, where a reviewed snapshot lives. */
export function reviewedKey(store: WatchStore, vault: Address, token: Address): string {
  return `${tag(store, vault, token)}:reviewed`
}

/** `<prefix>escrow:token:{t:56:<vault>:<token>}:hold`, set while the token is held for review. */
export function holdKey(store: WatchStore, vault: Address, token: Address): string {
  return `${tag(store, vault, token)}:hold`
}

// A beacon slot holds an address in its low 20 bytes; anything in the high 12 is not one, so it is no answer.
function slotAddress(word: Hex | undefined): Address | null {
  const value = word === undefined || word === '0x' ? 0n : BigInt(word)
  if (value === 0n) return null
  if (value >= 1n << 160n) throw new Error('The beacon slot does not hold an address.')
  return getAddress(`0x${value.toString(16).padStart(40, '0')}`)
}

/** Reads BStockState for `token` at `blockNumber` from the vault's point of view. Any failed read throws. */
export async function readBStockState(client: PublicClient, vault: Address, token: Address, blockNumber: bigint): Promise<BStockState> {
  const multiplier = (functionName: 'uiMultiplier' | 'newUIMultiplier' | 'effectiveAt') =>
    client.readContract({ address: token, abi: multiplierAbi, functionName, blockNumber })
  const [compliance, pauseManager, code, beaconWord, uiMultiplier, newUIMultiplier, effectiveAt] = await Promise.all([
    ruleContract(client, vault, token, 'compliance', blockNumber),
    ruleContract(client, vault, token, 'pauseManager', blockNumber),
    client.getCode({ address: token, blockNumber }),
    client.getStorageAt({ address: token, slot: BEACON_SLOT, blockNumber }),
    multiplier('uiMultiplier'),
    multiplier('newUIMultiplier'),
    multiplier('effectiveAt'),
  ])
  const beacon = slotAddress(beaconWord)
  const [implementation, paused, vaultCompliant] = await Promise.all([
    beacon === null ? null : client.readContract({ address: beacon, abi: beaconAbi, functionName: 'implementation', blockNumber }),
    pausedUnder(client, vault, pauseManager, token, blockNumber),
    compliantUnder(client, vault, compliance, token, vault, blockNumber),
  ])
  return Object.freeze({
    vault: getAddress(vault),
    compliance,
    pauseManager,
    codeHash: code === undefined || code === '0x' ? null : keccak256(code),
    beacon,
    implementation: implementation === null ? null : getAddress(implementation),
    paused,
    vaultCompliant,
    uiMultiplier,
    newUIMultiplier,
    effectiveAt,
  })
}

/** The vault's balance of `token` and what its open gifts owe in it, raw units, at one block. Throws on a failed read. */
export async function readReserve(client: PublicClient, vault: Address, token: Address, blockNumber: bigint): Promise<Reserve> {
  const [balance, owed] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [vault], blockNumber }),
    escrowVault(atBlock(client, blockNumber), vault).liabilities(token),
  ])
  return { balance, owed }
}

const sameAddress = (a: Address | null, b: Address | null) => (a === null || b === null ? a === b : isAddressEqual(a, b))

/** The names of every watched value that differs between two states, in a fixed order. Empty means equal. */
export function changedFields(reviewed: BStockState, live: BStockState): string[] {
  const changed: string[] = []
  if (!sameAddress(reviewed.vault, live.vault)) changed.push('vault')
  if (!sameAddress(reviewed.compliance, live.compliance)) changed.push('compliance')
  if (!sameAddress(reviewed.pauseManager, live.pauseManager)) changed.push('pauseManager')
  if (reviewed.codeHash?.toLowerCase() !== live.codeHash?.toLowerCase()) changed.push('codeHash')
  if (!sameAddress(reviewed.beacon, live.beacon)) changed.push('beacon')
  if (!sameAddress(reviewed.implementation, live.implementation)) changed.push('implementation')
  if (reviewed.paused !== live.paused) changed.push('paused')
  if (reviewed.vaultCompliant !== live.vaultCompliant) changed.push('vaultCompliant')
  if (reviewed.uiMultiplier !== live.uiMultiplier) changed.push('uiMultiplier')
  if (reviewed.newUIMultiplier !== live.newUIMultiplier) changed.push('newUIMultiplier')
  if (reviewed.effectiveAt !== live.effectiveAt) changed.push('effectiveAt')
  return changed
}

/**
 * Whether approvals (and later quotes) may go on in `token` at `block` (V3-C68). Every chain read is at
 * `block.number`.
 * - 'under_review', setting the hold (the first reason is kept), when the token is held; when no readable reviewed
 *   snapshot for this chain, vault and token exists; when any watched value differs from the snapshot (the
 *   compliance or pause contract, the vault passing compliance, the pause, the code hash, the beacon or its
 *   implementation, or any multiplier value); or when the vault holds less of the token than its open gifts owe.
 *   Only recordReview lifts it.
 * - 'ok' only when none of these applies. This watch never answers 'pricing_hold'.
 * 'store_unavailable' when the store cannot answer and 'upstream_error' when the chain cannot, the RPC's chain id
 * included; the approver refuses on both. Throws on a malformed token before any request.
 * Not covered: a check that read the old snapshot just before a review was recorded can set its hold just after,
 * which holds the token again until the next review (it fails closed, never open).
 */
export async function checkToken(deps: WatchDeps, token: Address, block: ChainBlock): Promise<TokenCheck> {
  const { client, vault, store } = deps
  const keys = { hold: holdKey(store, vault, token), reviewed: reviewedKey(store, vault, token) }
  const hold = async (reason: HoldReason, changed: readonly string[] = []) => {
    try {
      await store.setIfAbsent(keys.hold, serializeHold({ reason, block: block.number, changed }))
    } catch {
      // A failed write still refuses: the answer below is 'under_review' either way.
    }
    return 'under_review' as const
  }

  let stored: [string | null, string | null]
  try {
    stored = await Promise.all([store.get(keys.hold), store.get(keys.reviewed)])
  } catch {
    return 'store_unavailable'
  }
  const [held, reviewed] = stored
  if (held !== null) return 'under_review'
  if (reviewed === null) return hold('no_review')
  const snapshot = parseSnapshot(reviewed)
  if (snapshot === undefined || snapshot.chainId !== CHAIN_ID || !isAddressEqual(snapshot.vault, vault) || !isAddressEqual(snapshot.token, token)) {
    return hold('unreadable_review')
  }

  let read: [BStockState, Reserve]
  try {
    if ((await client.getChainId()) !== CHAIN_ID) return 'upstream_error'
    read = await Promise.all([readBStockState(client, vault, token, block.number), readReserve(client, vault, token, block.number)])
  } catch {
    return 'upstream_error'
  }
  const [live, reserve] = read
  const changed = changedFields(snapshot.state, live)
  if (changed.length > 0) return hold('changed', changed)
  if (reserve.balance < reserve.owed) return hold('reserve_short')
  return 'ok'
}

/**
 * Records a person's review of `token` at `blockNumber`, the one deliberate step that lifts a hold: reads
 * BStockState there, stores it as the reviewed snapshot, then removes the hold. The snapshot is written first, so a
 * failure in between leaves the token held, never open; reviewing again finishes it. 'upstream_error' when the chain
 * cannot answer or reports another chain; 'store_unavailable' when the store fails. Throws on a malformed token.
 */
export async function recordReview(deps: WatchDeps, token: Address, blockNumber: bigint): Promise<ReviewResult> {
  const { client, vault, store } = deps
  const keys = { hold: holdKey(store, vault, token), reviewed: reviewedKey(store, vault, token) }
  let state: BStockState
  try {
    if ((await client.getChainId()) !== CHAIN_ID) return { kind: 'upstream_error' }
    state = await readBStockState(client, vault, token, blockNumber)
  } catch {
    return { kind: 'upstream_error' }
  }
  const snapshot: ReviewedSnapshot = Object.freeze({ chainId: CHAIN_ID, vault: getAddress(vault), token: getAddress(token), block: blockNumber, state })
  try {
    const previousHold = await store.get(keys.hold)
    await store.set(keys.reviewed, serializeSnapshot(snapshot))
    await store.del(keys.hold)
    return { kind: 'recorded', snapshot, clearedHold: previousHold === null ? undefined : parseHold(previousHold) }
  } catch {
    return { kind: 'store_unavailable' }
  }
}

/** Why `token` is held, or undefined when it is not. An unparsable hold is still a hold ('unreadable_review'). */
export async function readHold(store: WatchStore, vault: Address, token: Address): Promise<Hold | undefined | 'store_unavailable'> {
  let stored: string | null
  try {
    stored = await store.get(holdKey(store, vault, token))
  } catch {
    return 'store_unavailable'
  }
  return stored === null ? undefined : parseHold(stored)
}

/** The watch the BNB adapter hands the approver, bound to the version 3 vault. */
export function bnbTokenWatch(deps: WatchDeps): TokenWatch {
  const record = vaultByAddress(CHAIN_ID, deps.vault)
  if (record === null || record.generation !== 'v3') throw new Error('The bStock watch serves only the version 3 BNB vault.')
  const bound: WatchDeps = { ...deps, vault: record.address }
  return Object.freeze({ checkToken: (token: Address, block: ChainBlock) => checkToken(bound, token, block) })
}

const DECIMAL = z.string().max(78).regex(/^(0|[1-9][0-9]*)$/)
const ADDRESS = z.string().regex(/^0x[0-9a-f]{40}$/)
const HASH = z.string().regex(/^0x[0-9a-f]{64}$/)

const snapshotSchema = z.strictObject({
  v: z.literal(1),
  chainId: z.number().int().positive(),
  vault: ADDRESS,
  token: ADDRESS,
  block: DECIMAL,
  state: z.strictObject({
    vault: ADDRESS,
    compliance: ADDRESS.nullable(),
    pauseManager: ADDRESS.nullable(),
    codeHash: HASH.nullable(),
    beacon: ADDRESS.nullable(),
    implementation: ADDRESS.nullable(),
    paused: z.boolean(),
    vaultCompliant: z.boolean(),
    uiMultiplier: DECIMAL,
    newUIMultiplier: DECIMAL,
    effectiveAt: DECIMAL,
  }),
})

const holdSchema = z.strictObject({
  reason: z.enum(['no_review', 'unreadable_review', 'changed', 'reserve_short']),
  block: DECIMAL,
  changed: z.array(z.string().max(32)).max(16),
})

// One writer and one parser for each stored record, so the stored side and the live side of every comparison come
// out of the same normalizer: addresses lowercase in the store and checksummed once parsed, numbers as bigints.
const lower = (address: Address | null) => (address === null ? null : address.toLowerCase())

function serializeSnapshot(s: ReviewedSnapshot): string {
  const st = s.state
  return JSON.stringify({
    v: 1,
    chainId: s.chainId,
    vault: s.vault.toLowerCase(),
    token: s.token.toLowerCase(),
    block: s.block.toString(),
    state: {
      vault: st.vault.toLowerCase(),
      compliance: lower(st.compliance),
      pauseManager: lower(st.pauseManager),
      codeHash: st.codeHash === null ? null : st.codeHash.toLowerCase(),
      beacon: lower(st.beacon),
      implementation: lower(st.implementation),
      paused: st.paused,
      vaultCompliant: st.vaultCompliant,
      uiMultiplier: st.uiMultiplier.toString(),
      newUIMultiplier: st.newUIMultiplier.toString(),
      effectiveAt: st.effectiveAt.toString(),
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

const checksummed = (address: string | null) => (address === null ? null : getAddress(address))

function parseSnapshot(stored: unknown): ReviewedSnapshot | undefined {
  const parsed = snapshotSchema.safeParse(parseJson(stored))
  if (!parsed.success) return undefined
  const { state } = parsed.data
  return Object.freeze({
    chainId: parsed.data.chainId,
    vault: getAddress(parsed.data.vault),
    token: getAddress(parsed.data.token),
    block: BigInt(parsed.data.block),
    state: Object.freeze({
      vault: getAddress(state.vault),
      compliance: checksummed(state.compliance),
      pauseManager: checksummed(state.pauseManager),
      codeHash: state.codeHash as Hex | null,
      beacon: checksummed(state.beacon),
      implementation: checksummed(state.implementation),
      paused: state.paused,
      vaultCompliant: state.vaultCompliant,
      uiMultiplier: BigInt(state.uiMultiplier),
      newUIMultiplier: BigInt(state.newUIMultiplier),
      effectiveAt: BigInt(state.effectiveAt),
    }),
  })
}

function serializeHold(hold: Hold): string {
  return JSON.stringify({ reason: hold.reason, block: hold.block.toString(), changed: hold.changed })
}

function parseHold(stored: unknown): Hold {
  const parsed = holdSchema.safeParse(parseJson(stored))
  if (parsed.success) {
    return Object.freeze({ reason: parsed.data.reason, block: BigInt(parsed.data.block), changed: Object.freeze(parsed.data.changed) })
  }
  return Object.freeze({ reason: 'unreadable_review', block: 0n, changed: Object.freeze([]) })
}
