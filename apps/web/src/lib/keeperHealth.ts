import { useSyncExternalStore } from 'react'

// Whether each chain's refund keeper has run clean in the last 48 hours, read once per page load from the public
// health route. A line that promises an unopened gift comes back by itself shows only while this says so for the
// gift's chain. Until the answer arrives, when it never does, and in every server render, the page tells the sender
// how to bring the gift back instead, so a stopped keeper can never leave a false promise on screen.

export type KeeperChainHealth = Readonly<{ chainId: number; lastOkAt: number | null; healthy: boolean }>
export type KeeperHealth = Readonly<{ kind: 'keeper_health'; chains: readonly KeeperChainHealth[] }>

export const KEEPER_HEALTH_PATH = '/api/keeper-health'
// Far more chains than the route lists, so a longer list is not its answer.
const MAX_CHAINS = 16

const isWholeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** The health route's answer as the page believes it, or null for anything not in its shape. Fields it does not know are dropped. */
export function parseKeeperHealth(raw: unknown): KeeperHealth | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { kind, chains } = raw as { kind?: unknown; chains?: unknown }
  if (kind !== 'keeper_health' || !Array.isArray(chains) || chains.length > MAX_CHAINS) return null
  const read: KeeperChainHealth[] = []
  for (const chain of chains as unknown[]) {
    if (typeof chain !== 'object' || chain === null) return null
    const { chainId, lastOkAt, healthy } = chain as { chainId?: unknown; lastOkAt?: unknown; healthy?: unknown }
    if (!isWholeNumber(chainId) || chainId === 0 || (lastOkAt !== null && !isWholeNumber(lastOkAt)) || typeof healthy !== 'boolean') return null
    read.push(Object.freeze({ chainId, lastOkAt, healthy }))
  }
  return Object.freeze({ kind: 'keeper_health', chains: Object.freeze(read) })
}

/**
 * True only when `health` lists every chain in `chainIds` as healthy. No answer, an empty list of chains, or a chain
 * the answer does not list is false, so anything unknown keeps the promise off screen.
 */
export function keeperWorkingOn(health: KeeperHealth | null, chainIds: readonly number[]): boolean {
  if (health === null || chainIds.length === 0) return false
  return chainIds.every((chainId) => health.chains.some((chain) => chain.chainId === chainId && chain.healthy))
}

let known: KeeperHealth | null = null
let asked: Promise<KeeperHealth | null> | null = null
const listeners = new Set<() => void>()

/**
 * Reads the health route the first time it is called on a page and hands every later call the same answer, so a page
 * asks once however many lines need it. Null when the read fails, is refused, or is not in the route's shape; it is
 * not tried again until the next page load. Never throws.
 */
export function loadKeeperHealth(): Promise<KeeperHealth | null> {
  asked ??= (async () => {
    try {
      const response = await fetch(KEEPER_HEALTH_PATH, { credentials: 'omit' })
      return response.ok ? parseKeeperHealth(await response.json()) : null
    } catch {
      return null
    }
  })().then((health) => {
    known = health
    for (const listener of listeners) listener()
    return health
  })
  return asked
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  void loadKeeperHealth()
  return () => {
    listeners.delete(listener)
  }
}

const unknown = () => null

/**
 * True once this page's answer says the keeper on every chain in `chainIds` ran clean in the last 48 hours. False on
 * the server and while the page wakes up, so the first paint never makes a promise the answer might not back.
 */
export function useKeeperWorking(chainIds: readonly number[]): boolean {
  const health = useSyncExternalStore(subscribe, () => known, unknown)
  return keeperWorkingOn(health, chainIds)
}
