// Not covered here: a real browser's address bar, history or clipboard. These tests prove the link's one
// spelling and its strict parsing; that the page reads the fragment once, removes it from the address bar and
// never sends it (C35) is checked in the web app behind a recording proxy.
import { readFileSync } from 'node:fs'
import { maxUint256, type Hex } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { LINK_CHAINS, claimKeyFragment, giftLink, giftPath, parseClaimKeyFragment, parseFirstLinkPath, parseGiftPath } from '../src/link.ts'

const claimKey: Hex = `0x${'11'.repeat(32)}`
const fragment = 'ERERERERERERERERERERERERERERERERERERERERERE'

describe('parseFirstLinkPath', () => {
  it("reads the gift id from Moi's first link form, /g/<id>, which names no chain", () => {
    expect(parseFirstLinkPath('/g/11')).toBe(11n)
    expect(parseFirstLinkPath(`/g/${maxUint256}`)).toBe(maxUint256)
  })

  it.each(['/g/base/11', '/g/0', '/g/011', '/g/11/', '/g/', '/g', '/11', 'g/11', '/g/1e3', '/g/+11', `/g/${maxUint256 + 1n}`, '', 11])(
    'is undefined for %j',
    (pathname) => {
      expect(parseFirstLinkPath(pathname as string)).toBeUndefined()
    },
  )

  it('never overlaps with a chain-named path: each path is one form or neither', () => {
    for (const pathname of ['/g/11', '/g/base/11', '/g/base-sepolia/11', '/g/bnb/11', '/g/11/12']) {
      const forms = [parseGiftPath(pathname) !== undefined, parseFirstLinkPath(pathname) !== undefined].filter(Boolean)
      expect(forms.length).toBeLessThanOrEqual(1)
    }
  })
})

describe('giftPath and parseGiftPath', () => {
  it('writes /g/<chain>/<id> for every chain in LINK_CHAINS and reads each back, with no chain as a default', () => {
    expect(LINK_CHAINS).toEqual({ base: 8453, 'base-sepolia': 84532 })
    expect(Object.isFrozen(LINK_CHAINS)).toBe(true)
    expect(giftPath({ chainId: 8453, giftId: 42n })).toBe('/g/base/42')
    expect(giftPath({ chainId: 84532, giftId: 42n })).toBe('/g/base-sepolia/42')
    for (const [chain, chainId] of Object.entries(LINK_CHAINS)) {
      expect(parseGiftPath(`/g/${chain}/42`)).toEqual({ chainId, giftId: 42n })
      expect(giftPath({ chainId, giftId: 42n })).toBe(`/g/${chain}/42`)
    }
    expect(parseGiftPath('/g/42')).toBeUndefined()
    expect(parseGiftPath(giftPath({ chainId: 8453, giftId: maxUint256 }))).toEqual({ chainId: 8453, giftId: maxUint256 })
  })

  it.each([
    ['a gift id of zero', '/g/base/0'],
    ['a leading zero', '/g/base/042'],
    ['a sign', '/g/base/+42'],
    ['a decimal point', '/g/base/4.2'],
    ['hex', '/g/base/0x2a'],
    ['a space', '/g/base/42%20'],
    ['a trailing slash', '/g/base/42/'],
    ['an extra segment', '/g/base/42/claim'],
    ['an unknown network', '/g/mainnet/42'],
    ['a chain word that is only a property of every object', '/g/constructor/42'],
    ['a chain id in place of its word', '/g/8453/42'],
    ['no chain word', '/g/42'],
    ['the network in another case', '/g/Base/42'],
    ['no id', '/g/'],
    ['another page', '/docs/42'],
    ['no leading slash', 'g/42'],
    ['an id past uint256', `/g/base/${maxUint256 + 1n}`],
    ['an id of 79 digits', `/g/base/${'1'.repeat(79)}`],
  ])('reads nothing from %s', (_, pathname) => {
    expect(parseGiftPath(pathname)).toBeUndefined()
  })

  it('throws for a route it would not write', () => {
    expect(() => giftPath({ chainId: 8453, giftId: 0n })).toThrow(RangeError)
    expect(() => giftPath({ chainId: 8453, giftId: maxUint256 + 1n })).toThrow(RangeError)
    expect(() => giftPath({ chainId: 1 as 8453, giftId: 1n })).toThrow(RangeError)
  })
})

describe('claimKeyFragment and parseClaimKeyFragment', () => {
  it('writes 43 base64url characters and reads the same key back, with or without the #', () => {
    expect(claimKeyFragment(claimKey)).toBe(fragment)
    expect(parseClaimKeyFragment(fragment)).toBe(claimKey)
    expect(parseClaimKeyFragment(`#${fragment}`)).toBe(claimKey)
  })

  it('round-trips random keys, and never writes +, / or =', () => {
    for (let i = 0; i < 200; i += 1) {
      const key = generatePrivateKey()
      const written = claimKeyFragment(key)
      expect(written).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(parseClaimKeyFragment(written)).toBe(key)
    }
  })

  it.each([
    ['42 characters', fragment.slice(1)],
    ['44 characters', `${fragment}E`],
    ['padding', `${fragment.slice(0, 42)}=`],
    ['a plus sign', `+${fragment.slice(1)}`],
    ['a slash', `/${fragment.slice(1)}`],
    ['a space', ` ${fragment.slice(1)}`],
    ['the key in hex', claimKey],
    ['two # signs', `##${fragment}`],
    ['nothing', ''],
  ])('reads nothing from %s', (_, text) => {
    expect(parseClaimKeyFragment(text)).toBeUndefined()
  })

  it('refuses a second spelling of the same key: stray bits in the last character', () => {
    // 32 bytes leave 2 unused bits in the 43rd character. 'E' is 000100; 'F' is 000101, the same byte with a stray bit.
    expect(parseClaimKeyFragment(`${fragment.slice(0, 42)}F`)).toBeUndefined()
  })

  it('refuses the zero key and a key at the curve order, on both sides', () => {
    const zero = 'A'.repeat(43)
    expect(parseClaimKeyFragment(zero)).toBeUndefined()
    expect(() => claimKeyFragment(`0x${'00'.repeat(32)}`)).toThrow(TypeError)
    expect(() => claimKeyFragment('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141')).toThrow(TypeError)
    expect(() => claimKeyFragment('0x1234')).toThrow(TypeError)
  })
})

describe('giftLink', () => {
  it('puts the claim key only after the #', () => {
    const link = giftLink('https://moi.example', { chainId: 8453, giftId: 7n }, claimKey)
    expect(link).toBe(`https://moi.example/g/base/7#${fragment}`)
    const url = new URL(link)
    expect(`${url.origin}${url.pathname}${url.search}`).not.toContain(fragment)
    expect(parseGiftPath(url.pathname)).toEqual({ chainId: 8453, giftId: 7n })
    expect(parseClaimKeyFragment(url.hash)).toBe(claimKey)
  })

  it('allows http only on localhost', () => {
    expect(giftLink('http://localhost:3000', { chainId: 84532, giftId: 7n }, claimKey)).toBe(`http://localhost:3000/g/base-sepolia/7#${fragment}`)
    expect(() => giftLink('http://moi.example', { chainId: 8453, giftId: 7n }, claimKey)).toThrow(TypeError)
  })

  it.each([
    ['a path', 'https://moi.example/app'],
    ['a trailing slash', 'https://moi.example/'],
    ['a query', 'https://moi.example?x=1'],
    ['a fragment of its own', 'https://moi.example#x'],
    ['a javascript URL', 'javascript:alert(1)'],
    ['no scheme', 'moi.example'],
  ])('throws for an origin with %s', (_, origin) => {
    expect(() => giftLink(origin, { chainId: 8453, giftId: 7n }, claimKey)).toThrow(TypeError)
  })
})

describe('the link module in the browser', () => {
  it('imports only viem', () => {
    const source = readFileSync(new URL('../src/link.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/^import .* from '([^']+)'$/gm)].map((match) => match[1])
    expect(imports).toEqual(['viem', 'viem/accounts'])
    expect(source).not.toMatch(/node:|process\.env|(?<![A-Za-z])Buffer\b/)
  })
})
