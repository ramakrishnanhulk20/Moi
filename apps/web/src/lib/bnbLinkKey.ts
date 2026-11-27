import { parseClaimKeyFragment } from '@moi/base/link'
import { parseClaimKey } from '@moi/bnb/gift'
import type { Hex } from 'viem'

// Where a BNB Chain gift's key lives while its page is open. The key arrives in the link's fragment, the one part
// of an address a browser never sends to a server. Links written now carry it as 43 base64url characters, and the
// first links carried it as 64 hex characters, so both are read. The page takes the key out of the address bar at
// once, so it is not left in the history or copied by accident, and keeps it in this tab only: sessionStorage,
// which dies with the tab and is what carries the key across a sign-in that leaves the page and comes back. Same
// plan as claimKeyStore.ts, for BNB Chain. The stored form is always the 0x hex key.

const held = new Map<string, string>()
// Gifts whose link arrived with something after the # that was not a whole key. Kept in memory only: it says what
// happened on this page load, and a reload that finds no # at all is told the plainer thing, that there is no key.
const cutShort = new Set<string>()
const watchers = new Set<() => void>()

const slot = (giftId: bigint) => `moi:claim:${giftId}`

function stored(name: string): string | null {
  try {
    return window.sessionStorage.getItem(name) ?? held.get(name) ?? null
  } catch {
    // Storage is blocked: the key lives in memory, and a reload will ask for the link again.
    return held.get(name) ?? null
  }
}

/** What the part after a link's # holds: nothing, a whole key, or something that is there but is not a whole key. */
export type BnbFragment = Readonly<{ kind: 'none' }> | Readonly<{ kind: 'key'; key: Hex }> | Readonly<{ kind: 'cut' }>

/** Reads the part after a link's # (without the # itself). A key of either spelling is a key; any other text is cut short. */
export function readBnbFragment(text: string | null): BnbFragment {
  if (text === null || text === '') return { kind: 'none' }
  try {
    return { kind: 'key', key: parseClaimKey(text) }
  } catch {
    const key = parseClaimKeyFragment(text)
    return key === undefined ? { kind: 'cut' } : { kind: 'key', key }
  }
}

function keyIn(text: string | null): Hex | undefined {
  const read = readBnbFragment(text)
  return read.kind === 'key' ? read.key : undefined
}

/** Calls `notify` whenever a key is taken in or forgotten. Returns the way to stop. */
export function watchBnbKeys(notify: () => void): () => void {
  watchers.add(notify)
  return () => {
    watchers.delete(notify)
  }
}

/**
 * The gift's key: from the address bar if a whole one is still there, else from this tab's storage, else
 * undefined. Reading changes nothing, so it is safe to call while rendering.
 */
export function bnbKeyFor(giftId: bigint): Hex | undefined {
  return keyIn(window.location.hash.replace(/^#/, '')) ?? keyIn(stored(slot(giftId)))
}

/**
 * True when this gift's link came with something after the # that is not a whole key: still in the address bar, or
 * taken out of it by this page load. False for a link with no # at all. Reading changes nothing.
 */
export function bnbKeyIsCutShort(giftId: bigint): boolean {
  return readBnbFragment(window.location.hash.replace(/^#/, '')).kind === 'cut' || cutShort.has(slot(giftId))
}

/** True once no key is left in the address bar, so nothing that loads after this can read one from it. */
export function bnbAddressBarIsClean(): boolean {
  return window.location.hash === '' || window.location.hash === '#'
}

/** Moves a key from the address bar into this tab's storage and wipes the address bar. */
export function takeBnbKeyIn(giftId: bigint): void {
  const fragment = window.location.hash.replace(/^#/, '')
  if (fragment === '') return
  const read = readBnbFragment(fragment)
  if (read.kind === 'key') {
    cutShort.delete(slot(giftId))
    held.set(slot(giftId), read.key)
    try {
      window.sessionStorage.setItem(slot(giftId), read.key)
    } catch {
      // Kept in memory above.
    }
  } else {
    cutShort.add(slot(giftId))
  }
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
  for (const notify of watchers) notify()
}

/** Erases this gift's key from the tab, once the gift is claimed. */
export function forgetBnbKey(giftId: bigint): void {
  held.delete(slot(giftId))
  cutShort.delete(slot(giftId))
  try {
    window.sessionStorage.removeItem(slot(giftId))
  } catch {
    // Nothing was stored there.
  }
  for (const notify of watchers) notify()
}
