// Not covered here: the screens themselves, a real wallet, the BNB server or a live node. These tests prove the
// pure parts of the BNB Chain send page: how BNB's stock list becomes the page's list (and how a token's price
// becomes a share's), the BNB limits and every sentence the page adds, the words for each answer of the balance
// check, the label and state of every step in the progress list, and what a stopped run tells the sender.
import type { SendStep } from '@moi/bnb/client/send'
import { describe, expect, it } from 'vitest'
import { LEAST_GAS_BNB, bnbAfford, type BnbAffordance, type BnbBalances } from '../src/lib/bnbAfford.ts'
import * as words from '../src/lib/bnbSendWords.ts'
import {
  BNB_AFFORD_WORDS,
  BNB_GUIDE_LINES,
  BNB_RECOVERY_WORDS,
  BNB_TERMS_WORDS,
  applyBnbStep,
  bnbHoldsWords,
  bnbRowLabel,
  bnbStopWords,
  boughtStockHeld,
  failBnbSheet,
  markBnbSent,
  newBnbSheet,
  wrapStepState,
  type BnbSheet,
} from '../src/lib/bnbSendWords.ts'
import { BNB_LIMITS, BASE_LIMITS, WAITS, checkBnbTerms, checkTerms, waitsWithin } from '../src/lib/sendTerms.ts'
import { TERMS_WORDS } from '../src/lib/sendWords.ts'
import { BNB_CHAIN, STOCK_SOURCES, pricePerShare8, readStockReply, sortStocks, type StockChoice, type StockSource } from '../src/lib/stockFeed.ts'

const bnbSource: StockSource = { chain: 'BNB Chain', chainId: BNB_CHAIN, path: '/api/stocks' }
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
      ['BNB Chain', 56, '/api/stocks'],
    ])
    const ids = [
      ...(readStockReply(list([nvda, { ...nvda, symbol: 'TSLAB' }]), bnbSource) ?? []),
      ...(readStockReply({ kind: 'stocks', stocks: [{ ticker: 'NVDAB', name: 'NVIDIA', symbol: 'NVDAc', token: nvda.address, priceUsd8: '1' }] }, baseSource) ?? []),
    ].map((stock) => stock.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('the limits and words of each chain', () => {
  it('holds a BNB gift to $1 up to $100, for one friend', () => {
    expect(BNB_LIMITS).toEqual({ least: 1_000_000n, most: 100_000_000n })
    expect(checkBnbTerms(undefined)).toEqual({ ok: false, problem: 'no_amount' })
    expect(checkBnbTerms(0n)).toEqual({ ok: false, problem: 'too_little' })
    expect(checkBnbTerms(999_999n)).toEqual({ ok: false, problem: 'too_little' })
    expect(checkBnbTerms(1_000_000n)).toEqual({ ok: true, total: 1_000_000n, people: 1, each: 1_000_000n })
    expect(checkBnbTerms(100_000_000n)).toEqual({ ok: true, total: 100_000_000n, people: 1, each: 100_000_000n })
    expect(checkBnbTerms(100_000_001n)).toEqual({ ok: false, problem: 'over_friend_limit' })
    expect(checkBnbTerms(1_000_000_000n)).toEqual({ ok: false, problem: 'over_friend_limit' })
  })

  it('says the BNB limit in BNB words, and keeps every other sentence the same as Base', () => {
    expect(BNB_TERMS_WORDS.over_friend_limit).toBe('You can pay up to $100 for a gift on BNB Chain.')
    expect(BNB_TERMS_WORDS.no_amount).toBe(TERMS_WORDS.no_amount)
    expect(BNB_TERMS_WORDS.too_little).toBe(TERMS_WORDS.too_little)
  })

  it('leaves Base exactly as it was: its limits, its sentence and its drops', () => {
    expect(BASE_LIMITS).toMatchObject({ least: 1_000_000n, friendMost: 100_000_000n, dropMost: 1_000_000_000n, mostPeople: 500 })
    expect(TERMS_WORDS.over_friend_limit).toBe('You can pay up to $100 for a gift to one friend.')
    expect(checkTerms(100_000_001n, 1)).toEqual({ ok: false, problem: 'over_friend_limit' })
    expect(checkTerms(500_000_000n, 10)).toMatchObject({ ok: true, people: 10, each: 50_000_000n })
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
    expect(words.BNB_NO_GROUP_WORDS).toBe('Drops are on Base only for now.')
    expect(words.BNB_NO_PRICE_WORDS).toBe('No price right now')
    expect(words.BNB_WALLET_WORDS).toBe('The wallet that pays. It needs USDT on BNB Chain, 5 cents more for the gift wrap, and a little BNB for the network fee.')
    expect(words.BNB_WRAP_ROW).toEqual({ label: 'Gift wrap', value: '5 cents, paid by you' })
    expect(words.BNB_SEND_WORDS).toBe('Send it')
    expect(words.usdtText('$25')).toBe('$25 in USDT')
    expect(words.BNB_WRAP_FAILED_WORDS).toBe('Your link is saved, but the gift wrap did not go through yet. Your friend can open the gift once it is wrapped.')
    expect(words.BNB_TRY_WRAP_WORDS).toBe('Try the wrap again')
    expect(words.BNB_FINISH_WRAP_WORDS).toBe('Finish the gift wrap')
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

  it('writes the card line without ever saying the gift comes back by itself', () => {
    const line = bnbHoldsWords('0.0346 shares of NVIDIA Corp', 'Friday 25 December 2026')
    const sentence = `${line.before}${line.link}${line.after}`
    expect(sentence).toBe('It holds 0.0346 shares of NVIDIA Corp. If nobody opens it by Friday 25 December 2026, you can take it back from Your gifts.')
    expect(sentence).not.toMatch(/by itself/i)
  })

  it('tells a BNB sender where to take the shares back, and a Base passkey wallet that it works on Base only', () => {
    const wait = words.BNB_WAIT_WORDS
    expect(`${wait.before}${wait.link}${wait.after}`).toBe('If nobody opens the gift in that time, you can take the shares back from Your gifts.')
    expect(words.BNB_BASE_ONLY_WORDS).toBe('This wallet works on Base only. Use another wallet for BNB Chain.')
  })

  it('has no em-dash and no promise of a return by itself anywhere in its sentences', () => {
    const strings: string[] = []
    const collect = (value: unknown) => {
      if (typeof value === 'string') strings.push(value)
      else if (Array.isArray(value)) value.forEach(collect)
      else if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect)
    }
    collect(words)
    expect(strings.length).toBeGreaterThan(20)
    for (const text of strings) {
      expect(text).not.toContain(EM_DASH)
      expect(text).not.toMatch(/by itself/i)
    }
  })
})

describe('the answers of the balance check', () => {
  const E18 = 10n ** 18n
  const GIFT = 5n * E18
  const FEE = 5n * 10n ** 16n
  const held = (patch: Partial<BnbBalances> = {}): BnbBalances => ({ usdt: GIFT, u: FEE, usd1: 0n, usdc: 0n, bnb: LEAST_GAS_BNB, ...patch })
  const nothing: BnbBalances = { usdt: 0n, u: 0n, usd1: 0n, usdc: 0n, bnb: 0n }

  it('has words for every answer but ok, and only those', () => {
    expect(Object.keys(BNB_AFFORD_WORDS).sort()).toEqual(['short_gas', 'short_money', 'short_wrap'])
  })

  it('says each shortfall in its own words', () => {
    expect(BNB_AFFORD_WORDS.short_money).toBe('This wallet holds less USDT on BNB Chain than the gift. Add USDT on BNB Chain and check again.')
    expect(BNB_AFFORD_WORDS.short_wrap).toBe('After the gift, this wallet needs 5 cents more for the gift wrap, in USDT, USDC, U or USD1 on BNB Chain.')
    expect(BNB_AFFORD_WORDS.short_gas).toBe('This wallet needs a little BNB for the network fee, about 0.0005 BNB.')
    expect(words.BNB_NO_BALANCES_WORDS).toBe('Moi could not read your balances on BNB Chain just now. Try again in a minute.')
  })

  it('finds the words that match what bnbAfford answers, for each shortfall in the order it checks', () => {
    const cases: [BnbBalances, BnbAffordance, string][] = [
      [nothing, 'short_money', 'This wallet holds less USDT on BNB Chain than the gift.'],
      [held({ u: 0n, usdt: GIFT }), 'short_wrap', 'After the gift, this wallet needs 5 cents more for the gift wrap'],
      [held({ bnb: 0n }), 'short_gas', 'This wallet needs a little BNB for the network fee'],
    ]
    for (const [balances, expected, start] of cases) {
      const answer = bnbAfford(balances, GIFT)
      expect(answer).toBe(expected)
      expect(answer === 'ok' ? '' : BNB_AFFORD_WORDS[answer]).toContain(start)
    }
    expect(bnbAfford(held(), GIFT)).toBe('ok')
  })
})

describe('the progress list', () => {
  const naming = { name: 'NVIDIA Corp', dollars: '$25' }
  const label = (id: Parameters<typeof bnbRowLabel>[0]['id'], coin: string | null = null) => bnbRowLabel({ id, coin }, naming)
  const tx = { to: '0x0000000000000000000000000000000000000001', data: '0x', value: 0n } as const
  const fee = { symbol: 'USDT', amount: '0.05' }
  const pending = { senderAddress: '0x0000000000000000000000000000000000000001', claimKey: '0x01', sealedNote: '0x', createdAt: 1, landsBefore: 2 } as const
  const steps = {
    quote: { kind: 'quote' },
    approveUsdt: { kind: 'approve-usdt', tx, allow: { amount: '25', symbol: 'USDT' } },
    swap: { kind: 'swap', tx },
    approveVault: { kind: 'approve-vault', tx, allow: { amount: '0.13793103448275862', symbol: 'NVDAon' } },
    keyPending: { kind: 'key-pending', pending },
    create: { kind: 'create', tx },
    linkReady: { kind: 'link-ready', giftId: 14n, link: 'https://moi.example/g/14#key' },
    pay: { kind: 'wrap', stage: 'pay', fee },
    permit2: { kind: 'approve-permit2', tx, allow: { amount: '0.05', symbol: 'USDT' } },
    settling: { kind: 'wrap', stage: 'settling', fee },
    done: { kind: 'done', giftId: 14n, link: 'https://moi.example/g/14#key', wrapTxHash: '0x01' },
  } as const satisfies Record<string, SendStep>

  const play = (sheet: BnbSheet, ...played: SendStep[]) => played.reduce(applyBnbStep, sheet)
  const states = (sheet: BnbSheet) => sheet.rows.map((entry) => `${entry.id}:${entry.state}`)
  const toLink = [steps.quote, steps.swap, steps.approveVault, steps.keyPending, steps.create, steps.linkReady]

  it('names every line as the sender reads it', () => {
    expect(label('quote')).toBe('Pricing the gift')
    expect(label('approve-usdt')).toBe('Let the swap use $25 of USDT')
    expect(label('swap')).toBe('Buy NVIDIA Corp')
    expect(label('approve-vault')).toBe('Let the vault take the shares')
    expect(label('create')).toBe('Lock the gift in the vault')
    expect(label('wrap', 'U')).toBe('Gift wrap, 5 cents in U')
    expect(label('approve-permit2', 'USDT')).toBe('Let the gift wrap take 5 cents of USDT')
  })

  it('starts with the four lines every gift needs, all waiting', () => {
    expect(states(newBnbSheet())).toEqual(['quote:waiting', 'swap:waiting', 'approve-vault:waiting', 'create:waiting'])
  })

  it('moves a line to the wallet as the core asks for it, and ends the line before it', () => {
    let sheet = play(newBnbSheet(), steps.quote)
    expect(states(sheet)).toEqual(['quote:working', 'swap:waiting', 'approve-vault:waiting', 'create:waiting'])
    sheet = play(sheet, steps.swap)
    expect(states(sheet)).toEqual(['quote:done', 'swap:in_wallet', 'approve-vault:waiting', 'create:waiting'])
    expect(sheet.current).toBe('swap')
  })

  it('adds the USDT approval ahead of the swap only when the core asks for it', () => {
    const sheet = play(newBnbSheet(), steps.quote, steps.approveUsdt)
    expect(states(sheet)).toEqual(['quote:done', 'approve-usdt:in_wallet', 'swap:waiting', 'approve-vault:waiting', 'create:waiting'])
  })

  it('draws no line for the saved key or the ready link, and ends the line before them', () => {
    const sheet = play(newBnbSheet(), steps.quote, steps.swap, steps.approveVault, steps.keyPending)
    expect(states(sheet)).toEqual(['quote:done', 'swap:done', 'approve-vault:done', 'create:waiting'])
    expect(sheet.current).toBeNull()
    const later = play(sheet, steps.create, steps.linkReady)
    expect(states(later)).toEqual(['quote:done', 'swap:done', 'approve-vault:done', 'create:done'])
  })

  it('draws the wrap with its coin once the core names it, then settling, then done', () => {
    const paying = play(newBnbSheet(), ...toLink, steps.pay)
    expect(states(paying).at(-1)).toBe('wrap:in_wallet')
    expect(paying.rows.at(-1)?.coin).toBe('USDT')
    const settling = play(paying, steps.settling)
    expect(states(settling).at(-1)).toBe('wrap:confirming')
    expect(states(play(settling, steps.done)).at(-1)).toBe('wrap:done')
  })

  it('puts the Permit2 approval ahead of the wrap, which waits for it and is then asked again', () => {
    const approving = play(newBnbSheet(), ...toLink, steps.pay, steps.permit2)
    expect(states(approving).slice(-2)).toEqual(['approve-permit2:in_wallet', 'wrap:waiting'])
    expect(approving.rows.find((entry) => entry.id === 'approve-permit2')?.coin).toBe('USDT')
    const again = play(approving, steps.pay)
    expect(states(again).slice(-2)).toEqual(['approve-permit2:done', 'wrap:in_wallet'])
  })

  it('shows the transaction as on its way, with its hash, once the wallet has sent it', () => {
    const sheet = markBnbSent(play(newBnbSheet(), steps.quote, steps.swap), '0xabc')
    expect(sheet.rows.find((entry) => entry.id === 'swap')).toMatchObject({ state: 'confirming', hash: '0xabc' })
    expect(sheet.rows.find((entry) => entry.id === 'quote')?.hash).toBeNull()
  })

  it('keeps the exact amount an approval asks the wallet to allow, on the three approval lines only', () => {
    const asked = (sheet: BnbSheet, id: string) => sheet.rows.find((entry) => entry.id === id)?.allow
    const usdt = play(newBnbSheet(), steps.quote, steps.approveUsdt)
    expect(asked(usdt, 'approve-usdt')).toEqual({ amount: '25', symbol: 'USDT' })
    const vault = play(newBnbSheet(), steps.quote, steps.swap, steps.approveVault)
    expect(asked(vault, 'approve-vault')).toEqual({ amount: '0.13793103448275862', symbol: 'NVDAon' })
    const permit2 = play(newBnbSheet(), ...toLink, steps.pay, steps.permit2)
    expect(asked(permit2, 'approve-permit2')).toEqual({ amount: '0.05', symbol: 'USDT' })
    const withAllow = (sheet: BnbSheet) => sheet.rows.filter((entry) => entry.allow !== null).map((entry) => entry.id)
    expect(withAllow(usdt)).toEqual(['approve-usdt'])
    expect(withAllow(vault)).toEqual(['approve-vault'])
    expect(withAllow(permit2)).toEqual(['approve-vault', 'approve-permit2'])
    expect(newBnbSheet().rows.every((entry) => entry.allow === null)).toBe(true)
    expect(play(newBnbSheet(), steps.quote, steps.swap).rows.every((entry) => entry.allow === null)).toBe(true)
  })

  it('keeps that amount once the transaction is on its way and once the line is done', () => {
    const sent = markBnbSent(play(newBnbSheet(), steps.quote, steps.swap, steps.approveVault), '0xabc')
    expect(sent.rows.find((entry) => entry.id === 'approve-vault')).toMatchObject({ state: 'confirming', hash: '0xabc', allow: { amount: '0.13793103448275862', symbol: 'NVDAon' } })
    const onward = play(sent, steps.keyPending)
    expect(onward.rows.find((entry) => entry.id === 'approve-vault')).toMatchObject({ state: 'done', allow: { amount: '0.13793103448275862', symbol: 'NVDAon' } })
    const again = play(newBnbSheet(), ...toLink, steps.pay, steps.permit2, steps.pay)
    expect(again.rows.find((entry) => entry.id === 'approve-permit2')).toMatchObject({ state: 'done', allow: { amount: '0.05', symbol: 'USDT' } })
  })

  it('marks the line being worked on as failed when the run stops, or the next waiting one', () => {
    const midway = play(newBnbSheet(), steps.quote, steps.swap, steps.approveVault)
    expect(states(failBnbSheet(midway))).toEqual(['quote:done', 'swap:done', 'approve-vault:failed', 'create:waiting'])
    const afterKey = play(midway, steps.keyPending)
    expect(states(failBnbSheet(afterKey))).toEqual(['quote:done', 'swap:done', 'approve-vault:done', 'create:failed'])
    expect(states(failBnbSheet(newBnbSheet()))[0]).toBe('quote:failed')
  })

  it('tells a wrap in the wallet from one being settled', () => {
    expect(wrapStepState(steps.pay)).toBe('in_wallet')
    expect(wrapStepState(steps.permit2)).toBe('in_wallet')
    expect(wrapStepState(steps.settling)).toBe('confirming')
  })
})

describe('a run that stopped', () => {
  // The core's own sentences for what the sender holds, as it words them at each point of a send.
  const NOTHING = 'Nothing was spent.'
  const ROUTER = 'Your 5 USDT is still in your wallet. The trading router may spend exactly that amount of it.'
  const BOUGHT = 'The 0.0346 NVDAB you bought is in your wallet 0x34F7a661160780Ce1346e6D7B96D2bE244590899. No gift was made.'
  const VAULT_MAY = 'The 0.0346 NVDAB you bought is in your wallet 0x34F7a661160780Ce1346e6D7B96D2bE244590899. The Moi vault may take exactly that amount, and no gift was made.'
  const LOCKED = 'Gift 14 holds your 0.0346 NVDAB in the Moi vault. As its sender you can take it back after it expires on 2026-12-25.'
  const NOTHING_PAID = 'Nothing was paid.'

  it('says the stock is still in the wallet only once the stock was bought', () => {
    for (const stillHeld of [BOUGHT, VAULT_MAY]) expect(boughtStockHeld({ stillHeld })).toBe(true)
    for (const stillHeld of [NOTHING, ROUTER, LOCKED, NOTHING_PAID, '']) expect(boughtStockHeld({ stillHeld })).toBe(false)
  })

  it('shows the core message, and adds what is held only when stock was bought', () => {
    const swapShort = { code: 'swap_short', message: 'The trade delivered 0.03 NVDAB, below its minimum.', stillHeld: BOUGHT } as const
    expect(bnbStopWords(swapShort)).toEqual({ happened: 'The trade delivered 0.03 NVDAB, below its minimum.', holding: 'Nothing was lost: what you bought is still in your wallet.' })
    const declined = { code: 'declined', message: 'You declined it in your wallet.', stillHeld: NOTHING } as const
    expect(bnbStopWords(declined)).toEqual({ happened: 'You declined it in your wallet.', holding: '' })
  })

  it('says each answer for a saved key in the words it was given', () => {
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
