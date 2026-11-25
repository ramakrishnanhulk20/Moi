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

function keyIn(text: string | null): Hex | undefined {
  if (text === null || text === '') return undefined
  try {
    return parseClaimKey(text)
  } catch {
    return parseClaimKeyFragment(text)
  }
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

/** True once no key is left in the address bar, so nothing that loads after this can read one from it. */
export function bnbAddressBarIsClean(): boolean {
  return window.location.hash === '' || window.location.hash === '#'
}

/** Moves a key from the address bar into this tab's storage and wipes the address bar. */
export function takeBnbKeyIn(giftId: bigint): void {
  const fragment = window.location.hash.replace(/^#/, '')
  if (fragment === '') return
  const key = keyIn(fragment)
  if (key !== undefined) {
    held.set(slot(giftId), key)
    try {
      window.sessionStorage.setItem(slot(giftId), key)
    } catch {
      // Kept in memory above.
    }
  }
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
  for (const notify of watchers) notify()
}

/** Erases this gift's key from the tab, once the gift is claimed. */
export function forgetBnbKey(giftId: bigint): void {
  held.delete(slot(giftId))
  try {
    window.sessionStorage.removeItem(slot(giftId))
  } catch {
    // Nothing was stored there.
  }
  for (const notify of watchers) notify()
}
