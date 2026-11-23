export type PlatformCountry = Readonly<{ country: string | null; region: string | null }>

export type CountryDecision =
  | { allowed: true }
  | { allowed: false; reason: 'no_country' | 'blocked_country' | 'blocked_region' }

const COUNTRY_HEADER = 'x-vercel-ip-country'
const REGION_HEADER = 'x-vercel-ip-country-region'

// The raw value is checked before upper-casing, because toUpperCase can turn one character into two
// ("ß" becomes "SS"), and a check run after it would pass a value the platform never sent.
const RAW_COUNTRY = /^[A-Za-z]{2}$/
const RAW_REGION = /^[A-Za-z0-9]{1,3}$/
const COUNTRY = /^[A-Z]{2}$/
const REGION = /^[A-Z0-9]{1,3}$/

/**
 * The visitor's country and first-level region as the hosting platform's proxy worked them out from the
 * connecting address: `x-vercel-ip-country` (ISO 3166-1 alpha-2) and `x-vercel-ip-country-region` (the part
 * after the hyphen in ISO 3166-2, so Crimea, UA-43, arrives as "43"). Each is upper-cased, and comes back null
 * unless it is exactly two letters (country) or one to three letters and digits (region). A header sent twice
 * arrives joined with a comma and is therefore null.
 * Nothing is read from any other header, the query or the body: cf-ipcountry, x-forwarded-for and the like are
 * set by whoever sends the request (C22, C41).
 * Not covered: these two headers are only trustworthy behind Vercel's proxy, which sets them. Locally, or
 * behind any other proxy, a caller can send them, and whether Vercel overwrites a caller-sent value is not
 * documented; it is tested on the deployment.
 */
export function readPlatformCountry(headers: Headers): PlatformCountry {
  return {
    country: parseCode(headers.get(COUNTRY_HEADER), RAW_COUNTRY),
    region: parseCode(headers.get(REGION_HEADER), RAW_REGION),
  }
}

function parseCode(value: string | null, raw: RegExp): string | null {
  if (value === null || !raw.test(value)) return null
  return value.toUpperCase()
}

// A hand-kept list by nature: no library predicate answers "may this place use tokenized stocks". Sources:
// threat model C22 as decided on 15 and 16 November 2026 (the United States and its territories, plus the four
// countries Aero names as barred), and OFAC's comprehensive sanctions programs (Cuba, Iran, North Korea, Syria;
// Crimea and the Donetsk and Luhansk regions below). A place missing from here gets through. It covers network
// location only: a VPN beats it, and it says nothing about nationality or residence (non-goal N2).
const BLOCKED_COUNTRIES: ReadonlySet<string> = new Set([
  'US',
  'PR',
  'GU',
  'VI',
  'AS',
  'MP',
  'UM',
  'GB',
  'CA',
  'AU',
  'SG',
  'CU',
  'IR',
  'KP',
  'SY',
])

// Region parts of ISO 3166-2:UA: Crimea, Sevastopol, Donetsk, Luhansk.
const BLOCKED_REGIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([['UA', new Set(['43', '40', '14', '09'])]])

/**
 * Whether the quote, the send helpers and the claim route may serve this visitor (C22). Takes the two values
 * readPlatformCountry returned and accepts only that form: a country that is not two upper-case letters,
 * including null, is 'no_country'. A blocked country is 'blocked_country'. In a country with blocked regions
 * (only Ukraine), a blocked region is 'blocked_region', and so is a missing or malformed region, because the
 * visitor could be in one of them. A region given for any other country is ignored.
 */
export function countryDecision(country: string | null, region: string | null): CountryDecision {
  if (typeof country !== 'string' || !COUNTRY.test(country)) return { allowed: false, reason: 'no_country' }
  if (BLOCKED_COUNTRIES.has(country)) return { allowed: false, reason: 'blocked_country' }
  const regions = BLOCKED_REGIONS.get(country)
  if (regions !== undefined && (typeof region !== 'string' || !REGION.test(region) || regions.has(region))) {
    return { allowed: false, reason: 'blocked_region' }
  }
  return { allowed: true }
}
