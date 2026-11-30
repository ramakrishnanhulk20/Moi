import { randomBytes } from 'node:crypto'
import { isAddressEqual, isHex, maxUint64, maxUint256, type Address, type Hash, type Hex } from 'viem'
import type {
  ClaimRelayer,
  ClaimToRelay,
  DeclineToRelay,
  RelayerLock as HeldLock,
} from '@moi/escrow/adapter'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import type { GiftTerms } from '@moi/escrow/typedData'
import {
  refusedBeforeSend,
  relayVaultCall,
  vaultCallData,
  withRelayerLock,
  type Buy,
  type EscrowVaultCall,
  type EscrowCounters,
  type RelayerDeps,
  type RelayerLock,
  type RelayRefusalCode,
  type Sent,
  type SpendCounter,
} from '../relayer.ts'
import { SCRIPTS, type Store } from '../store.ts'

// The relayer's side of Moi's version 3 vault on Base: the calls in B20GiftVault's own argument order, the one
// relay each signed purchase gets, and the counters the relayer holds purchases, claims and declines to. Every send still
// goes through relayer.ts's relayVaultCall, under the chain's one relayer lock and nonce sequence, which the old
// vault's calls share.

/**
 * How long a purchase's record is kept. A signed purchase can only land until its deadline, at most ten minutes
 * out (V3-C89), so a week keeps every answer about it long after it could matter.
 */
export const PURCHASE_RECORD_TTL_SECONDS = 604_800
/** How long a purchase, payer or sender counter outlives its last change: the day it counts and a week after it. */
export const COUNTER_TTL_SECONDS = 691_200

/** The script the escrow counters run, exported so a test fake can run the same logic under the same name. */
export const COUNTER_SCRIPTS = Object.freeze({
  // As store.ts's spend script, with an expiry: one counter per payer or sender per day must not pile up for good. The total
  // is read back as the string Redis keeps, never taken from INCRBY's reply, which Lua holds as a double.
  count: `#!lua flags=allow-key-locking
redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return redis.call('GET', KEYS[1])`,
} as const)

const DAY_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/
const DECIMAL_PATTERN = /^(0|[1-9][0-9]{0,18})$/
const SPEND_MAX = 2n ** 63n - 1n
const HASH_PATTERN = /^0x[0-9a-f]{64}$/
const RECORD_PATTERN = /^([0-9a-f]{32}):(pending|sent|reverted|no_event|timeout)(?::(0x[0-9a-f]{64}))?$/

function chainIdOf(chainId: unknown): number {
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new TypeError('chainId must be a positive integer.')
  }
  return chainId
}

function addressOf(value: unknown, name: string): Address {
  const parsed = parseAddress(value)
  if (parsed === null) throw new TypeError(`${name} must be an address.`)
  return parsed
}

/**
 * The key of one purchase's record, `<prefix>relayer:<chainId>:buy:<vault>:<claim key>`, both addresses lowercase
 * after the registry's one address parser. A claim key makes one gift at most, so it names the purchase.
 * Throws on a malformed chainId, vault or claim key, before any request.
 */
export function purchaseRecordKey(store: Store, chainId: number, vault: Address, claimKey: Address): string {
  const id = chainIdOf(chainId)
  return `${store.prefix}relayer:${id}:buy:${addressOf(vault, 'vault').toLowerCase()}:${addressOf(claimKey, 'claimKey').toLowerCase()}`
}

/**
 * The keys of the purchase counters for `day` (YYYY-MM-DD in chain time), beside the relayer's own day counter:
 * `<prefix>relayer:<chainId>:spent:<day>:purchases` and `...:payer:<payer lowercase>`. Throws on a malformed
 * chainId, day or payer, before any request.
 */
export function purchaseCounterKeys(store: Store, chainId: number, day: string, payer: Address): Readonly<{ purchases: string; payer: string }> {
  const base = dayKey(store, chainId, day)
  return Object.freeze({ purchases: `${base}:purchases`, payer: `${base}:payer:${addressOf(payer, 'payer').toLowerCase()}` })
}

// The relayer's own day counter key, which every other counter of that day extends.
function dayKey(store: Store, chainId: number, day: string): string {
  const id = chainIdOf(chainId)
  if (typeof day !== 'string' || !DAY_PATTERN.test(day)) throw new TypeError('day must be YYYY-MM-DD.')
  return `${store.prefix}relayer:${id}:spent:${day}`
}

function parseTotal(value: unknown): bigint | 'store_unavailable' {
  if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) return 'store_unavailable'
  const total = BigInt(value)
  return total <= SPEND_MAX ? total : 'store_unavailable'
}

function counterAt(store: Store, key: string): SpendCounter {
  return Object.freeze({
    read: async () => {
      let value: unknown
      try {
        value = await store.redis.get(key)
      } catch {
        return 'store_unavailable'
      }
      return value === null ? 0n : parseTotal(value)
    },
    move: async (wei: bigint) => {
      if (typeof wei !== 'bigint' || wei > SPEND_MAX || wei < -SPEND_MAX) throw new TypeError('wei must fit a 64-bit counter.')
      try {
        return parseTotal(await store.redis.eval(COUNTER_SCRIPTS.count, [key], [wei.toString(), String(COUNTER_TTL_SECONDS)]))
      } catch {
        return 'store_unavailable'
      }
    },
  })
}

/**
 * The key of one gift sender's counter for `day`, beside the relayer's own day counter:
 * `<prefix>relayer:<chainId>:spent:<day>:sender:<sender lowercase>`, apart from the payer counters, since a
 * purchase has its own payer share. Throws on a malformed chainId, day or sender, before any request.
 */
export function senderCounterKey(store: Store, chainId: number, day: string, sender: Address): string {
  return `${dayKey(store, chainId, day)}:sender:${addressOf(sender, 'sender').toLowerCase()}`
}

/**
 * The counters relayVaultCall holds version 3 calls to besides the day's own (V3-C27): every purchase of the day,
 * the purchases one payer paid for that day, and the claims and declines of one sender's gifts that day, in wei of
 * gas and L1 fee, each in its own key. A reply that is not a 64-bit decimal count reads as 'store_unavailable'.
 * Throws on a malformed chainId, before any request.
 */
export function escrowCounters(store: Store, chainId: number): EscrowCounters {
  chainIdOf(chainId)
  return Object.freeze({
    purchases: (day: string) => counterAt(store, `${dayKey(store, chainId, day)}:purchases`),
    payer: (day: string, payer: Address) => counterAt(store, purchaseCounterKeys(store, chainId, day, payer).payer),
    sender: (day: string, sender: Address) => counterAt(store, senderCounterKey(store, chainId, day, sender)),
  })
}

/** A refund for the keeper to relay: the gift and its own sender, whom the vault's GiftRefunded must name. */
export type RefundToRelay = Readonly<{ giftId: bigint; sender: Address }>

/** A v3 claim in B20GiftVault's order: the approver's signature before the deadline (brief F2). */
export function escrowClaimCall(a: ClaimToRelay): EscrowVaultCall {
  return {
    generation: 'v3',
    functionName: 'claim',
    args: [a.giftId, a.recipient, a.keySignature, a.approval, a.deadline],
    expect: { event: 'GiftClaimed', giftId: a.giftId, recipient: a.recipient },
  }
}

/** A v3 decline of a personal gift, signed by its claim key; the vault's GiftDeclined must name its sender. */
export function escrowDeclineCall(a: DeclineToRelay): EscrowVaultCall {
  return {
    generation: 'v3',
    functionName: 'decline',
    args: [a.giftId, a.keySignature],
    expect: { event: 'GiftDeclined', giftId: a.giftId, sender: a.sender },
  }
}

/** A v3 refund of an expired gift; the vault's GiftRefunded must name its sender. */
export function escrowRefundCall(a: RefundToRelay): EscrowVaultCall {
  return {
    generation: 'v3',
    functionName: 'refund',
    args: [a.giftId],
    expect: { event: 'GiftRefunded', giftId: a.giftId, sender: a.sender },
  }
}

/**
 * One signed purchase, as the buy-relay route hands it on: the gift's terms and note, the claim key's proof over
 * the payer, the purchase, the payer's USDC ReceiveWithAuthorization signature (`payment`) and Moi's ServerOk.
 */
export type PurchaseToRelay = Readonly<{
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  buy: Buy
  payment: Hex
  serverOk: Hex
}>

/** A relayed buyAndGift; success needs the vault's GiftBought for the payer and GiftCreated for the claim key. */
export function buyCall(p: PurchaseToRelay): EscrowVaultCall {
  return {
    generation: 'v3',
    functionName: 'buyAndGift',
    args: [p.terms, p.note, p.keyProof, p.buy, p.payment, p.serverOk],
    expect: { event: 'GiftBought', payer: p.buy.payer, claimKey: p.terms.claimKey, token: p.terms.token },
  }
}

/** Where a purchase's one relay stands: handed on, or what became of it once it may have reached the node. */
export type PurchaseStatus = 'pending' | 'sent' | 'reverted' | 'no_event' | 'timeout'

/** relayVaultCall's codes, and 'not_relayable' for a purchase Moi must never pay for. */
export type BuyRefusalCode = RelayRefusalCode | 'not_relayable'

export type BuyRelayResult =
  | (Sent & Readonly<{ bought: Readonly<{ giftId: bigint; payer: Address; amountIn: bigint }> }>)
  | Readonly<{ kind: 'refused'; code: BuyRefusalCode; detail?: string }>
  | Readonly<{ kind: 'relayed_before'; status: PurchaseStatus; hash?: Hash }>

function hexBytes(value: unknown, name: string): void {
  if (typeof value !== 'string' || !isHex(value, { strict: true }) || value.length % 2 !== 0) {
    throw new TypeError(`${name} must be whole bytes of hex.`)
  }
}

function uint(value: unknown, name: string, max: bigint): void {
  if (typeof value !== 'bigint' || value < 0n || value > max) throw new TypeError(`${name} must be a whole number from 0 to ${max}.`)
}

// Shapes only; every rule of a purchase is the vault's and the simulation's to judge. The call is also encoded
// here, so a field the ABI cannot hold throws before any record is taken.
function checkPurchase(p: PurchaseToRelay): void {
  const t = p?.terms
  addressOf(t?.token, 'terms.token')
  addressOf(t?.gateToken, 'terms.gateToken')
  addressOf(t?.claimKey, 'terms.claimKey')
  addressOf(p?.buy?.payer, 'buy.payer')
  uint(t.opensAt, 'terms.opensAt', maxUint64)
  uint(t.expiry, 'terms.expiry', maxUint64)
  uint(t.gateMin, 'terms.gateMin', maxUint256)
  uint(p.buy.amountIn, 'buy.amountIn', maxUint256)
  uint(p.buy.minStockOut, 'buy.minStockOut', maxUint256)
  uint(p.buy.deadline, 'buy.deadline', maxUint64)
  if (!Number.isSafeInteger(t.slots) || t.slots < 0 || t.slots > 0xffff_ffff) throw new TypeError('terms.slots must be a uint32.')
  for (const name of ['note', 'keyProof', 'payment', 'serverOk'] as const) hexBytes(p[name], name)
  vaultCallData(buyCall(p))
}

function escrowVaultOf(deps: RelayerDeps): Address {
  const record = vaultByAddress(deps?.chainId, deps?.vault)
  if (record === null || record.generation !== 'v3') throw new TypeError('deps.vault must be a version 3 Moi vault on deps.chainId.')
  return record.address
}

// A lost reply is settled by reading the value back, as every store write here is.
async function holds(store: Store, key: string, value: string): Promise<boolean | 'store_unavailable'> {
  try {
    return (await store.redis.get(key)) === value
  } catch {
    return 'store_unavailable'
  }
}

/**
 * Relays one signed purchase, buyAndGift on the relayed path, through relayVaultCall (V3-C27, V3-C85, R4), under
 * the relayer `lock` from withRelayerLock. In this order:
 * 1. Moi pays only for its own vault calls: a purchase with no payment signature (the allowance path, which spends
 *    the caller's own USDC) or whose payer is the relayer is refused ('not_relayable') before any request;
 * 2. one relay per purchase: the purchase's record, keyed by the vault and the claim key, is taken with SET NX
 *    before anything else. A record already there answers 'relayed_before' with its status and hash and sends
 *    nothing; a store that cannot say answers 'store_unavailable' and sends nothing;
 * 3. relayVaultCall simulates the purchase at the latest block (a failure is 'simulation_failed' and nothing is
 *    sent), sets its gas from the estimate (1.5 times, under the purchase cap), holds it to the day's 80 percent,
 *    the purchases' share and the payer's share (escrowCounters, the payer being Buy.payer), and sends it once
 *    with Moi's Builder Code;
 * 4. a refusal before the send gives the record back, so a fresh signature can be relayed; anything that may
 *    have reached the node ('sent', 'reverted', 'no_event', 'timeout') stays recorded for
 *    PURCHASE_RECORD_TTL_SECONDS, so the same claim key is never relayed twice.
 * 'sent' only with the vault's GiftBought for the payer and the GiftCreated of that gift for its claim key and
 * token, both in the mined receipt; `amountIn` is the USDC spent. Throws TypeError, before any request, for a
 * malformed purchase or deps whose vault is not a version 3 Moi vault on deps.chainId; a throw from
 * relayVaultCall gives the record back and passes through.
 */
export async function relayBuy(deps: RelayerDeps, lock: RelayerLock, purchase: PurchaseToRelay): Promise<BuyRelayResult> {
  const vault = escrowVaultOf(deps)
  checkPurchase(purchase)
  if (purchase.payment === '0x') return { kind: 'refused', code: 'not_relayable', detail: 'no_payment' }
  if (isAddressEqual(purchase.buy.payer, deps.walletClient.account.address)) {
    return { kind: 'refused', code: 'not_relayable', detail: 'payer_is_relayer' }
  }
  const { store, chainId } = deps
  const key = purchaseRecordKey(store, chainId, vault, purchase.terms.claimKey)
  const token = randomBytes(16).toString('hex')
  const pending = `${token}:pending`
  const about = { chainId, relayer: deps.walletClient.account.address, call: 'buyAndGift', vault, payer: addressOf(purchase.buy.payer, 'buy.payer') } as const

  let reply: unknown
  try {
    reply = await store.redis.set(key, pending, { nx: true, ex: PURCHASE_RECORD_TTL_SECONDS })
  } catch {
    reply = undefined
  }
  if (reply !== 'OK') {
    let current: unknown
    try {
      current = await store.redis.get(key)
    } catch {
      return { kind: 'refused', code: 'store_unavailable', detail: 'purchase_record' }
    }
    if (current !== pending) {
      const found = typeof current === 'string' ? RECORD_PATTERN.exec(current) : null
      if (found === null) return { kind: 'refused', code: 'store_unavailable', detail: 'purchase_record' }
      const status = found[2] as PurchaseStatus
      const hash = found[3] as Hash | undefined
      return hash === undefined ? { kind: 'relayed_before', status } : { kind: 'relayed_before', status, hash }
    }
  }

  // Deleted only while it still holds this request's own token, with the lock's compare-and-delete script. A record
  // that cannot be given back keeps stopping this claim key's relays, the safe side.
  const giveBack = async () => {
    try {
      if ((await store.redis.eval(SCRIPTS.unlock, [key], [pending])) === 1) return
    } catch {
      // The read below decides.
    }
    if ((await holds(store, key, pending)) !== false) deps.log({ event: 'relayer_purchase_record_kept', ...about })
  }

  let result: Awaited<ReturnType<typeof relayVaultCall>>
  try {
    result = await relayVaultCall(deps, lock, buyCall(purchase), escrowCounters(store, chainId))
  } catch (error) {
    await giveBack()
    throw error
  }
  if (result.kind === 'refused' && refusedBeforeSend(result.code)) {
    await giveBack()
    return result
  }

  const status: PurchaseStatus = result.kind === 'sent' ? 'sent' : (result.code as Exclude<PurchaseStatus, 'pending' | 'sent'>)
  const hash = result.kind === 'sent' ? result.hash : HASH_PATTERN.test(result.detail ?? '') ? result.detail : undefined
  const outcome = `${token}:${status}${hash === undefined ? '' : `:${hash}`}`
  let written: unknown
  try {
    written = await store.redis.set(key, outcome, { ex: PURCHASE_RECORD_TTL_SECONDS })
  } catch {
    written = undefined
  }
  // A record left at 'pending' still stops a second relay, so a lost write only loses the hash for later answers.
  if (written !== 'OK' && (await holds(store, key, outcome)) !== true) {
    deps.log({ event: 'relayer_purchase_outcome_not_recorded', ...about, ...(hash === undefined ? {} : { txHash: hash }) })
  }
  if (result.kind !== 'sent') return result
  const { event, ...sent } = result
  return { ...sent, bought: { giftId: event.giftId, payer: event.party, amountIn: event.amount } }
}

// relayVaultCall answers 'lock_lost' for any lock withRelayerLock did not make, so the gate's opaque lock is handed
// back unchanged and checked there.
function heldBy(lock: HeldLock): RelayerLock {
  return lock as RelayerLock
}

/** The relayer for Moi's version 3 vault on Base: the four functions @moi/escrow's gate takes, and relayBuy. */
export type EscrowRelayer = ClaimRelayer &
  Readonly<{ relayBuy: (lock: HeldLock, purchase: PurchaseToRelay) => Promise<BuyRelayResult> }>

/**
 * The ClaimRelayer @moi/escrow's adapter injects (S4), for the version 3 vault in `deps`, plus relayBuy:
 * - withRelayerLock: relayer.ts's lock for deps.chainId, the one the old vault's sends take too, so both vaults share
 *   one nonce sequence (V3-C52, Q10);
 * - relayClaim: a v3 claim in B20GiftVault's argument order, 'sent' only with the vault's GiftClaimed for that gift
 *   and recipient;
 * - relayDecline: a v3 decline, 'sent' only with the vault's GiftDeclined for that gift and its sender;
 * - refusedBeforeSend: relayer.ts's;
 * - relayBuy: as relayBuy above.
 * Every send is relayVaultCall's, with its simulation, gas rules, fee ceiling and caps; a claim or a decline is also
 * held to its gift's sender's share of the day, on escrowCounters. Throws TypeError unless deps.vault is a version 3
 * Moi vault on deps.chainId.
 */
export function escrowRelayer(deps: RelayerDeps): EscrowRelayer {
  escrowVaultOf(deps)
  const counters = escrowCounters(deps.store, deps.chainId)
  return Object.freeze({
    withRelayerLock: <T>(fn: (lock: HeldLock) => Promise<T>, options?: Readonly<{ waitMs?: number }>) => withRelayerLock(deps, fn, options),
    relayClaim: async (lock: HeldLock, claim: ClaimToRelay) => {
      const result = await relayVaultCall(deps, heldBy(lock), escrowClaimCall(claim), counters)
      if (result.kind !== 'sent') return result
      const { event, ...sent } = result
      return { ...sent, claimed: { giftId: event.giftId, recipient: event.party, amount: event.amount } }
    },
    relayDecline: async (lock: HeldLock, decline: DeclineToRelay) => {
      const result = await relayVaultCall(deps, heldBy(lock), escrowDeclineCall(decline), counters)
      if (result.kind !== 'sent') return result
      const { event, ...sent } = result
      return { ...sent, declined: { giftId: event.giftId, sender: event.party, amount: event.amount } }
    },
    refusedBeforeSend,
    relayBuy: (lock: HeldLock, purchase: PurchaseToRelay) => relayBuy(deps, heldBy(lock), purchase),
  })
}
