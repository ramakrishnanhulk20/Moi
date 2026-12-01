// Not covered here: a click, the chain's own answers, or how either note looks. These tests draw the notice on the
// sent page and the panel on the send page with a static render, and prove that a gift you started is never left
// without a page that shows it: each chain gets its own link, a Base gift whose run just stopped says it is still
// being checked, and a key that was let go is not counted. It also draws the sent page's foot line both ways.
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getAddress } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Unfinished, foundKey, type UnfinishedLine } from '../src/components/send/Unfinished.tsx'
import { SentPage, UnfinishedNotice, unfinishedChains } from '../src/components/sent/SentPage.tsx'
import { BNB_RECOVERY_WORDS } from '../src/lib/bnbSendWords.ts'
import type { MakingGift } from '../src/lib/sentGifts.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

// Next's own link needs the router around it, which a static render does not have. A plain anchor shows the same address.
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => createElement('a', { href }, children),
}))

// Vitest here has no "@/" alias, so each module these pages import that way is handed the real file by its own path.
vi.mock('@/components/gift/VMark.tsx', () => import('../src/components/gift/VMark.tsx'))
vi.mock('@/lib/bnbChain.ts', () => import('../src/lib/bnbChain.ts'))
vi.mock('@/lib/bnbLink.ts', () => import('../src/lib/bnbLink.ts'))
vi.mock('@/lib/bnbSendWords.ts', () => import('../src/lib/bnbSendWords.ts'))
vi.mock('@/lib/chainChoice.ts', () => import('../src/lib/chainChoice.ts'))
vi.mock('@/lib/claimRequest.ts', () => import('../src/lib/claimRequest.ts'))
vi.mock('@/lib/claimWords.ts', () => import('../src/lib/claimWords.ts'))
vi.mock('@/lib/giftView.ts', () => import('../src/lib/giftView.ts'))
vi.mock('@/lib/oldBnbGifts.ts', () => import('../src/lib/oldBnbGifts.ts'))
vi.mock('@/lib/sendChain.ts', () => import('../src/lib/sendChain.ts'))
vi.mock('@/lib/sendPorts.ts', () => import('../src/lib/sendPorts.ts'))
vi.mock('@/lib/sendTerms.ts', () => import('../src/lib/sendTerms.ts'))
vi.mock('@/lib/sentGifts.ts', () => import('../src/lib/sentGifts.ts'))
vi.mock('@/lib/sentRead.ts', () => import('../src/lib/sentRead.ts'))
vi.mock('@/lib/sentWords.ts', () => import('../src/lib/sentWords.ts'))
vi.mock('@/lib/takeBack.ts', () => import('../src/lib/takeBack.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))
// The keepers' health is read from the network, so the answer the sent page reads is held here: none, as on the
// server, unless a test sets one. Which chains count is still worked out by the helper's own rule.
const keepers = vi.hoisted(() => ({ answer: null as unknown }))
vi.mock('../src/lib/keeperHealth.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/keeperHealth.ts')>()
  return { ...real, useKeeperWorking: (chainIds: readonly number[]) => real.keeperWorkingOn(real.parseKeeperHealth(keepers.answer), chainIds) }
})

const keepersWorkingOn = (...working: number[]) => ({
  kind: 'keeper_health',
  chains: [8453, 56].map((chainId) => ({ chainId, lastOkAt: working.includes(chainId) ? 1_800_000_000 : null, healthy: working.includes(chainId) })),
})

const EM_DASH = String.fromCodePoint(8212)
const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const BASE_ID = 8453
const BNB_ID = 56
const QUIET_WORDS = 'Moi is still checking this gift with the chain. Look again in a minute.'

const making = (chainId: number, over: Partial<MakingGift> = {}): MakingGift => ({
  chainId,
  sender: SENDER,
  claimKey: `0x${'a1'.repeat(32)}`,
  firstId: '7',
  stock: STOCK,
  ticker: 'AAPL',
  name: 'Apple',
  usdcIn: '5000000',
  people: 1,
  expiry: '1800086400',
  note: '0x',
  madeAt: 1_800_000_000,
  stage: 'started',
  stoppedAt: null,
  ...over,
})

const drawPanel = (lines: readonly UnfinishedLine[]): string =>
  renderToStaticMarkup(createElement(Unfinished, { lines, wallet: null, busy: false, onFinish: () => undefined, onForget: () => undefined, onLook: () => undefined }))

const items = (html: string): number => (html.match(/<li/g) ?? []).length

describe('the chains the sent page points at', () => {
  it('names none when nothing is unfinished', () => {
    expect(unfinishedChains([])).toEqual([])
  })

  it('names the chain of the record, Base or BNB Chain', () => {
    expect(unfinishedChains([making(BASE_ID)])).toEqual(['base'])
    expect(unfinishedChains([making(BNB_ID)])).toEqual(['bnb'])
    expect(unfinishedChains([making(84532)])).toEqual(['base'])
  })

  it('names each chain once, Base first, whatever order the records come in', () => {
    const one = making(BNB_ID, { claimKey: `0x${'b2'.repeat(32)}` })
    const two = making(BASE_ID, { claimKey: `0x${'c3'.repeat(32)}` })
    const three = making(BNB_ID, { claimKey: `0x${'d4'.repeat(32)}` })
    expect(unfinishedChains([one, two, three])).toEqual(['base', 'bnb'])
    expect(unfinishedChains([three, one])).toEqual(['bnb'])
  })

  it('leaves out a record whose run stopped, as the page always has', () => {
    expect(unfinishedChains([making(BNB_ID, { stoppedAt: 1_800_000_100 })])).toEqual([])
    expect(unfinishedChains([making(BNB_ID, { stoppedAt: 1_800_000_100 }), making(BASE_ID)])).toEqual(['base'])
  })
})

describe('the notice on the sent page', () => {
  it('is empty when there is nothing to point at', () => {
    expect(renderToStaticMarkup(createElement(UnfinishedNotice, { chains: [] }))).toBe('')
  })

  it('keeps its words and links the one chain with a plain "send page"', () => {
    expect(renderToStaticMarkup(createElement(UnfinishedNotice, { chains: ['bnb'] }))).toBe(
      '<p class="sent-notice">A gift you started did not finish. The <a href="/send?chain=bnb">send page</a> shows where it stands.</p>',
    )
    expect(renderToStaticMarkup(createElement(UnfinishedNotice, { chains: ['base'] }))).toBe(
      '<p class="sent-notice">A gift you started did not finish. The <a href="/send?chain=base">send page</a> shows where it stands.</p>',
    )
  })

  it('gives one link per chain, named, when the records span both', () => {
    const html = renderToStaticMarkup(createElement(UnfinishedNotice, { chains: ['bnb', 'base'] }))
    expect(html).toBe(
      '<p class="sent-notice">Gifts you started did not finish. The <a href="/send?chain=base">send page for Base</a> and the <a href="/send?chain=bnb">send page for BNB Chain</a> show where they stand.</p>',
    )
  })

  it('has no em-dash', () => {
    for (const chains of [['base'], ['bnb'], ['base', 'bnb']] as const) {
      expect(renderToStaticMarkup(createElement(UnfinishedNotice, { chains }))).not.toContain(EM_DASH)
    }
  })
})

describe('the foot of the sent page', () => {
  const PROMISE = 'If this browser’s data is cleared, an unopened gift can still go back to the wallet that sent it once its time runs out.'
  const BY_HAND = 'If this browser’s data is cleared, an unopened gift stays in the vault, and once its time runs out any wallet can bring it back to the wallet that sent it.'
  const foot = () => {
    const html = renderToStaticMarkup(createElement(SentPage))
    return html.slice(html.indexOf('<p class="sent-foot">'))
  }

  afterEach(() => {
    keepers.answer = null
  })

  it('says a gift can still go back by itself only while the keepers on both chains work', () => {
    expect(foot()).toContain(BY_HAND)
    expect(foot()).not.toContain(PROMISE)
    keepers.answer = keepersWorkingOn(8453, 56)
    expect(foot()).toContain(PROMISE)
    expect(foot()).not.toContain(BY_HAND)
    for (const one of [8453, 56]) {
      keepers.answer = keepersWorkingOn(one)
      expect(foot()).toContain(BY_HAND)
    }
  })

  it('has no em-dash either way', () => {
    expect(foot()).not.toContain(EM_DASH)
    keepers.answer = keepersWorkingOn(8453, 56)
    expect(foot()).not.toContain(EM_DASH)
  })
})

describe('the unfinished panel on the send page', () => {
  it('says a Base gift whose run stopped moments ago is still being checked', () => {
    const html = drawPanel([{ kind: 'quiet' }])
    expect(html).toContain('A gift you started did not finish.')
    expect(html).toContain(QUIET_WORDS)
    expect(items(html)).toBe(1)
  })

  it('draws nothing when the only record was let go', () => {
    expect(drawPanel([{ kind: 'gone' }])).toBe('')
    expect(drawPanel([{ kind: 'gone' }, { kind: 'gone' }])).toBe('')
    expect(drawPanel([])).toBe('')
  })

  it('does not count a key that was let go beside one that is still waited on', () => {
    const html = drawPanel([{ kind: 'gone' }, { kind: 'quiet' }, { kind: 'gone' }])
    expect(items(html)).toBe(1)
    expect(html).toContain(QUIET_WORDS)
  })

  it('still shows the other Base answers as before', () => {
    const bought = drawPanel([{ kind: 'bought', making: making(BASE_ID, { stage: 'bought' }), tooLate: false }, { kind: 'gone' }])
    expect(items(bought)).toBe(1)
    expect(bought).toContain('You bought Apple')
    expect(bought).not.toContain(QUIET_WORDS)
    expect(drawPanel([{ kind: 'in_flight', making: making(BASE_ID) }])).toContain('It has not shown up on the chain yet.')
    expect(drawPanel([{ kind: 'unreadable', making: making(BASE_ID) }])).toContain('The chain did not answer')
    expect(drawPanel([{ kind: 'found', giftId: 9n }])).toContain('Gift 9 and its link')
  })

  it('keys Base gift 3 and BNB Chain gift 3 apart, by chain and vault', () => {
    const baseVault = currentVaultOn(BASE_ID)?.address
    const bnbVault = currentVaultOn(BNB_ID)?.address
    if (baseVault === undefined || bnbVault === undefined) throw new Error('The vault list is missing a vault this test reads.')
    const onBase = { kind: 'found', giftId: 3n, chainId: BASE_ID, vault: baseVault } as const
    const onBnb = { kind: 'found', giftId: 3n, chainId: BNB_ID, vault: bnbVault } as const
    expect(foundKey(onBase)).not.toBe(foundKey(onBnb))
    expect(foundKey(onBase)).toBe(`found-8453-${baseVault}-3`)
    // A gift of the first Base vault carries no vault, and still never shares a key with a new-vault gift.
    expect(foundKey({ kind: 'found', giftId: 3n })).not.toBe(foundKey(onBase))
    const html = drawPanel([onBase, onBnb])
    expect(items(html)).toBe(2)
    expect(html.match(/Gift 3 and its link/g)).toHaveLength(2)
  })

  it('shows every BNB Chain answer in its own words, as before', () => {
    const quiet = drawPanel([{ kind: 'bnb', making: making(BNB_ID), result: { kind: 'quiet' }, sent: null }])
    expect(quiet).toContain(BNB_RECOVERY_WORDS.quiet)
    expect(quiet).not.toContain(QUIET_WORDS)
    const gone = drawPanel([{ kind: 'bnb', making: making(BNB_ID), result: { kind: 'gone' }, sent: null }])
    expect(gone).toContain(BNB_RECOVERY_WORDS.gone)
  })

  it('has no em-dash in what it draws', () => {
    expect(drawPanel([{ kind: 'quiet' }, { kind: 'gone' }])).not.toContain(EM_DASH)
  })
})
