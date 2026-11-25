// Not covered here: the page itself, Privy's sign-in, Moi's server, or a claim landing on BNB Chain (the BNB
// package proves those against the live network). These tests prove the page's own rules: where a first-form
// gift stands, and how its key is read from the link, kept in the tab and wiped from the address bar.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { firstGiftStanding } from '../src/lib/firstGiftView.ts'
import { firstAddressBarIsClean, firstKeyFor, forgetFirstKey, takeFirstKeyIn, watchFirstKeys } from '../src/lib/firstLinkKey.ts'

const NOW = 1_800_000_000n
const LATER = NOW + 3_600n
const EARLIER = NOW - 3_600n

describe('firstGiftStanding', () => {
  it('is ready for an open gift with time left and a sender in good standing', () => {
    expect(firstGiftStanding({ state: 'Open', expiry: LATER, senderCompliant: true }, NOW)).toBe('ready')
  })

  it('says claimed for a claimed gift and refunded for a refunded one', () => {
    expect(firstGiftStanding({ state: 'Claimed', expiry: LATER, senderCompliant: true }, NOW)).toBe('claimed')
    expect(firstGiftStanding({ state: 'Refunded', expiry: LATER, senderCompliant: true }, NOW)).toBe('refunded')
  })

  it('says expired once the chain clock reaches the expiry, and not a second before', () => {
    expect(firstGiftStanding({ state: 'Open', expiry: NOW, senderCompliant: true }, NOW)).toBe('expired')
    expect(firstGiftStanding({ state: 'Open', expiry: EARLIER, senderCompliant: true }, NOW)).toBe('expired')
    expect(firstGiftStanding({ state: 'Open', expiry: NOW + 1n, senderCompliant: true }, NOW)).toBe('ready')
  })

  it('says paused for an open gift whose sender the token has blocked', () => {
    expect(firstGiftStanding({ state: 'Open', expiry: LATER, senderCompliant: false }, NOW)).toBe('paused')
  })

  it('keeps the order: opened and handed-back beat expired, and expired beats paused', () => {
    expect(firstGiftStanding({ state: 'Claimed', expiry: EARLIER, senderCompliant: true }, NOW)).toBe('claimed')
    expect(firstGiftStanding({ state: 'Refunded', expiry: EARLIER, senderCompliant: true }, NOW)).toBe('refunded')
    expect(firstGiftStanding({ state: 'Claimed', expiry: LATER, senderCompliant: false }, NOW)).toBe('claimed')
    expect(firstGiftStanding({ state: 'Refunded', expiry: LATER, senderCompliant: false }, NOW)).toBe('refunded')
    expect(firstGiftStanding({ state: 'Open', expiry: EARLIER, senderCompliant: false }, NOW)).toBe('expired')
  })
})

const HEX = 'ab'.repeat(32)
const GIFT = 7n

type Tab = { hash: string; replaced: string[]; saved: Map<string, string> }

/** A stand-in for the browser's address bar, history and tab storage, since these tests run in Node. */
function openTab(hash: string, options: { storageBlocked?: boolean } = {}): Tab {
  const location = { hash, pathname: '/g/7', search: '?from=chat' }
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
  if (typeof window !== 'undefined') forgetFirstKey(GIFT)
  vi.unstubAllGlobals()
})

describe('firstKeyFor', () => {
  it('reads a key from the fragment, with or without 0x, in lower case', () => {
    openTab(`#${HEX}`)
    expect(firstKeyFor(GIFT)).toBe(`0x${HEX}`)
    openTab(`#0x${HEX}`)
    expect(firstKeyFor(GIFT)).toBe(`0x${HEX}`)
    openTab(`#${HEX.toUpperCase()}`)
    expect(firstKeyFor(GIFT)).toBe(`0x${HEX}`)
  })

  it.each([
    ['63 hex characters', 'a'.repeat(63)],
    ['65 hex characters', 'a'.repeat(65)],
    ['64 characters that are not all hex', `${'a'.repeat(63)}g`],
    ['words', 'not-a-key'],
    ['a base64 key from the newer link form', 'A'.repeat(43)],
  ])('refuses %s', (_, fragment) => {
    openTab(`#${fragment}`)
    expect(firstKeyFor(GIFT)).toBeUndefined()
  })

  it('is undefined when the address bar and the tab hold nothing', () => {
    openTab('')
    expect(firstKeyFor(GIFT)).toBeUndefined()
  })
})

describe('takeFirstKeyIn', () => {
  it('moves a whole key into the tab and wipes the fragment from the address bar', () => {
    const tab = openTab(`#${HEX}`)
    expect(firstAddressBarIsClean()).toBe(false)
    takeFirstKeyIn(GIFT)
    expect(tab.replaced).toEqual(['/g/7?from=chat'])
    expect(firstAddressBarIsClean()).toBe(true)
    expect(tab.saved.get('moi:claim:7')).toBe(`0x${HEX}`)
    expect(firstKeyFor(GIFT)).toBe(`0x${HEX}`)
  })

  it('wipes a fragment that is not a key, and keeps nothing', () => {
    const tab = openTab(`#${'a'.repeat(63)}`)
    takeFirstKeyIn(GIFT)
    expect(tab.replaced).toEqual(['/g/7?from=chat'])
    expect(tab.saved.size).toBe(0)
    expect(firstKeyFor(GIFT)).toBeUndefined()
  })

  it('does nothing when the address has no fragment', () => {
    const tab = openTab('')
    takeFirstKeyIn(GIFT)
    expect(tab.replaced).toEqual([])
  })

  it('keeps the key in memory when the tab refuses to store it', () => {
    openTab(`#${HEX}`, { storageBlocked: true })
    takeFirstKeyIn(GIFT)
    expect(firstAddressBarIsClean()).toBe(true)
    expect(firstKeyFor(GIFT)).toBe(`0x${HEX}`)
  })

  it('tells the page when a key is taken in and when it is forgotten', () => {
    openTab(`#${HEX}`)
    const told = vi.fn()
    const stop = watchFirstKeys(told)
    takeFirstKeyIn(GIFT)
    expect(told).toHaveBeenCalledTimes(1)
    forgetFirstKey(GIFT)
    expect(told).toHaveBeenCalledTimes(2)
    stop()
    forgetFirstKey(GIFT)
    expect(told).toHaveBeenCalledTimes(2)
  })
})

describe('forgetFirstKey', () => {
  it('erases the key from the tab, so the gift page cannot be opened again from it', () => {
    const tab = openTab(`#${HEX}`)
    takeFirstKeyIn(GIFT)
    forgetFirstKey(GIFT)
    expect(tab.saved.size).toBe(0)
    expect(firstKeyFor(GIFT)).toBeUndefined()
  })
})
