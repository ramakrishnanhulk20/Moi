import { claimKeyFragment, giftPath, parseClaimKeyFragment, parseFirstLinkPath, parseGiftPath, type GiftRoute } from '@moi/base/link'

// What someone pasted into the "I have a link" box. Only the path and the part after the # are ever used, and
// the answer is always a page on this site, so a link that names another website cannot send anyone there.

/** A pasted gift link, read. `href` is the gift's own page here, with the key back in the fragment. */
export type PastedLink =
  | Readonly<{ kind: 'gift'; route: GiftRoute; href: string }>
  | Readonly<{ kind: 'first'; giftId: bigint; key: string }>
  | Readonly<{ kind: 'problem'; problem: 'empty' | 'not_a_link' | 'not_a_gift' | 'no_key' | 'bad_key' }>

// Moi's first links, on BNB Chain, carry their key as 64 hex characters.
const FIRST_KEY = /^[0-9a-fA-F]{64}$/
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

/**
 * Reads a pasted link. A link in today's form (`/g/<chain>/<gift>#<key>`) answers 'gift'. One of Moi's first
 * links (`/g/<gift>#<key>`, BNB Chain) answers 'first'. Anything else answers the first thing wrong with it.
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
    if (key === undefined) return { kind: 'problem', problem: 'bad_key' }
    return { kind: 'gift', route, href: `${giftPath(route)}#${claimKeyFragment(key)}` }
  }

  const firstId = parseFirstLinkPath(url.pathname)
  if (firstId !== undefined) {
    if (fragment === '') return { kind: 'problem', problem: 'no_key' }
    if (!FIRST_KEY.test(fragment)) return { kind: 'problem', problem: 'bad_key' }
    return { kind: 'first', giftId: firstId, key: fragment }
  }

  return { kind: 'problem', problem: 'not_a_gift' }
}
