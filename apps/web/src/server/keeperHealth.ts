import type { Store } from '@moi/base/store'

// A refund keeper that stops is a failure nobody sees until a gift fails to come back. So each keeper route records
// when its chain last ran whole, every part run and finished, the site promises that a gift comes back by itself only
// while that record is fresh, and an outside monitor watches the same public answer to warn the founder.

/** How old a chain's last clean keeper run may be and still count: 48 hours, so one missed daily run is forgiven and two are not. */
export const KEEPER_FRESH_SECONDS = 172_800
/** The chains the health answer lists, in its order: Base, then BNB Chain. Each has one daily keeper route. */
export const KEEPER_CHAINS = Object.freeze([8453, 56] as const)

export type KeeperChainId = (typeof KEEPER_CHAINS)[number]
export type KeeperChainHealth = Readonly<{ chainId: KeeperChainId; lastOkAt: number | null; healthy: boolean }>
/** What GET /api/keeper-health answers. `code` is there only when the store could not be read. */
export type KeeperHealthAnswer = Readonly<{ kind: 'keeper_health'; chains: readonly KeeperChainHealth[]; code?: 'store_unavailable' }>

// Whole seconds as the keeper routes write them, at most 15 digits so the number stays exact.
const SECONDS = /^(?:0|[1-9][0-9]{0,14})$/

/** `<prefix>keeper:ok:<chainId>`: the Unix second the chain's keeper route last finished a whole run. */
export function keeperOkKey(store: Pick<Store, 'prefix'>, chainId: KeeperChainId): string {
  return `${store.prefix}keeper:ok:${chainId}`
}

/**
 * Records that `chainId`'s keeper route finished a whole run at `finishedAt`, in Unix seconds. Never
 * throws and returns nothing: a write that fails or is not taken is logged as 'keeper_ok_not_written' with the chain
 * alone, and the old record keeps ageing, so the route's own answer never depends on it.
 */
export async function markKeeperOk(store: Store, chainId: KeeperChainId, finishedAt: number, log: (line: object) => void): Promise<void> {
  let written = false
  if (Number.isSafeInteger(finishedAt) && finishedAt >= 0) {
    try {
      written = (await store.redis.set(keeperOkKey(store, chainId), String(finishedAt))) === 'OK'
    } catch {
      written = false
    }
  }
  if (!written) log({ event: 'keeper_ok_not_written', chainId })
}

// The skips a keeper makes by design: a gift it will never pay for, which its sender brings back (ruling L). Every
// other reason, including one added after this list, is a gift the run left waiting, so it fails closed.
const SKIPS_BY_DESIGN: ReadonlySet<unknown> = new Set(['below_floor', 'price_refused', 'not_a_launch_stock'])

/**
 * True only for a keeper core's answer (runKeeper, runBaseEscrowKeeper, runBnbEscrowKeeper) that shows a whole run: it
 * ran (not 'busy', not 'store_unavailable'), did not stop early, and left no gift waiting except by design. A cap
 * reached ('valuation_cap', 'max_refunds') left gifts for the next run, so it is not whole either. Anything out of
 * that shape is false.
 */
export function keeperRunFinished(run: unknown): boolean {
  if (typeof run !== 'object' || run === null) return false
  const { ran, stopped, skipped } = run as { ran?: unknown; stopped?: unknown; skipped?: unknown }
  if (ran !== true || stopped !== undefined || !Array.isArray(skipped)) return false
  return skipped.every((skip: unknown) => typeof skip === 'object' && skip !== null && SKIPS_BY_DESIGN.has((skip as { reason?: unknown }).reason))
}

/** True only for a purchase alarm that read through the latest block it may read and found no unlogged purchase. */
export function alarmRunFinished(alarm: unknown): boolean {
  if (typeof alarm !== 'object' || alarm === null) return false
  const { kind, caughtUp, unlogged } = alarm as { kind?: unknown; caughtUp?: unknown; unlogged?: unknown }
  if (kind === 'up_to_date') return true
  return kind === 'scanned' && caughtUp === true && Array.isArray(unlogged) && unlogged.length === 0
}

/** The answer for a store that is missing or failed: every chain not healthy, and nothing else said. */
export const STORE_UNAVAILABLE_HEALTH: KeeperHealthAnswer = Object.freeze({
  kind: 'keeper_health',
  chains: Object.freeze(KEEPER_CHAINS.map((chainId) => Object.freeze({ chainId, lastOkAt: null, healthy: false }))),
  code: 'store_unavailable',
})

/**
 * Each listed chain's last clean keeper run and whether it is fresh at `now`, in Unix seconds: healthy only when a
 * record exists and `now` is at most KEEPER_FRESH_SECONDS past it. A record that is not whole seconds counts as none.
 * Never throws: a null store, or one that fails to answer, gives STORE_UNAVAILABLE_HEALTH.
 */
export async function readKeeperHealth(store: Store | null, now: number): Promise<KeeperHealthAnswer> {
  if (store === null) return STORE_UNAVAILABLE_HEALTH
  let values: unknown[]
  try {
    values = await Promise.all(KEEPER_CHAINS.map((chainId) => store.redis.get(keeperOkKey(store, chainId))))
  } catch {
    return STORE_UNAVAILABLE_HEALTH
  }
  return {
    kind: 'keeper_health',
    chains: KEEPER_CHAINS.map((chainId, index) => {
      const value = values[index]
      const lastOkAt = typeof value === 'string' && SECONDS.test(value) ? Number(value) : null
      return { chainId, lastOkAt, healthy: lastOkAt !== null && now - lastOkAt <= KEEPER_FRESH_SECONDS }
    }),
  }
}
