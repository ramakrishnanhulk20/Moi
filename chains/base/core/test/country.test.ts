// Not covered here: whether Vercel's proxy really sets these headers and overwrites a caller-sent value (that
// needs a deployment), and how accurate its IP geolocation is. A VPN beats this check by design (N2).
import { describe, expect, it } from 'vitest'
import { countryDecision, readPlatformCountry } from '../src/country.ts'

const read = (init: Record<string, string>) => readPlatformCountry(new Headers(init))

describe('readPlatformCountry', () => {
  it('reads the two platform headers', () => {
    expect(read({ 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' })).toEqual({
      country: 'UA',
      region: '43',
    })
  })

  it('upper-cases a lowercase country and region', () => {
    expect(read({ 'x-vercel-ip-country': 'us', 'x-vercel-ip-country-region': 'ny' })).toEqual({
      country: 'US',
      region: 'NY',
    })
  })

  it('refuses a three-letter, one-letter, digit or padded country', () => {
    for (const value of ['USA', 'U', 'U1', '12', 'U S']) {
      expect(read({ 'x-vercel-ip-country': value }).country).toBeNull()
    }
  })

  it('checks before upper-casing, so a character that grows when upper-cased is refused', () => {
    expect('ß'.toUpperCase()).toBe('SS')
    expect(read({ 'x-vercel-ip-country': 'ß' }).country).toBeNull()
  })

  it('refuses a header sent twice, which arrives joined', () => {
    const headers = new Headers()
    headers.append('x-vercel-ip-country', 'IN')
    headers.append('x-vercel-ip-country', 'US')
    expect(readPlatformCountry(headers).country).toBeNull()
  })

  it('refuses a full ISO 3166-2 code or an over-long region', () => {
    for (const value of ['UA-43', '4321', '']) {
      expect(read({ 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': value }).region).toBeNull()
    }
  })

  it('ignores every caller-set location header when the platform header is missing', () => {
    const location = read({
      'cf-ipcountry': 'IN',
      'x-forwarded-for': '203.0.113.7',
      'x-real-ip': '203.0.113.7',
      'x-country': 'IN',
      'x-vercel-ip-country-code': 'IN',
    })
    expect(location).toEqual({ country: null, region: null })
  })

  it('keeps the platform value when a caller adds another country header', () => {
    expect(read({ 'x-vercel-ip-country': 'US', 'cf-ipcountry': 'IN', 'x-forwarded-for': '1.2.3.4' }).country).toBe(
      'US',
    )
  })
})

describe('countryDecision', () => {
  it('refuses every blocked country', () => {
    const blocked = ['US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'GB', 'CA', 'AU', 'SG', 'CU', 'IR', 'KP', 'SY']
    for (const country of blocked) {
      expect(countryDecision(country, null)).toEqual({ allowed: false, reason: 'blocked_country' })
    }
  })

  it('allows a country that is not on the list', () => {
    expect(countryDecision('IN', 'MH')).toEqual({ allowed: true })
    expect(countryDecision('DE', null)).toEqual({ allowed: true })
  })

  it('refuses a missing country, and any country not in the parsed form', () => {
    for (const country of [null, '', 'us', 'USA', ' US']) {
      expect(countryDecision(country, null)).toEqual({ allowed: false, reason: 'no_country' })
    }
  })

  it('refuses the four blocked Ukrainian regions and allows Kyiv', () => {
    for (const region of ['43', '40', '14', '09']) {
      expect(countryDecision('UA', region)).toEqual({ allowed: false, reason: 'blocked_region' })
    }
    expect(countryDecision('UA', '30')).toEqual({ allowed: true })
  })

  it('refuses Ukraine with a missing or malformed region, which could be a blocked one', () => {
    for (const region of [null, '', 'UA-43', '043x', '4 3']) {
      expect(countryDecision('UA', region)).toEqual({ allowed: false, reason: 'blocked_region' })
    }
  })

  it('ignores a region for a country without blocked regions', () => {
    expect(countryDecision('IN', '43')).toEqual({ allowed: true })
  })
})
