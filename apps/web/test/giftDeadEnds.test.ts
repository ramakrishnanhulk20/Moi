// Not covered here: a click, the chain reads behind each page, or how any of it looks. These tests prove the words
// and decisions that fix the dead ends of the gift pages and the sent list: which chains the FAQ names, the wait the
// safeguards card states, how a link's key is told "not there" from "cut short", how a pasted key is refused, what
// a sent row says when the chain answers with no gift of the sender's, and the card of a gift in the new BNB Chain vault.
import type { Gift as BnbGift } from '@moi/bnb/vault'
import { claimKeyFragment } from '@moi/base/link'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getAddress } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Questions, chainsAnswer } from '../src/components/landing/Questions.tsx'
import { Safeguards } from '../src/components/landing/Safeguards.tsx'
import { insecureLinkWords, LinkCard } from '../src/components/send/LinkCard.tsx'
import { NOT_FROM_THIS_WALLET, OLD_SITE_ENDED, SentRow } from '../src/components/sent/SentRow.tsx'
import { BNB_VAULT } from '../src/lib/bnbChain.ts'
import { bnbKeyFor, bnbKeyIsCutShort, forgetBnbKey, readBnbFragment, takeBnbKeyIn } from '../src/lib/bnbLinkKey.ts'
import { readPastedLink, vaultGiftPath } from '../src/lib/giftLink.ts'
import { listSent, type SentGift } from '../src/lib/sentGifts.ts'
import type { ChainReading } from '../src/lib/sentRead.ts'
import { currentVaultOn, VAULTS } from '../src/lib/vaults.ts'

// Vitest here has no "@/" alias, so each module a component imports that way is handed the real file by its own path.
vi.mock('@/lib/bnbChain.ts', () => import('../src/lib/bnbChain.ts'))
vi.mock('@/lib/bnbLink.ts', () => import('../src/lib/bnbLink.ts'))
vi.mock('@/lib/bnbSendWords.ts', () => import('../src/lib/bnbSendWords.ts'))
vi.mock('@/lib/claimRequest.ts', () => import('../src/lib/claimRequest.ts'))
vi.mock('@/lib/claimWords.ts', () => import('../src/lib/claimWords.ts'))
vi.mock('@/lib/giftLink.ts', () => import('../src/lib/giftLink.ts'))
vi.mock('@/lib/giftRead.ts', () => import('../src/lib/giftRead.ts'))
vi.mock('@/lib/giftView.ts', () => import('../src/lib/giftView.ts'))
vi.mock('@/lib/sendChain.ts', () => import('../src/lib/sendChain.ts'))
vi.mock('@/lib/sendPorts.ts', () => import('../src/lib/sendPorts.ts'))
vi.mock('@/lib/sendTerms.ts', () => import('../src/lib/sendTerms.ts'))
vi.mock('@/lib/sentGifts.ts', () => import('../src/lib/sentGifts.ts'))
vi.mock('@/lib/sentWords.ts', () => import('../src/lib/sentWords.ts'))
vi.mock('@/lib/takeBack.ts', () => import('../src/lib/takeBack.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))
// next/link needs the app router's context, which a static render does not have: an anchor with the same href stands in.
vi.mock('next/link', async () => {
  const { createElement: element } = await import('react')
  return { default: ({ href, children }: { href: string; children: unknown }) => element('a', { href }, children as never) }
})
vi.mock('../src/components/landing/GiftChoice.tsx', () => ({ useGiftChoice: () => ({ feed: { state: 'loading' } }) }))
// The keepers' health is read from the network, so the answer the card reads is held here: none, as on the server,
// unless a test sets one. Which chains count is still worked out by the helper's own rule.
const keepers = vi.hoisted(() => ({ answer: null as unknown }))
vi.mock('../src/lib/keeperHealth.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/keeperHealth.ts')>()
  return { ...real, useKeeperWorking: (chainIds: readonly number[]) => real.keeperWorkingOn(real.parseKeeperHealth(keepers.answer), chainIds) }
})

const keepersWorkingOn = (...working: number[]) => ({
  kind: 'keeper_health',
  chains: [8453, 56].map((chainId) => ({ chainId, lastOkAt: working.includes(chainId) ? 1_800_000_000 : null, healthy: working.includes(chainId) })),
})

const KEY = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const FRAGMENT = claimKeyFragment(KEY)

describe('the chains the FAQ names', () => {
  const bnb = { chain: 'BNB Chain', live: true }
  const base = { chain: 'Base', live: true }
  const baseTest = { chain: 'Base', live: false }

  it('lists the live chains in alphabetical order, whatever order the vaults come in', () => {
    expect(chainsAnswer([bnb, baseTest, base])).toMatch(/^Gifts are live on Base and BNB Chain\. /)
    expect(chainsAnswer([base, bnb])).toMatch(/^Gifts are live on Base and BNB Chain\. /)
  })

  it('never lists a chain as both live and in testing, so a live chain with a test vault has no testing sentence', () => {
    const answer = chainsAnswer([bnb, baseTest, base])
    expect(answer).toBe('Gifts are live on Base and BNB Chain. Every gift link names its chain, so your friend never has to pick one.')
    expect(answer).not.toMatch(/testing/i)
  })

  it('says a chain with a test vault and no live one is in testing, in the singular and the plural', () => {
    expect(chainsAnswer([bnb, baseTest])).toBe('Gifts are live on BNB Chain. Base is in testing and comes next. Every gift link names its chain, so your friend never has to pick one.')
    expect(chainsAnswer([bnb, baseTest, { chain: 'Solana', live: false }])).toContain('Base and Solana are in testing and come next.')
  })

  it('says no chain is live when none is', () => {
    expect(chainsAnswer([baseTest])).toMatch(/^No chain is live yet\. Base is in testing and comes next\./)
  })

  it('draws the answer from the real vaults on the page, with no testing sentence while every chain has a live vault', () => {
    const live = new Set(VAULTS.filter((vault) => vault.live).map((vault) => vault.chain))
    const html = renderToStaticMarkup(createElement(Questions))
    const names = [...live].sort((a, b) => a.localeCompare(b, 'en'))
    expect(html).toContain(`Gifts are live on ${names.join(' and ')}.`)
    const testingOnly = VAULTS.filter((vault) => !vault.live && !live.has(vault.chain))
    if (testingOnly.length === 0) expect(html).not.toMatch(/in testing/)
  })
})

describe('the safeguards card', () => {
  it('says a gift may wait from one day to 90 days, as the send page offers, and never one hour', () => {
    const html = renderToStaticMarkup(createElement(Safeguards))
    expect(html).toContain('from one day to 90 days')
    expect(html).not.toMatch(/one hour/i)
    for (const label of ['1 day', '7 days', '30 days', '90 days']) expect(html).toContain(label)
  })
})

type Tab = { hash: string; replaced: string[]; saved: Map<string, string> }

/** A stand-in for the browser's address bar, history and tab storage, since these tests run in Node. */
function openTab(hash: string): Tab {
  const location = { hash, pathname: '/g/bnb/14', search: '' }
  const tab: Tab = { hash, replaced: [], saved: new Map() }
  const storage = {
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

describe('readBnbFragment', () => {
  const HEX = 'ab'.repeat(32)

  it('says none for nothing after the #', () => {
    expect(readBnbFragment('')).toEqual({ kind: 'none' })
    expect(readBnbFragment(null)).toEqual({ kind: 'none' })
  })

  it('reads a whole key of either spelling as a key', () => {
    expect(readBnbFragment(FRAGMENT)).toEqual({ kind: 'key', key: KEY })
    expect(readBnbFragment(HEX)).toEqual({ kind: 'key', key: `0x${HEX}` })
    expect(readBnbFragment(`0x${HEX}`)).toEqual({ kind: 'key', key: `0x${HEX}` })
  })

  it.each([
    ['a few letters', 'abc'],
    ['a key with its last characters cut off', FRAGMENT.slice(0, 30)],
    ['a key one character short', FRAGMENT.slice(1)],
    ['a hex key one character short', HEX.slice(1)],
    ['a key of the right length that is the zero key', 'A'.repeat(43)],
    ['a hex key with a character that is not hex', `${HEX.slice(1)}g`],
  ])('says cut for %s: there, and not a whole key', (_, fragment) => {
    expect(readBnbFragment(fragment)).toEqual({ kind: 'cut' })
  })
})

describe('bnbKeyIsCutShort', () => {
  const GIFT = 14n

  afterEach(() => {
    if (typeof window !== 'undefined') forgetBnbKey(GIFT)
    vi.unstubAllGlobals()
  })

  it('is false for a link with no # at all', () => {
    openTab('')
    expect(bnbKeyIsCutShort(GIFT)).toBe(false)
    takeBnbKeyIn(GIFT)
    expect(bnbKeyIsCutShort(GIFT)).toBe(false)
  })

  it('is false for a # with nothing after it', () => {
    openTab('#')
    expect(bnbKeyIsCutShort(GIFT)).toBe(false)
  })

  it('is true while a key that is not whole is in the address bar', () => {
    openTab('#abc')
    expect(bnbKeyIsCutShort(GIFT)).toBe(true)
  })

  it('stays true after the page wipes the address bar, and the key stays absent', () => {
    const tab = openTab('#abc')
    takeBnbKeyIn(GIFT)
    expect(tab.replaced).toEqual(['/g/bnb/14'])
    expect(bnbKeyIsCutShort(GIFT)).toBe(true)
    expect(bnbKeyFor(GIFT)).toBeUndefined()
    expect(tab.saved.size).toBe(0)
  })

  it('is true for a key of the right length that is not a key', () => {
    openTab(`#${'A'.repeat(43)}`)
    takeBnbKeyIn(GIFT)
    expect(bnbKeyIsCutShort(GIFT)).toBe(true)
    expect(bnbKeyFor(GIFT)).toBeUndefined()
  })

  it('goes back to false once a whole key is taken in for the gift', () => {
    openTab('#abc')
    takeBnbKeyIn(GIFT)
    openTab(`#${FRAGMENT}`)
    takeBnbKeyIn(GIFT)
    expect(bnbKeyIsCutShort(GIFT)).toBe(false)
    expect(bnbKeyFor(GIFT)).toBe(KEY)
  })

  it('is false again once the gift is forgotten, and never says yes for another gift', () => {
    openTab('#abc')
    takeBnbKeyIn(GIFT)
    expect(bnbKeyIsCutShort(15n)).toBe(false)
    forgetBnbKey(GIFT)
    expect(bnbKeyIsCutShort(GIFT)).toBe(false)
  })
})

describe('readPastedLink, a key of a whole length that is not a key', () => {
  const ALL_A = 'A'.repeat(43)

  it.each([
    ['a Base link', `https://moi.example/g/base/42#${ALL_A}`],
    ['a BNB Chain link', `https://moi.example/g/bnb/99999#${ALL_A}`],
    ['a BNB Chain link with a 64 character key that is not hex', `https://moi.example/g/bnb/42#${'zz'.repeat(32)}`],
    ['a BNB Chain link with a 66 character key that is not hex', `https://moi.example/g/bnb/42#0x${'zz'.repeat(32)}`],
    ['one of the first links with a 64 character key that is not hex', `https://moi.example/g/11#${'zz'.repeat(32)}`],
  ])('answers its own reason for %s, not "cut off"', (_, pasted) => {
    expect(readPastedLink(pasted)).toEqual({ kind: 'problem', problem: 'unreadable_key' })
  })

  it.each([
    ['a Base link with a key one character short', `https://moi.example/g/base/42#${FRAGMENT.slice(1)}`],
    ['a BNB Chain link with a key one character short', `https://moi.example/g/bnb/42#${FRAGMENT.slice(1)}`],
    ['a BNB Chain link with a hex key one character short', `https://moi.example/g/bnb/42#${'ab'.repeat(32).slice(1)}`],
    ['one of the first links with a key one character short', `https://moi.example/g/11#${'ab'.repeat(32).slice(1)}`],
    ['a BNB Chain link with a few letters', 'https://moi.example/g/bnb/42#abc'],
  ])('keeps "cut off" for %s', (_, pasted) => {
    expect(readPastedLink(pasted)).toEqual({ kind: 'problem', problem: 'bad_key' })
  })

  it('still opens a whole key, and still says no_key for no key at all', () => {
    expect(readPastedLink(`https://moi.example/g/bnb/42#${FRAGMENT}`)).toEqual({ kind: 'gift', href: `/g/bnb/42#${FRAGMENT}` })
    expect(readPastedLink('https://moi.example/g/bnb/42')).toEqual({ kind: 'problem', problem: 'no_key' })
  })
})

const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const OTHER = getAddress('0x1111111111111111111111111111111111111111')
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const NOW = 1_800_000_000n
const EXPIRY = 1_802_592_000n

function fakeStorage() {
  const held = new Map<string, string>()
  return {
    held,
    getItem: (name: string) => held.get(name) ?? null,
    setItem: (name: string, value: string) => void held.set(name, value),
    removeItem: (name: string) => void held.delete(name),
  }
}

let storage: ReturnType<typeof fakeStorage>

beforeEach(() => {
  storage = fakeStorage()
  vi.stubGlobal('localStorage', storage)
})

afterEach(() => {
  keepers.answer = null
  vi.unstubAllGlobals()
})

const stored = (patch: Record<string, unknown> = {}) => ({
  chainId: 56,
  giftId: '14',
  sender: SENDER,
  claimKey: `0x${'a1'.repeat(32)}`,
  ticker: 'NVDAB',
  name: 'NVIDIA',
  usdcIn: '25000000',
  people: 1,
  madeAt: 1_799_000_000,
  final: null,
  ...patch,
})

const bnbGift = (patch: Partial<BnbGift> = {}): BnbGift => ({ token: STOCK, sender: SENDER, claimKey: SENDER, expiry: EXPIRY, state: 'Open', amount: 1n, sealedNote: '0x', ...patch })
const bnbReading = (gift: BnbGift | undefined): ChainReading => ({ chain: 'bnb', readings: { vault: BNB_VAULT, chainNow: NOW, byId: new Map(gift === undefined ? [] : [['14', gift]]) } })

function draw(record: Record<string, unknown>, fromOldSite: boolean, chainRead: ChainReading | undefined): string {
  storage.held.set('moi:sent', JSON.stringify([record]))
  const [sent] = listSent() as [SentGift]
  return renderToStaticMarkup(createElement(SentRow, { sent, chainRead, fromOldSite, onChanged: () => undefined }))
}

describe('a BNB Chain row whose chain answered with no gift from this wallet', () => {
  it.each([
    ['a gift by another sender', bnbGift({ sender: OTHER })],
    ['a number the vault never made', bnbGift({ sender: '0x0000000000000000000000000000000000000000', state: 'None' })],
  ])('says so and offers to remove the row, for %s', (_, gift) => {
    const html = draw(stored(), false, bnbReading(gift))
    expect(html).toContain('Could not check')
    expect(html).toContain(NOT_FROM_THIS_WALLET)
    expect(html).toContain('The chain shows no gift with this number from this wallet. If you sent it from another browser or wallet, look there.')
    expect(html).toContain('Remove from this list')
    expect(html).not.toContain('The chain did not answer for this one.')
  })

  it('leaves a row from the old site with no remove button, since this site never edits those', () => {
    const html = draw(stored({ usdcIn: '0', name: '' }), true, bnbReading(bnbGift({ sender: OTHER })))
    expect(html).toContain(NOT_FROM_THIS_WALLET)
    expect(html).not.toContain('Remove from this list')
  })

  it('says the plain "did not answer" line, and not this one, when the chain did not answer', () => {
    const html = draw(stored(), false, undefined)
    expect(html).toContain('The chain did not answer for this one.')
    expect(html).not.toContain(NOT_FROM_THIS_WALLET)
    expect(html).not.toContain('Remove from this list')
  })

  it('says nothing of it for a gift that is this wallet’s own', () => {
    const html = draw(stored(), false, bnbReading(bnbGift()))
    expect(html).not.toContain(NOT_FROM_THIS_WALLET)
    expect(html).not.toContain('Remove from this list')
  })
})

describe('a BNB Chain row made on the old site', () => {
  const old = { usdcIn: '0', name: '' }

  it.each([
    ['opened', bnbGift({ state: 'Claimed' })],
    ['taken back', bnbGift({ state: 'Refunded' })],
  ])('says it has ended once it is %s', (_, gift) => {
    const html = draw(stored(old), true, bnbReading(gift))
    expect(html).toContain(OLD_SITE_ENDED)
    expect(html).toContain('Made on the old Moi site. It has ended, so there is nothing left to do here.')
  })

  it('says nothing of an ending while it still waits or can be taken back', () => {
    expect(draw(stored(old), true, bnbReading(bnbGift()))).not.toContain(OLD_SITE_ENDED)
    expect(draw(stored(old), true, { chain: 'bnb', readings: { vault: BNB_VAULT, chainNow: EXPIRY + 5n, byId: new Map([['14', bnbGift()]]) } })).not.toContain(OLD_SITE_ENDED)
  })

  it('says nothing of an ending for an ended gift this site made', () => {
    expect(draw(stored(), false, bnbReading(bnbGift({ state: 'Claimed' })))).not.toContain(OLD_SITE_ENDED)
  })
})

describe('a Base row whose chain answered with no gift from this wallet', () => {
  const baseRecord = stored({ chainId: 8453, giftId: '7', usdcIn: '5000000' })
  const read = (sender: string): ChainReading => ({
    chain: 'base',
    readings: {
      vault: OTHER,
      chainNow: NOW,
      byId: new Map([
        ['7', { gift: { token: STOCK, sender: sender as `0x${string}`, claimKey: SENDER, gateToken: OTHER, amountPerSlot: 1n, gateMin: 0n, opensAt: 0n, expiry: EXPIRY, slots: 1, claimed: 0, state: 1, sealedNote: '0x' }, sharesPerSlot: null, decimals: null }],
      ]),
    },
  })

  it('says so and offers to remove the row', () => {
    const html = draw(baseRecord, false, read(OTHER))
    expect(html).toContain(NOT_FROM_THIS_WALLET)
    expect(html).toContain('Remove from this list')
  })

  it('says nothing of it for the sender’s own gift', () => {
    const html = draw(baseRecord, false, read(SENDER))
    expect(html).not.toContain(NOT_FROM_THIS_WALLET)
  })
})

describe('a version 3 row whose chain answered with no gift from this wallet', () => {
  const V3 = currentVaultOn(56)?.address ?? OTHER
  const v3Record = stored({ vault: V3 })
  const read = (sender: string): ChainReading => ({
    chain: 'v3',
    readings: {
      chainId: 56,
      vault: V3,
      blockNumber: 777n,
      chainNow: NOW,
      byId: new Map([
        [
          '14',
          {
            blockNumber: 777n,
            chainNow: NOW,
            gift: { token: STOCK, sender: sender as `0x${string}`, claimKey: SENDER, gateToken: OTHER, amountPerSlot: 1n, gateMin: 0n, opensAt: 0n, expiry: EXPIRY, slots: 1, claimed: 0, state: 'Open', note: '0x' },
            slotsLeft: 1,
            approverStopped: false,
            approvalEpoch: 0n,
            token: { name: 'NVIDIA', symbol: 'NVDAB', decimals: 18 },
            sharesPerSlot: null,
          },
        ],
      ]),
    },
  })

  it('says so, names the gift, offers to remove the row and offers no take-back', () => {
    const html = draw(v3Record, false, read(OTHER))
    expect(html).toContain('Gift 14 · NVIDIA (NVDAB)')
    expect(html).toContain('Could not check')
    expect(html).toContain(NOT_FROM_THIS_WALLET)
    expect(html).toContain('Remove from this list')
    expect(html).not.toContain('Take it back')
  })

  it('says nothing of it for the sender’s own gift, and offers the way back', () => {
    const html = draw(v3Record, false, read(SENDER))
    expect(html).not.toContain(NOT_FROM_THIS_WALLET)
    expect(html).toContain('Take it back')
  })

  it('never reads a first-vault reading as its own, so a gift of the new vault with a first-vault answer is "did not answer"', () => {
    const html = draw(v3Record, false, bnbReading(bnbGift()))
    expect(html).toContain('The chain did not answer for this one.')
    expect(html).not.toContain('Take it back')
  })
})

describe('the card of a gift in the new BNB Chain vault that is ready', () => {
  const vault = currentVaultOn(56)?.address ?? OTHER
  const hold = { shares: '0.0346', label: 'NVIDIA (NVDAB)', expiry: Number(EXPIRY) }
  const card = (kept: boolean, held: typeof hold | null = null, people = 1) =>
    renderToStaticMarkup(
      createElement(LinkCard, {
        target: { kind: 'vault', chainId: 56, vault, giftId: 14n, link: `https://moi.example${vaultGiftPath(56, vault, 14n)}#key`, hold: held },
        kept,
        people,
        chain: 'BNB Chain',
        onAgain: () => undefined,
      }),
    )
  const until = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(Number(EXPIRY) * 1000))

  it('names the gift and its chain, and hides the key in the box until the sender asks to see it', () => {
    const html = card(true)
    expect(html).toContain('Gift 14 on BNB Chain')
    expect(html).toContain(`${vaultGiftPath(56, vault, 14n)}#`)
    expect(html).not.toContain('#key')
  })

  it('links to the sent list once, in the one line that says where the link is kept', () => {
    const html = card(true)
    expect(html.match(/href="\/sent"/g)).toHaveLength(1)
    expect(html).toContain('The link is also kept in this browser, under <a href="/sent">your gifts</a>, where you can copy it again or take the gift back.')
  })

  it('links nowhere when the browser would not keep the link', () => {
    expect(card(false)).not.toContain('href="/sent"')
  })

  it('says nothing of what it holds until the vault has been read, then says it and how the sender brings the rest back', () => {
    expect(card(true)).not.toContain('It holds')
    expect(card(true, hold)).toContain(`It holds 0.0346 shares of NVIDIA (NVDAB). If nobody opens it by ${until}, you can bring what is left back from Your gifts.`)
    expect(card(true, hold)).not.toContain('by itself')
    expect(card(true, hold, 3)).toContain('It holds 0.0346 shares of NVIDIA (NVDAB) for each person.')
  })

  it('on a page that cannot write the link, says the gift comes back only while the keeper works, and how to bring it back otherwise', () => {
    // A static render has no address to judge, so the card's own words are checked here; the card shows exactly these.
    expect(insecureLinkWords(true)).toBe(
      'This page is not on a secure address, so the link cannot be written out here. The gift is safe in the vault, and it comes back to the wallet that sent it if nobody opens it.',
    )
    expect(insecureLinkWords(false)).toBe(
      'This page is not on a secure address, so the link cannot be written out here. The gift is safe in the vault, and if nobody opens it, you can bring it back from Your gifts.',
    )
  })

  it('says the rest comes back by itself only while the keeper on its own chain works', () => {
    const PROMISE = `If nobody opens it by ${until}, what is left comes back to your wallet by itself.`
    keepers.answer = keepersWorkingOn(56)
    expect(card(true, hold)).toContain(`It holds 0.0346 shares of NVIDIA (NVDAB). ${PROMISE}`)
    expect(card(true, hold)).not.toContain('Your gifts.')
    keepers.answer = keepersWorkingOn(8453)
    expect(card(true, hold)).not.toContain(PROMISE)
    expect(card(true, hold)).toContain(`If nobody opens it by ${until}, you can bring what is left back from Your gifts.`)
  })
})
