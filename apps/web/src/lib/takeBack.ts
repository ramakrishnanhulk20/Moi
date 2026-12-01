import { giftVaultAbi } from '@moi/base/abi/giftVault'
import { withBuilderCode } from '@moi/base/builderCode'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { GiftState, type Gift } from '@moi/base/vault'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { giftVaultAbi as bnbGiftVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import type { Gift as BnbGift } from '@moi/bnb/vault'
import type { GiftState as EscrowGiftState } from '@moi/escrow/state'
import { BaseError, decodeErrorResult, encodeFunctionData, isHex, type Abi, type Address, type Hex, type PublicClient } from 'viem'
import type { FinalState, SentGift } from './sentGifts.ts'
import { giftIdInRange, v3VaultAddress, type TakeBackEvent, type VaultChainId, type VaultGift } from './vaultGiftRead.ts'

// How a sender gets an unopened gift back. The first vaults have three doors, and which one fits depends on the
// gift: a gift for one person goes back on the word of its key, a drop is closed by the wallet that sent it, and any
// gift past its time can be returned by anyone. A version 3 vault adds a fourth: the sender's own wallet takes a
// personal gift back before it runs out, with no key at all. None of them needs Moi's permission.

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

const V3_ABIS: Readonly<Record<VaultChainId, Abi>> = Object.freeze({ 8453: b20GiftVaultAbi, 56: bStockGiftVaultAbi })

// A version 3 call names its vault through the registry, so a call meant for one vault can never be built for the
// first vault or for a vault Moi does not run. Base calls carry Moi's Builder Code after them as every Base call
// this page sends does; on BNB Chain that code is a Base attribution and means nothing, so those calls are plain.
function vaultCall(chainId: VaultChainId, vault: Address, functionName: 'takeBack' | 'close' | 'refund', giftId: bigint): WalletCall {
  const to = v3VaultAddress(chainId, vault)
  if (to === null) throw new RangeError("This is not one of Moi's version 3 vaults on that chain.")
  if (!giftIdInRange(giftId)) throw new RangeError('A gift id runs from 1 to the largest number a vault can hold.')
  const data = encodeFunctionData({ abi: V3_ABIS[chainId], functionName, args: [giftId] })
  return { to, data: chainId === 8453 ? withBuilderCode(data) : data }
}

/**
 * A version 3 vault's takeBack(giftId): the sender's own wallet takes a personal gift back before it runs out. Only
 * that wallet can send it. Throws RangeError for a vault that is not one of Moi's version 3 vaults on `chainId`, or
 * a gift id outside 1 to uint256.
 */
export function takeBackCall(chainId: VaultChainId, vault: Address, giftId: bigint): WalletCall {
  return vaultCall(chainId, vault, 'takeBack', giftId)
}

/**
 * The vault's close(giftId): the drop's sender takes back every share nobody has opened. Only the sender's wallet can
 * send it. With a chain id first, the call is a version 3 vault's, built as takeBackCall builds its own and refused
 * the same way; without one, it is the first Base vault's.
 */
export function closeCall(vault: Address, giftId: bigint): WalletCall
export function closeCall(chainId: VaultChainId, vault: Address, giftId: bigint): WalletCall
export function closeCall(first: Address | VaultChainId, second: Address | bigint, third?: bigint): WalletCall {
  if (typeof first === 'number') return vaultCall(first, second as Address, 'close', third as bigint)
  return { to: first, data: withBuilderCode(encodeFunctionData({ abi: giftVaultAbi, functionName: 'close', args: [second as bigint] })) }
}

/**
 * The vault's refund(giftId): returns an expired gift to its sender. Any wallet can send it. With a chain id first,
 * the call is a version 3 vault's, as closeCall; without one, it is the first Base vault's.
 */
export function refundCall(vault: Address, giftId: bigint): WalletCall
export function refundCall(chainId: VaultChainId, vault: Address, giftId: bigint): WalletCall
export function refundCall(first: Address | VaultChainId, second: Address | bigint, third?: bigint): WalletCall {
  if (typeof first === 'number') return vaultCall(first, second as Address, 'refund', third as bigint)
  return { to: first, data: withBuilderCode(encodeFunctionData({ abi: giftVaultAbi, functionName: 'refund', args: [second as bigint] })) }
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

/**
 * The ways back for a gift in a version 3 vault. 'moi_decline': Moi sends the hand-back the gift's key signs and pays
 * its fee. 'take_back': the sending wallet takes a personal gift back before it runs out. 'close': the sending wallet
 * ends a drop. 'refund': any wallet returns a gift that has run out.
 */
export type VaultTakeBackWay = 'moi_decline' | 'take_back' | 'close' | 'refund'

/**
 * Who sends each way and pays its fee, and the vault's own event that counts it as done (ruling K): a way is done only
 * when that event, for this gift and its sender, is in a receipt from Moi's reader.
 */
export const VAULT_WAYS: Readonly<Record<VaultTakeBackWay, Readonly<{ payer: 'moi' | 'sender' | 'any_wallet'; event: 'GiftDeclined' | TakeBackEvent }>>> = Object.freeze({
  moi_decline: Object.freeze({ payer: 'moi', event: 'GiftDeclined' }),
  take_back: Object.freeze({ payer: 'sender', event: 'GiftTakenBack' }),
  close: Object.freeze({ payer: 'sender', event: 'DropClosed' }),
  refund: Object.freeze({ payer: 'any_wallet', event: 'GiftRefunded' }),
})

/**
 * What decides the ways back. `holdsKey`: this browser still holds the gift's key. `sponsored`: Moi pays the fee on
 * this gift (slotSponsored). `chainNow`: the chain's own clock, in seconds. `isDrop`: the gift has two or more slots,
 * the vault's own test for a drop.
 */
export type VaultWayContext = Readonly<{ holdsKey: boolean; sponsored: boolean; chainNow: bigint; isDrop: boolean }>

/**
 * The ways back for a version 3 gift, in order (rulings I and J). The first is the one to offer; any after it is what
 * the row falls back to when Moi will not send the first. A personal gift goes back by Moi's paid hand-back when this
 * browser holds its key and Moi sponsors it, and by the sending wallet otherwise: takeBack before its expiry, refund
 * from it on. A drop is closed by its sending wallet, and from its expiry on may also be refunded. A gift that is not
 * Open has no way back. Anything but a plain true for `holdsKey` or `sponsored` counts as false.
 */
export function vaultTakeBackWays(gift: Pick<VaultGift, 'state' | 'expiry'>, { holdsKey, sponsored, chainNow, isDrop }: VaultWayContext): VaultTakeBackWay[] {
  if (gift.state !== 'Open') return []
  const expired = chainNow >= gift.expiry
  if (isDrop) return expired ? ['close', 'refund'] : ['close']
  const wallet: VaultTakeBackWay = expired ? 'refund' : 'take_back'
  return holdsKey === true && sponsored === true ? ['moi_decline', wallet] : [wallet]
}

/**
 * The servers' $0.50 a slot below which Moi pays no fee to hand a gift back (SPONSOR_GAS_FLOOR_USD8 in dollars with 8
 * decimals), here in millionths of a dollar, the unit a saved gift's usdcIn is in. A test holds the two equal.
 */
export const SPONSOR_FLOOR_MICRO_USD = 500_000n

const DOLLARS = /^(0|[1-9][0-9]{0,77})$/

/**
 * True when one slot of a saved gift was worth at least $0.50 when it was made, counted as the dollars paid split
 * between its people (Q5). A record with no figure, the first BNB site's '0' among them, or one that does not read,
 * is not sponsored. Only a guess at which way to offer first: Moi's server prices the gift again before it pays.
 */
export function slotSponsored(sent: Pick<SentGift, 'usdcIn' | 'people'>): boolean {
  if (typeof sent.usdcIn !== 'string' || !DOLLARS.test(sent.usdcIn)) return false
  if (!Number.isSafeInteger(sent.people) || sent.people < 1) return false
  return BigInt(sent.usdcIn) >= SPONSOR_FLOOR_MICRO_USD * BigInt(sent.people)
}

/** What a call would do if sent now: go through, be undone by the vault with `revertData`, or unknown, because the read failed. */
export type DryRun = Readonly<{ ok: true }> | Readonly<{ ok: false; revertData: Hex }> | Readonly<{ failed: true }>

/** A call to run unsent, from the wallet that would send it. */
export type DryRunRequest = Readonly<{ from: Address; to: Address; data: Hex }>

/** Whether the wallet may open for a take-back, or the words that say why not. */
export type BeforeWallet = Readonly<{ go: true }> | Readonly<{ go: false; words: string }>

/**
 * Runs calls unsent at the latest block on `reader`, Moi's own reader for the chain. A call counts as undone only when
 * the node hands back revert data, read from the error as the revert namers read it; any other failure, or no reader,
 * is 'failed'. The answer never throws.
 */
export function dryRunOn(reader: Pick<PublicClient, 'call'> | undefined): (request: DryRunRequest) => Promise<DryRun> {
  return async ({ from, to, data }) => {
    if (reader === undefined) return { failed: true }
    try {
      await reader.call({ account: from, to, data })
      return { ok: true }
    } catch (error) {
      if (!(error instanceof BaseError)) return { failed: true }
      const inner = error.walk() as { data?: unknown }
      const found = typeof inner.data === 'object' && inner.data !== null ? (inner.data as { data?: unknown }).data : inner.data
      return typeof found === 'string' && isHex(found) ? { ok: false, revertData: found } : { failed: true }
    }
  }
}

/**
 * Runs a take-back call unsent before any wallet opens, so a sender never pays a fee for a call the vault would undo
 * (V3-C32). An undone call stops with `explain`'s words for the vault's answer. A call that would go through opens the
 * wallet, and so does a read that failed: Moi's reader being down must never block a sender's own way back, and the
 * wallet checks the call again itself. Never throws unless `explain` does.
 */
export async function checkBeforeWallet(read: (request: DryRunRequest) => Promise<DryRun>, call: WalletCall, from: Address, explain: (revertData: Hex) => string): Promise<BeforeWallet> {
  let answer: DryRun
  try {
    answer = await read({ from, to: call.to, data: call.data })
  } catch {
    return { go: true }
  }
  if ('failed' in answer || answer.ok) return { go: true }
  return { go: false, words: explain(answer.revertData) }
}

/** How long the check before the wallet may take, in milliseconds. A read slower than this lets the wallet open. */
export const CHECK_BEFORE_WALLET_MS = 6_000

/**
 * `check`'s answer, or a go when it has not answered within `ms` or it rejects. As with a failed read, a slow reader
 * must never hold up a sender's own way back, and the wallet checks the call again itself. Never rejects.
 */
export function boundedCheck(check: Promise<BeforeWallet>, ms: number = CHECK_BEFORE_WALLET_MS): Promise<BeforeWallet> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ go: true }), ms)
    check.then(
      (answer) => {
        clearTimeout(timer)
        resolve(answer)
      },
      () => {
        clearTimeout(timer)
        resolve({ go: true })
      },
    )
  })
}

/**
 * The name of the vault's own error in `revertData`, read with the ABI of the vault a take-back goes to: the version 3
 * vault's on that chain when `v3`, the first vault's otherwise. Undefined when the data is none of that vault's errors.
 */
export function backErrorName(chainId: number, v3: boolean, revertData: Hex): string | undefined {
  const abi: Abi = chainId === 56 ? (v3 ? bStockGiftVaultAbi : bnbGiftVaultAbi) : v3 ? b20GiftVaultAbi : giftVaultAbi
  try {
    return decodeErrorResult({ abi, data: revertData }).errorName
  } catch {
    return undefined
  }
}

/** How a version 3 gift ended, from its state's name, or null while it can still change. */
export function vaultFinalOf(state: EscrowGiftState<'v3'>): FinalState | null {
  switch (state) {
    case 'Claimed':
      return 'claimed'
    case 'Declined':
      return 'declined'
    case 'TakenBack':
      return 'taken_back'
    case 'Closed':
      return 'closed'
    case 'Refunded':
      return 'refunded'
    default:
      return null
  }
}
