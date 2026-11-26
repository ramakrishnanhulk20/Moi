import { giftVaultAbi } from '@moi/base/abi/giftVault'
import { withBuilderCode } from '@moi/base/builderCode'
import { GiftState, type Gift } from '@moi/base/vault'
import { giftVaultAbi as bnbGiftVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import type { Gift as BnbGift } from '@moi/bnb/vault'
import { encodeFunctionData, type Address, type Hex } from 'viem'
import type { FinalState } from './sentGifts.ts'

// How a sender gets an unopened gift back. The vault has three doors, and which one fits depends on the gift:
// a gift for one person goes back on the word of its key, a drop is closed by the wallet that sent it, and any
// gift past its time can be returned by anyone. None of them needs Moi's permission.

/** 'decline': by the gift's key. 'close': by the sender's wallet. 'refund': by any wallet, once the gift's time is up. */
export type TakeBackWay = 'decline' | 'close' | 'refund'

/** A call for a wallet to send. The wallet works out its own fee limit. */
export type WalletCall = Readonly<{ to: Address; data: Hex }>

/**
 * The way to take a gift back at `chainNow`, or null when there is nothing to take back or no way to. A gift
 * for one person needs its key, so `holdsKey` says whether this browser still has it.
 */
export function takeBackWay(gift: Pick<Gift, 'state' | 'slots' | 'claimed' | 'expiry'>, holdsKey: boolean, chainNow: bigint): TakeBackWay | null {
  if (gift.state !== GiftState.Open || gift.claimed >= gift.slots) return null
  if (chainNow >= gift.expiry) return 'refund'
  if (gift.slots === 1) return holdsKey ? 'decline' : null
  return 'close'
}

/** How a gift ended, from the vault's record, or null while it can still change. */
export function finalOf(gift: Pick<Gift, 'state'>): FinalState | null {
  switch (gift.state) {
    case GiftState.Claimed:
      return 'claimed'
    case GiftState.Declined:
      return 'declined'
    case GiftState.Closed:
      return 'closed'
    case GiftState.Refunded:
      return 'refunded'
    default:
      return null
  }
}

/** The vault's close(giftId): the drop's sender takes back every share nobody has opened. Only the sender's wallet can send it. */
export function closeCall(vault: Address, giftId: bigint): WalletCall {
  return { to: vault, data: withBuilderCode(encodeFunctionData({ abi: giftVaultAbi, functionName: 'close', args: [giftId] })) }
}

/** The vault's refund(giftId): returns an expired gift to its sender. Any wallet can send it. */
export function refundCall(vault: Address, giftId: bigint): WalletCall {
  return { to: vault, data: withBuilderCode(encodeFunctionData({ abi: giftVaultAbi, functionName: 'refund', args: [giftId] })) }
}

/** The vault's decline(giftId, keySignature), for a wallet to send itself when Moi does not pay the fee for it. */
export function declineCall(vault: Address, giftId: bigint, keySignature: Hex): WalletCall {
  return { to: vault, data: withBuilderCode(encodeFunctionData({ abi: giftVaultAbi, functionName: 'decline', args: [giftId, keySignature] })) }
}

/**
 * The way to take a BNB Chain gift back at `chainNow`, or null. The BNB vault has one door: refund, once the
 * gift's time is up, for a gift that is still open. Before then it has no way to cancel, so there is nothing to offer.
 */
export function bnbTakeBackWay(gift: Pick<BnbGift, 'state' | 'expiry'>, chainNow: bigint): 'refund' | null {
  return gift.state === 'Open' && chainNow >= gift.expiry ? 'refund' : null
}

/** How a BNB Chain gift ended, from the BNB vault's own state names, or null while it can still change. */
export function bnbFinalOf(gift: Pick<BnbGift, 'state'>): FinalState | null {
  if (gift.state === 'Claimed') return 'claimed'
  if (gift.state === 'Refunded') return 'refunded'
  return null
}

/**
 * The BNB vault's refund(giftId): returns an expired gift's shares to the wallet that sent them, whichever wallet
 * sends the call. Plain, with no Builder Code after it: that code is a Base attribution and means nothing here.
 */
export function bnbRefundCall(vault: Address, giftId: bigint): WalletCall {
  return { to: vault, data: encodeFunctionData({ abi: bnbGiftVaultAbi, functionName: 'refund', args: [giftId] }) }
}
