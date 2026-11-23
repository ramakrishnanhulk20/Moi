import { bytesToHex, hexToBytes, isHex, maxUint256, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'

// This module runs in the browser. A gift link is `<origin>/g/<chain>/<giftId>#<claim key>`. The chain is named in
// the path by one lowercase word, so no chain is the default, and adding a chain adds a line to LINK_CHAINS. The
// claim key sits only in the fragment, the one part of a URL a browser never sends to a server (C35).
// Moi's first links, on BNB Chain, were `<origin>/g/<giftId>` with no chain word. Real gifts still wait behind
// them, so that form is never written here and is read only by parseFirstLinkPath, for the page that serves them.

/** The word each network goes by in a gift link. Adding a network adds a line here. */
export const LINK_CHAINS = Object.freeze({ base: 8453, 'base-sepolia': 84532 } as const)

export type LinkChain = keyof typeof LINK_CHAINS

export type GiftLinkChainId = (typeof LINK_CHAINS)[LinkChain]

export type GiftRoute = Readonly<{ chainId: GiftLinkChainId; giftId: bigint }>

const GIFT_ID = /^[1-9][0-9]{0,77}$/
// 32 bytes in base64url with no padding: 43 characters.
const KEY_FRAGMENT = /^[A-Za-z0-9_-]{43}$/

/**
 * The page path for a gift: `/g/<chain>/<giftId>`, as in `/g/base/42`.
 * Throws RangeError for a gift id outside 1 to uint256, or a chain with no word in LINK_CHAINS.
 */
export function giftPath(route: GiftRoute): string {
  const { chainId, giftId } = route
  if (typeof giftId !== 'bigint' || giftId < 1n || giftId > maxUint256) throw new RangeError('Gift ids run from 1 to uint256.')
  const chain = (Object.keys(LINK_CHAINS) as LinkChain[]).find((word) => LINK_CHAINS[word] === chainId)
  if (chain === undefined) throw new RangeError('This chain has no gift links.')
  return `/g/${chain}/${giftId}`
}

/**
 * The gift a page path names, or undefined for anything giftPath would not have written: one spelling per gift
 * (C41), so the chain word exactly as LINK_CHAINS has it, and no leading zeros, signs, spaces, trailing slashes
 * or extra segments. A path with no chain word is not a gift here: see parseFirstLinkPath.
 */
export function parseGiftPath(pathname: string): GiftRoute | undefined {
  if (typeof pathname !== 'string') return undefined
  const segments = pathname.split('/')
  if (segments.length !== 4 || segments[0] !== '' || segments[1] !== 'g') return undefined
  const [, , chain = '', id = ''] = segments
  if (!Object.hasOwn(LINK_CHAINS, chain)) return undefined
  const giftId = parseId(id)
  return giftId === undefined ? undefined : { chainId: LINK_CHAINS[chain as LinkChain], giftId }
}

/**
 * The gift id in a path of Moi's first form, `/g/<giftId>` with no chain word, or undefined for any other path.
 * Every such link is a BNB Chain gift made before links named their chain. Its key and its claim follow that
 * chain's own rules, so this only says which gift the path means.
 */
export function parseFirstLinkPath(pathname: string): bigint | undefined {
  if (typeof pathname !== 'string') return undefined
  const segments = pathname.split('/')
  if (segments.length !== 3 || segments[0] !== '' || segments[1] !== 'g') return undefined
  return parseId(segments[2] ?? '')
}

function parseId(id: string): bigint | undefined {
  if (!GIFT_ID.test(id)) return undefined
  const giftId = BigInt(id)
  return giftId > maxUint256 ? undefined : giftId
}

/**
 * The claim key as it rides in a link's fragment: its 32 bytes in base64url, 43 characters, no padding.
 * Throws TypeError for anything that is not a valid 32-byte private key.
 */
export function claimKeyFragment(claimKey: Hex): string {
  const bytes = keyBytes(claimKey)
  if (bytes === undefined) throw new TypeError('The claim key must be a 32-byte private key.')
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * The claim key a fragment carries (with or without its leading `#`), or undefined when it is not exactly what
 * claimKeyFragment writes for a valid private key. A fragment whose last character carries stray bits is
 * refused, so one key has one spelling.
 */
export function parseClaimKeyFragment(fragment: string): Hex | undefined {
  if (typeof fragment !== 'string') return undefined
  const text = fragment.startsWith('#') ? fragment.slice(1) : fragment
  if (!KEY_FRAGMENT.test(text)) return undefined
  let binary: string
  try {
    binary = atob(`${text.replace(/-/g, '+').replace(/_/g, '/')}=`)
  } catch {
    return undefined
  }
  if (binary.length !== 32) return undefined
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  const claimKey = bytesToHex(bytes)
  if (keyBytes(claimKey) === undefined) return undefined
  return claimKeyFragment(claimKey) === text ? claimKey : undefined
}

/**
 * The whole link to hand a sender: `<origin><path>#<claim key>`. `origin` must be an https origin, or http on
 * localhost for development, written exactly as a browser reports it (no path, query or trailing slash).
 * Throws on a malformed origin, route or claim key.
 */
export function giftLink(origin: string, route: GiftRoute, claimKey: Hex): string {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    throw new TypeError('The origin is not a URL.')
  }
  const local = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  if (url.origin !== origin || (url.protocol !== 'https:' && !local)) {
    throw new TypeError('The origin must be an https origin, with no path.')
  }
  return `${origin}${giftPath(route)}#${claimKeyFragment(claimKey)}`
}

// The 32 bytes of a valid secp256k1 private key (not zero, below the curve order), or undefined.
function keyBytes(claimKey: Hex): Uint8Array | undefined {
  if (typeof claimKey !== 'string' || !isHex(claimKey, { strict: true }) || claimKey.length !== 66) return undefined
  try {
    privateKeyToAddress(claimKey)
  } catch {
    return undefined
  }
  return hexToBytes(claimKey)
}
