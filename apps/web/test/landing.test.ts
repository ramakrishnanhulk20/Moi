// Not covered here: how the sections look, their motion, or the live stock lists and prices behind them, the gift
// on the stage and the proof line under the hero's buttons (both stood in for by nothing), or whether a browser
// really loads /send in full. These tests pin what the landing page says about the vaults, drops, fees, take-backs
// and links, the vaults it names, and that its ways into /send are plain anchors.
import { readFileSync } from 'node:fs'
import { parseGiftLink } from '@moi/escrow/link'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getAddress } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Closing } from '../src/components/landing/Closing.tsx'
import { Drops } from '../src/components/landing/Drops.tsx'
import { Hero } from '../src/components/landing/Hero.tsx'
import { HowItTravels, makeSampleLink } from '../src/components/landing/HowItTravels.tsx'
import { Questions } from '../src/components/landing/Questions.tsx'
import { Safeguards } from '../src/components/landing/Safeguards.tsx'
import { BNB_NOT_SOLD_WORDS } from '../src/lib/bnbSendWords.ts'
import { sendHref } from '../src/lib/chainChoice.ts'
import { shareCount } from '../src/lib/giftFigures.ts'
import type { StockChoice } from '../src/lib/stockFeed.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

// Vitest here has no "@/" alias, so each module a component imports that way is handed the real file by its own path.
vi.mock('@/components/gift/VMark.tsx', () => import('../src/components/gift/VMark.tsx'))
vi.mock('@/lib/bnbSendWords.ts', () => import('../src/lib/bnbSendWords.ts'))
vi.mock('@/lib/chainChoice.ts', () => import('../src/lib/chainChoice.ts'))
vi.mock('@/lib/giftFigures.ts', () => import('../src/lib/giftFigures.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))
vi.mock('@/components/gift/GiftStage.tsx', () => ({ GiftStage: () => null }))
vi.mock('../src/components/landing/HeroProof.tsx', () => ({ HeroProof: () => null }))
// A Next Link and a plain anchor print the same markup, so a Link here marks its anchor to tell the two apart.
vi.mock('next/link', async () => {
  const { createElement: element } = await import('react')
  return { default: (props: Record<string, unknown>) => element('a', { ...props, 'data-next-link': 'true' }) }
})

// The stock lists are read from the network, so the choice the cards read is held here and set by each test.
const state = vi.hoisted(() => ({ choice: { feed: { state: 'loading' } } as Record<string, unknown>, keepers: null as unknown }))
vi.mock('../src/components/landing/GiftChoice.tsx', () => ({ useGiftChoice: () => state.choice, AMOUNTS_USD: [10, 25, 50, 100] }))
// The keepers' health is read from the network too, so the answer the sections read is held here: none, as on the
// server, unless a test sets one. Which chains count is still worked out by the helper's own rule.
vi.mock('../src/lib/keeperHealth.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/keeperHealth.ts')>()
  return { ...real, useKeeperWorking: (chainIds: readonly number[]) => real.keeperWorkingOn(real.parseKeeperHealth(state.keepers), chainIds) }
})

const keepersWorkingOn = (...working: number[]) => ({
  kind: 'keeper_health',
  chains: [8453, 56].map((chainId) => ({ chainId, lastOkAt: working.includes(chainId) ? 1_800_000_000 : null, healthy: working.includes(chainId) })),
})

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
type EscrowFile = { address: string }
const BASE_NEW = getAddress((JSON.parse(read('../../../chains/base/contracts/deployments/base-mainnet-vault-v3.json')) as EscrowFile).address)
const BNB_NEW = getAddress((JSON.parse(read('../../../chains/bnb/deployments/bnb-mainnet-vault-v3.json')) as EscrowFile).address)
const BASE_FIRST = getAddress((JSON.parse(read('../../../chains/base/contracts/deployments/base-mainnet-vault.json')) as { vault: string }).vault)
const BNB_FIRST = '0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C'

const base: StockChoice = { id: 'Base:AAPL', chain: 'Base', chainId: 8453, ticker: 'AAPL', symbol: 'AAPL', name: 'Apple', token: BASE_FIRST, priceUsd8: 21_345_000_000n }
const bnb: StockChoice = { id: 'BNB Chain:NVDAB', chain: 'BNB Chain', bnb: true, ticker: 'NVDAB', symbol: 'NVDAB', name: 'NVIDIA', token: BNB_FIRST, priceUsd8: 13_000_000_000n }

afterEach(() => {
  state.choice = { feed: { state: 'loading' } }
  state.keepers = null
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the drops section', () => {
  const PROMISE = 'Shares nobody opens come back to you by themselves after the gift runs out.'
  const BY_HAND = 'Whatever nobody has opened when the gift runs out, you can bring back from Your gifts.'

  it('names both chains, and until the keepers are known says the sender brings unopened shares back', () => {
    const html = renderToStaticMarkup(createElement(Drops))
    expect(html).toContain('Drops, on Base and BNB Chain')
    expect(html).not.toContain('in testing')
    expect(html).toContain(BY_HAND)
    expect(html).not.toContain(PROMISE)
    expect(html).toContain('Up to 500 people on one link.')
  })

  it('says unopened shares come back by themselves only while the keepers on both chains work', () => {
    state.keepers = keepersWorkingOn(8453, 56)
    const both = renderToStaticMarkup(createElement(Drops))
    expect(both).toContain(PROMISE)
    expect(both).not.toContain(BY_HAND)
    for (const one of [8453, 56]) {
      state.keepers = keepersWorkingOn(one)
      const html = renderToStaticMarkup(createElement(Drops))
      expect(html).toContain(BY_HAND)
      expect(html).not.toContain(PROMISE)
    }
  })
})

describe('the vault card', () => {
  const html = () => renderToStaticMarkup(createElement(Safeguards))

  it('lists the two new vaults as live under "New gifts wait here", each with its Sourcify page', () => {
    const page = html()
    const newGifts = page.indexOf('New gifts wait here')
    const before = page.indexOf('Gifts sent before 30 Nov 2026')
    expect(newGifts).toBeGreaterThan(-1)
    expect(before).toBeGreaterThan(newGifts)
    const section = page.slice(newGifts, before)
    expect(section).toContain(`https://repo.sourcify.dev/8453/${BASE_NEW}`)
    expect(section).toContain(`https://repo.sourcify.dev/56/${BNB_NEW}`)
    expect(section).not.toContain(BASE_FIRST)
    expect(section).not.toContain(BNB_FIRST)
    expect(section.match(/>Live</g)).toHaveLength(2)
  })

  it('lists the first vaults, and only them, under "Gifts sent before 30 Nov 2026"', () => {
    const page = html()
    const section = page.slice(page.indexOf('Gifts sent before 30 Nov 2026'))
    expect(section).toContain(`https://repo.sourcify.dev/8453/${BASE_FIRST}`)
    expect(section).toContain(`https://repo.sourcify.dev/56/${BNB_FIRST}`)
    expect(section).not.toContain(BASE_NEW)
    expect(section).not.toContain(BNB_NEW)
    expect(section).not.toContain('Sepolia')
    expect(page).not.toContain('Where gifts wait')
  })

  it('keys each vault by its chain and its address, so two vaults on one chain draw without a duplicate key', () => {
    const complaints = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    html()
    expect(complaints).not.toHaveBeenCalled()
  })

  it('says a sender can take a gift back until it runs out', () => {
    expect(html()).toContain('Until then, you can take it back yourself.')
  })

  it('until the keepers are known, says the sender can bring an unopened gift back from the date', () => {
    const page = html()
    expect(page).toContain('Unopened, you can bring it back from</span>')
    expect(page).toContain('<h3 class="guard-title">Never opened? Bring it back.</h3>')
    expect(page).not.toContain('by itself')
    expect(page).not.toContain('It comes back.')
    expect(page).not.toContain('could only go back to you')
  })

  it('says an unopened gift comes back by itself only while the keepers on both chains work', () => {
    state.keepers = keepersWorkingOn(8453, 56)
    const page = html()
    expect(page).toContain('Unopened, it comes back to you by itself from</span>')
    expect(page).toContain('<h3 class="guard-title">Never opened? It comes back.</h3>')
    expect(page).not.toContain('you can bring it back from')
    for (const one of [8453, 56]) {
      state.keepers = keepersWorkingOn(one)
      expect(html()).toContain('Unopened, you can bring it back from</span>')
      expect(html()).toContain('Never opened? Bring it back.')
      expect(html()).not.toContain('by itself')
      expect(html()).not.toContain('It comes back.')
    }
  })

  it('keeps the card text, which is true whether or not a keeper runs', () => {
    expect(html()).toContain('After that the shares can only go back to the wallet that sent them.')
  })

  it('finds the new Base vault, the one the note demo seals under, as the vault new Base gifts go to', () => {
    expect(currentVaultOn(8453)?.address).toBe(BASE_NEW)
  })
})

describe('the questions', () => {
  const ask = (stocks: readonly StockChoice[]) => {
    state.choice = { feed: { state: 'ready', stocks } }
    return renderToStaticMarkup(createElement(Questions))
  }

  it('answers the cost question from who pays on each chain', () => {
    const page = ask([base])
    expect(page).toContain('On Base your wallet pays a small network fee. If it holds under 0.0002 ETH, or cannot send its steps together, Moi sends the purchase and pays the fee instead.')
    expect(page).toContain('On BNB Chain Moi pays the purchase fee, and your wallet pays at most a small approval fee for each gift, well under a cent.')
    expect(page).toContain('Moi charges no fee on either chain.')
  })

  it('says Moi sends an unopened gift back only while the keepers on both chains work, and the sender can bring it back either way', () => {
    const PROMISE = 'After that, Moi sends the shares back to the wallet that sent them, on both chains, and you can also bring them back yourself.'
    const BY_HAND = 'After that, on both chains, you can bring the shares back to your wallet from Your gifts.'
    const notKnown = ask([base])
    expect(notKnown).toContain(BY_HAND)
    expect(notKnown).not.toContain('Moi sends the shares back')
    state.keepers = keepersWorkingOn(8453, 56)
    expect(ask([base])).toContain(PROMISE)
    expect(ask([base])).not.toContain(BY_HAND)
    for (const one of [8453, 56]) {
      state.keepers = keepersWorkingOn(one)
      expect(ask([base])).toContain(BY_HAND)
      expect(ask([base])).not.toContain('Moi sends the shares back')
    }
    expect(ask([base])).not.toContain('you press one')
  })

  it('answers whether a gift can be taken back before it is opened', () => {
    const page = ask([base])
    expect(page).toContain('Can I take a gift back before it is opened?')
    expect(page).toContain('Yes, on both chains. A gift to one friend comes back from Your gifts, and a drop can be closed by the wallet that sent it.')
  })

  it('says how a friend signs in and that a person opens a drop once', () => {
    expect(ask([base])).toContain('They sign in with an email or Google, and each person can open a drop once.')
  })

  it('says where each list and its prices come from', () => {
    const page = ask([base, bnb])
    expect(page).toContain('Base’s list is read from the chain; BNB Chain’s prices come from Binance.')
    expect(page).not.toContain('Each list is read from its chain')
  })

  it('says why two BNB Chain stocks are not listed, only when BNB Chain is in the list', () => {
    expect(ask([base, bnb])).toContain(BNB_NOT_SOLD_WORDS)
    expect(ask([base])).not.toContain(BNB_NOT_SOLD_WORDS)
  })
})

describe('how a gift travels', () => {
  const choice = (stock: StockChoice) => ({
    feed: { state: 'ready', stocks: [base, bnb] },
    chain: stock.bnb === true ? 'bnb' : 'base',
    stock,
    shown: [stock],
    sample: stock,
    amountUsd: 25,
    pickChain: () => undefined,
    pickStock: () => undefined,
    pickAmount: () => undefined,
  })

  it('says the share count is about that figure, not a least one, and where each chain gets its prices', () => {
    state.choice = choice(base)
    const page = renderToStaticMarkup(createElement(HowItTravels))
    expect(page).toContain('>About </span>')
    expect(page).not.toContain('At least')
    expect(page).toContain(shareCount(25, base.priceUsd8 as bigint))
    expect(page).toContain('Base prices come from the chain’s own price feed, BNB Chain prices from Binance.')
  })

  it('says where each price comes from when the list is not loading', () => {
    state.choice = { ...choice(base), feed: { state: 'error' } }
    const page = renderToStaticMarkup(createElement(HowItTravels))
    expect(page).toContain('It comes from Base’s own price feed, or from Binance on BNB Chain, so nothing is shown rather than a guess.')
    expect(page).not.toContain('comes straight from the chain')
  })

  it('says the part before the # names the vault and the gift', () => {
    state.choice = choice(base)
    const page = renderToStaticMarkup(createElement(HowItTravels))
    expect(page).toContain('<dd>Which vault and which gift it is.</dd>')
    expect(page).not.toContain('<dd>Which gift it is.</dd>')
  })

  it.each([
    ['Base', 8453, BASE_NEW, 'base'],
    ['BNB Chain', 56, BNB_NEW, 'bnb'],
  ] as const)('writes the sample link for %s in the new shape, naming the vault, and the real parser reads it back', async (_, chainId, vault, word) => {
    vi.stubGlobal('window', { location: { host: 'moi.example' } })
    const sample = await makeSampleLink(chainId)
    expect(sample).toBeDefined()
    expect(sample?.path).toMatch(new RegExp(`^/g/${word}/${vault}/[1-9][0-9]{2}$`))
    expect(sample?.key).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const read = parseGiftLink(`https://moi.example${sample?.path}#${sample?.key}`)
    expect(read?.vault.address).toBe(vault)
    expect(read?.vault.chainId).toBe(chainId)
    expect(read?.vault.generation).toBe('v3')
  })
})

describe('the ways into /send', () => {
  // /send's policy only reports while wallets are watched. A move inside the tab would keep the landing page's
  // enforced policy there, so each way in is a plain anchor and the browser loads /send in full (V3-C98).
  it('are plain anchors, not Next links, in the hero and the closing, carrying the visitor’s pick', () => {
    state.choice = { feed: { state: 'ready', stocks: [base] }, chain: 'base', stock: base, sample: base, amountUsd: 25 }
    const href = sendHref({ chain: 'base', stock: base, amountUsd: 25 })
    expect(href).toBe('/send?chain=base&stock=AAPL&amount=25')
    const printed = href.replaceAll('&', '&amp;')
    const hero = renderToStaticMarkup(createElement(Hero))
    expect(hero).toContain(`<a class="btn btn-gold" href="${printed}">Send a stock`)
    expect(hero).not.toContain('data-next-link')
    const closing = renderToStaticMarkup(createElement(Closing))
    expect(closing).toContain(`<a class="btn btn-dark" href="${printed}">Send them one`)
    expect(closing).not.toContain('data-next-link')
  })
})
