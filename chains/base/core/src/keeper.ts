import { getAddress, type Address, type Hash } from 'viem'
import { giftVaultAbi } from './abi/giftVault.ts'
import type { MainnetReader } from './aero.ts'
import { assertChainId, type makePublicClient } from './chain.ts'
import type { GateChainId, GateNetwork } from './gate.ts'
import {
  relayRefund,
  settleRelayerNonce,
  withRelayerLock,
  type RelayerDeps,
  type RelayRefusalCode,
  type SettleResult,
} from './relayer.ts'
import {
  advanceKeeperCursor,
  MAX_LOCK_TTL_MS,
  readBelowFloor,
  readKeeperCursor,
  recordBelowFloor,
  withLock,
  type Store,
} from './store.ts'
import { SPONSOR_GAS_FLOOR_USD8, type CreationBlockReader } from './value.ts'
import { cachedGiftValue } from './valueCache.ts'
import { GiftState, type Gift } from './vault.ts'

/** A run may outlast a serverless function's own limit; the lock then frees itself for the next run. */
export const KEEPER_LOCK_TTL_MS = MAX_LOCK_TTL_MS
/** Gifts read per Multicall3 call. A gift with a full 512-byte note is about 2 KB of reply, so 100 stay far under the 1 MB reply cap. */
export const KEEPER_SCAN_BATCH = 100
/** New valuations per run, so a flood of dust gifts slows the keeper down but never stops it. */
export const KEEPER_MAX_VALUATIONS = 200
export const KEEPER_DEFAULT_MAX_REFUNDS = 50
const MAX_REFUNDS_LIMIT = 1_000

/** The reads the keeper makes on the gift's network. A viem public client for that network answers all of them. */
export type KeeperChainReader = CreationBlockReader &
  Pick<ReturnType<typeof makePublicClient>, 'multicall' | 'getChainId'> & {
    readonly chain?: { readonly id: number } | undefined
    getBlock: (args: { blockTag: 'latest' }) => Promise<{ number: bigint | null; timestamp: bigint }>
  }

export type KeeperNetwork = Readonly<{
  vault: Address
  deployBlock: bigint
  client: KeeperChainReader
  relayer: GateNetwork['relayer']
}>

export type KeeperSkip =
  | 'below_floor'
  | 'not_a_launch_stock'
  | 'price_refused'
  | 'price_unavailable'
  | 'valuation_failed'
  | 'valuation_cap'
  | 'max_refunds'
  | 'store_unavailable'
  | 'relayer_busy'
  | 'keeper_lock_lost'
  | `relay_failed:${RelayRefusalCode}`

/** One line per refund, per skip and per run. Gift ids, hashes, codes and counts only. */
export type KeeperLogLine = Readonly<{
  event: 'keeper_refunded' | 'keeper_skipped' | 'keeper_run'
  chainId: number
  giftId?: string
  reason?: KeeperSkip
  detail?: string
  txHash?: string
  nonce?: SettleResult['kind']
  scanned?: number
  valuations?: number
  refunded?: number
  skipped?: number
  cursorBefore?: string
  cursorAfter?: string
  stopped?: string
}>

export type KeeperDeps = Readonly<{
  networks: Readonly<Partial<Record<GateChainId, KeeperNetwork>>>
  mainnetClient: MainnetReader
  /** Holds the keeper's lock, cursor, below-floor set and the creation-block and value caches. */
  store: Store
  log: (line: KeeperLogLine) => void
}>

export type KeeperReport = Readonly<{
  /** What settleRelayerNonce answered before any refund. */
  nonce: SettleResult['kind']
  scanned: number
  valuations: number
  refunded: Array<{ giftId: bigint; hash: Hash }>
  skipped: Array<{ giftId: bigint; reason: KeeperSkip }>
  cursorBefore: bigint
  cursorAfter: bigint
  /** Why the run ended early, if it did: a read or write it needed failed, or the keeper lock expired. */
  stopped?: 'rpc_unavailable' | 'store_unavailable' | 'keeper_lock_lost'
}>

export type KeeperRun = ({ ran: true } & KeeperReport) | { ran: false; reason: 'busy' | 'store_unavailable' }

/**
 * The daily refund keeper for one network (C30), inside withLock('keeper:<chainId>'), so two overlapping runs
 * never both work ({ ran: false, reason: 'busy' } for the second). In order:
 * 1. settleRelayerNonce, so a nonce left ahead of the chain cannot stall every refund;
 * 2. nextGiftId and the latest block, read once; its time T is the only clock used;
 * 3. getGift for every id from the stored cursor up to nextGiftId - 1, at that block, in Multicall3 batches;
 * 4. each Open gift with expiry at or before T is valued through cachedGiftValue, which values a gift once and
 *    stores the verdict (at most KEEPER_MAX_VALUATIONS a run, the rest 'valuation_cap'); one slot worth at
 *    least $0.50 (the C24 floor) is refunded to its sender through relayRefund under the relayer lock and caps;
 *    one below it, in a token we cannot price ('not_a_launch_stock'), or refused a price for good
 *    ('price_refused', its reason logged as the detail) is recorded in the below-floor set and skipped, since
 *    its sender can always refund it from the chain; a refusal a retry might change is 'price_unavailable';
 *    after `maxRefunds` refunds the rest are 'max_refunds';
 * 5. the cursor moves forward past every gift that is no longer Open or is in the below-floor set, and stops
 *    at the first other Open gift, so only unexpired gifts, which expire within 90 days, and gifts still
 *    waiting for work hold it back.
 * Every refund is 'refunded' only on the vault's GiftRefunded for that gift and its sender. A failed read or
 * write ends the run early with `stopped`, keeping all work done so far; the next run catches up.
 * It never turns a time into a block number and never reads a range of logs.
 * Throws TypeError for a network it does not serve, a reader configured for another chain, or a maxRefunds
 * outside 0 to 1,000, before anything is read; and an Error when the reader's RPC reports another chain id or
 * cannot be asked, before the lock is taken or anything is written.
 */
export async function runKeeper(
  deps: KeeperDeps,
  options: Readonly<{ chainId: GateChainId; maxRefunds?: number }>,
): Promise<KeeperRun> {
  const { chainId } = options
  const maxRefunds = options.maxRefunds ?? KEEPER_DEFAULT_MAX_REFUNDS
  if (!Number.isInteger(maxRefunds) || maxRefunds < 0 || maxRefunds > MAX_REFUNDS_LIMIT) {
    throw new TypeError(`maxRefunds must be a whole number from 0 to ${MAX_REFUNDS_LIMIT}.`)
  }
  const network = Object.hasOwn(deps.networks, chainId) ? deps.networks[chainId] : undefined
  if (network === undefined || network.client.chain?.id !== chainId) {
    throw new TypeError(`The keeper does not serve chain ${chainId}.`)
  }
  // C32: the configured chain says what we meant; only the RPC itself says where its answers come from.
  await assertChainId(network.client, chainId)
  const ran = await withLock(deps.store, `keeper:${chainId}`, KEEPER_LOCK_TTL_MS, (stillHeld) =>
    keep(deps, network, chainId, maxRefunds, stillHeld),
  )
  if (!ran.ran) return { ran: false, reason: ran.reason }
  const report = ran.lost && ran.value.stopped === undefined ? { ...ran.value, stopped: 'keeper_lock_lost' as const } : ran.value
  deps.log({
    event: 'keeper_run',
    chainId,
    nonce: report.nonce,
    scanned: report.scanned,
    valuations: report.valuations,
    refunded: report.refunded.length,
    skipped: report.skipped.length,
    cursorBefore: report.cursorBefore.toString(),
    cursorAfter: report.cursorAfter.toString(),
    ...(report.stopped === undefined ? {} : { stopped: report.stopped }),
  })
  return { ran: true, ...report }
}

type Verdict = 'passable' | 'pinned'

async function keep(
  deps: KeeperDeps,
  network: KeeperNetwork,
  chainId: GateChainId,
  maxRefunds: number,
  stillHeld: () => Promise<boolean>,
): Promise<KeeperReport> {
  const { store } = deps
  const vault = getAddress(network.vault)
  const client = network.client
  const relayer: RelayerDeps = { ...network.relayer, chainId, vault }

  // C27: a store nonce left ahead of the chain would refuse every refund below, so it is settled first.
  const nonce = (await settleRelayerNonce(relayer)).kind

  let scanned = 0
  let lockLost = false
  const refunded: Array<{ giftId: bigint; hash: Hash }> = []
  const skipped: Array<{ giftId: bigint; reason: KeeperSkip }> = []
  let valuations = 0
  const ref = { chainId, vault }
  const stored = await readKeeperCursor(store, ref)
  if (stored === 'store_unavailable') {
    return { nonce, scanned, valuations, refunded, skipped, cursorBefore: 0n, cursorAfter: 0n, stopped: 'store_unavailable' }
  }
  const cursor: bigint = stored
  const report = (cursorAfter: bigint, stopped?: KeeperReport['stopped']): KeeperReport => ({
    nonce,
    scanned,
    valuations,
    refunded,
    skipped,
    cursorBefore: cursor,
    cursorAfter,
    ...(stopped === undefined ? {} : { stopped }),
  })

  // C30: one block and its time for the whole run, so every gift is judged against the same clock.
  let blockNumber: bigint
  let chainNow: bigint
  let nextGiftId: bigint
  try {
    const block = await client.getBlock({ blockTag: 'latest' })
    if (block.number === null) return report(cursor, 'rpc_unavailable')
    blockNumber = block.number
    chainNow = block.timestamp
    nextGiftId = await client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'nextGiftId', blockNumber })
  } catch {
    return report(cursor, 'rpc_unavailable')
  }

  const skip = (giftId: bigint, reason: KeeperSkip, detail?: string): Verdict => {
    skipped.push({ giftId, reason })
    deps.log({ event: 'keeper_skipped', chainId, giftId: giftId.toString(), reason, ...(detail === undefined ? {} : { detail }) })
    return reason === 'below_floor' || reason === 'not_a_launch_stock' || reason === 'price_refused' ? 'passable' : 'pinned'
  }

  // Records a gift we will never pay for in the below-floor set, so the cursor may pass it from now on.
  const leaveToSender = async (
    giftId: bigint,
    reason: 'below_floor' | 'not_a_launch_stock' | 'price_refused',
    detail?: string,
  ): Promise<Verdict> => {
    if ((await recordBelowFloor(store, ref, [giftId])) !== 'recorded') return skip(giftId, 'store_unavailable')
    return skip(giftId, reason, detail)
  }

  const work = async (giftId: bigint, gift: Gift): Promise<Verdict> => {
    if (refunded.length >= maxRefunds) return skip(giftId, 'max_refunds')
    if (valuations >= KEEPER_MAX_VALUATIONS) return skip(giftId, 'valuation_cap')
    valuations += 1
    let perSlotUsd8: bigint
    try {
      const value = await cachedGiftValue(
        { store, mainnetClient: deps.mainnetClient, client, deployBlock: network.deployBlock },
        gift,
        { chainId, vault, giftId },
      )
      if (value.kind === 'store_unavailable') return skip(giftId, 'store_unavailable', value.detail)
      if (value.kind === 'refuse') {
        // A refusal that can never change must not hold the cursor, or one run's worth of them would pin every
        // later gift for good (C30).
        if (!value.permanent) return skip(giftId, 'price_unavailable', value.detail)
        return leaveToSender(giftId, value.reason, value.detail)
      }
      perSlotUsd8 = value.perSlotUsd8
    } catch {
      return skip(giftId, 'valuation_failed')
    }
    // C24, C30: we pay a refund's gas only for a slot worth at least the floor at creation.
    if (perSlotUsd8 < SPONSOR_GAS_FLOOR_USD8) return leaveToSender(giftId, 'below_floor')

    if (!(await stillHeld())) {
      lockLost = true
      return skip(giftId, 'keeper_lock_lost')
    }
    const relay = await withRelayerLock(relayer, (lock) => relayRefund(relayer, lock, { giftId, sender: gift.sender }))
    if (!relay.ran) return skip(giftId, relay.reason === 'busy' ? 'relayer_busy' : 'store_unavailable')
    const sent = relay.value
    if (sent.kind !== 'sent') return skip(giftId, `relay_failed:${sent.code}`, sent.detail)
    refunded.push({ giftId, hash: sent.hash })
    deps.log({ event: 'keeper_refunded', chainId, giftId: giftId.toString(), txHash: sent.hash })
    return 'passable'
  }

  let pinnedAt: bigint | undefined
  for (let first = cursor; first < nextGiftId; first += BigInt(KEEPER_SCAN_BATCH)) {
    const last = first + BigInt(KEEPER_SCAN_BATCH) < nextGiftId ? first + BigInt(KEEPER_SCAN_BATCH) : nextGiftId
    const ids: bigint[] = []
    for (let id = first; id < last; id += 1n) ids.push(id)
    let gifts: readonly Gift[]
    try {
      gifts = (await client.multicall({
        contracts: ids.map((id) => ({ address: vault, abi: giftVaultAbi, functionName: 'getGift', args: [id] }) as const),
        blockNumber,
        allowFailure: false,
      })) as readonly Gift[]
    } catch {
      return finish(pinnedAt ?? first, 'rpc_unavailable')
    }
    if (gifts.length !== ids.length) return finish(pinnedAt ?? first, 'rpc_unavailable')
    scanned += gifts.length

    const due = ids.filter((_, i) => isDue(gifts[i], chainNow))
    const known = await readBelowFloor(store, ref, due)
    if (known === 'store_unavailable') return finish(pinnedAt ?? first, 'store_unavailable')
    const recorded = new Set(due.filter((_, i) => known[i] === true))

    for (let i = 0; i < ids.length; i += 1) {
      const giftId = ids[i] as bigint
      const gift = gifts[i] as Gift
      let verdict: Verdict
      if (gift.state !== GiftState.Open || recorded.has(giftId)) verdict = 'passable'
      else if (!isDue(gift, chainNow)) verdict = 'pinned'
      else verdict = await work(giftId, gift)
      if (verdict === 'pinned' && pinnedAt === undefined) pinnedAt = giftId
      if (lockLost) return finish(pinnedAt ?? giftId, 'keeper_lock_lost')
    }
  }
  return finish(pinnedAt ?? (nextGiftId > cursor ? nextGiftId : cursor))

  async function finish(target: bigint, stopped?: KeeperReport['stopped']): Promise<KeeperReport> {
    if (target <= cursor) return report(cursor, stopped)
    const moved = await advanceKeeperCursor(store, ref, target)
    if (moved === 'store_unavailable') return report(cursor, stopped ?? 'store_unavailable')
    return report(moved, stopped)
  }
}

function isDue(gift: Gift | undefined, chainNow: bigint): boolean {
  return gift !== undefined && gift.state === GiftState.Open && gift.expiry <= chainNow
}
