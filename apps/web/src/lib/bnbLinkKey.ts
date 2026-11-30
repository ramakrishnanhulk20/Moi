import { parseClaimKeyFragment } from '@moi/base/link'
import { parseClaimKey } from '@moi/bnb/gift'
import type { Hex } from 'viem'
import { BNB_CHAIN_ID } from './bnbChain.ts'
import { firstVaultOn, vaultByAddress } from './vaults.ts'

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

// Slot names carry the vault, because gift 5 of one BNB vault is not gift 5 of the other. Pages before version 3
// wrote `moi:claim:<giftId>`, which always meant the first BNB vault, so that name is still read for the first
// vault's gifts and never for another vault's. With no `vault`, a gift is in the first BNB vault. Null for a vault
// that is not one of Moi's on BNB Chain.
function slots(giftId: bigint, vault: string | undefined): Readonly<{ slot: string; earlier: string | null }> | null {
  const first = firstVaultOn(BNB_CHAIN_ID)
  const record = vault === undefined ? first : vaultByAddress(BNB_CHAIN_ID, vault)
  if (record === null) return null
  return {
    slot: `moi:claim:${BNB_CHAIN_ID}:${record.address}:${giftId}`,
    earlier: first !== null && record.address === first.address ? `moi:claim:${giftId}` : null,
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

function storedFor(giftId: bigint, vault: string | undefined): string | null {
  const names = slots(giftId, vault)
  if (names === null) return null
  return stored(names.slot) ?? (names.earlier === null ? null : stored(names.earlier))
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
 * undefined. With no `vault`, the gift is in the first BNB vault. Reading changes nothing, so it is safe to call
 * while rendering.
 */
export function bnbKeyFor(giftId: bigint, vault?: string): Hex | undefined {
  return keyIn(window.location.hash.replace(/^#/, '')) ?? keyIn(storedFor(giftId, vault))
}

/**
 * True when this gift's link came with something after the # that is not a whole key: still in the address bar, or
 * taken out of it by this page load. False for a link with no # at all. Reading changes nothing.
 */
export function bnbKeyIsCutShort(giftId: bigint, vault?: string): boolean {
  const names = slots(giftId, vault)
  return readBnbFragment(window.location.hash.replace(/^#/, '')).kind === 'cut' || (names !== null && cutShort.has(names.slot))
}

/** True once no key is left in the address bar, so nothing that loads after this can read one from it. */
export function bnbAddressBarIsClean(): boolean {
  return window.location.hash === '' || window.location.hash === '#'
}

/**
 * Moves a key from the address bar into this tab's storage and wipes the address bar. A vault that is not one of
 * Moi's gets the address bar wiped and nothing kept.
 */
export function takeBnbKeyIn(giftId: bigint, vault?: string): void {
  const fragment = window.location.hash.replace(/^#/, '')
  if (fragment === '') return
  const names = slots(giftId, vault)
  const read = readBnbFragment(fragment)
  if (names !== null && read.kind === 'key') {
    cutShort.delete(names.slot)
    held.set(names.slot, read.key)
    try {
      window.sessionStorage.setItem(names.slot, read.key)
    } catch {
      // Kept in memory above.
    }
  } else if (names !== null) {
    cutShort.add(names.slot)
  }
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
  for (const notify of watchers) notify()
}

/** Erases this gift's key from the tab, under both slot names, once the gift is claimed. */
export function forgetBnbKey(giftId: bigint, vault?: string): void {
  const names = slots(giftId, vault)
  if (names !== null) cutShort.delete(names.slot)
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
