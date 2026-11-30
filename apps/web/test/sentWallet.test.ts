// Not covered here: the wallet part's own screen, a real wallet, or a real node. There is no browser in this suite, so
// SentWallet's send() is not drawn or tapped; these tests prove the check it runs before any wallet opens, with a
// stand-in reader: a call the vault would undo stops with the vault's own words, and a call that would go through,
// or a read that fails, lets the wallet open, so Moi's reader being down never blocks a sender's own way back.
import { giftVaultAbi as firstBaseAbi } from '@moi/base/abi/giftVault'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { giftVaultAbi as firstBnbAbi } from '@moi/bnb/generated/giftVaultAbi'
import { BaseError, encodeErrorResult, getAddress, type Abi, type Address, type Hex } from 'viem'
import { describe, expect, it, vi } from 'vitest'
import { backRevertDataWords } from '../src/lib/sentWords.ts'
import { bnbRefundCall, checkBeforeWallet, closeCall, dryRunOn, refundCall, takeBackCall, type WalletCall } from '../src/lib/takeBack.ts'
import { currentVaultOn, firstVaultOn, type VaultRecord } from '../src/lib/vaults.ts'

function addressOf(vault: VaultRecord | null): Address {
  if (vault === null) throw new Error('The vault list is missing a vault these tests read.')
  return vault.address
}

const BASE_V3 = addressOf(currentVaultOn(8453))
const BNB_V3 = addressOf(currentVaultOn(56))
const BASE_FIRST = addressOf(firstVaultOn(8453))
const BNB_FIRST = addressOf(firstVaultOn(56))
const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const NOT_OPEN = 'This gift is no longer open, so there is nothing left to take back.'
const FALLBACK = 'The chain turned that down. Nothing changed.'

/** A reader whose eth_call is undone by the vault with `data`, as viem reports it. */
const undoing = (data: unknown) => ({
  call: vi.fn(async (_request: unknown) => {
    throw new BaseError('The call was undone.', { cause: { data } as never })
  }),
})

const passing = () => ({ call: vi.fn(async (_request: unknown) => ({ data: '0x' as Hex })) })

const wordsFor = (chainId: number, v3: boolean) => (revertData: Hex) => backRevertDataWords(chainId, v3, revertData)

describe('the check before the wallet opens', () => {
  it.each<[string, number, boolean, Abi, WalletCall]>([
    ["Base's version 3 vault", 8453, true, b20GiftVaultAbi, takeBackCall(8453, BASE_V3, 41n)],
    ["BNB Chain's version 3 vault", 56, true, bStockGiftVaultAbi, closeCall(56, BNB_V3, 41n)],
    ["Base's first vault", 8453, false, firstBaseAbi, refundCall(BASE_FIRST, 41n)],
    ["BNB Chain's first vault", 56, false, firstBnbAbi, bnbRefundCall(BNB_FIRST, 41n)],
  ])('stops on GiftNotOpen from %s with its words, and never opens the wallet', async (_, chainId, v3, abi, call) => {
    const reader = undoing(encodeErrorResult({ abi, errorName: 'GiftNotOpen' }))
    expect(await checkBeforeWallet(dryRunOn(reader), call, SENDER, wordsFor(chainId, v3))).toEqual({ go: false, words: NOT_OPEN })
    expect(reader.call).toHaveBeenCalledTimes(1)
    expect(reader.call).toHaveBeenCalledWith({ account: SENDER, to: call.to, data: call.data })
  })

  it('stops with the plain words when the vault undoes the call with an error it does not name', async () => {
    const call = takeBackCall(8453, BASE_V3, 41n)
    for (const data of ['0xdeadbeef', '0x', encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: 'StockShort' })]) {
      expect(await checkBeforeWallet(dryRunOn(undoing(data)), call, SENDER, wordsFor(8453, true))).toEqual({ go: false, words: FALLBACK })
    }
  })

  it('opens the wallet when the call would go through', async () => {
    const reader = passing()
    const call = takeBackCall(56, BNB_V3, 41n)
    expect(await checkBeforeWallet(dryRunOn(reader), call, SENDER, wordsFor(56, true))).toEqual({ go: true })
    expect(reader.call).toHaveBeenCalledWith({ account: SENDER, to: BNB_V3, data: call.data })
  })

  it('opens the wallet when the read itself fails, and never throws', async () => {
    const call = takeBackCall(8453, BASE_V3, 41n)
    const words = wordsFor(8453, true)
    const offline = { call: async () => Promise.reject(new TypeError('fetch failed')) }
    const noData = { call: async () => Promise.reject(new BaseError('HTTP request failed.')) }
    const oddData = undoing({ not: 'hex' })
    for (const reader of [offline, noData, oddData]) {
      expect(await checkBeforeWallet(dryRunOn(reader), call, SENDER, words)).toEqual({ go: true })
    }
    expect(await checkBeforeWallet(dryRunOn(undefined), call, SENDER, words)).toEqual({ go: true })
    const broken = async () => Promise.reject(new Error('the read broke'))
    expect(await checkBeforeWallet(broken, call, SENDER, words)).toEqual({ go: true })
  })
})
