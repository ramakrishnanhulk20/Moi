// Not covered here: a real BNB Chain node, a real wallet or a real browser. The chain is a stand-in that answers
// what the vault's getGift would, so these tests prove this site's part of the BNB side of the sent list: that
// one gift is one row whichever place names it, that the BNB vault's own state numbers are read (Refunded is 3
// there, never Base's "declined"), what each state says in words, and that taking a gift back sends the plain
// refund(giftId) with nothing after it. Whether the vault really honours that call is the BNB vault's own tests.
import { carriesBuilderCode } from '@moi/base/builderCode'
import { giftVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import type { Gift as BnbGift } from '@moi/bnb/vault'
import { decodeFunctionData, encodeErrorResult, encodeFunctionData, getAddress, type Address, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { BNB_VAULT } from '../src/lib/bnbChain.ts'
import { bnbRevertName, bnbStateOf, readBnbSentGifts, waitBnbMined, type BnbSentReader, type BnbSentReadings } from '../src/lib/bnbSentRead.ts'
import type { OldBnbGifts } from '../src/lib/oldBnbGifts.ts'
import type { MakingGift, SentGift } from '../src/lib/sentGifts.ts'
import { endedAccordingTo, mergeSentSources, type ChainReading } from '../src/lib/sentRead.ts'
import { BNB_SENT_WORDS, BNB_TAKE_BACK_WORDS, bnbFactsLine, bnbSentChip, bnbSentStanding, sentChip, TAKE_BACK_WORDS } from '../src/lib/sentWords.ts'
import { bnbFinalOf, bnbRefundCall, bnbTakeBackWay, refundCall } from '../src/lib/takeBack.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const OTHER = getAddress('0x1111111111111111111111111111111111111111')
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const KEY_A: Hex = `0x${'a1'.repeat(32)}`
const KEY_B: Hex = `0x${'b2'.repeat(32)}`
const KEY_C: Hex = `0x${'c3'.repeat(32)}`
const NOW = 1_800_000_000n
const EXPIRY = 1_800_604_800n
// The long dash the house rules ban, built from its code so this file never holds one.
const LONG_DASH = String.fromCharCode(8212)

const sent = (patch: Partial<SentGift> = {}): SentGift => ({
  chainId: 56,
  giftId: '14',
  sender: SENDER,
  claimKey: KEY_A,
  ticker: 'NVDAB',
  name: 'NVIDIA',
  usdcIn: '25000000',
  people: 1,
  madeAt: 1_799_000_000,
  final: null,
  ...patch,
})

const making = (patch: Partial<MakingGift> = {}): MakingGift => ({
  chainId: 56,
  sender: SENDER,
  claimKey: KEY_B,
  firstId: '1',
  stock: STOCK,
  ticker: 'NVDAB',
  name: 'NVIDIA',
  usdcIn: '25000000',
  people: 1,
  expiry: String(EXPIRY),
  note: '0x',
  madeAt: 1_799_000_000,
  stage: 'started',
  stoppedAt: null,
  ...patch,
})

const NO_OLD: OldBnbGifts = { making: [], sent: [] }

// The record the first BNB site leaves: no dollar figure and no stock name.
const oldSent = (patch: Partial<SentGift> = {}): SentGift => sent({ giftId: '2', claimKey: KEY_C, ticker: 'TSLAB', name: '', usdcIn: '0', madeAt: 1_798_000_000, ...patch })

describe('one gift is one row, whichever place names it', () => {
  it('lists a gift once when this browser and the first BNB site both hold it, and this browser wins', () => {
    const mine = sent({ giftId: '2', usdcIn: '5000000' })
    const list = mergeSentSources([mine], [], { making: [], sent: [oldSent()] })
    expect(list.gifts).toEqual([{ sent: mine, fromOldSite: false }])
  })

  it("keeps a gift only the first BNB site knows, marked as that site's", () => {
    const old = oldSent()
    expect(mergeSentSources([sent()], [], { making: [], sent: [old] }).gifts.map(({ sent: gift, fromOldSite }) => [gift.giftId, fromOldSite])).toEqual([
      ['14', false],
      ['2', true],
    ])
  })

  it('tells chains apart: the same gift number on Base and BNB Chain is two gifts', () => {
    const base = sent({ chainId: 8453, giftId: '14', claimKey: KEY_B })
    const list = mergeSentSources([sent(), base], [], NO_OLD)
    expect(list.gifts.map(({ sent: gift }) => gift.chainId).sort()).toEqual([56, 8453])
  })

  it('lists a gift once when the first site holds it twice', () => {
    const list = mergeSentSources([], [], { making: [], sent: [oldSent(), oldSent({ madeAt: 1_798_000_001 })] })
    expect(list.gifts).toHaveLength(1)
  })

  it('puts the newest first across every source, and breaks a tie on the later gift number', () => {
    const list = mergeSentSources([sent({ giftId: '14', madeAt: 1_799_000_000 }), sent({ giftId: '9', madeAt: 1_799_000_000, claimKey: KEY_B })], [], {
      making: [],
      sent: [oldSent({ giftId: '3', madeAt: 1_799_500_000 }), oldSent({ giftId: '2', madeAt: 1_700_000_000, claimKey: KEY_A })],
    })
    expect(list.gifts.map(({ sent: gift }) => gift.giftId)).toEqual(['3', '14', '9', '2'])
  })

  it('tells gifts still being made apart by claim key, whichever place holds the key and however it is cased', () => {
    const here = making({ claimKey: KEY_B })
    const there = making({ claimKey: KEY_B.toUpperCase().replace('0X', '0x') as Hex })
    const other = making({ claimKey: KEY_C })
    expect(mergeSentSources([], [here], { making: [there, other], sent: [] }).unfinished).toEqual([here, other])
  })

  it('does not call a key unfinished when its gift is already on the list', () => {
    const list = mergeSentSources([sent({ claimKey: KEY_A })], [making({ claimKey: KEY_A })], { making: [making({ claimKey: KEY_A }), making({ claimKey: KEY_C })], sent: [] })
    expect(list.unfinished.map((entry) => entry.claimKey)).toEqual([KEY_C])
  })

  it('answers an empty list when nothing is kept anywhere', () => {
    expect(mergeSentSources([], [], NO_OLD)).toEqual({ gifts: [], unfinished: [] })
  })
})

// A getGift answer as the vault gives it, before this site reads the state number.
const rawGift = (patch: Partial<{ state: number; sender: Address; expiry: bigint }> = {}) => ({
  token: STOCK,
  sender: patch.sender ?? SENDER,
  claimKey: OTHER,
  expiry: patch.expiry ?? EXPIRY,
  state: patch.state ?? 1,
  amount: 5n * 10n ** 18n,
  sealedNote: '0x' as Hex,
})

function standIn(replies: readonly unknown[], mode: 'works' | 'block_fails' | 'multicall_fails' = 'works') {
  const asked: { blockNumber: unknown; allowFailure: unknown; contracts: readonly { address: unknown; abi: unknown; functionName: unknown; args: unknown }[] }[] = []
  const reader = {
    getBlock: async () => {
      if (mode === 'block_fails') throw new Error('down')
      return { number: 777n, timestamp: NOW }
    },
    multicall: async (request: (typeof asked)[number]) => {
      if (mode === 'multicall_fails') throw new Error('down')
      asked.push(request)
      return replies
    },
  } as unknown as BnbSentReader
  return { reader, asked }
}

describe('reading BNB Chain gifts with the BNB vault', () => {
  it('asks the BNB vault for getGift on every gift, in one request, as of one block', async () => {
    const { reader, asked } = standIn([
      { status: 'success', result: rawGift() },
      { status: 'success', result: rawGift() },
    ])
    const read = await readBnbSentGifts([1n, 2n], reader)
    expect(asked).toHaveLength(1)
    expect(asked[0]?.blockNumber).toBe(777n)
    expect(asked[0]?.allowFailure).toBe(true)
    expect(asked[0]?.contracts.map((call) => [call.address, call.functionName, call.args])).toEqual([
      [BNB_VAULT, 'getGift', [1n]],
      [BNB_VAULT, 'getGift', [2n]],
    ])
    expect(asked[0]?.contracts.every((call) => call.abi === giftVaultAbi)).toBe(true)
    expect(read?.vault).toBe(BNB_VAULT)
    expect(read?.chainNow).toBe(NOW)
    expect([...(read?.byId.keys() ?? [])]).toEqual(['1', '2'])
  })

  it("reads the BNB vault's state numbers: 1 open, 2 claimed, 3 refunded", async () => {
    const { reader } = standIn([0, 1, 2, 3].map((state) => ({ status: 'success', result: rawGift({ state }) })))
    const read = await readBnbSentGifts([10n, 11n, 12n, 13n], reader)
    expect([...(read?.byId.values() ?? [])].map((gift) => gift.state)).toEqual(['None', 'Open', 'Claimed', 'Refunded'])
  })

  it('reads 3 as taken back, never as declined', () => {
    expect(bnbStateOf(3)).toBe('Refunded')
    expect(bnbFinalOf({ state: bnbStateOf(3) ?? 'None' })).toBe('refunded')
    expect(bnbFinalOf({ state: 'Claimed' })).toBe('claimed')
    expect(bnbFinalOf({ state: 'Open' })).toBeNull()
    expect(bnbFinalOf({ state: 'None' })).toBeNull()
  })

  it.each([4, 5, -1, 1.5, '3', null, undefined])('does not know %s as a state', (raw) => {
    expect(bnbStateOf(raw)).toBeUndefined()
  })

  it('leaves out a gift whose read failed or whose state is not one it knows, and keeps the rest', async () => {
    const { reader } = standIn([
      { status: 'failure', error: new Error('no') },
      { status: 'success', result: rawGift({ state: 5 }) },
      { status: 'success', result: rawGift({ state: 3 }) },
    ])
    const read = await readBnbSentGifts([1n, 2n, 3n], reader)
    expect([...(read?.byId.keys() ?? [])]).toEqual(['3'])
  })

  it('answers nothing when the chain does not answer, rather than a list of empty gifts', async () => {
    expect(await readBnbSentGifts([1n], standIn([], 'block_fails').reader)).toBeUndefined()
    expect(await readBnbSentGifts([1n], standIn([], 'multicall_fails').reader)).toBeUndefined()
  })

  it("says a saved gift ended by the BNB vault's own word, and only for the sender's own gift", () => {
    const names: readonly BnbGift['state'][] = ['None', 'Open', 'Claimed', 'Refunded']
    const readings = (state: number, sender: Address = SENDER): ChainReading => {
      const gift: BnbGift = { ...rawGift({ state, sender }), state: names[state] ?? 'None' }
      const byId: BnbSentReadings['byId'] = new Map([['14', gift]])
      return { chain: 'bnb', readings: { vault: BNB_VAULT, chainNow: NOW, byId } }
    }
    expect(endedAccordingTo(sent(), readings(3))).toBe('refunded')
    expect(endedAccordingTo(sent(), readings(2))).toBe('claimed')
    expect(endedAccordingTo(sent(), readings(1))).toBeNull()
    expect(endedAccordingTo(sent(), readings(3, OTHER))).toBeNull()
    expect(endedAccordingTo(sent({ giftId: '99' }), readings(3))).toBeNull()
    expect(endedAccordingTo(sent(), 'silent')).toBeNull()
    expect(endedAccordingTo(sent(), undefined)).toBeNull()
  })

  it('never ends a gift of the version 3 BNB vault, or of Base, by what the first BNB vault says of the same number', () => {
    const byId: BnbSentReadings['byId'] = new Map([['14', { ...rawGift({ state: 3 }), state: 'Refunded' }]])
    const first: ChainReading = { chain: 'bnb', readings: { vault: BNB_VAULT, chainNow: NOW, byId } }
    const v3 = currentVaultOn(56)?.address
    if (v3 === undefined) throw new Error('The vault list has no version 3 BNB vault.')
    expect(endedAccordingTo(sent({ vault: BNB_VAULT }), first)).toBe('refunded')
    expect(endedAccordingTo(sent({ vault: v3 }), first)).toBeNull()
    expect(endedAccordingTo(sent({ chainId: 8453 }), first)).toBeNull()
    expect(endedAccordingTo(sent(), { chain: 'bnb', readings: { vault: v3, chainNow: NOW, byId } })).toBeNull()
  })

  it('lists the same gift number of the first and the version 3 BNB vault as two gifts', () => {
    const v3 = currentVaultOn(56)?.address
    if (v3 === undefined) throw new Error('The vault list has no version 3 BNB vault.')
    const list = mergeSentSources([sent({ vault: v3, claimKey: KEY_B })], [], { making: [], sent: [oldSent({ giftId: '14' })] })
    expect(list.gifts.map(({ sent: gift, fromOldSite }) => [gift.vault, fromOldSite])).toEqual([
      [v3, false],
      [undefined, true],
    ])
  })
})

describe('what a BNB Chain row says', () => {
  const open = { state: 'Open', expiry: EXPIRY } as const

  it.each<[string, Pick<BnbGift, 'state' | 'expiry'>, bigint, string, string, string]>([
    ['an open gift with time left', open, NOW, 'waiting', 'Waiting to be opened', 'waiting'],
    ['an open gift the second before its time', open, EXPIRY - 1n, 'waiting', 'Waiting to be opened', 'waiting'],
    ['an open gift at its very second of expiry', open, EXPIRY, 'ran_out', 'Ran out', 'over'],
    ['an open gift well past its time', open, EXPIRY + 9_999n, 'ran_out', 'Ran out', 'over'],
    ['a gift that was opened', { state: 'Claimed', expiry: EXPIRY }, NOW, 'opened', 'Opened', 'opened'],
    ['a gift opened and then past its time', { state: 'Claimed', expiry: EXPIRY }, EXPIRY + 5n, 'opened', 'Opened', 'opened'],
    ['a gift taken back', { state: 'Refunded', expiry: EXPIRY }, EXPIRY + 5n, 'back', 'Returned to you', 'back'],
    ['a gift the vault has never heard of', { state: 'None', expiry: 0n }, NOW, 'missing', 'Not on the chain', 'over'],
  ])('labels %s', (_, gift, at, standing, text, tone) => {
    expect(bnbSentStanding(gift, at)).toBe(standing)
    expect(bnbSentChip(gift, at)).toEqual({ text, tone })
  })

  it('uses the chip Base uses for a gift that ran out and the one it uses for an opened gift', () => {
    const base = { state: 1, opensAt: 0n, expiry: EXPIRY, slots: 1, claimed: 0 }
    expect(bnbSentChip(open, EXPIRY)).toEqual(sentChip(base, EXPIRY))
    expect(bnbSentChip({ state: 'Claimed', expiry: EXPIRY }, NOW)).toEqual(sentChip({ ...base, state: 2, claimed: 1 }, NOW))
  })

  it('says the lines the order gives, word for word', () => {
    expect(BNB_SENT_WORDS.waits('4 July 2027')).toBe('Waits until 4 July 2027. After that you can take it back here.')
    expect(BNB_SENT_WORDS.ranOut).toBe('It ran out of time. Take it back to the wallet that sent it.')
    expect(Object.keys(BNB_SENT_WORDS).sort()).toEqual(['oldSite', 'ranOut', 'waits'])
    expect(BNB_TAKE_BACK_WORDS).toEqual({
      offer: 'Take it back',
      ask: 'This gift ran out of time. Take the shares back to the wallet that sent them? Your wallet pays a small BNB network fee.',
      yes: 'Yes, take it back',
    })
  })

  it('writes the facts line with the dollars, and says where an old-site gift came from in their place', () => {
    expect(bnbFactsLine('25000000', '4 July 2026', 'BNB Chain')).toBe('$25 for one friend · sent 4 July 2026 on BNB Chain')
    expect(bnbFactsLine('5500000', '4 July 2026', 'BNB Chain')).toBe('$5.50 for one friend · sent 4 July 2026 on BNB Chain')
    expect(bnbFactsLine('0', '4 July 2026', 'BNB Chain')).toBe('For one friend · sent 4 July 2026 from the old Moi site on BNB Chain')
  })

  it('never says a gift comes back by itself, on BNB Chain where it does not, and never uses a long dash', () => {
    const everything = [
      BNB_SENT_WORDS.waits('4 July 2026'),
      BNB_SENT_WORDS.ranOut,
      BNB_SENT_WORDS.oldSite,
      ...Object.values(BNB_TAKE_BACK_WORDS),
      bnbFactsLine('25000000', '4 July 2026', 'BNB Chain'),
      bnbFactsLine('0', '4 July 2026', 'BNB Chain'),
      ...['Open', 'Claimed', 'Refunded', 'None'].flatMap((state) => [NOW, EXPIRY].map((at) => bnbSentChip({ state: state as BnbGift['state'], expiry: EXPIRY }, at).text)),
    ].join('\n')
    expect(everything).not.toMatch(/by itself/i)
    expect(everything).not.toContain(LONG_DASH)
  })

  it('keeps the words Base rows use, and never promises a day', () => {
    expect(TAKE_BACK_WORDS.refund.offer).toBe('Bring it back now')
    expect(TAKE_BACK_WORDS.refund.ask).toContain('by itself')
    expect(TAKE_BACK_WORDS.refund.ask).not.toContain('within a day')
    expect(TAKE_BACK_WORDS.refund.yes).toBe('Bring it back now')
  })
})

describe('taking a BNB Chain gift back', () => {
  it('offers refund only for an open gift past its time, and nothing before it', () => {
    expect(bnbTakeBackWay({ state: 'Open', expiry: EXPIRY }, EXPIRY - 1n)).toBeNull()
    expect(bnbTakeBackWay({ state: 'Open', expiry: EXPIRY }, EXPIRY)).toBe('refund')
    expect(bnbTakeBackWay({ state: 'Open', expiry: EXPIRY }, EXPIRY + 1n)).toBe('refund')
    for (const state of ['None', 'Claimed', 'Refunded'] as const) expect(bnbTakeBackWay({ state, expiry: EXPIRY }, EXPIRY + 1n)).toBeNull()
  })

  it('sends exactly refund(giftId) to the BNB vault, with nothing after it', () => {
    const call = bnbRefundCall(BNB_VAULT, 262n)
    expect(call.to).toBe(BNB_VAULT)
    const plain = encodeFunctionData({ abi: giftVaultAbi, functionName: 'refund', args: [262n] })
    expect(call.data).toBe(plain)
    // A four-byte selector and one 32-byte word: any suffix would make this longer.
    expect(call.data).toHaveLength(2 + 8 + 64)
    expect(carriesBuilderCode(call.data)).toBe(false)
    const read = decodeFunctionData({ abi: giftVaultAbi, data: call.data })
    expect(read.functionName).toBe('refund')
    expect(read.args).toEqual([262n])
  })

  it("is the same call as Base's refund without Base's Builder Code", () => {
    const base = refundCall(BNB_VAULT, 262n)
    expect(carriesBuilderCode(base.data)).toBe(true)
    expect(base.data.startsWith(bnbRefundCall(BNB_VAULT, 262n).data)).toBe(true)
    expect(base.data).not.toBe(bnbRefundCall(BNB_VAULT, 262n).data)
  })
})

describe('waiting for and explaining a BNB Chain take-back', () => {
  const HASH: Hex = `0x${'ab'.repeat(32)}`

  it('says how a transaction ended', async () => {
    const mined = (receipt: unknown) => ({ waitForTransactionReceipt: async () => receipt }) as unknown as Parameters<typeof waitBnbMined>[1]
    expect(await waitBnbMined(HASH, mined({ status: 'success', blockNumber: 9n }))).toEqual({ status: 'success' })
    expect(await waitBnbMined(HASH, mined({ status: 'reverted', blockNumber: 9n }))).toEqual({ status: 'reverted', blockNumber: 9n })
    const silent = { waitForTransactionReceipt: async () => Promise.reject(new Error('timeout')) } as unknown as Parameters<typeof waitBnbMined>[1]
    expect(await waitBnbMined(HASH, silent)).toEqual({ status: 'unknown' })
  })

  it("names the BNB vault's own error when it undid the call, and nothing else", async () => {
    const failing = (error: unknown) => ({ call: async () => Promise.reject(error) }) as unknown as Parameters<typeof bnbRevertName>[3]
    const call = bnbRefundCall(BNB_VAULT, 262n)
    const early = Object.assign(new Error('reverted'), { data: encodeErrorResult({ abi: giftVaultAbi, errorName: 'GiftNotExpired' }) })
    expect(await bnbRevertName(SENDER, call, 5n, failing(early))).toBe('GiftNotExpired')
    expect(await bnbRevertName(SENDER, call, 5n, failing(new Error('some node text')))).toBeUndefined()
    const fine = { call: async () => ({ data: '0x' }) } as unknown as Parameters<typeof bnbRevertName>[3]
    expect(await bnbRevertName(SENDER, call, 5n, fine)).toBeUndefined()
  })
})
