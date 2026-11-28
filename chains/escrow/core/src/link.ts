import { bytesToHex, hexToBytes, isHex, maxUint256, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { vaultByAddress, vaultsOn, type Generation, type VaultRecord } from './registry.ts'

// This module runs in the browser. A version 3 gift link names its vault:
// `<origin>/g/<chain>/<vault address>/<gift id>#<claim key>`, because two vaults share one chain id and gift 5 of
// one is not gift 5 of the other. Links made before version 3, `<origin>/g/<chain>/<gift id>#<claim key>`, keep
// meaning the old vault of that chain. Either way the vault is looked up in the registry through its one address
// parser, so a link can only ever reach one of Moi's own vaults (V3-C29). The claim key sits only in the fragment,
// the one part of a URL a browser never sends to a server (V3-C28).

/** The word each chain goes by in a gift link. */
export const LINK_CHAINS = Object.freeze({ base: 8453, bnb: 56 } as const)

export type LinkChain = keyof typeof LINK_CHAINS

/** The gift a link's path names. `vault` is the registry's own record, never a copy built from the path. */
export type GiftLocation = Readonly<{ vault: VaultRecord; giftId: bigint }>

export type GiftLink = Readonly<{ vault: VaultRecord; giftId: bigint; claimKey: Hex }>

const GIFT_ID = /^[1-9][0-9]{0,77}$/
// 32 bytes in base64url with no padding: 43 characters.
const KEY_FRAGMENT = /^[A-Za-z0-9_-]{43}$/
// The first BNB links carried the key as 64 hex characters, with or without 0x.
const HEX_KEY_FRAGMENT = /^(?:0[xX])?([0-9a-fA-F]{64})$/
const MAX_LINK_LENGTH = 2_048
const UNSAFE_CHARACTERS = /[\s\u0000-\u001f\u007f\\]/

// Whether a vault's links carry its address. Every vault from version 3 on does; the two first vaults cannot,
// because their links were handed out before there were two vaults per chain.
function linkNamesVault(generation: Generation): boolean {
  switch (generation) {
    case 'v3':
      return true
    case 'v1-bnb':
    case 'v2-base':
      return false
  }
}

// Whether a link to this generation's gifts may carry its key as hex. Only the first BNB links ever did.
function acceptsHexKey(generation: Generation): boolean {
  switch (generation) {
    case 'v1-bnb':
      return true
    case 'v2-base':
    case 'v3':
      return false
  }
}

function linkWord(chainId: number): LinkChain | undefined {
  return (Object.keys(LINK_CHAINS) as LinkChain[]).find((word) => LINK_CHAINS[word] === chainId)
}

// The one vault a link with no address means on this chain, or null unless there is exactly one.
function chainWordVault(chainId: number): VaultRecord | null {
  const vaults = vaultsOn(chainId).filter((vault) => !linkNamesVault(vault.generation))
  return vaults.length === 1 ? (vaults[0] ?? null) : null
}

function parseId(id: string): bigint | null {
  if (!GIFT_ID.test(id)) return null
  const giftId = BigInt(id)
  return giftId > maxUint256 ? null : giftId
}

function checkId(giftId: bigint): void {
  if (typeof giftId !== 'bigint' || giftId < 1n || giftId > maxUint256) throw new RangeError('Gift ids run from 1 to uint256.')
}

/**
 * The page path for a gift: `/g/<chain>/<vault>/<giftId>` for a version 3 vault, with the vault checksummed, and
 * `/g/<chain>/<giftId>` for the old vault of Base or BNB Chain. Throws RangeError for a vault that is not in the
 * registry, a chain with no link word, or a gift id outside 1 to uint256.
 */
export function giftPath(chainId: number, vault: string, giftId: bigint): string {
  const record = vaultByAddress(chainId, vault)
  if (record === null) throw new RangeError('This is not one of Moi\'s vaults.')
  const word = linkWord(record.chainId)
  if (word === undefined) throw new RangeError('This chain has no gift links.')
  checkId(giftId)
  if (linkNamesVault(record.generation)) return `/g/${word}/${record.address}/${giftId}`
  if (chainWordVault(record.chainId) !== record) throw new RangeError('This vault has no gift links.')
  return `/g/${word}/${giftId}`
}

/**
 * The gift a page path names, or null. The chain word must be exactly `base` or `bnb` and the gift id plain
 * decimal digits from 1 to uint256 with no leading zero, sign or space. A path with a vault address resolves only to
 * a version 3 vault in the registry on that chain, the address compared after the registry's one parser, so a
 * lowercase address finds the same vault and a wrong checksum finds none. A path with no address means that chain's
 * old vault. Extra segments, a trailing slash or anything else return null.
 */
export function parseGiftPath(pathname: string): GiftLocation | null {
  if (typeof pathname !== 'string' || pathname.length > MAX_LINK_LENGTH) return null
  const segments = pathname.split('/')
  if (segments[0] !== '' || segments[1] !== 'g') return null
  const chain = segments[2] ?? ''
  if (!Object.hasOwn(LINK_CHAINS, chain)) return null
  const chainId = LINK_CHAINS[chain as LinkChain]
  let vault: VaultRecord | null
  let id: string
  if (segments.length === 4) {
    vault = chainWordVault(chainId)
    id = segments[3] ?? ''
  } else if (segments.length === 5) {
    vault = vaultByAddress(chainId, segments[3])
    if (vault !== null && !linkNamesVault(vault.generation)) return null
    id = segments[4] ?? ''
  } else {
    return null
  }
  const giftId = parseId(id)
  return vault === null || giftId === null ? null : Object.freeze({ vault, giftId })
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

function fromBase64Fragment(text: string): Hex | null {
  if (!KEY_FRAGMENT.test(text)) return null
  let binary: string
  try {
    binary = atob(`${text.replace(/-/g, '+').replace(/_/g, '/')}=`)
  } catch {
    return null
  }
  if (binary.length !== 32) return null
  const claimKey = bytesToHex(Uint8Array.from(binary, (char) => char.charCodeAt(0)))
  if (keyBytes(claimKey) === undefined) return null
  // A last character carrying stray bits decodes to the same bytes, so only the spelling claimKeyFragment writes counts.
  return claimKeyFragment(claimKey) === text ? claimKey : null
}

/**
 * The claim key a link's fragment carries for a gift of `generation`, lowercase with 0x, or null. The fragment may
 * come with or without its `#`. Every generation reads the 43-character base64url form claimKeyFragment writes; a
 * gift in the first BNB vault may also carry 64 hex characters, with or without 0x, as its first links did. The key
 * must be a valid private key, and nothing may come before or after it.
 */
export function parseClaimKeyFragment(fragment: string, generation: Generation): Hex | null {
  if (typeof fragment !== 'string') return null
  const text = fragment.startsWith('#') ? fragment.slice(1) : fragment
  const fromBase64 = fromBase64Fragment(text)
  if (fromBase64 !== null) return fromBase64
  if (!acceptsHexKey(generation)) return null
  const hex = HEX_KEY_FRAGMENT.exec(text)?.[1]
  if (hex === undefined) return null
  const claimKey = `0x${hex.toLowerCase()}` as Hex
  return keyBytes(claimKey) === undefined ? null : claimKey
}

/**
 * The whole link to hand a sender: `<origin><giftPath>#<claim key>`. `origin` must be an https origin, or http on
 * localhost for development, written exactly as a browser reports it (no path, query or trailing slash). The key
 * goes only after the `#`. Throws as giftPath and claimKeyFragment do, and TypeError for a malformed origin.
 */
export function giftLink(origin: string, chainId: number, vault: string, giftId: bigint, claimKey: Hex): string {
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
  return `${origin}${giftPath(chainId, vault, giftId)}#${claimKeyFragment(claimKey)}`
}

/**
 * A whole gift link read back: an http or https URL, or a path on this site starting with `/`, or null. Its origin
 * is not used. Refuses a link with a query, because a query reaches the server and nothing in a Moi link belongs
 * there, a link with no key after the `#`, any whitespace, control character or backslash, a path parseGiftPath
 * refuses, and a fragment that is anything but the key.
 */
export function parseGiftLink(link: string): GiftLink | null {
  if (typeof link !== 'string' || link.length === 0 || link.length > MAX_LINK_LENGTH || UNSAFE_CHARACTERS.test(link)) return null
  const hashAt = link.indexOf('#')
  if (hashAt < 0 || link.slice(0, hashAt).includes('?')) return null
  let url: URL
  try {
    if (link.startsWith('/') && !link.startsWith('//')) {
      url = new URL(link, 'https://link.invalid')
    } else {
      url = new URL(link)
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    }
  } catch {
    return null
  }
  const place = parseGiftPath(url.pathname)
  if (place === null) return null
  const claimKey = parseClaimKeyFragment(url.hash, place.vault.generation)
  return claimKey === null ? null : Object.freeze({ ...place, claimKey })
}
