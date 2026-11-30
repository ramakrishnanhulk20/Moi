import { claimKeyFragment, giftPath, parseClaimKeyFragment, parseFirstLinkPath, parseGiftPath, type GiftRoute } from '@moi/base/link'
import { parseClaimKey } from '@moi/bnb/gift'
import {
  claimKeyFragment as vaultKeyFragment,
  giftLink as vaultGiftLink,
  giftPath as vaultGiftPath,
  parseClaimKeyFragment as parseVaultKeyFragment,
  parseGiftLink as parseVaultGiftLink,
  parseGiftPath as parseVaultGiftPath,
  type GiftLink,
  type GiftLocation,
} from '@moi/escrow/link'
import { bnbGiftPath, parseBnbGiftPath } from './bnbLink.ts'

// What someone pasted into the "I have a link" box. Only the path and the part after the # are ever used, and
// the answer is always a page on this site, so a link that names another website cannot send anyone there.

// The links that name their vault, `/g/<chain>/<vault address>/<gift id>#<key>`, are written and read by the
// shared escrow package, so the site and the server hold one link shape and one address parser. Called with the
// first Base or BNB Chain vault, they write the same path as the Base core and bnbLink.ts.
export { parseVaultGiftLink, parseVaultGiftPath, vaultGiftLink, vaultGiftPath, type GiftLink, type GiftLocation }

/**
 * A pasted gift link, read. `href` is the gift's own page here, with the key back in the fragment. A BNB Chain
 * link has no `route`: the Base core's routes name only its own chains. A link that names a version 3 vault
 * carries `place`, the vault as the registry holds it and the gift id.
 */
export type PastedLink =
  | Readonly<{ kind: 'gift'; route: GiftRoute; href: string }>
  | Readonly<{ kind: 'gift'; place: GiftLocation; href: string }>
  | Readonly<{ kind: 'gift'; href: string }>
  | Readonly<{ kind: 'first'; giftId: bigint; key: string }>
  | Readonly<{ kind: 'problem'; problem: 'empty' | 'not_a_link' | 'not_a_gift' | 'no_key' | 'bad_key' | 'unreadable_key' }>

// Moi's first links, on BNB Chain, carry their key as 64 hex characters.
const FIRST_KEY = /^[0-9a-fA-F]{64}$/
// The lengths a whole key is written at: 43 base64url characters, or 64 hex characters (66 with a leading 0x on BNB
// Chain). A key that is one of these lengths and still is not a key was not cut off, it was changed.
const BASE_KEY_LENGTH = 43
const HEX_KEY_LENGTH = 64
const PREFIXED_HEX_KEY_LENGTH = 66
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i
const MAX_LENGTH = 2_048

function asUrl(text: string): URL | undefined {
  // People paste "moi.example/g/base/7#..." as often as the whole address, and sometimes only the path.
  const candidate = HAS_SCHEME.test(text) ? text : text.startsWith('/') ? `https://link.invalid${text}` : `https://${text}`
  try {
    return new URL(candidate)
  } catch {
    return undefined
  }
}

// A BNB Chain link's key is 43 base64url characters when the link is new and 64 hex characters when it is old.
function isBnbKey(fragment: string): boolean {
  if (parseClaimKeyFragment(fragment) !== undefined) return true
  try {
    parseClaimKey(fragment)
    return true
  } catch {
    return false
  }
}

// Why a key after the # was refused: cut off (shorter than any whole key) or at a whole key's length and still not a key.
function keyProblem(fragment: string, lengths: readonly number[]): 'bad_key' | 'unreadable_key' {
  return lengths.includes(fragment.length) ? 'unreadable_key' : 'bad_key'
}

/**
 * Reads a pasted link. A link to a first vault (`/g/<chain>/<gift>#<key>`, Base or BNB Chain) answers 'gift'. A
 * link that names a version 3 vault (`/g/<chain>/<vault>/<gift>#<key>`) answers 'gift' with its `place`. One of
 * Moi's first links (`/g/<gift>#<key>`, BNB Chain) answers 'first'. Anything else answers the first thing wrong
 * with it.
 */
export function readPastedLink(pasted: string): PastedLink {
  const text = typeof pasted === 'string' ? pasted.trim() : ''
  if (text === '') return { kind: 'problem', problem: 'empty' }
  if (text.length > MAX_LENGTH || /\s/.test(text)) return { kind: 'problem', problem: 'not_a_link' }
  const url = asUrl(text)
  if (url === undefined) return { kind: 'problem', problem: 'not_a_link' }
  const fragment = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash

  const route = parseGiftPath(url.pathname)
  if (route !== undefined) {
    if (fragment === '') return { kind: 'problem', problem: 'no_key' }
    const key = parseClaimKeyFragment(fragment)
    if (key === undefined) return { kind: 'problem', problem: keyProblem(fragment, [BASE_KEY_LENGTH]) }
    return { kind: 'gift', route, href: `${giftPath(route)}#${claimKeyFragment(key)}` }
  }

  const bnbId = parseBnbGiftPath(url.pathname)
  if (bnbId !== undefined) {
    if (fragment === '') return { kind: 'problem', problem: 'no_key' }
    if (!isBnbKey(fragment)) return { kind: 'problem', problem: keyProblem(fragment, [BASE_KEY_LENGTH, HEX_KEY_LENGTH, PREFIXED_HEX_KEY_LENGTH]) }
    return { kind: 'gift', href: `${bnbGiftPath(bnbId)}#${fragment}` }
  }

  const firstId = parseFirstLinkPath(url.pathname)
  if (firstId !== undefined) {
    if (fragment === '') return { kind: 'problem', problem: 'no_key' }
    if (!FIRST_KEY.test(fragment)) return { kind: 'problem', problem: keyProblem(fragment, [HEX_KEY_LENGTH]) }
    return { kind: 'first', giftId: firstId, key: fragment }
  }

  // Every older form was read above, exactly as before version 3, so this takes only a path naming a v3 vault.
  const place = parseVaultGiftPath(url.pathname)
  if (place !== null && place.vault.generation === 'v3') {
    if (fragment === '') return { kind: 'problem', problem: 'no_key' }
    const key = parseVaultKeyFragment(fragment, place.vault.generation)
    if (key === null) return { kind: 'problem', problem: keyProblem(fragment, [BASE_KEY_LENGTH]) }
    return { kind: 'gift', place, href: `${vaultGiftPath(place.vault.chainId, place.vault.address, place.giftId)}#${vaultKeyFragment(key)}` }
  }

  return { kind: 'problem', problem: 'not_a_gift' }
}
