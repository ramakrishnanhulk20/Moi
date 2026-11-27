// Not covered here: the chain reads, the sign-in or the claim itself. These tests prove what the gift pages work
// out before any of that: how a pasted link is read, where a gift stands, and how its figures and names are shown.
import { claimKeyFragment } from '@moi/base/link'
import { GiftState } from '@moi/base/vault'
import { describe, expect, it } from 'vitest'
import { readPastedLink } from '../src/lib/giftLink.ts'
import { giftStanding, sharesText, tokenLabel } from '../src/lib/giftView.ts'

const KEY = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const FRAGMENT = claimKeyFragment(KEY)

describe('readPastedLink', () => {
  it.each([
    ['a whole address', `https://moi.example/g/base/42#${FRAGMENT}`],
    ['an address with no https', `moi.example/g/base/42#${FRAGMENT}`],
    ['a path alone', `/g/base/42#${FRAGMENT}`],
    ['an address with spaces round it', `   https://moi.example/g/base/42#${FRAGMENT}\n`],
    ['a local address', `http://localhost:3010/g/base/42#${FRAGMENT}`],
  ])('reads %s', (_, pasted) => {
    expect(readPastedLink(pasted)).toEqual({ kind: 'gift', route: { chainId: 8453, giftId: 42n }, href: `/g/base/42#${FRAGMENT}` })
  })

  it('reads the test network by its own word', () => {
    expect(readPastedLink(`https://moi.example/g/base-sepolia/7#${FRAGMENT}`)).toEqual({
      kind: 'gift',
      route: { chainId: 84532, giftId: 7n },
      href: `/g/base-sepolia/7#${FRAGMENT}`,
    })
  })

  it('answers a page on this site whatever website the link names', () => {
    const read = readPastedLink(`https://elsewhere.example/g/base/42#${FRAGMENT}`)
    expect(read.kind === 'gift' && read.href.startsWith('/g/')).toBe(true)
  })

  it('reads one of the first links, with its 64 hex key', () => {
    const key = 'ab'.repeat(32)
    expect(readPastedLink(`https://moi-gift.vercel.app/g/11#${key}`)).toEqual({ kind: 'first', giftId: 11n, key })
  })

  it.each([
    ['a whole address', `https://moi.example/g/bnb/42#${FRAGMENT}`],
    ['an address with no https', `moi.example/g/bnb/42#${FRAGMENT}`],
    ['a path alone', `/g/bnb/42#${FRAGMENT}`],
    ['an address with spaces round it', `   https://moi.example/g/bnb/42#${FRAGMENT}\n`],
    ['a local address', `http://localhost:3010/g/bnb/42#${FRAGMENT}`],
  ])('reads a BNB Chain link: %s', (_, pasted) => {
    expect(readPastedLink(pasted)).toEqual({ kind: 'gift', href: `/g/bnb/42#${FRAGMENT}` })
  })

  it('reads a BNB Chain link with the key as 64 hex characters, and hands the key on as it was pasted', () => {
    const hex = 'ab'.repeat(32)
    expect(readPastedLink(`https://moi.example/g/bnb/42#${hex}`)).toEqual({ kind: 'gift', href: `/g/bnb/42#${hex}` })
    expect(readPastedLink(`https://moi.example/g/bnb/42#0x${hex}`)).toEqual({ kind: 'gift', href: `/g/bnb/42#0x${hex}` })
  })

  it('answers a page on this site for a BNB Chain link whatever website it names', () => {
    const read = readPastedLink(`https://elsewhere.example/g/bnb/42#${FRAGMENT}`)
    expect(read.kind === 'gift' && read.href.startsWith('/g/bnb/')).toBe(true)
  })

  it('does not give a BNB Chain link a Base route', () => {
    expect(readPastedLink(`https://moi.example/g/bnb/42#${FRAGMENT}`)).not.toHaveProperty('route')
  })

  it.each([
    ['nothing', '', 'empty'],
    ['spaces only', '   ', 'empty'],
    ['a sentence', 'here is your gift', 'not_a_link'],
    ['something far too long', `https://moi.example/g/base/1#${'a'.repeat(3_000)}`, 'not_a_link'],
    ['another page of the site', 'https://moi.example/send', 'not_a_gift'],
    ['a chain the site does not know', `https://moi.example/g/solana/42#${FRAGMENT}`, 'not_a_gift'],
    ['a gift number with a leading zero', `https://moi.example/g/base/042#${FRAGMENT}`, 'not_a_gift'],
    ['a link with its key cut off', 'https://moi.example/g/base/42', 'no_key'],
    ['a link with an empty key', 'https://moi.example/g/base/42#', 'no_key'],
    ['a key one character short', `https://moi.example/g/base/42#${FRAGMENT.slice(1)}`, 'bad_key'],
    ['a first link with its key cut off', 'https://moi.example/g/11', 'no_key'],
    ['a first link with a key that is not hex', `https://moi.example/g/11#${'zz'.repeat(32)}`, 'unreadable_key'],
    ['a BNB Chain link with its key cut off', 'https://moi.example/g/bnb/42', 'no_key'],
    ['a BNB Chain link with an empty key', 'https://moi.example/g/bnb/42#', 'no_key'],
    ['a BNB Chain link with a key one character short', `https://moi.example/g/bnb/42#${FRAGMENT.slice(1)}`, 'bad_key'],
    ['a BNB Chain link with a hex key one character short', `https://moi.example/g/bnb/42#${'ab'.repeat(32).slice(1)}`, 'bad_key'],
    ['a BNB Chain link with a key that is not hex', `https://moi.example/g/bnb/42#${'zz'.repeat(32)}`, 'unreadable_key'],
    ['a BNB Chain link with a gift number with a leading zero', `https://moi.example/g/bnb/042#${FRAGMENT}`, 'not_a_gift'],
    ['a BNB Chain link with no gift number', `https://moi.example/g/bnb#${FRAGMENT}`, 'not_a_gift'],
    ['a BNB Chain link with the chain word in capitals', `https://moi.example/g/BNB/42#${FRAGMENT}`, 'not_a_gift'],
    ['a BNB Chain link with an extra segment', `https://moi.example/g/bnb/42/x#${FRAGMENT}`, 'not_a_gift'],
  ])('answers the problem for %s', (_, pasted, problem) => {
    expect(readPastedLink(pasted)).toEqual({ kind: 'problem', problem })
  })
})

describe('giftStanding', () => {
  const open = { state: GiftState.Open, opensAt: 1_000n, expiry: 5_000n, slots: 1, claimed: 0 }

  it.each([
    ['ready once it has opened', open, 1_000n, 'ready'],
    ['ready up to the second before it runs out', open, 4_999n, 'ready'],
    ['not open yet before its opening time', open, 999n, 'not_open_yet'],
    ['expired from its expiry on', open, 5_000n, 'expired'],
    ['full when a drop has no slot left', { ...open, slots: 3, claimed: 3 }, 2_000n, 'full'],
    ['expired rather than full once it has run out', { ...open, slots: 3, claimed: 3 }, 6_000n, 'expired'],
    ['missing for an id never made', { ...open, state: GiftState.None }, 2_000n, 'missing'],
    ['claimed', { ...open, state: GiftState.Claimed }, 2_000n, 'claimed'],
    ['declined', { ...open, state: GiftState.Declined }, 2_000n, 'declined'],
    ['closed', { ...open, state: GiftState.Closed }, 2_000n, 'closed'],
    ['refunded', { ...open, state: GiftState.Refunded }, 9_000n, 'refunded'],
    ['missing for a state it was never taught', { ...open, state: 9 }, 2_000n, 'missing'],
  ])('says %s', (_, gift, now, standing) => {
    expect(giftStanding(gift, now)).toBe(standing)
  })
})

describe('sharesText', () => {
  it.each([
    [100_053_793n, 8, '1.0005'],
    [7_185_800n, 8, '0.0718'],
    [250_000_000n, 8, '2.5'],
    [300_000_000n, 8, '3'],
    [150_000_000_000n, 8, '1,500'],
    [81n, 8, '0.00000081'],
    [0n, 8, '0'],
    [5n, 0, '5'],
    [1_999_999_999_999_999_999n, 18, '1.9999'],
  ])('writes %i with %i decimals as %s', (units, decimals, text) => {
    expect(sharesText(units, decimals)).toBe(text)
  })

  it('refuses a negative amount and decimals out of range', () => {
    expect(() => sharesText(-1n, 8)).toThrow(RangeError)
    expect(() => sharesText(1n, -1)).toThrow(RangeError)
    expect(() => sharesText(1n, 37)).toThrow(RangeError)
    expect(() => sharesText(1n, 1.5)).toThrow(RangeError)
  })
})

describe('tokenLabel', () => {
  it('shows a short plain name', () => {
    expect(tokenLabel('Apple Inc.', 'AAPLc')).toBe('Apple Inc.')
  })

  it.each([
    ['a name with a direction override', 'Apple‮Inc.'],
    ['a name with a line break', 'Apple\nInc.'],
    ['a name that is too long', 'A'.repeat(65)],
    ['an empty name', ''],
    ['a name of spaces', '   '],
    ['a name that is not text', 7],
  ])('falls back to the symbol for %s', (_, name) => {
    expect(tokenLabel(name, 'AAPLc')).toBe('AAPLc')
  })

  it('falls back to a neutral phrase when the symbol is not plain either', () => {
    expect(tokenLabel('', '<script>')).toBe('a stock token')
    expect(tokenLabel(undefined, undefined)).toBe('a stock token')
  })
})
