// Not covered here: the screens beyond the checked-gift panel, a click, a real wallet, the BNB server or a live
// node. These tests prove the pure parts of the BNB Chain send page: how BNB's stock list becomes the page's list
// (and how a token's price becomes a share's), the limits both chains share and every sentence the page adds, the
// line the checked-gift panel shows before Send on each chain, the words for each answer of the balance check, the
// label of every step in the progress list, and that the old BNB send and the retired one-step batch are gone from
// the words.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CheckedBuy } from '../src/components/send/SendPanels.tsx'
import { LEAST_GAS_BNB, bnbAfford, type BnbAffordance, type BnbBalances } from '../src/lib/bnbAfford.ts'
import type { BnbBuyRow } from '../src/lib/bnbBuyRun.ts'
import * as words from '../src/lib/bnbSendWords.ts'
import { BNB_AFFORD_WORDS, BNB_GUIDE_LINES, BNB_NOT_SOLD_WORDS, BNB_PERMIT2_WORDS, BNB_RECOVERY_WORDS, bnbBuyRowLabel } from '../src/lib/bnbSendWords.ts'
import * as terms from '../src/lib/sendTerms.ts'
import { BASE_LIMITS, WAITS, checkTerms, waitsWithin } from '../src/lib/sendTerms.ts'
import { TERMS_WORDS } from '../src/lib/sendWords.ts'
import { BNB_CHAIN, STOCK_SOURCES, pricePerShare8, readStockReply, sortStocks, type StockChoice, type StockSource } from '../src/lib/stockFeed.ts'

// Vitest here has no "@/" alias, so each module the panel imports that way is handed the real file by its own path.
vi.mock('@/lib/bnbSendWords.ts', () => import('../src/lib/bnbSendWords.ts'))
vi.mock('@/lib/sendTerms.ts', () => import('../src/lib/sendTerms.ts'))
vi.mock('@/lib/sendWords.ts', () => import('../src/lib/sendWords.ts'))

const bnbSource: StockSource = { chain: 'BNB Chain', chainId: BNB_CHAIN, path: '/api/bnb/stocks' }
const baseSource: StockSource = { chain: 'Base', chainId: 8453, path: '/api/base/stocks' }
const EM_DASH = String.fromCodePoint(8212)

const nvda = {
  address: '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436',
  symbol: 'NVDAB',
  name: 'NVIDIA Corp',
  decimals: 18,
  uiMultiplier: '1000778223752807865',
  priceUsd: '148.92000000',
  market: { open: true, reasonCode: 'TRADING', reasonMsg: null, nextOpenTime: null },
  logoUrl: null,
  offeredForPurchase: true,
}
const list = (stocks: unknown) => ({ stocks, asOf: 1_795_676_116 })

describe('the BNB Chain stock list', () => {
  it('reads a stock with its chain, its token and a price per share', () => {
    expect(readStockReply(list([nvda]), bnbSource)).toEqual([
      {
        id: 'BNB Chain:NVDAB',
        chain: 'BNB Chain',
        bnb: true,
        ticker: 'NVDAB',
        symbol: 'NVDAB',
        name: 'NVIDIA Corp',
        token: '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436',
        priceUsd8: 14_880_419_703n,
      },
    ])
  })

  it('divides the token price by the multiplier, so a token worth more than a share costs more than one', () => {
    // One token is 1.000778 shares, so a share costs less than the token: 148.92 / 1.000778 = 148.804197...
    expect(pricePerShare8('148.92000000', '1000778223752807865')).toBe(14_880_419_703n)
    // A multiplier of one changes nothing, and a token that is two shares costs two shares' worth.
    expect(pricePerShare8('381.96', '1000000000000000000')).toBe(38_196_000_000n)
    expect(pricePerShare8('100', '2000000000000000000')).toBe(5_000_000_000n)
    expect(pricePerShare8('355.61000000', '1001135424170860199')).toBe(35_520_668_973n)
  })

  it('cuts the price and never rounds it up', () => {
    expect(pricePerShare8('0.00000001', '1000000000000000000')).toBe(1n)
    expect(pricePerShare8('0.000000019', '1000000000000000000')).toBe(1n)
  })

  it('lists a stock with no price as unpriced, so the page can show it and refuse it', () => {
    const [stock] = readStockReply(list([{ ...nvda, priceUsd: null }]), bnbSource) ?? []
    expect(stock).toMatchObject({ id: 'BNB Chain:NVDAB', bnb: true, priceUsd8: null })
    expect(stock?.chainId).toBeUndefined()
  })

  it.each([null, undefined, '', 'abc', '-5', '0', '0.0', '1e5', '1,5', '.5', '12.', ' 12', 12])('turns the price %j into no price', (priceUsd) => {
    expect(pricePerShare8(priceUsd, '1000000000000000000')).toBeNull()
    const [stock] = readStockReply(list([{ ...nvda, priceUsd }]), bnbSource) ?? []
    expect(stock?.priceUsd8).toBeNull()
  })

  it.each([undefined, null, '', '0', '-1', '1.5', '1e18', 'abc', 1_000_000_000_000_000_000])('turns the multiplier %j into no price', (uiMultiplier) => {
    expect(pricePerShare8('148.92', uiMultiplier)).toBeNull()
    const [stock] = readStockReply(list([{ ...nvda, uiMultiplier }]), bnbSource) ?? []
    expect(stock?.priceUsd8).toBeNull()
  })

  it('trims a name the server padded and leaves out an entry that is not well formed', () => {
    const padded = { ...nvda, symbol: 'TSLAB', name: 'Tesla, Inc. ', address: '0x5b1910eAaD6450E50f816082Aa078C41F10C292f' }
    const bad = [
      { ...nvda, symbol: 'nvdab' },
      { ...nvda, symbol: '' },
      { ...nvda, name: '' },
      { ...nvda, name: '   ' },
      { ...nvda, name: 'NVIDIA‮Corp' },
      { ...nvda, name: 'x'.repeat(65) },
      { ...nvda, address: '0x1234' },
      { ...nvda, address: undefined },
      null,
      'NVDAB',
    ]
    const read = readStockReply(list([...bad, padded]), bnbSource) ?? []
    expect(read.map((stock) => [stock.ticker, stock.name])).toEqual([['TSLAB', 'Tesla, Inc.']])
  })

  it('leaves out SPYB and QQQB, which Moi does not buy, and any entry that does not say plainly it is offered', () => {
    const spyb = { ...nvda, symbol: 'SPYB', name: 'SPY', address: '0x7138b48df7D98D7e3cc221BfE7192D0a178182D8', offeredForPurchase: false }
    const qqqb = { ...nvda, symbol: 'QQQB', name: 'QQQ', address: '0x205812CdBed920aFf76C6580abD681a46D11efc7', offeredForPurchase: false }
    const unsaid = { ...nvda, symbol: 'TSLAB', offeredForPurchase: undefined }
    const loose = [1, 'true', null, {}].map((offeredForPurchase) => ({ ...nvda, symbol: 'MSFTB', offeredForPurchase }))
    const read = readStockReply(list([spyb, nvda, qqqb, unsaid, ...loose]), bnbSource) ?? []
    expect(read.map((stock) => stock.ticker)).toEqual(['NVDAB'])
  })

  it.each([
    ['the server being down', { ok: false, error: 'upstream_unavailable' }],
    ['a list with no array', { stocks: 'NVDAB' }],
    ['null', null],
    ['text', 'stocks'],
  ])('answers undefined for %s', (_, reply) => {
    expect(readStockReply(reply, bnbSource)).toBeUndefined()
  })

  it('keeps Base reading its own reply, and does not read a Base reply as a BNB one', () => {
    const base = { kind: 'stocks', stocks: [{ ticker: 'AAPL', name: 'Apple Inc.', symbol: 'AAPLc', token: '0xb200000000000000000000C2e324d24d7eEcd1fb', priceUsd8: '34790525373' }] }
    expect(readStockReply(base, baseSource)?.[0]).toMatchObject({ id: 'Base:AAPL', chain: 'Base', chainId: 8453, priceUsd8: 34_790_525_373n })
    expect(readStockReply(base, baseSource)?.[0]?.bnb).toBeUndefined()
    expect(readStockReply(list([nvda]), baseSource)).toBeUndefined()
    expect(readStockReply(base, bnbSource)).toEqual([])
  })

  it('reads both chains into one list, named Base and BNB Chain, with no id shared', () => {
    expect(STOCK_SOURCES.map((source) => [source.chain, source.chainId, source.path])).toEqual([
      ['Base', 8453, '/api/base/stocks'],
      ['BNB Chain', 56, '/api/bnb/stocks'],
    ])
    const ids = [
      ...(readStockReply(list([nvda, { ...nvda, symbol: 'TSLAB' }]), bnbSource) ?? []),
      ...(readStockReply({ kind: 'stocks', stocks: [{ ticker: 'NVDAB', name: 'NVIDIA', symbol: 'NVDAc', token: nvda.address, priceUsd8: '1' }] }, baseSource) ?? []),
    ].map((stock) => stock.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('the limits and words both chains share', () => {
  it('holds a gift on either chain to $1 up to $100 for one friend, and $1,000 for a drop of 2 to 500 people', () => {
    expect(BASE_LIMITS).toMatchObject({ least: 1_000_000n, friendMost: 100_000_000n, dropMost: 1_000_000_000n, mostPeople: 500 })
    expect(checkTerms(undefined, 1)).toEqual({ ok: false, problem: 'no_amount' })
    expect(checkTerms(999_999n, 1)).toEqual({ ok: false, problem: 'too_little' })
    expect(checkTerms(1_000_000n, 1)).toEqual({ ok: true, total: 1_000_000n, people: 1, each: 1_000_000n })
    expect(checkTerms(100_000_000n, 1)).toEqual({ ok: true, total: 100_000_000n, people: 1, each: 100_000_000n })
    expect(checkTerms(100_000_001n, 1)).toEqual({ ok: false, problem: 'over_friend_limit' })
    expect(checkTerms(500_000_000n, 10)).toMatchObject({ ok: true, people: 10, each: 50_000_000n })
    expect(checkTerms(1_000_000_001n, 10)).toEqual({ ok: false, problem: 'over_drop_limit' })
    expect(checkTerms(5_000_000n, 6)).toEqual({ ok: false, problem: 'too_little_each' })
    expect(checkTerms(5_000_000n, 501)).toEqual({ ok: false, problem: 'bad_people' })
  })

  it('says the over-limit for one friend in one sentence for both chains', () => {
    expect(TERMS_WORDS.over_friend_limit).toBe('You can pay up to $100 for a gift to one friend.')
    expect(TERMS_WORDS.over_friend_limit).not.toMatch(/BNB/)
  })

  it('no longer has a limit or a check of its own for BNB Chain', () => {
    for (const name of ['BNB_LIMITS', 'checkBnbTerms']) expect(Object.keys(terms)).not.toContain(name)
    for (const name of ['BNB_TERMS_WORDS', 'BNB_NO_GROUP_WORDS']) expect(Object.keys(words)).not.toContain(name)
  })

  it('offers all four waits on a vault with no service end, each a whole number of days from 1 to 90', () => {
    const offered = waitsWithin(1_800_000_000, null)
    expect(offered).toEqual(WAITS)
    expect(offered.map((wait) => wait.seconds / 86_400)).toEqual([1, 7, 30, 90])
  })
})

describe('the sentences the page adds for BNB Chain', () => {
  it('says each line word for word', () => {
    expect(words.BNB_PAYS_WORDS).toBe('You pay in USDT from your own wallet, at the market price of the moment.')
    expect(words.BNB_NO_PRICE_WORDS).toBe('No price right now')
    expect(words.BNB_WALLET_WORDS).toBe('The wallet that pays. It needs USDT on BNB Chain for the gift and a little BNB for the network fee.')
    expect(BNB_NOT_SOLD_WORDS).toBe('SPYB and QQQB are not on this list yet: Moi buys a stock only when it has a second price to check Binance against.')
    expect(words.BNB_CHECKING_WORDS).toBe('Moi is getting the price for this gift and checking your wallet holds enough USDT. Nothing is spent by checking.')
    expect(words.usdtText('$25')).toBe('$25 in USDT')
  })

  it('no longer says anything about a one-step batch or a smart-account upgrade', () => {
    expect(Object.keys(words)).not.toContain('BNB_UPGRADE_WORDS')
    const strings: string[] = []
    const collect = (value: unknown) => {
      if (typeof value === 'string') strings.push(value)
      else if (Array.isArray(value)) value.forEach(collect)
      else if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect)
    }
    collect(words)
    for (const text of strings) expect(text).not.toMatch(/one step|smart account|upgrade/i)
  })

  it('has no gift wrap anywhere in its exports or its sentences', () => {
    expect(Object.keys(words).filter((name) => /wrap/i.test(name))).toEqual([])
    const strings: string[] = []
    const collect = (value: unknown) => {
      if (typeof value === 'string') strings.push(value)
      else if (Array.isArray(value)) value.forEach(collect)
      else if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect)
    }
    collect(words)
    for (const text of strings) expect(text).not.toMatch(/wrap|5 cents/i)
    // The new vault's Permit2 payment is named in one sentence before Send; the old wrap fee's Permit2 step is gone.
    expect(strings.filter((text) => /permit2/i.test(text))).toEqual([words.BNB_PERMIT2_WORDS])
  })

  it('numbers the guide in three lines', () => {
    expect(BNB_GUIDE_LINES.map((line, index) => `${index + 1}. ${line.text}`)).toEqual([
      '1. Get MetaMask from metamask.io. It works on BNB Chain and on Base.',
      '2. Buy USDT on an exchange and withdraw it to your MetaMask address on BNB Smart Chain (BEP20). Any other network and the money does not arrive.',
      '3. Add a little BNB, about 0.001, for network fees. Then come back and connect.',
    ])
    const [first] = BNB_GUIDE_LINES
    expect(first?.link).toEqual({ word: 'metamask.io', href: 'https://metamask.io' })
    expect(first?.text.split('metamask.io')).toHaveLength(2)
  })

  it('tells a Base passkey wallet that it works on Base only, and a BNB sender what Permit2 is before Send', () => {
    expect(words.BNB_BASE_ONLY_WORDS).toBe('This wallet works on Base only. Use another wallet for BNB Chain.')
    expect(BNB_PERMIT2_WORDS).toBe(
      "Your wallet asks you up to three times: to let Permit2, a payment contract many apps use, spend exactly this gift's USDT (a tiny BNB fee, skipped if it already can), then a free signature that proves this wallet is yours, then a free signature for the payment. Moi then sends the purchase privately, so trading bots can't see it coming, and pays its fee. The gift's link is made in this browser, so keep this tab open until the link shows.",
    )
  })

  it('the BNB send panel says up to three times and privately', () => {
    const textOf = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
    const panel = (bnb: boolean) =>
      textOf(
        renderToStaticMarkup(
          createElement(CheckedBuy, { name: 'NVIDIA Corp', total: 25_000_000n, people: 1, sharesAtLeast: '0.1642', bnb, moved: false, busy: false, agreed: true, onSend: () => undefined }),
        ),
      )
    const bnb = panel(true)
    expect(bnb.split(BNB_PERMIT2_WORDS)).toHaveLength(2)
    expect(bnb).toContain('Your wallet asks you up to three times')
    expect(bnb).toContain('Moi then sends the purchase privately')
    expect(bnb).not.toContain('asks you twice')
    expect(bnb.match(/keep this tab open/g)).toHaveLength(1)
    // Base keeps its own line, which names no Permit2 step and no private sending.
    const base = panel(false)
    expect(base).toContain('Your wallet asks you at least twice: first a free signature that proves this wallet is yours, then the payment.')
    expect(base).not.toMatch(/permit2|three times|privately/i)
  })

  it('has no em-dash and no promise of a return by itself anywhere in its sentences', () => {
    const strings: string[] = []
    const collect = (value: unknown) => {
      if (typeof value === 'string') strings.push(value)
      else if (Array.isArray(value)) value.forEach(collect)
      else if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect)
    }
    collect(words)
    expect(strings.length).toBeGreaterThanOrEqual(20)
    for (const text of strings) {
      expect(text).not.toContain(EM_DASH)
      expect(text).not.toMatch(/by itself/i)
    }
  })
})

describe('the answers of the balance check', () => {
  const E18 = 10n ** 18n
  const GIFT = 5n * E18
  const held = (patch: Partial<BnbBalances> = {}): BnbBalances => ({ usdt: GIFT, bnb: LEAST_GAS_BNB, ...patch })
  const nothing: BnbBalances = { usdt: 0n, bnb: 0n }

  it('has words for every answer but ok, and only those', () => {
    expect(Object.keys(BNB_AFFORD_WORDS).sort()).toEqual(['short_gas', 'short_money'])
  })

  it('says each shortfall in its own words', () => {
    expect(BNB_AFFORD_WORDS.short_money).toBe('This wallet holds less USDT on BNB Chain than the gift. Add USDT on BNB Chain and check again.')
    expect(BNB_AFFORD_WORDS.short_gas).toBe('This wallet needs a little BNB to pay the approval fee, well under a cent. Add a little BNB and try again.')
    expect(words.BNB_NO_BALANCES_WORDS).toBe('Moi could not read your balances on BNB Chain just now. Try again in a minute.')
  })

  it('finds the words that match what bnbAfford answers, for each shortfall in the order it checks', () => {
    const cases: [BnbBalances, BnbAffordance, string][] = [
      [nothing, 'short_money', 'This wallet holds less USDT on BNB Chain than the gift.'],
      [held({ bnb: 0n }), 'short_gas', 'This wallet needs a little BNB to pay the approval fee'],
    ]
    for (const [balances, expected, start] of cases) {
      const answer = bnbAfford(balances, GIFT)
      expect(answer).toBe(expected)
      expect(answer === 'ok' ? '' : BNB_AFFORD_WORDS[answer]).toContain(start)
    }
    expect(bnbAfford(held(), GIFT)).toBe('ok')
  })
})

describe('the progress list of a BNB Chain purchase', () => {
  const naming = { name: 'NVIDIA Corp', dollars: '$25' }

  it('names every line as the sender reads it, the lines both chains share as on Base', () => {
    const labels: Record<BnbBuyRow, string> = {
      allow_permit2: 'Let Permit2 spend exactly $25 of USDT',
      prove: 'Prove this wallet is yours (a free signature)',
      price: "Get Moi's price and check it",
      sign_payment: 'Sign the $25 USDT payment (free)',
      relay: 'Moi sends the purchase and pays its fee',
      read: 'Read the gift back and make its link',
    }
    for (const [id, label] of Object.entries(labels)) expect(bnbBuyRowLabel(id as BnbBuyRow, naming)).toBe(label)
  })

  it('has no row name from the old BNB send left in the words', () => {
    const gone = [
      'BnbRowId',
      'BNB_SEND_WORDS',
      'BNB_WAIT_WORDS',
      'BNB_NOTHING_LOST',
      'bnbRowLabel',
      'newBnbSheet',
      'newBnbBatchSheet',
      'applyBnbStep',
      'markBnbSent',
      'failBnbSheet',
      'boughtStockHeld',
      'bnbStopWords',
      'bnbHoldsWords',
    ]
    for (const name of gone) expect(Object.keys(words)).not.toContain(name)
  })
})

describe('a saved key whose gift did not finish', () => {
  it('says each answer for an old BNB key in the words it was given', () => {
    expect(BNB_RECOVERY_WORDS).toEqual({
      in_flight: 'Still on its way. Look again in a minute.',
      quiet: 'No gift was made yet. Look again in a few minutes.',
      gone: 'No gift was made with this key, and none can be now. Anything you bought is still in your wallet.',
      unreadable: 'The chain did not answer. Look again in a minute.',
    })
  })
})

describe('the order of the stock list', () => {
  const stock = (chain: string, ticker: string, name: string): StockChoice =>
    chain === 'Base'
      ? { id: `${chain}:${ticker}`, chain, chainId: 8453, ticker, symbol: ticker, name, token: '0xb200000000000000000000C2e324d24d7eEcd1fb', priceUsd8: 1n }
      : { id: `${chain}:${ticker}`, chain, bnb: true, ticker, symbol: ticker, name, token: '0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A', priceUsd8: 1n }
  // The names as the two chains' lists spell them today.
  const base = [
    ['AAPL', 'Apple Inc.'],
    ['AMZN', 'Amazon.com Inc.'],
    ['GOOGL', 'Alphabet Inc.'],
    ['META', 'Meta Platforms Inc.'],
    ['MSFT', 'Microsoft Corporation'],
    ['NVDA', 'NVIDIA Corporation'],
    ['TSLA', 'Tesla Inc.'],
    ['MSTR', 'Strategy Inc.'],
  ].map(([ticker, name]) => stock('Base', ticker ?? '', name ?? ''))
  const bnb = [
    ['AAPLB', 'Apple'],
    ['AMZNB', 'Amazon'],
    ['GOOGLB', 'Alphabet'],
    ['METAB', 'Meta Platforms'],
    ['MSFTB', 'Microsoft'],
    ['NVDAB', 'NVIDIA Corp'],
    ['TSLAB', 'Tesla, Inc.'],
    ['SPYB', 'SPY'],
  ].map(([ticker, name]) => stock('BNB Chain', ticker ?? '', name ?? ''))

  it('puts the same company on both chains side by side, whichever list came first', () => {
    for (const lists of [[...base, ...bnb], [...bnb, ...base]]) {
      const sorted = sortStocks(lists).map((entry) => entry.ticker)
      for (const [a, b] of [['AAPL', 'AAPLB'], ['AMZN', 'AMZNB'], ['GOOGL', 'GOOGLB'], ['META', 'METAB'], ['MSFT', 'MSFTB'], ['NVDA', 'NVDAB'], ['TSLA', 'TSLAB']] as const) {
        expect(Math.abs(sorted.indexOf(a) - sorted.indexOf(b))).toBe(1)
      }
    }
  })

  it('sorts by company name, ignoring case, and gives neither chain the first place', () => {
    const sorted = sortStocks([...base, ...bnb])
    const names = sorted.map((entry) => entry.name)
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })))
    expect(sorted[0]?.name).toBe('Alphabet')
    expect(new Set(sorted.slice(0, 6).map((entry) => entry.chain)).size).toBe(2)
  })

  it('breaks a tie of names by chain name, then by ticker, and leaves its input alone', () => {
    const tied = [stock('BNB Chain', 'XB', 'Same Co'), stock('Base', 'X', 'Same Co'), stock('Base', 'A', 'Same Co')]
    const before = tied.map((entry) => entry.id)
    expect(sortStocks(tied).map((entry) => entry.id)).toEqual(['Base:A', 'Base:X', 'BNB Chain:XB'])
    expect(tied.map((entry) => entry.id)).toEqual(before)
  })
})
