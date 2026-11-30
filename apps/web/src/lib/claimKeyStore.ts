import { parseClaimKeyFragment } from '@moi/base/link'
import type { Hex } from 'viem'
import { firstVaultOn, vaultByAddress } from './vaults.ts'

// Where a gift's key lives while its page is open. The key arrives in the link's fragment, the one part of an
// address a browser never sends to a server. The page takes it out of the address bar at once, so it is not left
// in the history or copied by accident, and keeps it in this tab only: sessionStorage, which dies with the tab
// and is what carries the key across a sign-in that leaves the page and comes back.

/**
 * The gift a key belongs to. A GiftRoute fits: with no `vault`, the gift is in its chain's first vault, as every
 * link made before version 3 means.
 */
export type KeyPlace = Readonly<{ chainId: number; giftId: bigint; vault?: string }>

const held = new Map<string, string>()
const watchers = new Set<() => void>()

// Slot names carry the vault, because gift 5 of one vault is not gift 5 of another on the same chain. Pages before
// version 3 wrote `moi-gift-key:<chainId>:<giftId>`, which always meant the first vault, so that name is still
// read for the first vault's gifts and never for another vault's. Null for a vault that is not one of Moi's.
function slots(place: KeyPlace): Readonly<{ slot: string; earlier: string | null }> | null {
  const first = firstVaultOn(place.chainId)
  const vault = place.vault === undefined ? first : vaultByAddress(place.chainId, place.vault)
  if (vault === null) return null
  return {
    slot: `moi-gift-key:${place.chainId}:${vault.address}:${place.giftId}`,
    earlier: first !== null && vault.address === first.address ? `moi-gift-key:${place.chainId}:${place.giftId}` : null,
  }
}

function stored(name: string): string | null {
  try {
    return window.sessionStorage.getItem(name) ?? held.get(name) ?? null
  } catch {
    // Storage is blocked: the key lives in memory, and a reload will ask for the link again.
    return held.get(name) ?? null
  }
}

function storedFor(place: KeyPlace): string | null {
  const names = slots(place)
  if (names === null) return null
  return stored(names.slot) ?? (names.earlier === null ? null : stored(names.earlier))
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
export function claimKeyFragmentFor(place: KeyPlace): string {
  const fragment = window.location.hash.replace(/^#/, '')
  if (fragment !== '' && parseClaimKeyFragment(fragment) !== undefined) return fragment
  return storedFor(place) ?? ''
}

/** True once no key is left in the address bar, so nothing that loads after this can read one from it. */
export function addressBarIsClean(): boolean {
  return window.location.hash === '' || window.location.hash === '#'
}

/** The key itself, or undefined when this tab holds none for the gift. */
export function claimKeyFor(place: KeyPlace): Hex | undefined {
  return parseClaimKeyFragment(claimKeyFragmentFor(place))
}

/**
 * Moves a key from the address bar into this tab's storage and wipes the address bar. A place whose vault is not
 * one of Moi's gets the address bar wiped and nothing kept.
 */
export function takeClaimKeyIn(place: KeyPlace): void {
  const fragment = window.location.hash.replace(/^#/, '')
  if (fragment === '') return
  const names = slots(place)
  if (names !== null && parseClaimKeyFragment(fragment) !== undefined) {
    held.set(names.slot, fragment)
    try {
      window.sessionStorage.setItem(names.slot, fragment)
    } catch {
      // Kept in memory above.
    }
  }
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
  for (const notify of watchers) notify()
}

/** Erases this gift's key from the tab, under both slot names, once the gift is claimed or handed back. */
export function forgetClaimKey(place: KeyPlace): void {
  const names = slots(place)
  for (const name of names === null ? [] : [names.slot, names.earlier]) {
    if (name === null) continue
    held.delete(name)
    try {
      window.sessionStorage.removeItem(name)
    } catch {
      // Nothing was stored there.
    }
  }
  for (const notify of watchers) notify()
}
