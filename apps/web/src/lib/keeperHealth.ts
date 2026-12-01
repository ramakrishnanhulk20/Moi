import { useSyncExternalStore } from 'react'

// Whether each chain's refund keeper has run clean in the last 48 hours, read from the public health route once per
// tab and again when the tab comes back into focus, at most once a minute. The answer's age is judged against the
// clock at each render, so a tab left open never keeps a promise its last answer no longer backs. A line that promises
// an unopened gift comes back by itself shows only while this says so for the gift's chain. Until the answer arrives,
// when it never does, and in every server render, the page tells the sender how to bring the gift back instead, so a
// stopped keeper can never leave a false promise on screen.

export type KeeperChainHealth = Readonly<{ chainId: number; lastOkAt: number | null; healthy: boolean }>
export type KeeperHealth = Readonly<{ kind: 'keeper_health'; chains: readonly KeeperChainHealth[] }>

export const KEEPER_HEALTH_PATH = '/api/keeper-health'
/** How old a chain's last clean keeper run may be and still count, in seconds: 48 hours, the route's own rule. */
export const KEEPER_FRESH_SECONDS = 172_800
/** The least time, in milliseconds, from the start of one read of the route to the start of the next. */
export const KEEPER_REREAD_MS = 60_000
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

/**
 * True only when `health` lists every chain in `chainIds` as healthy, with a last clean run at most
 * KEEPER_FRESH_SECONDS before `nowSeconds`. The route judged its answer when it sent it; this judges it again at
 * `nowSeconds`, so an answer a tab read long ago never vouches for a keeper past the 48 hours its last clean run
 * covers. Anything unknown, a chain with no clean run among it, is false.
 */
export function keeperWorkingAt(health: KeeperHealth | null, chainIds: readonly number[], nowSeconds: number): boolean {
  if (health === null || chainIds.length === 0) return false
  return chainIds.every((chainId) =>
    health.chains.some((chain) => chain.chainId === chainId && chain.healthy && chain.lastOkAt !== null && nowSeconds - chain.lastOkAt <= KEEPER_FRESH_SECONDS),
  )
}

let known: KeeperHealth | null = null
let asked: Promise<KeeperHealth | null> | null = null
// When the last read began, by this tab's clock in milliseconds, and whether it is still on its way.
let askedAt = Number.NEGATIVE_INFINITY
let reading = false
const listeners = new Set<() => void>()

/**
 * Reads the health route the first time it is called in a tab and hands every later call the same answer, so a tab
 * asks once however many lines need it. Null when the read fails, is refused, or is not in the route's shape. A failed
 * read is not kept: the first call at least KEEPER_REREAD_MS after it began reads again, and a call before then is
 * answered null with no read. Never throws.
 */
export function loadKeeperHealth(): Promise<KeeperHealth | null> {
  if (asked !== null) return asked
  if (Date.now() - askedAt < KEEPER_REREAD_MS) return Promise.resolve(null)
  askedAt = Date.now()
  reading = true
  const read = (async () => {
    try {
      const response = await fetch(KEEPER_HEALTH_PATH, { credentials: 'omit' })
      return response.ok ? parseKeeperHealth(await response.json()) : null
    } catch {
      return null
    }
  })().then((health) => {
    reading = false
    known = health
    if (health === null) asked = null
    for (const listener of listeners) listener()
    return health
  })
  asked = read
  return read
}

// A tab brought back into focus may have sat for hours, so its answer is read again, at most once a minute.
function rereadOnFocus(): void {
  if (reading || Date.now() - askedAt < KEEPER_REREAD_MS) return
  asked = null
  void loadKeeperHealth()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (typeof window !== 'undefined') window.addEventListener('focus', rereadOnFocus)
  void loadKeeperHealth()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && typeof window !== 'undefined') window.removeEventListener('focus', rereadOnFocus)
  }
}

const nowSeconds = () => Math.floor(Date.now() / 1000)
const unknown = () => false

/**
 * True once this tab's answer says the keeper on every chain in `chainIds` ran clean in the last 48 hours, judged
 * against the clock at each render. False on the server and while the page wakes up, so the first paint never makes a
 * promise the answer might not back.
 */
export function useKeeperWorking(chainIds: readonly number[]): boolean {
  return useSyncExternalStore(subscribe, () => keeperWorkingAt(known, chainIds, nowSeconds()), unknown)
}
