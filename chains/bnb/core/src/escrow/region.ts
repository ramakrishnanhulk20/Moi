import { keccak256, stringToBytes, type Hex } from 'viem'
import type { ChainRules, RegionRules } from '@moi/escrow/adapter'

// Where BNB Chain's version 3 claims are refused (V3-C26, V3-C49, ruled Q8 on 28 November 2026): the union of
// V3-C26's list, as chains/base/core/src/country.ts holds it, and the places chains/bnb/core/src/eligibility.ts
// refuses today, which follow the Binance Web3 API prohibited regions page. Neither source exports its list, so the
// codes are written out here, each tagged with its source, and escrowAdapter.test.ts holds this set equal to what
// the two modules' own decisions refuse, code by code. No library predicate answers "may this place use tokenized
// stocks", so a list it has to be. It reads network location only: a VPN beats it (N4).
const LISTED_COUNTRIES: readonly string[] = [
  'US', // United States [V3-C26] [binance]
  'PR', // Puerto Rico [V3-C26] [binance]
  'GU', // Guam [V3-C26] [binance]
  'VI', // U.S. Virgin Islands [V3-C26] [binance]
  'AS', // American Samoa [V3-C26] [binance]
  'MP', // Northern Mariana Islands [V3-C26] [binance]
  'UM', // U.S. Minor Outlying Islands [V3-C26] [binance]
  'GB', // United Kingdom [V3-C26] [binance]
  'CA', // Canada [V3-C26] [binance]
  'AU', // Australia [V3-C26]
  'SG', // Singapore [V3-C26]
  'CU', // Cuba, US sanctions [V3-C26] [binance]
  'IR', // Iran, US sanctions [V3-C26] [binance]
  'KP', // North Korea, US sanctions [V3-C26] [binance]
  'SY', // Syria, US sanctions [V3-C26]
  'NL', // Netherlands [binance]
  // Japan [binance], conditional there: the exemption needs a Binance login, which Moi has none of.
  'JP',
]

// ISO 3166-1 keeps AA, QM to QZ, XA to XZ and ZZ for private use, and geolocation services send them for an
// unknown place or an anonymous proxy. eligibility.ts refuses them as an unknown place, so BNB Chain keeps doing
// so: a code that names no country is a missing country (fail closed). This includes XK, which some services use
// for Kosovo.
function privateUseCodes(): string[] {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const fromM = letters.slice(letters.indexOf('M'))
  return ['AA', ...Array.from(fromM, (c) => `Q${c}`), ...Array.from(letters, (c) => `X${c}`), 'ZZ']
}

// Ukraine is refused only in these ISO 3166-2:UA regions, as the hosting platform reports them (the part after
// "UA-"): Crimea (43), Sevastopol (40), Donetsk (14) and Luhansk (09), in both sources.
const UKRAINE_REGIONS: readonly string[] = ['43', '40', '14', '09']

/** BNB Chain's places, in the shape the shared gate's regionDecision reads. */
export const bnbRegionRules: RegionRules = Object.freeze({
  blockedCountries: new Set([...LISTED_COUNTRIES, ...privateUseCodes()]),
  blockedRegions: new Map([['UA', new Set(UKRAINE_REGIONS)]]),
})

/**
 * The sentence a BNB Chain claimer ticks before any approval. It names every place bnbRegionRules refuses by name,
 * the union of Base's sentence (chains/base/core/src/declaration.ts) and today's BNB sentence
 * (apps/web/src/lib/bnbDeclaration.ts), so a claimer is asked about exactly what this chain enforces. Plain ASCII,
 * so every browser and server encodes it to the same bytes. A new wording gets a new constant and a new hash; old
 * approvals keep the hash of the words their claimer saw.
 */
export const BNB_DECLARATION_V1 =
  'I am not a resident of, or located in, the United States or its territories, the United Kingdom, Canada, ' +
  'Australia, Singapore, the Netherlands, Japan, Iran, Cuba, North Korea, Syria, or Crimea, Sevastopol, Donetsk ' +
  'or Luhansk in Ukraine, or any other place under comprehensive US sanctions, and I am not claiming or sending ' +
  'on behalf of anyone who is.'

// Written out rather than computed at load, so a changed sentence fails the test instead of quietly moving every
// new approval onto a hash nobody reviewed.
export const BNB_DECLARATION_V1_HASH: Hex = '0x9cd271759d0ec01d44610565e818e8929e74d0d5f9cea260da14ddf108153b0f'

/** keccak256 of the UTF-8 bytes of `text`, the hash stored with each approval (V3-C25). */
export function declarationHash(text: string): Hex {
  if (typeof text !== 'string' || text.length === 0) throw new TypeError('declarationHash needs the wording.')
  return keccak256(stringToBytes(text))
}

/** What the shared gate reads from BNB Chain's adapter: its places and the hash of its declaration. */
export const bnbChainRules: ChainRules = Object.freeze({ regions: bnbRegionRules, declarationHash: BNB_DECLARATION_V1_HASH })
