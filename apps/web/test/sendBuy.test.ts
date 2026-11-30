// Not covered here: the screens, a real wallet, Moi's live routes or a live node. The two send engines are proven in
// buyRun.test.ts and bnbBuyRun.test.ts. These tests prove the glue the send page wires them with, every read stood in
// for: the price shown before a wallet opens and the words of each refusal, the balance check, the smart-wallet
// flag, the recovery of a saved key and of a purchase not yet read back, the progress lists, the guard that holds
// an order to the figure shown, and every word the page adds.
import type { Address, Hex, PublicClient } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { bnbLatestBlock } from '../src/lib/bnbBuyChain.ts'
import { bnbBuyServer, type BnbBuyPorts, type BnbBuyRow, type BnbBuyServer } from '../src/lib/bnbBuyRun.ts'
import type { BnbOrder, BnbQuoteAsk } from '../src/lib/bnbBuyRequest.ts'
import { bnbBuyWords } from '../src/lib/bnbBuyWords.ts'
import { BNB_CHECKING_WORDS, BNB_NOT_SOLD_WORDS, BNB_PERMIT2_WORDS, bnbBuyRowLabel } from '../src/lib/bnbSendWords.ts'
import type { BuyChainClient } from '../src/lib/buyChain.ts'
import type { BuyPorts, BuyServerPort } from '../src/lib/buyPorts.ts'
import { KEY_DROP_MARGIN_SECONDS, type BuyRecoveryReads, type GiftSeen } from '../src/lib/buyRecovery.ts'
import { baseChallenge, basePrice, baseQuote, baseRelay, type BaseOrder, type QuoteAsk } from '../src/lib/buyRequest.ts'
import type { BuyRowId, BuyStopReason } from '../src/lib/buyRun.ts'
import { wordsFor } from '../src/lib/buyWords.ts'
import { CHAIN_CARDS } from '../src/lib/chainChoice.ts'
import { vaultGiftLink } from '../src/lib/giftLink.ts'
import { latestBlock } from '../src/lib/giftRead.ts'
import { BASE_CHECKING_WORDS, BASE_NOT_OPEN_WORDS, BASE_NO_BALANCE_WORDS, BASE_SHORT_WORDS, NOTE_UNSTORABLE, NO_COUNT, buyRowLabel } from '../src/lib/sendWords.ts'
import type { MakingGift } from '../src/lib/sentGifts.ts'
import {
  DISPLAY_FLOOR_PERCENT,
  PRICE_MOVED,
  applyBnbBuyEvent,
  applyBuyRow,
  baseBuySheet,
  basePriceRefusal,
  baseRecoveryReads,
  buyStopText,
  guardBaseQuote,
  guardBnbQuote,
  isSmartWallet,
  priceGift,
  readHold,
  recoverNow,
  settleVaultMaking,
  walletHolds,
  type BalanceIO,
  type BnbSheetRow,
  type BuySheetRow,
  type GiftHold,
  type PriceIO,
  type RecoverNowIO,
  type TokenReader,
  type VaultRecoveryIO,
} from '../src/lib/sendBuy.ts'
import type { VaultChainId, VaultGiftRead, VaultGiftSnapshot } from '../src/lib/vaultGiftRead.ts'
import { currentVaultOn, firstVaultOn } from '../src/lib/vaults.ts'

const BASE_VAULT = currentVaultOn(8453)?.address as Address
const BNB_VAULT = currentVaultOn(56)?.address as Address
const OLD_BASE_VAULT = firstVaultOn(8453)?.address as Address
const BASE_STOCK: Address = '0xb20000000000000000000078ee7ce2fE4908108C'
const NVDAB: Address = '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436'
const SPYB: Address = '0x7138b48df7D98D7e3cc221BfE7192D0a178182D8'
const SENDER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const E18 = 10n ** 18n

const baseServer = (price: BuyServerPort['price']): BuyServerPort => ({ price, challenge: baseChallenge, quote: baseQuote, relay: baseRelay })
const bnbServer = (price: BnbBuyServer['price']): BnbBuyServer => ({ ...bnbBuyServer, price })
const multicallOf = (answer: () => Promise<unknown>): TokenReader => ({ multicall: answer } as unknown as TokenReader)
const never = async (): Promise<never> => {
  throw new Error('This read was not expected.')
}

function priceIO(patch: Partial<PriceIO> = {}): PriceIO {
  return { baseServer: baseServer(never), bnbServer: bnbServer(never), baseShares: never, bnbReader: () => multicallOf(never), ...patch }
}

describe('priceGift', () => {
  it('priceGift answers at least N shares on each chain with a stand-in server', async () => {
    const baseAsked: unknown[] = []
    const sharesAsked: unknown[] = []
    const onBase = await priceGift(
      { chainId: 8453, token: BASE_STOCK, people: 2, total: 50_000_000n },
      priceIO({
        baseServer: baseServer(async (ask) => {
          baseAsked.push(ask)
          return { kind: 'price', blockNumber: 1n, stockOut: 1_000_000_000n, minStockOut: 990_000_000n, priceImpactBps: 12n, sharesPerSlotAtLeast: 495_000_000n }
        }),
        baseShares: async (token, amount) => {
          sharesAsked.push([token, amount])
          return { count: amount * 2n, decimals: 8 }
        },
      }),
    )
    expect(baseAsked).toEqual([{ vault: BASE_VAULT, token: BASE_STOCK, slots: 2, amountIn: 50_000_000n }])
    // 98 percent of the quote shared between two, then counted by the token itself (here, two shares a unit).
    expect(sharesAsked).toEqual([[BASE_STOCK, 490_000_000n]])
    expect(onBase).toEqual({ kind: 'priced', perSlotAtLeast: 490_000_000n, sharesAtLeast: '9.8' })

    const bnbAsked: unknown[] = []
    const onBnb = await priceGift(
      { chainId: 56, token: NVDAB, people: 1, total: 5_000_000n },
      priceIO({
        bnbServer: bnbServer(async (ask) => {
          bnbAsked.push(ask)
          return { kind: 'price', block: 1n, stockOut: 2n * E18, minStockOut: 198n * 10n ** 16n, sharesPerSlotAtLeast: 198n * 10n ** 16n }
        }),
        bnbReader: () => multicallOf(async () => [1_000_778_223_752_807_865n, 18]),
      }),
    )
    // The server is asked in BSC-USD units, eighteen places, at one dollar each.
    expect(bnbAsked).toEqual([{ vault: BNB_VAULT, token: NVDAB, slots: 1, amountIn: 5n * E18 }])
    // 98 percent of 2 tokens is 1.96, at 1.000778 shares each 1.96153 shares, cut to four places.
    expect(onBnb).toEqual({ kind: 'priced', perSlotAtLeast: 196n * 10n ** 16n, sharesAtLeast: '1.9615' })
  })

  it('the shown figure is 98 percent of the quote per person', async () => {
    expect(DISPLAY_FLOOR_PERCENT).toBe(98n)
    const shown = async (chainId: VaultChainId, stockOut: bigint, people: number) => {
      const answer = await priceGift(
        { chainId, token: chainId === 56 ? NVDAB : BASE_STOCK, people, total: 5_000_000n * BigInt(people) },
        priceIO({
          // The server's own per-person floor is 99 percent; the page shows its own, lower one.
          baseServer: baseServer(async () => ({ kind: 'price', blockNumber: 1n, stockOut, minStockOut: (stockOut * 99n + 99n) / 100n, priceImpactBps: 0n, sharesPerSlotAtLeast: (stockOut * 99n + 99n) / 100n / BigInt(people) })),
          bnbServer: bnbServer(async () => ({ kind: 'price', block: 1n, stockOut, minStockOut: (stockOut * 99n + 99n) / 100n, sharesPerSlotAtLeast: (stockOut * 99n + 99n) / 100n / BigInt(people) })),
          baseShares: async (_token, amount) => ({ count: amount, decimals: 8 }),
          bnbReader: () => multicallOf(async () => [E18, 18]),
        }),
      )
      return answer.kind === 'priced' ? answer.perSlotAtLeast : answer
    }
    for (const chainId of [8453, 56] as const) {
      expect(await shown(chainId, 1_000_000_000n, 1)).toBe(980_000_000n)
      expect(await shown(chainId, 1_000_000_000n, 3)).toBe(326_666_666n)
      // Each division cuts: 98 percent of 1,001 is 980.98, cut to 980, shared among seven is 140.
      expect(await shown(chainId, 1_001n, 7)).toBe(140n)
    }
  })

  it("priceGift passes a refusal's words through", async () => {
    const baseRefuses = (code: string) => priceIO({ baseServer: baseServer(async () => ({ kind: 'refused', code })) })
    expect(await priceGift({ chainId: 8453, token: BASE_STOCK, people: 1, total: 150_000_000n }, baseRefuses('price:over_cap'))).toEqual({
      kind: 'refused',
      words: { text: wordsFor('price:over_cap'), again: false },
    })
    expect(await priceGift({ chainId: 8453, token: BASE_STOCK, people: 1, total: 5_000_000n }, baseRefuses('no_reply'))).toEqual({
      kind: 'refused',
      words: { text: wordsFor('no_reply'), again: true },
    })

    const bnbRefuses = priceIO({ bnbServer: bnbServer(async () => ({ kind: 'refused', code: 'price:over_cap' })) })
    expect(await priceGift({ chainId: 56, token: NVDAB, people: 1, total: 5_000_000n }, bnbRefuses)).toEqual({
      kind: 'refused',
      words: bnbBuyWords({ reason: 'server_refused', code: 'price:over_cap', keySaved: false }),
    })
    const silent = priceIO({ bnbServer: bnbServer(async () => ({ kind: 'unreachable' })) })
    expect(await priceGift({ chainId: 56, token: NVDAB, people: 1, total: 5_000_000n }, silent)).toEqual({
      kind: 'refused',
      words: bnbBuyWords({ reason: 'lost_touch', keySaved: false }),
    })
    // SPYB is never priced: the server is not asked, and the words say Moi does not sell it.
    const spyb = await priceGift({ chainId: 56, token: SPYB, people: 1, total: 5_000_000n }, priceIO())
    expect(spyb).toEqual({ kind: 'refused', words: bnbBuyWords({ reason: 'server_refused', code: 'price:bad_token', keySaved: false }) })
    expect(spyb.kind === 'refused' ? spyb.words.text : '').toBe('Moi does not sell this stock on BNB Chain. Pick another stock.')
  })

  it("formats Base's at least with the decimals the token itself reads", async () => {
    const priced = baseServer(async () => ({ kind: 'price', blockNumber: 1n, stockOut: 1_000_000_000n, minStockOut: 990_000_000n, priceImpactBps: 0n, sharesPerSlotAtLeast: 495_000_000n }))
    const asked: unknown[] = []
    const sixPlaces = priceIO({
      baseServer: priced,
      baseShares: async (token, amount) => {
        asked.push([token, amount])
        return { count: amount, decimals: 6 }
      },
    })
    // 490,000,000 units at six places is 490 shares; at eight it would have read 4.9.
    expect(await priceGift({ chainId: 8453, token: BASE_STOCK, people: 2, total: 50_000_000n }, sixPlaces)).toEqual({ kind: 'priced', perSlotAtLeast: 490_000_000n, sharesAtLeast: '490' })
    expect(asked).toEqual([[BASE_STOCK, 490_000_000n]])
    // A decimals figure no token has is not a count either.
    const odd = priceIO({ baseServer: priced, baseShares: async (_token, amount) => ({ count: amount, decimals: 99 }) })
    expect(await priceGift({ chainId: 8453, token: BASE_STOCK, people: 2, total: 50_000_000n }, odd)).toEqual({ kind: 'refused', words: NO_COUNT })
  })

  it('answers NO_COUNT when the chain will not count the shares, on either chain', async () => {
    const priced = baseServer(async () => ({ kind: 'price', blockNumber: 1n, stockOut: 100n, minStockOut: 99n, priceImpactBps: 0n, sharesPerSlotAtLeast: 99n }))
    expect(await priceGift({ chainId: 8453, token: BASE_STOCK, people: 1, total: 5_000_000n }, priceIO({ baseServer: priced, baseShares: async () => undefined }))).toEqual({
      kind: 'refused',
      words: NO_COUNT,
    })
    const bnbPriced = bnbServer(async () => ({ kind: 'price', block: 1n, stockOut: E18, minStockOut: E18, sharesPerSlotAtLeast: E18 }))
    expect(await priceGift({ chainId: 56, token: NVDAB, people: 1, total: 5_000_000n }, priceIO({ bnbServer: bnbPriced, bnbReader: () => multicallOf(never) }))).toEqual({
      kind: 'refused',
      words: NO_COUNT,
    })
    // A decimals figure no token has is not a count either.
    expect(
      await priceGift({ chainId: 56, token: NVDAB, people: 1, total: 5_000_000n }, priceIO({ bnbServer: bnbPriced, bnbReader: () => multicallOf(async () => [E18, 99]) })),
    ).toEqual({ kind: 'refused', words: NO_COUNT })
  })
})

describe('walletHolds', () => {
  const balances = (usdc: () => Promise<bigint>, usdt: () => Promise<bigint>): BalanceIO & { asked: string[] } => {
    const asked: string[] = []
    return {
      asked,
      usdcOnBase: (owner) => {
        asked.push(`base:${owner}`)
        return usdc()
      },
      usdtOnBnb: (owner) => {
        asked.push(`bnb:${owner}`)
        return usdt()
      },
    }
  }

  it('walletHolds reads short, enough and unread', async () => {
    const usdc = 25_000_000n
    const usdt = 25n * E18
    const exact = balances(async () => usdc, async () => usdt)
    expect(await walletHolds(8453, SENDER, 25_000_000n, exact)).toBe('enough')
    expect(await walletHolds(56, SENDER, 25_000_000n, exact)).toBe('enough')
    expect(exact.asked).toEqual([`base:${SENDER}`, `bnb:${SENDER}`])

    const under = balances(async () => usdc - 1n, async () => usdt - 1n)
    expect(await walletHolds(8453, SENDER, 25_000_000n, under)).toBe('short')
    expect(await walletHolds(56, SENDER, 25_000_000n, under)).toBe('short')

    const down = balances(never, never)
    expect(await walletHolds(8453, SENDER, 25_000_000n, down)).toBe('unread')
    expect(await walletHolds(56, SENDER, 25_000_000n, down)).toBe('unread')
    const odd = balances(async () => '25000000' as unknown as bigint, async () => usdt)
    expect(await walletHolds(8453, SENDER, 25_000_000n, odd)).toBe('unread')
  })

  it('reads nothing for a wallet that is not an address or a total that is not above zero', async () => {
    const io = balances(async () => 1n, async () => 1n)
    expect(await walletHolds(8453, 'not a wallet', 1n, io)).toBe('unread')
    // Mixed case with a wrong checksum is no address at all.
    expect(await walletHolds(8453, '0x0376aAc07Ad725E01357B1725B5ceC61aE10473c', 1n, io)).toBe('unread')
    expect(await walletHolds(56, SENDER, 0n, io)).toBe('unread')
    expect(io.asked).toEqual([])
  })
})

describe('isSmartWallet', () => {
  it.each([
    ['the passkey wallet, whatever it answers', 'base_account', null, true],
    ['atomic supported', 'metamask', { atomic: { status: 'supported' } }, true],
    ["atomic.supported, Coinbase's spelling", 'coinbase_wallet', { atomic: { supported: true } }, true],
    ['atomicBatch supported', 'coinbase_wallet', { atomicBatch: { supported: true } }, true],
    ['a plain wallet that could upgrade', 'metamask', { atomic: { status: 'ready' } }, false],
    ['a plain wallet that cannot batch', 'metamask', { atomic: { status: 'unsupported' } }, false],
    ['a plain wallet that names nothing', 'metamask', {}, false],
    ['a plain wallet with no answer', 'privy', null, false],
    ['a string where an object belongs', 'metamask', { atomic: 'supported' }, false],
    ['a supported that is not true', 'metamask', { atomicBatch: { supported: 'true' } }, false],
  ])('isSmartWallet: %s', (_, walletClientType, capabilities, expected) => {
    expect(isSmartWallet(walletClientType, capabilities)).toBe(expected)
  })
})

const KEY: Hex = `0x${'c1'.repeat(32)}`
const KEY_ADDRESS = privateKeyToAddress(KEY)
const STRANGER: Address = '0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41'
const LANDS_BEFORE = 1_795_000_900
const ORIGIN = 'https://moigift.site'
// The block the stand-in clock reads its time from.
const BLOCK = 40_000_123n

const making = (patch: Partial<MakingGift> = {}): MakingGift => ({
  chainId: 8453,
  vault: BASE_VAULT,
  sender: SENDER,
  claimKey: KEY,
  firstId: '10',
  stock: BASE_STOCK,
  ticker: 'AAPL',
  name: 'Apple',
  usdcIn: '5000000',
  people: 1,
  expiry: '1795604800',
  note: '0x',
  madeAt: 1_795_000_000,
  stage: 'started',
  stoppedAt: null,
  landsBefore: LANDS_BEFORE,
  batch: true,
  ...patch,
})

type Recorded = { reads: string[]; keyBlocks: unknown[]; finished: bigint[]; dropped: Hex[]; clock: number }
type RecoveryOptions = { used?: boolean; now?: bigint | undefined; keeps?: boolean; reads?: Partial<BuyRecoveryReads> }

// A vault on `chainId` whose gift 12 is this sender's with this key when `used`, and a clock whose latest block is
// BLOCK, at `now`.
function recovery(chainId: VaultChainId, options: RecoveryOptions = {}): VaultRecoveryIO & { seen: Recorded } {
  const vault = chainId === 8453 ? BASE_VAULT : BNB_VAULT
  const seen: Recorded = { reads: [], keyBlocks: [], finished: [], dropped: [], clock: 0 }
  const gifts = new Map<bigint, GiftSeen>([
    [14n, { sender: STRANGER, claimKey: KEY_ADDRESS }],
    [12n, { sender: SENDER, claimKey: KEY_ADDRESS }],
  ])
  const now = 'now' in options ? options.now : BigInt(LANDS_BEFORE + 1)
  return {
    seen,
    chainId,
    reads: {
      keyUsed: async (at, key, blockNumber) => {
        seen.reads.push('keyUsed')
        seen.keyBlocks.push(blockNumber)
        return at === vault && key === KEY_ADDRESS && (options.used ?? true)
      },
      nextGiftId: async () => {
        seen.reads.push('nextGiftId')
        return 15n
      },
      giftAt: async (_at, id) => {
        seen.reads.push(`giftAt:${id}`)
        return gifts.get(id) ?? null
      },
      ...options.reads,
    },
    now: async () => {
      seen.clock += 1
      return now === undefined ? undefined : { number: BLOCK, timestamp: now }
    },
    finish: (_making, giftId) => {
      seen.finished.push(giftId)
      return options.keeps ?? true
    },
    drop: (claimKey) => {
      seen.dropped.push(claimKey)
      return true
    },
  }
}

const fails = async (): Promise<never> => {
  throw new Error('The chain did not answer.')
}

describe('baseRecoveryReads', () => {
  it('reads keyUsed at the block it is given and nextGiftId from the vault, and a gift in state None as no gift', async () => {
    const asked: string[] = []
    const gift = (state: number) => ({
      sender: SENDER,
      token: BASE_STOCK,
      claimKey: KEY_ADDRESS,
      gateToken: '0x0000000000000000000000000000000000000000',
      amountPerSlot: 1n,
      gateMin: 0n,
      opensAt: 0n,
      expiry: 1n,
      slots: 1,
      claimed: 0,
      state,
      note: '0x',
    })
    const client = {
      readContract: async ({ address, functionName, args, blockNumber }: { address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
        asked.push(`${address}:${functionName}:${String(args?.[0] ?? '')}${blockNumber === undefined ? '' : `@${blockNumber}`}`)
        if (functionName === 'keyUsed') return true
        if (functionName === 'nextGiftId') return 15n
        return gift(args?.[0] === 3n ? 0 : 1)
      },
    } as unknown as BuyChainClient
    const reads = baseRecoveryReads(client)
    expect(await reads.keyUsed(BASE_VAULT, KEY_ADDRESS, BLOCK)).toBe(true)
    expect(await reads.nextGiftId(BASE_VAULT)).toBe(15n)
    expect(await reads.giftAt(BASE_VAULT, 3n)).toBeNull()
    expect(await reads.giftAt(BASE_VAULT, 4n)).toEqual({ sender: SENDER, claimKey: KEY_ADDRESS })
    expect(asked).toEqual([`${BASE_VAULT}:keyUsed:${KEY_ADDRESS}@${BLOCK}`, `${BASE_VAULT}:nextGiftId:`, `${BASE_VAULT}:getGift:3`, `${BASE_VAULT}:getGift:4`])
  })
})

describe('settleVaultMaking', () => {
  it('settleVaultMaking: found, drop, waiting, unknown', async () => {
    const found = recovery(8453)
    expect(await settleVaultMaking(making(), found)).toEqual({ kind: 'found', giftId: 12n, chainId: 8453, vault: BASE_VAULT })
    expect([found.seen.finished, found.seen.dropped]).toEqual([[12n], []])
    // The gift is found, but the browser would not keep it: the key stays.
    const unkept = recovery(8453, { keeps: false })
    expect(await settleVaultMaking(making(), unkept)).toEqual({ kind: 'unreadable', making: making() })
    expect(unkept.seen.dropped).toEqual([])

    const drop = recovery(8453, { used: false, now: BigInt(LANDS_BEFORE) + KEY_DROP_MARGIN_SECONDS + 1n })
    expect(await settleVaultMaking(making(), drop)).toEqual({ kind: 'gone' })
    expect(drop.seen.dropped).toEqual([KEY])

    const waiting = recovery(8453, { used: false, now: BigInt(LANDS_BEFORE) })
    expect(await settleVaultMaking(making(), waiting)).toEqual({ kind: 'in_flight', making: making() })
    expect(waiting.seen.dropped).toEqual([])

    const unknown = recovery(8453, { used: false, reads: { keyUsed: fails } })
    expect(await settleVaultMaking(making(), unknown)).toEqual({ kind: 'unreadable', making: making() })
    expect(unknown.seen.dropped).toEqual([])
    const noClock = recovery(8453, { used: false, now: undefined })
    expect(await settleVaultMaking(making(), noClock)).toEqual({ kind: 'unreadable', making: making() })
    expect(noClock.seen.reads).toEqual([])
    expect(await settleVaultMaking(making(), { ...recovery(8453), now: fails })).toEqual({ kind: 'unreadable', making: making() })

    const onBnb = recovery(56)
    expect(await settleVaultMaking(making({ chainId: 56, vault: BNB_VAULT }), onBnb)).toEqual({ kind: 'found', giftId: 12n, chainId: 56, vault: BNB_VAULT })
    expect(onBnb.seen.finished).toEqual([12n])
  })

  it('an old-vault record never reaches recoverBuy', async () => {
    const old = [
      making({ vault: undefined }),
      making({ vault: OLD_BASE_VAULT }),
      making({ vault: BNB_VAULT }),
      // A version 3 vault, but handed to the other chain's recovery.
      making({ chainId: 56, vault: BNB_VAULT }),
    ]
    for (const record of old) {
      const io = recovery(8453)
      expect(await settleVaultMaking(record, io)).toEqual({ kind: 'unreadable', making: record })
      expect(await recoverNow(record.chainId as VaultChainId, KEY, { ...io, list: () => [record], origin: ORIGIN, hold: async () => null })).toBeNull()
      expect(io.seen).toEqual({ reads: [], keyBlocks: [], finished: [], dropped: [], clock: 0 })
    }
  })
})

describe('the key drop', () => {
  // The reviewer's case: a purchase due by 1000 lands at 998 and the read-back misses it. The sender presses Back at
  // 1001, the time comes from a node that is up to date, and the key's use from one a few blocks behind.
  const DUE = making({ landsBefore: 1_000 })
  const unusedAt = (now: bigint, chainId: VaultChainId = 8453) => recovery(chainId, { used: false, now })
  const onChain = (chainId: VaultChainId) => (chainId === 56 ? making({ chainId: 56, vault: BNB_VAULT, landsBefore: 1_000 }) : DUE)

  it('keeps a key one second past landsBefore when the key reads as unused', async () => {
    const io = unusedAt(1_001n)
    expect(await settleVaultMaking(DUE, io)).toEqual({ kind: 'in_flight', making: DUE })
    expect(io.seen.dropped).toEqual([])
  })

  it('keeps it at landsBefore plus KEY_DROP_MARGIN_SECONDS, and drops it once one second later', async () => {
    expect(KEY_DROP_MARGIN_SECONDS).toBe(300n)
    const edge = unusedAt(1_300n)
    expect(await settleVaultMaking(DUE, edge)).toEqual({ kind: 'in_flight', making: DUE })
    expect(edge.seen.dropped).toEqual([])
    const past = unusedAt(1_301n)
    expect(await settleVaultMaking(DUE, past)).toEqual({ kind: 'gone' })
    expect(past.seen.dropped).toEqual([KEY])
  })

  it('reads keyUsed at the block number the time came from, on both chains', async () => {
    for (const chainId of [8453, 56] as const) {
      const io = unusedAt(1_301n, chainId)
      expect(await settleVaultMaking(onChain(chainId), io)).toEqual({ kind: 'gone' })
      expect(io.seen.clock).toBe(1)
      expect(io.seen.keyBlocks).toEqual([BLOCK])
    }
  })

  it('the clock reads take the block number and time from one getBlock call, on both chains', async () => {
    const asked: unknown[] = []
    const reader = {
      getBlock: async (args: unknown) => {
        asked.push(args)
        return { number: BLOCK, timestamp: 1_301n, hash: `0x${'ab'.repeat(32)}` }
      },
    } as unknown as Pick<PublicClient, 'getBlock'>
    expect(await latestBlock(8453, reader)).toEqual({ number: BLOCK, timestamp: 1_301n })
    expect(await bnbLatestBlock(reader)).toEqual({ number: BLOCK, timestamp: 1_301n })
    expect(asked).toEqual([{ blockTag: 'latest' }, { blockTag: 'latest' }])
    const silent = { getBlock: fails } as unknown as Pick<PublicClient, 'getBlock'>
    expect(await latestBlock(8453, silent)).toBeUndefined()
    await expect(bnbLatestBlock(silent)).rejects.toThrow()
  })

  it('a keyUsed read that fails at that block is unreadable and keeps the key', async () => {
    const io = recovery(8453, { used: false, now: 1_301n, reads: { keyUsed: fails } })
    expect(await settleVaultMaking(DUE, io)).toEqual({ kind: 'unreadable', making: DUE })
    expect(io.seen.dropped).toEqual([])
  })
})

describe('recoverNow', () => {
  const HOLD: GiftHold = { shares: '0.0346', label: 'Apple', expiry: 1_795_604_800 }
  const nowIO = (patch: Partial<RecoverNowIO> = {}, options: RecoveryOptions = {}): RecoverNowIO & { seen: Recorded } => ({
    ...recovery(8453, options),
    list: () => [making({ claimKey: `0x${'C1'.repeat(32)}` }), making({ claimKey: `0x${'d2'.repeat(32)}` })],
    origin: ORIGIN,
    hold: async () => HOLD,
    ...patch,
  })

  it('links a gift found at once, by its key in any case, and puts it on the sent list', async () => {
    const io = nowIO()
    expect(await recoverNow(8453, KEY, io)).toEqual({
      kind: 'linked',
      chainId: 8453,
      chain: 'Base',
      vault: BASE_VAULT,
      giftId: 12n,
      link: vaultGiftLink(ORIGIN, 8453, BASE_VAULT, 12n, KEY),
      kept: true,
      people: 1,
      hold: HOLD,
    })
    expect([io.seen.finished, io.seen.dropped]).toEqual([[12n], []])
    // A page whose origin cannot carry a link still shows the gift, and one the browser would not keep says so.
    const bare = await recoverNow(8453, KEY, nowIO({ origin: 'http://moigift.site', hold: async () => null }, { keeps: false }))
    expect(bare).toMatchObject({ kind: 'linked', giftId: 12n, link: null, kept: false, hold: null })
  })

  it('changes nothing and answers null when the gift is not found yet, the key is not saved or the clock is silent', async () => {
    const cases = [nowIO({}, { used: false }), nowIO({}, { used: false, now: 1n }), nowIO({}, { now: undefined }), nowIO({ list: () => [] }), nowIO({}, { reads: { nextGiftId: fails } })]
    for (const io of cases) {
      expect(await recoverNow(8453, KEY, io)).toBeNull()
      expect([io.seen.finished, io.seen.dropped]).toEqual([[], []])
    }
  })
})

describe('readHold', () => {
  const snapshot = (patch: Partial<VaultGiftSnapshot> = {}): VaultGiftRead => ({
    kind: 'gift',
    snapshot: {
      blockNumber: 1n,
      chainNow: 1n,
      gift: {
        sender: SENDER,
        token: BASE_STOCK,
        claimKey: KEY_ADDRESS,
        gateToken: '0x0000000000000000000000000000000000000000',
        amountPerSlot: 1n,
        gateMin: 0n,
        opensAt: 0n,
        expiry: 1_795_604_800n,
        slots: 1,
        claimed: 0,
        state: 'Open',
        note: '0x',
      },
      slotsLeft: 1,
      approverStopped: false,
      approvalEpoch: 0n,
      token: { name: 'Apple Inc. xStock', symbol: 'AAPLx', decimals: 8 },
      sharesPerSlot: 3_460_000n,
      ...patch,
    },
  })

  it('reads what the gift holds, by name, and when it can be taken back', async () => {
    const asked: unknown[] = []
    const hold = await readHold(8453, BASE_VAULT, 12n, async (...args) => {
      asked.push(args)
      return snapshot()
    })
    expect(hold).toEqual({ shares: '0.0346', label: 'Apple Inc. xStock', expiry: 1_795_604_800 })
    expect(asked).toEqual([[8453, BASE_VAULT, 12n]])
  })

  it('answers null for a gift that could not be read, is not there, or whose count would not read', async () => {
    const open = snapshot()
    const gone: VaultGiftRead = open.kind === 'gift' ? { kind: 'gift', snapshot: { ...open.snapshot, gift: { ...open.snapshot.gift, state: 'None' } } } : open
    const answers: VaultGiftRead[] = [{ kind: 'unreachable' }, { kind: 'not_a_gift' }, gone, snapshot({ sharesPerSlot: null }), snapshot({ token: { name: 'X', symbol: 'X', decimals: null } })]
    for (const answer of answers) expect(await readHold(56, BNB_VAULT, 12n, async () => answer)).toBeNull()
    expect(await readHold(56, BNB_VAULT, 12n, fails)).toBeNull()
  })
})

describe('the sheet reducers', () => {
  const HASH: Hex = `0x${'ab'.repeat(32)}`
  const states = (rows: readonly (BuySheetRow | BnbSheetRow)[] | null) => rows?.map((row) => `${row.id}:${row.state}`) ?? null

  it('the sheet reducers: Base starts with three lines and puts each way line in before the read', () => {
    const start = baseBuySheet()
    expect(start).toEqual([
      { id: 'prove', state: 'waiting', hash: null },
      { id: 'price', state: 'waiting', hash: null },
      { id: 'read', state: 'waiting', hash: null },
    ])
    const rows = [
      { row: 'prove', state: 'working' },
      { row: 'prove', state: 'done' },
      { row: 'price', state: 'done' },
      { row: 'batch', state: 'in_wallet' },
      { row: 'batch', state: 'failed' },
      { row: 'sign', state: 'done' },
      { row: 'relay', state: 'done', hash: HASH },
      { row: 'read', state: 'working' },
    ] as const
    const sheet = rows.reduce(applyBuyRow, start)
    expect(states(sheet)).toEqual(['prove:done', 'price:done', 'batch:failed', 'sign:done', 'relay:done', 'read:working'])
    expect(sheet.find((row) => row.id === 'relay')?.hash).toBe(HASH)
    // A later row with no hash keeps the one the line already has, and the list given is left as it was.
    const allowed = [{ row: 'allow', state: 'confirming', hash: HASH }, { row: 'allow', state: 'done' }] as const
    expect(allowed.reduce(applyBuyRow, start).find((row) => row.id === 'allow')).toEqual({ id: 'allow', state: 'done', hash: HASH })
    expect(states(start)).toEqual(['prove:waiting', 'price:waiting', 'read:waiting'])
    expect(states(applyBuyRow([], { row: 'buy', state: 'in_wallet' }))).toEqual(['buy:in_wallet'])
  })

  it('the sheet reducers: BNB starts over on each path and moves only the lines it holds', () => {
    const first = applyBnbBuyEvent(null, { kind: 'path', path: 'permit2', rows: ['allow_permit2', 'prove', 'price', 'sign_payment', 'relay', 'read'] })
    expect(first).toEqual(['allow_permit2', 'prove', 'price', 'sign_payment', 'relay', 'read'].map((id) => ({ id, state: 'waiting', hash: null })))
    const moved = applyBnbBuyEvent(applyBnbBuyEvent(first, { kind: 'row', row: 'prove', state: 'done' }), { kind: 'row', row: 'allow_permit2', state: 'done', hash: HASH })
    expect(states(moved)).toEqual(['allow_permit2:done', 'prove:done', 'price:waiting', 'sign_payment:waiting', 'relay:waiting', 'read:waiting'])
    expect(moved?.find((row) => row.id === 'allow_permit2')?.hash).toBe(HASH)
    expect(applyBnbBuyEvent(moved, { kind: 'row', row: 'allow_permit2', state: 'failed' })?.find((row) => row.id === 'allow_permit2')).toEqual({ id: 'allow_permit2', state: 'failed', hash: HASH })
    // A new 'path' event starts the list over with its own lines, and a row the list does not hold changes nothing.
    const again = applyBnbBuyEvent(moved, { kind: 'path', path: 'permit2', rows: ['prove', 'price', 'sign_payment', 'relay', 'read'] })
    expect(states(again)).toEqual(['prove:waiting', 'price:waiting', 'sign_payment:waiting', 'relay:waiting', 'read:waiting'])
    expect(states(applyBnbBuyEvent(again, { kind: 'row', row: 'allow_permit2', state: 'done' }))).toEqual(states(again))
    expect(applyBnbBuyEvent(null, { kind: 'row', row: 'prove', state: 'working' })).toBeNull()
  })
})

describe('the quote guards', () => {
  const SHOWN = 500n
  const MOVED = { kind: 'refused', code: PRICE_MOVED }
  // An order whose own floor is `minStockOut`. Its quote defaults to the most the 99 percent floor allows above it.
  const baseOrder = (minStockOut: bigint, stockOut = (minStockOut * 100n) / 99n) => ({ kind: 'order', path: 'signed', stockOut, minStockOut }) as unknown as BaseOrder
  const bnbOrder = (minStockOut: bigint, stockOut = (minStockOut * 100n) / 99n) => ({ kind: 'order', path: 'permit2', stockOut, minStockOut }) as unknown as BnbOrder
  const baseAsk = (slots: number) => ({ terms: { slots } }) as unknown as QuoteAsk
  const bnbAsk = (slots: number) => ({ terms: { slots } }) as unknown as BnbQuoteAsk

  function basePorts(answer: Awaited<ReturnType<BuyServerPort['quote']>>, asked: unknown[] = []): BuyPorts {
    const server: BuyServerPort = {
      ...baseServer(never),
      quote: async (ask) => {
        asked.push(ask)
        return answer
      },
    }
    return { vault: BASE_VAULT, server } as unknown as BuyPorts
  }

  function bnbPorts(answer: Awaited<ReturnType<BnbBuyServer['quote']>>, asked: unknown[] = []): BnbBuyPorts {
    const server: BnbBuyServer = {
      ...bnbBuyServer,
      quote: async (ask, options) => {
        asked.push([ask, options])
        return answer
      },
    }
    return { origin: ORIGIN, server } as unknown as BnbBuyPorts
  }

  // The same order through both guards, for a gift to `slots` people, held to `shown` each.
  const throughBoth = async (minStockOut: bigint, slots: number, stockOut?: bigint, shown = SHOWN) => [
    await guardBaseQuote(basePorts(baseOrder(minStockOut, stockOut)), shown).server.quote(baseAsk(slots)),
    await guardBnbQuote(bnbPorts(bnbOrder(minStockOut, stockOut)), shown).server.quote(bnbAsk(slots)),
  ]

  it('guardBaseQuote refuses an order under the shown figure and passes one at or above it', async () => {
    const asked: unknown[] = []
    const ask = baseAsk(2)
    // A floor of 999 shared between two is 499 each, under the 500 shown.
    expect(await guardBaseQuote(basePorts(baseOrder(999n), asked), SHOWN).server.quote(ask)).toEqual(MOVED)
    for (const floor of [1_000n, 1_002n]) {
      const order = baseOrder(floor)
      expect(await guardBaseQuote(basePorts(order, asked), SHOWN).server.quote(ask)).toBe(order)
    }
    const refusal = { kind: 'refused', code: 'quote:over_cap' } as const
    expect(await guardBaseQuote(basePorts(refusal, asked), SHOWN).server.quote(ask)).toBe(refusal)
    expect(asked).toEqual([ask, ask, ask, ask])
    // A head count that cannot share anything out fails closed.
    expect(await guardBaseQuote(basePorts(baseOrder(10_000n)), SHOWN).server.quote(baseAsk(0))).toEqual(MOVED)
    const ports = basePorts(refusal)
    const guarded = guardBaseQuote(ports, SHOWN)
    expect(guarded.vault).toBe(BASE_VAULT)
    expect(guarded.server.price).toBe(ports.server.price)
    expect(PRICE_MOVED).toBe('price_moved')
  })

  it('the same for guardBnbQuote', async () => {
    const signal = new AbortController().signal
    const asked: unknown[] = []
    const ask = bnbAsk(3)
    // A floor of 1,499 shared among three is 499 each, under the 500 shown.
    expect(await guardBnbQuote(bnbPorts(bnbOrder(1_499n), asked), SHOWN).server.quote(ask, { signal })).toEqual(MOVED)
    for (const floor of [1_500n, 1_502n]) {
      const order = bnbOrder(floor)
      expect(await guardBnbQuote(bnbPorts(order), SHOWN).server.quote(ask)).toBe(order)
    }
    for (const answer of [{ kind: 'refused', code: 'quote:over_cap' } as const, { kind: 'unreachable' } as const]) {
      expect(await guardBnbQuote(bnbPorts(answer), SHOWN).server.quote(ask)).toBe(answer)
    }
    expect(asked).toEqual([[ask, { signal }]])
    expect(await guardBnbQuote(bnbPorts(bnbOrder(10_000n)), SHOWN).server.quote(bnbAsk(0))).toEqual(MOVED)
    expect(guardBnbQuote(bnbPorts(bnbOrder(1n)), SHOWN).origin).toBe(ORIGIN)
  })

  it('a guard passes an order whose own floor is at or above the shown figure', async () => {
    // Exactly the figure shown, with the quote no higher than the floor, and a little above it.
    for (const [floor, stockOut] of [
      [1_000n, 1_000n],
      [1_000n, 1_010n],
      [1_001n, undefined],
    ] as const) {
      const [onBase, onBnb] = await throughBoth(floor, 2, stockOut)
      expect(onBase).toMatchObject({ kind: 'order', minStockOut: floor })
      expect(onBnb).toMatchObject({ kind: 'order', minStockOut: floor })
    }
  })

  it('a guard refuses an order whose own floor is under the shown figure', async () => {
    // The quote shares out at 505 each, above the 500 shown, but the floor the purchase is held to is 499 each.
    expect(await throughBoth(999n, 2, 1_010n)).toEqual([MOVED, MOVED])
    expect(await throughBoth(1n, 1, 10_000n)).toEqual([MOVED, MOVED])
  })

  it('walks a price drop of 0.5 percent (passes) and 1.5 percent (refused) from the figure priceGift showed', async () => {
    const QUOTE = 1_000_000_000n
    const PEOPLE = 2
    // The order at Send after a move of `dropBps`, with the lowest floor the purchase's 99 percent rule allows.
    const atSend = (dropBps: bigint) => {
      const stockOut = (QUOTE * (10_000n - dropBps)) / 10_000n
      return { stockOut, minStockOut: (stockOut * 99n + 99n) / 100n }
    }
    for (const chainId of [8453, 56] as const) {
      const priced = await priceGift(
        { chainId, token: chainId === 56 ? NVDAB : BASE_STOCK, people: PEOPLE, total: 50_000_000n },
        priceIO({
          baseServer: baseServer(async () => ({ kind: 'price', blockNumber: 1n, stockOut: QUOTE, minStockOut: 990_000_000n, priceImpactBps: 0n, sharesPerSlotAtLeast: 495_000_000n })),
          bnbServer: bnbServer(async () => ({ kind: 'price', block: 1n, stockOut: QUOTE, minStockOut: 990_000_000n, sharesPerSlotAtLeast: 495_000_000n })),
          baseShares: async (_token, amount) => ({ count: amount, decimals: 8 }),
          bnbReader: () => multicallOf(async () => [E18, 8]),
        }),
      )
      const shown = priced.kind === 'priced' ? priced.perSlotAtLeast : -1n
      expect(shown).toBe(490_000_000n)
      const walk = async (dropBps: bigint) => {
        const { stockOut, minStockOut } = atSend(dropBps)
        return (await throughBoth(minStockOut, PEOPLE, stockOut, shown)).map((answer) => answer.kind)
      }
      // 0.5 percent down: the floor is 985,050,000, or 492,525,000 each, above the 490,000,000 shown.
      expect(await walk(50n)).toEqual(['order', 'order'])
      expect(await walk(0n)).toEqual(['order', 'order'])
      // 1.5 percent down: the floor is 975,150,000, or 487,575,000 each, under the figure shown.
      expect(await walk(150n)).toEqual(['refused', 'refused'])
    }
  })
})

describe('the stop and refusal words', () => {
  const stop = (reason: BuyStopReason, code?: string) => ({ reason, ...(code === undefined ? {} : { code }) })

  it('buyStopText adds the server code only where the spec says', () => {
    expect(buyStopText(stop('server_refused', 'quote:over_cap'))).toBe(`${wordsFor('server_refused')} ${wordsFor('quote:over_cap')}`)
    expect(buyStopText(stop('relay_refused', 'relay_failed:timeout'))).toBe(`${wordsFor('relay_refused')} ${wordsFor('relay_failed:timeout')}`)
    expect(buyStopText(stop('relay_refused', 'relayed_before:pending'))).toBe(`${wordsFor('relay_refused')} ${wordsFor('relayed_before:pending')}`)
    expect(buyStopText(stop('server_refused'))).toBe(wordsFor('server_refused'))
    // A check's own rule or a read-back answer names nothing a sender can act on, so only the stop's words show.
    for (const [reason, code] of [
      ['order_mismatch', 'wrong_vault'],
      ['proof_mismatch', 'expired'],
      ['not_read_back', 'not_seen'],
      ['approve_failed', 'reverted'],
      ['lost_touch', 'no_reply'],
    ] as const) {
      expect(buyStopText(stop(reason, code))).toBe(wordsFor(reason))
    }
  })

  it('says a price refusal in its words, and offers another try except where nothing could change', () => {
    const finals = [
      'bad_request',
      'price:bad_request',
      'price:blocked_place',
      'price:unknown_vault',
      'price:unlisted_token',
      'price:bad_slots',
      'price:bad_amount',
      'price:over_cap',
      'price:too_little_each',
      'price:impact_too_high',
    ]
    for (const code of finals) expect(basePriceRefusal(code)).toEqual({ text: wordsFor(code), again: false })
    for (const code of ['price:quote_failed', 'price:rate_limited', 'price:vault_paused', 'no_reply', 'bad_reply', 'unavailable', 'something_new']) {
      expect(basePriceRefusal(code)).toEqual({ text: wordsFor(code), again: true })
    }
  })
})

describe('the words the page adds', () => {
  const EM_DASH = String.fromCodePoint(8212)
  const naming = { name: 'Apple', dollars: '$25' }

  // Each is a Record over the engine's own row type, so the typecheck fails the day a row has no label here.
  const BASE_LABELS = {
    prove: 'Prove this wallet is yours (a free signature)',
    price: "Get Moi's price and check it",
    batch: 'Buy Apple and seal the gift',
    sign: 'Sign the $25 USDC payment (free)',
    relay: 'Moi sends the purchase and pays its fee',
    allow: 'Allow $25 of USDC for the purchase',
    buy: 'Buy Apple and seal the gift',
    read: 'Read the gift back and make its link',
  } as const satisfies Record<BuyRowId, string>
  const BNB_LABELS = {
    allow_permit2: 'Let Permit2 spend exactly $25 of USDT',
    prove: 'Prove this wallet is yours (a free signature)',
    price: "Get Moi's price and check it",
    sign_payment: 'Sign the $25 USDT payment (free)',
    relay: 'Moi sends the purchase and pays its fee',
    read: 'Read the gift back and make its link',
  } as const satisfies Record<BnbBuyRow, string>

  const NEW_WORDS = {
    BASE_CHECKING_WORDS: 'Moi is getting the price for this gift and checking your wallet holds enough USDC. Nothing is spent by checking.',
    BASE_SHORT_WORDS: 'This wallet holds less USDC on Base than the gift. Add USDC on Base and check again.',
    BASE_NO_BALANCE_WORDS: 'Moi could not read your USDC on Base just now. Try again in a minute.',
    BASE_NOT_OPEN_WORDS: 'Sending on Base is not open right now.',
    NO_COUNT: 'The chain did not answer, so the shares in this gift could not be counted. Nothing was spent. Try again in a minute.',
    NOTE_UNSTORABLE: 'The note has characters that cannot be stored. Remove any unusual symbols.',
    BNB_PERMIT2_WORDS:
      "Your wallet asks you up to three times: to let Permit2, a payment contract many apps use, spend exactly this gift's USDT (a tiny BNB fee, skipped if it already can), then a free signature that proves this wallet is yours, then a free signature for the payment. Moi then sends the purchase privately, so trading bots can't see it coming, and pays its fee. The gift's link is made in this browser, so keep this tab open until the link shows.",
    BNB_CHECKING_WORDS: 'Moi is getting the price for this gift and checking your wallet holds enough USDT. Nothing is spent by checking.',
    BNB_NOT_SOLD_WORDS: 'SPYB and QQQB are not on this list yet: Moi buys a stock only when it has a second price to check Binance against.',
  }
  const said = {
    BASE_CHECKING_WORDS,
    BASE_SHORT_WORDS,
    BASE_NO_BALANCE_WORDS,
    BASE_NOT_OPEN_WORDS,
    NO_COUNT: NO_COUNT.text,
    NOTE_UNSTORABLE,
    BNB_PERMIT2_WORDS,
    BNB_CHECKING_WORDS,
    BNB_NOT_SOLD_WORDS,
  }

  it('every BuyRowId and BnbBuyRow has a label', () => {
    for (const [id, label] of Object.entries(BASE_LABELS)) expect(buyRowLabel(id as BuyRowId, naming.name, naming.dollars)).toBe(label)
    for (const [id, label] of Object.entries(BNB_LABELS)) expect(bnbBuyRowLabel(id as BnbBuyRow, naming)).toBe(label)
  })

  it('says every new word word for word', () => {
    expect(said).toEqual(NEW_WORDS)
    expect(NO_COUNT.again).toBe(true)
    expect(CHAIN_CARDS.find((card) => card.chain === 'bnb')).toMatchObject({ who: 'One friend or a group', said: 'You pay in USDT. A gift can go to one friend or a group.' })
  })

  it('no new word holds an em-dash', () => {
    const card = CHAIN_CARDS.find((entry) => entry.chain === 'bnb')
    const texts = [...Object.values(said), ...Object.values(BASE_LABELS), ...Object.values(BNB_LABELS), card?.who ?? '', card?.said ?? '']
    expect(texts.length).toBe(25)
    for (const text of texts) expect(text).not.toContain(EM_DASH)
  })
})
