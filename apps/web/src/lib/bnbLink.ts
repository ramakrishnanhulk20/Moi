import { claimKeyFragment, parseFirstLinkPath } from '@moi/base/link'
import type { LinkChain } from '@moi/escrow/link'
import { maxUint256, type Hex } from 'viem'

// A BNB Chain gift link is `<origin>/g/bnb/<giftId>#<claim key>`, named like a Base link so no chain is the
// default. These live in the app, not in the Base core's LINK_CHAINS: that list serves the Base server and its
// audited parsers, while a BNB gift is read and claimed by the BNB core, which has its own server. The claim key
// and the gift number are written and read by the Base core's functions, which do not depend on the chain.
//
// Every path here names the first BNB vault, the only one there was when these links were handed out. A gift in
// the version 3 BNB vault has a link that names its vault, written and read by vaultGiftLink and
// parseVaultGiftPath in giftLink.ts; parseBnbGiftPath never reads one, so it can never be taken for a first-vault gift.

/** The word BNB Chain goes by in a gift link, the same word the shared escrow links use. */
export const BNB_LINK_WORD = 'bnb' satisfies LinkChain

/**
 * The page path for a BNB Chain gift: `/g/bnb/<giftId>`, as in `/g/bnb/42`.
 * Throws RangeError for a gift id outside 1 to uint256, the range parseBnbGiftPath reads back.
 */
export function bnbGiftPath(giftId: bigint): string {
  if (typeof giftId !== 'bigint' || giftId < 1n || giftId > maxUint256) throw new RangeError('Gift ids run from 1 to uint256.')
  return `/g/${BNB_LINK_WORD}/${giftId}`
}

/**
 * The gift a BNB Chain page path names, or undefined for anything bnbGiftPath would not have written: the word
 * exactly `bnb`, exactly four segments, and a gift number with no leading zeros, signs or spaces. A gift number
 * too long for the BNB server is still read here: the server refuses it, and the page then says there is no gift.
 */
export function parseBnbGiftPath(pathname: string): bigint | undefined {
  if (typeof pathname !== 'string') return undefined
  const segments = pathname.split('/')
  if (segments.length !== 4 || segments[0] !== '' || segments[1] !== 'g' || segments[2] !== BNB_LINK_WORD) return undefined
  return parseFirstLinkPath(`/g/${segments[3] ?? ''}`)
}

/**
 * The whole link to hand a sender: `<origin>/g/bnb/<giftId>#<claim key>`. `origin` must be an https origin, or
 * http on localhost for development, written exactly as a browser reports it (no path, query or trailing slash).
 * Throws on a malformed origin, gift id or claim key.
 */
export function bnbGiftLink(origin: string, giftId: bigint, claimKey: Hex): string {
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
  return `${origin}${bnbGiftPath(giftId)}#${claimKeyFragment(claimKey)}`
}
