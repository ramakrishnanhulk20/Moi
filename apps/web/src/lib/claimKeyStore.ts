import { parseClaimKeyFragment, type GiftRoute } from '@moi/base/link'
import type { Hex } from 'viem'

// Where a gift's key lives while its page is open. The key arrives in the link's fragment, the one part of an
// address a browser never sends to a server. The page takes it out of the address bar at once, so it is not left
// in the history or copied by accident, and keeps it in this tab only: sessionStorage, which dies with the tab
// and is what carries the key across a sign-in that leaves the page and comes back.

const held = new Map<string, string>()
const watchers = new Set<() => void>()

const slot = (route: GiftRoute) => `moi-gift-key:${route.chainId}:${route.giftId}`

function stored(name: string): string | null {
  try {
    return window.sessionStorage.getItem(name) ?? held.get(name) ?? null
  } catch {
    // Storage is blocked: the key lives in memory, and a reload will ask for the link again.
    return held.get(name) ?? null
  }
}

/** Calls `notify` whenever a key is taken in or forgotten. Returns the way to stop. */
export function watchClaimKeys(notify: () => void): () => void {
  watchers.add(notify)
  return () => {
    watchers.delete(notify)
  }
}

/**
 * The fragment form of this gift's key: from the address bar if it is still there, else from this tab's
 * storage, else ''. Reading changes nothing, so it is safe to call while rendering.
 */
export function claimKeyFragmentFor(route: GiftRoute): string {
  const fragment = window.location.hash.replace(/^#/, '')
  if (fragment !== '' && parseClaimKeyFragment(fragment) !== undefined) return fragment
  return stored(slot(route)) ?? ''
}

/** True once no key is left in the address bar, so nothing that loads after this can read one from it. */
export function addressBarIsClean(): boolean {
  return window.location.hash === '' || window.location.hash === '#'
}

/** The key itself, or undefined when this tab holds none for the gift. */
export function claimKeyFor(route: GiftRoute): Hex | undefined {
  return parseClaimKeyFragment(claimKeyFragmentFor(route))
}

/** Moves a key from the address bar into this tab's storage and wipes the address bar. */
export function takeClaimKeyIn(route: GiftRoute): void {
  const fragment = window.location.hash.replace(/^#/, '')
  if (fragment === '') return
  if (parseClaimKeyFragment(fragment) !== undefined) {
    held.set(slot(route), fragment)
    try {
      window.sessionStorage.setItem(slot(route), fragment)
    } catch {
      // Kept in memory above.
    }
  }
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
  for (const notify of watchers) notify()
}

/** Erases this gift's key from the tab, once the gift is claimed or handed back. */
export function forgetClaimKey(route: GiftRoute): void {
  held.delete(slot(route))
  try {
    window.sessionStorage.removeItem(slot(route))
  } catch {
    // Nothing was stored there.
  }
  for (const notify of watchers) notify()
}
