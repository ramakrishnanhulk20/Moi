// Not covered here: the page itself, Privy's sign-in, Moi's server, or a claim landing on BNB Chain (the BNB
// package proves those against the live network). These tests prove the page's own rules: how a BNB Chain gift's
// link is written and read, where the gift stands, and how its key is read from the link, kept in the tab and
// wiped from the address bar.
import { claimKeyFragment } from '@moi/base/link'
import { LINK_CHAINS } from '@moi/escrow/link'
import { maxUint256, type Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bnbGiftStanding } from '../src/lib/bnbGiftView.ts'
import { BNB_LINK_WORD, bnbGiftLink, bnbGiftPath, parseBnbGiftPath } from '../src/lib/bnbLink.ts'
import { bnbAddressBarIsClean, bnbKeyFor, bnbKeyIsCutShort, forgetBnbKey, takeBnbKeyIn, watchBnbKeys } from '../src/lib/bnbLinkKey.ts'
import { vaultGiftPath } from '../src/lib/giftLink.ts'
import { currentVaultOn, firstVaultOn } from '../src/lib/vaults.ts'

const BNB_FIRST = firstVaultOn(56)?.address ?? ''
const BNB_V3 = currentVaultOn(56)?.address ?? ''
// Where this tab keeps the key of gift 7 in the first BNB vault.
const FIRST_SLOT = `moi:claim:56:${BNB_FIRST}:7`

const NOW = 1_800_000_000n
const LATER = NOW + 3_600n
const EARLIER = NOW - 3_600n

describe('bnbGiftStanding', () => {
  it('is ready for an open gift with time left and a sender in good standing', () => {
    expect(bnbGiftStanding({ state: 'Open', expiry: LATER, senderCompliant: true }, NOW)).toBe('ready')
  })

  it('says claimed for a claimed gift and refunded for a refunded one', () => {
    expect(bnbGiftStanding({ state: 'Claimed', expiry: LATER, senderCompliant: true }, NOW)).toBe('claimed')
    expect(bnbGiftStanding({ state: 'Refunded', expiry: LATER, senderCompliant: true }, NOW)).toBe('refunded')
  })

  it('says expired once the chain clock reaches the expiry, and not a second before', () => {
    expect(bnbGiftStanding({ state: 'Open', expiry: NOW, senderCompliant: true }, NOW)).toBe('expired')
    expect(bnbGiftStanding({ state: 'Open', expiry: EARLIER, senderCompliant: true }, NOW)).toBe('expired')
    expect(bnbGiftStanding({ state: 'Open', expiry: NOW + 1n, senderCompliant: true }, NOW)).toBe('ready')
  })

  it('says paused for an open gift whose sender the token has blocked', () => {
    expect(bnbGiftStanding({ state: 'Open', expiry: LATER, senderCompliant: false }, NOW)).toBe('paused')
  })

  it('keeps the order: opened and handed-back beat expired, and expired beats paused', () => {
    expect(bnbGiftStanding({ state: 'Claimed', expiry: EARLIER, senderCompliant: true }, NOW)).toBe('claimed')
    expect(bnbGiftStanding({ state: 'Refunded', expiry: EARLIER, senderCompliant: true }, NOW)).toBe('refunded')
    expect(bnbGiftStanding({ state: 'Claimed', expiry: LATER, senderCompliant: false }, NOW)).toBe('claimed')
    expect(bnbGiftStanding({ state: 'Refunded', expiry: LATER, senderCompliant: false }, NOW)).toBe('refunded')
    expect(bnbGiftStanding({ state: 'Open', expiry: EARLIER, senderCompliant: false }, NOW)).toBe('expired')
  })
})

// A key with no repeating bytes, so a link that swapped or dropped a byte could not give the same key back.
const LINK_KEY: Hex = `0x${'0123456789abcdef'.repeat(4)}`
const LINK_FRAGMENT = claimKeyFragment(LINK_KEY)

describe('bnbGiftPath and parseBnbGiftPath', () => {
  it('writes /g/bnb/<id> and reads it back', () => {
    expect(BNB_LINK_WORD).toBe('bnb')
    expect(bnbGiftPath(7n)).toBe('/g/bnb/7')
    expect(parseBnbGiftPath(bnbGiftPath(maxUint256))).toBe(maxUint256)
  })

  it('reads the one spelling of a BNB Chain gift path', () => {
    expect(parseBnbGiftPath('/g/bnb/7')).toBe(7n)
    expect(parseBnbGiftPath('/g/bnb/1')).toBe(1n)
  })

  it('reads a number too long for the BNB server, which then answers that there is no gift', () => {
    expect(parseBnbGiftPath('/g/bnb/12345678901')).toBe(12_345_678_901n)
  })

  it.each([
    ['a leading zero', '/g/bnb/07'],
    ['no gift number', '/g/bnb/'],
    ['no gift number and no slash', '/g/bnb'],
    ['an upper case chain word', '/g/BNB/7'],
    ['an extra segment', '/g/bnb/7/x'],
    ['a trailing slash', '/g/bnb/7/'],
    ['a Base chain word', '/g/base/7'],
    ['the first form', '/g/7'],
    ['gift number zero', '/g/bnb/0'],
    ['a sign', '/g/bnb/+7'],
    ['a space', '/g/bnb/7 '],
    ['a number past uint256', `/g/bnb/${maxUint256 + 1n}`],
    ['no leading slash', 'g/bnb/7'],
    ['another page', '/send/bnb/7'],
    ['a value that is not text', 7],
  ])('refuses %s', (_, pathname) => {
    expect(parseBnbGiftPath(pathname as string)).toBeUndefined()
  })

  it('refuses to write a gift id outside 1 to uint256', () => {
    expect(() => bnbGiftPath(0n)).toThrow(RangeError)
    expect(() => bnbGiftPath(-1n)).toThrow(RangeError)
    expect(() => bnbGiftPath(maxUint256 + 1n)).toThrow(RangeError)
  })

  it('writes, for the first BNB vault, the path the shared escrow links write, under the same chain word', () => {
    expect(LINK_CHAINS[BNB_LINK_WORD]).toBe(56)
    expect(vaultGiftPath(56, BNB_FIRST, 7n)).toBe(bnbGiftPath(7n))
  })

  it('never reads a link that names the version 3 BNB vault as a first-vault gift', () => {
    expect(vaultGiftPath(56, BNB_V3, 7n)).toBe(`/g/bnb/${BNB_V3}/7`)
    expect(parseBnbGiftPath(`/g/bnb/${BNB_V3}/7`)).toBeUndefined()
  })
})

describe('bnbGiftLink', () => {
  it('writes the path and the key as 43 base64url characters after the #', () => {
    const link = bnbGiftLink('https://moi.example', 7n, LINK_KEY)
    expect(link).toBe(`https://moi.example/g/bnb/7#${LINK_FRAGMENT}`)
    expect(link.split('#')[1]).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('accepts a local address for development', () => {
    expect(bnbGiftLink('http://localhost:3010', 7n, LINK_KEY)).toBe(`http://localhost:3010/g/bnb/7#${LINK_FRAGMENT}`)
    expect(bnbGiftLink('http://127.0.0.1:3000', 7n, LINK_KEY)).toBe(`http://127.0.0.1:3000/g/bnb/7#${LINK_FRAGMENT}`)
  })

  it.each([
    ['plain http on a real host', 'http://moi.example'],
    ['no scheme', 'moi.example'],
    ['a trailing slash', 'https://moi.example/'],
    ['a path', 'https://moi.example/g'],
    ['a query', 'https://moi.example?x=1'],
    ['another scheme', 'ftp://moi.example'],
    ['an empty origin', ''],
  ])('refuses an origin with %s', (_, origin) => {
    expect(() => bnbGiftLink(origin, 7n, LINK_KEY)).toThrow(TypeError)
  })

  it('refuses gift id 0 and a key that is not a private key', () => {
    expect(() => bnbGiftLink('https://moi.example', 0n, LINK_KEY)).toThrow(RangeError)
    expect(() => bnbGiftLink('https://moi.example', 7n, `0x${'00'.repeat(32)}`)).toThrow(TypeError)
    expect(() => bnbGiftLink('https://moi.example', 7n, '0x1234')).toThrow(TypeError)
  })
})

const HEX = 'ab'.repeat(32)
const GIFT = 7n

type Tab = { hash: string; replaced: string[]; saved: Map<string, string> }

/** A stand-in for the browser's address bar, history and tab storage, since these tests run in Node. */
function openTab(hash: string, options: { storageBlocked?: boolean; pathname?: string } = {}): Tab {
  const location = { hash, pathname: options.pathname ?? '/g/7', search: '?from=chat' }
  const tab: Tab = { hash, replaced: [], saved: new Map() }
  const storage = options.storageBlocked
    ? {
        getItem: () => {
          throw new Error('blocked')
        },
        setItem: () => {
          throw new Error('blocked')
        },
        removeItem: () => {
          throw new Error('blocked')
        },
      }
    : {
        getItem: (name: string) => tab.saved.get(name) ?? null,
        setItem: (name: string, value: string) => void tab.saved.set(name, value),
        removeItem: (name: string) => void tab.saved.delete(name),
      }
  const history = {
    state: null,
    replaceState: (_state: unknown, _title: string, url: string) => {
      tab.replaced.push(url)
      location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''
    },
  }
  vi.stubGlobal('window', { location, history, sessionStorage: storage })
  return tab
}

afterEach(() => {
  if (typeof window !== 'undefined') forgetBnbKey(GIFT)
  vi.unstubAllGlobals()
})

describe('bnbKeyFor', () => {
  it('reads a key from the fragment, with or without 0x, in lower case', () => {
    openTab(`#${HEX}`)
    expect(bnbKeyFor(GIFT)).toBe(`0x${HEX}`)
    openTab(`#0x${HEX}`)
    expect(bnbKeyFor(GIFT)).toBe(`0x${HEX}`)
    openTab(`#${HEX.toUpperCase()}`)
    expect(bnbKeyFor(GIFT)).toBe(`0x${HEX}`)
  })

  it('reads the 43 character key a link from this site carries', () => {
    openTab(`#${LINK_FRAGMENT}`)
    expect(bnbKeyFor(GIFT)).toBe(LINK_KEY)
  })

  it('gives back the key bnbGiftLink wrote into a link, as the same 0x hex key', () => {
    const link = bnbGiftLink('https://moi.example', GIFT, LINK_KEY)
    const url = new URL(link)
    openTab(url.hash, { pathname: url.pathname })
    expect(bnbKeyFor(GIFT)).toBe(LINK_KEY)
  })

  it.each([
    ['63 hex characters', 'a'.repeat(63)],
    ['65 hex characters', 'a'.repeat(65)],
    ['64 characters that are not all hex', `${'a'.repeat(63)}g`],
    ['words', 'not-a-key'],
    ['a 43 character key with its first character cut off', LINK_FRAGMENT.slice(1)],
    ['a 43 character key with a character added', `${LINK_FRAGMENT}A`],
    ['a 43 character key that is the zero key', 'A'.repeat(43)],
    ['a 43 character key with stray bits in its last character', `${LINK_FRAGMENT.slice(0, 42)}9`],
  ])('refuses %s', (_, fragment) => {
    openTab(`#${fragment}`)
    expect(bnbKeyFor(GIFT)).toBeUndefined()
  })

  it('is undefined when the address bar and the tab hold nothing', () => {
    openTab('')
    expect(bnbKeyFor(GIFT)).toBeUndefined()
  })
})

describe('takeBnbKeyIn', () => {
  it('moves a whole key into the tab and wipes the fragment from the address bar', () => {
    const tab = openTab(`#${HEX}`)
    expect(bnbAddressBarIsClean()).toBe(false)
    takeBnbKeyIn(GIFT)
    expect(tab.replaced).toEqual(['/g/7?from=chat'])
    expect(bnbAddressBarIsClean()).toBe(true)
    expect(tab.saved.get(FIRST_SLOT)).toBe(`0x${HEX}`)
    expect(bnbKeyFor(GIFT)).toBe(`0x${HEX}`)
  })

  it('keeps a 43 character key as the 0x hex key, and wipes a /g/bnb address the same way', () => {
    const tab = openTab(`#${LINK_FRAGMENT}`, { pathname: '/g/bnb/7' })
    takeBnbKeyIn(GIFT)
    expect(tab.replaced).toEqual(['/g/bnb/7?from=chat'])
    expect(bnbAddressBarIsClean()).toBe(true)
    expect(tab.saved.get(FIRST_SLOT)).toBe(LINK_KEY)
    expect(bnbKeyFor(GIFT)).toBe(LINK_KEY)
  })

  it('wipes a fragment that is not a key, and keeps nothing', () => {
    const tab = openTab(`#${'a'.repeat(63)}`)
    takeBnbKeyIn(GIFT)
    expect(tab.replaced).toEqual(['/g/7?from=chat'])
    expect(tab.saved.size).toBe(0)
    expect(bnbKeyFor(GIFT)).toBeUndefined()
  })

  it('does nothing when the address has no fragment', () => {
    const tab = openTab('')
    takeBnbKeyIn(GIFT)
    expect(tab.replaced).toEqual([])
  })

  it('keeps the key in memory when the tab refuses to store it', () => {
    openTab(`#${HEX}`, { storageBlocked: true })
    takeBnbKeyIn(GIFT)
    expect(bnbAddressBarIsClean()).toBe(true)
    expect(bnbKeyFor(GIFT)).toBe(`0x${HEX}`)
  })

  it('tells the page when a key is taken in and when it is forgotten', () => {
    openTab(`#${HEX}`)
    const told = vi.fn()
    const stop = watchBnbKeys(told)
    takeBnbKeyIn(GIFT)
    expect(told).toHaveBeenCalledTimes(1)
    forgetBnbKey(GIFT)
    expect(told).toHaveBeenCalledTimes(2)
    stop()
    forgetBnbKey(GIFT)
    expect(told).toHaveBeenCalledTimes(2)
  })
})

describe('forgetBnbKey', () => {
  it('erases the key from the tab, so the gift page cannot be opened again from it', () => {
    const tab = openTab(`#${HEX}`)
    takeBnbKeyIn(GIFT)
    forgetBnbKey(GIFT)
    expect(tab.saved.size).toBe(0)
    expect(bnbKeyFor(GIFT)).toBeUndefined()
  })

  it('erases a first-vault key under both its slot names', () => {
    const tab = openTab('')
    tab.saved.set('moi:claim:7', `0x${HEX}`)
    tab.saved.set(FIRST_SLOT, `0x${HEX}`)
    forgetBnbKey(GIFT)
    expect(tab.saved.size).toBe(0)
  })
})

describe('the BNB key store with two vaults on BNB Chain', () => {
  afterEach(() => {
    if (typeof window !== 'undefined') forgetBnbKey(GIFT, BNB_V3)
  })

  it('still reads a key a page before version 3 saved, for the first vault only', () => {
    const tab = openTab('')
    tab.saved.set('moi:claim:7', `0x${HEX}`)
    expect(bnbKeyFor(GIFT)).toBe(`0x${HEX}`)
    expect(bnbKeyFor(GIFT, BNB_FIRST.toLowerCase())).toBe(`0x${HEX}`)
    expect(bnbKeyFor(GIFT, BNB_V3)).toBeUndefined()
  })

  it('keeps gift 7 of the first vault and gift 7 of the version 3 vault apart', () => {
    const tab = openTab(`#${HEX}`)
    takeBnbKeyIn(GIFT)
    const saved = tab.saved
    const second = openTab(`#${LINK_FRAGMENT}`, { pathname: `/g/bnb/${BNB_V3}/7` })
    for (const [name, value] of saved) second.saved.set(name, value)
    takeBnbKeyIn(GIFT, BNB_V3)
    expect(second.saved.get(`moi:claim:56:${BNB_V3}:7`)).toBe(LINK_KEY)
    expect(bnbKeyFor(GIFT, BNB_V3)).toBe(LINK_KEY)
    expect(bnbKeyFor(GIFT)).toBe(`0x${HEX}`)
    forgetBnbKey(GIFT, BNB_V3)
    expect(bnbKeyFor(GIFT, BNB_V3)).toBeUndefined()
    expect(bnbKeyFor(GIFT)).toBe(`0x${HEX}`)
  })

  it('does not tell a first-vault gift its link was cut short because a version 3 gift of the same number was', () => {
    openTab(`#${'a'.repeat(63)}`, { pathname: `/g/bnb/${BNB_V3}/7` })
    takeBnbKeyIn(GIFT, BNB_V3)
    expect(bnbKeyIsCutShort(GIFT, BNB_V3)).toBe(true)
    expect(bnbKeyIsCutShort(GIFT)).toBe(false)
  })

  it('keeps nothing for a vault that is not one of Moi\'s, and still wipes the address bar', () => {
    const stranger = '0x1111111111111111111111111111111111111111'
    const tab = openTab(`#${HEX}`)
    takeBnbKeyIn(GIFT, stranger)
    expect(tab.replaced).toEqual(['/g/7?from=chat'])
    expect(tab.saved.size).toBe(0)
    expect(bnbKeyFor(GIFT, stranger)).toBeUndefined()
  })
})
