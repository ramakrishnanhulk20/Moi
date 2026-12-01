import type { Gift } from '@moi/base/vault'
import type { Gift as BnbGift } from '@moi/bnb/vault'
import type { Hex } from 'viem'
import type { RefusalWords } from './claimWords.ts'
import { giftStanding, vaultGiftStanding } from './giftView.ts'
import { dollarsText } from './sendTerms.ts'
import type { SentGift } from './sentGifts.ts'
import { backErrorName, slotSponsored, VAULT_WAYS, type TakeBackWay, type VaultTakeBackWay } from './takeBack.ts'
import { v3VaultAddress, type VaultGift, type VaultGiftSnapshot } from './vaultGiftRead.ts'
import { shortAddress } from './vaults.ts'
import type { WalletFault } from './walletFault.ts'

// What the list of sent gifts says about each one, worked out from the vault's record at the chain's own time.

/** 'waiting': still open. 'opened': it reached its people. 'back': it returned to the sender. 'over': out of time, or not found. */
export type SentTone = 'waiting' | 'opened' | 'back' | 'over'

export type SentChip = Readonly<{ text: string; tone: SentTone }>

type Counted = Pick<Gift, 'state' | 'opensAt' | 'expiry' | 'slots' | 'claimed'>

const opened = (gift: Readonly<{ slots: number; claimed: number }>) => `${gift.claimed.toLocaleString('en-US')} of ${gift.slots.toLocaleString('en-US')} opened`

/**
 * What every row is called, first vault or version 3, in visible text: "Gift 41 · NVIDIA (NVDA)". A record that kept
 * only a name or only a ticker shows that one; a record that kept neither says "A stock".
 */
export function giftLabel(sent: Pick<SentGift, 'giftId' | 'name' | 'ticker'>): string {
  const name = sent.name.trim()
  const ticker = sent.ticker.trim()
  const stock = name !== '' && ticker !== '' && name !== ticker ? `${name} (${ticker})` : name || ticker || 'A stock'
  return `Gift ${sent.giftId} · ${stock}`
}

/** The short label beside a sent gift. A drop always says how many people have opened it. */
export function sentChip(gift: Counted, chainNow: bigint): SentChip {
  const drop = gift.slots > 1
  switch (giftStanding(gift, chainNow)) {
    case 'ready':
    case 'not_open_yet':
      return { text: drop ? opened(gift) : 'Waiting to be opened', tone: 'waiting' }
    case 'full':
    case 'claimed':
      return { text: drop ? 'All opened' : 'Opened', tone: 'opened' }
    case 'declined':
      return { text: 'Returned to you', tone: 'back' }
    case 'closed':
      return { text: `Closed, ${opened(gift)}`, tone: 'back' }
    case 'refunded':
      return { text: drop ? `Ran out, ${opened(gift)}` : 'Ran out, returned to you', tone: 'back' }
    case 'expired':
      return { text: drop ? `Ran out, ${opened(gift)}` : 'Ran out', tone: 'over' }
    case 'missing':
      return { text: 'Not on the chain', tone: 'over' }
  }
}

/** What taking a gift back means, said before the sender agrees to it, and the words on the button that does it. */
export const TAKE_BACK_WORDS: Readonly<Record<TakeBackWay, Readonly<{ offer: string; ask: string; yes: string }>>> = {
  decline: {
    offer: 'Take it back',
    ask: 'Take this gift back? Its link stops working, and the shares return to the wallet that sent them. This cannot be undone.',
    yes: 'Yes, take it back',
  },
  close: {
    offer: 'Close the drop',
    ask: 'Close this drop? Nobody else can open it, and the shares nobody opened return to your wallet. This cannot be undone.',
    yes: 'Yes, close it',
  },
  refund: {
    offer: 'Bring it back now',
    ask: 'This gift ran out of time. It comes back to the wallet that sent it by itself, or any wallet can bring it back now by paying the network fee.',
    yes: 'Bring it back now',
  },
}

/** What the refund asks in place of TAKE_BACK_WORDS.refund.ask while the chain's keeper is not known to work. */
export const REFUND_ASK_BY_HAND = 'This gift ran out of time. Bring its shares back to the wallet that sent it? Any wallet can do this by paying the network fee.'

/** The question asked before a first-vault take-back. Only the refund's question promises "by itself", so only it depends on `keeperWorking`. */
export function takeBackAsk(way: TakeBackWay, keeperWorking: boolean): string {
  return way === 'refund' && !keeperWorking ? REFUND_ASK_BY_HAND : TAKE_BACK_WORDS[way].ask
}

/** The lines a first-vault Base row says about the way back, the promise only while Base's keeper works. */
export const BASE_SENT_WORDS = {
  waits: (day: string, keeperWorking: boolean) =>
    keeperWorking ? `Waits until ${day}. After that, what is left comes back to your wallet by itself.` : `Waits until ${day}. After that, you can bring back what is left from Your gifts.`,
  ranOut: (keeperWorking: boolean) => (keeperWorking ? 'It comes back to the wallet that sent it by itself.' : 'You can bring it back to the wallet that sent it.'),
} as const

// Why the vault undid a take-back, by the name of its own error.
const BACK_VAULT_WORDS: Readonly<Record<string, string>> = {
  GiftNotOpen: 'This gift is no longer open, so there is nothing left to take back.',
  NotSender: 'Only the wallet that sent this drop can close it.',
  GiftNotExpired: 'This gift has not run out of time yet.',
  NotADrop: 'This gift is for one person, so it is taken back with its link, not closed.',
  NotPersonalGift: 'This is a drop, so the wallet that sent it closes it.',
  BadKeySignature: 'The link this browser holds does not fit this gift, so it cannot take it back.',
}

/** The words for a take-back the chain undid. `name` is the vault's error, when it could be read. */
export function backRevertWords(name: string | undefined): string {
  // Own keys only, so an error named like an inherited property ('constructor') gets the fallback, not a function.
  return name !== undefined && Object.hasOwn(BACK_VAULT_WORDS, name) ? (BACK_VAULT_WORDS[name] as string) : 'The chain turned that down. Nothing changed.'
}

/** The words for a wallet that did not send a take-back. `coin` is what the chain's fee is paid in. */
export function backFaultWords(fault: WalletFault, coin: string): string {
  if (fault === 'refused') return 'You said no in your wallet. Nothing changed.'
  if (fault === 'no_fee') return `This wallet does not hold enough ${coin} to pay the network fee. Nothing changed.`
  return 'Your wallet could not send that. Nothing changed.'
}

/** Said when Moi's server could not be heard after being asked to take a gift back. */
export const BACK_LOST_TOUCH: RefusalWords = { text: 'This page lost touch with Moi before it heard back. Look again in a minute to see where the gift stands.', again: true }

/**
 * Where a BNB Chain gift stands. 'waiting': open, with time left. 'ran_out': open and past its time, so it can be
 * taken back. 'opened': claimed. 'back': returned to its sender. 'missing': the vault has no such gift.
 */
export type BnbSentStanding = 'waiting' | 'ran_out' | 'opened' | 'back' | 'missing'

/**
 * A BNB Chain gift's standing at `chainNow`, the chain's own clock in seconds. A gift already opened or returned
 * stays that, even past its time. The BNB vault stops a claim and starts a refund at the same second: its expiry.
 */
export function bnbSentStanding(gift: Pick<BnbGift, 'state' | 'expiry'>, chainNow: bigint): BnbSentStanding {
  switch (gift.state) {
    case 'Claimed':
      return 'opened'
    case 'Refunded':
      return 'back'
    case 'Open':
      return chainNow >= gift.expiry ? 'ran_out' : 'waiting'
    case 'None':
      return 'missing'
  }
}

/** The short label beside a BNB Chain gift, in the words Base's list uses for the same moments. */
export function bnbSentChip(gift: Pick<BnbGift, 'state' | 'expiry'>, chainNow: bigint): SentChip {
  switch (bnbSentStanding(gift, chainNow)) {
    case 'waiting':
      return { text: 'Waiting to be opened', tone: 'waiting' }
    case 'ran_out':
      return { text: 'Ran out', tone: 'over' }
    case 'opened':
      return { text: 'Opened', tone: 'opened' }
    case 'back':
      return { text: 'Returned to you', tone: 'back' }
    case 'missing':
      return { text: 'Not on the chain', tone: 'over' }
  }
}

/** The lines a BNB Chain row says. None of them promises a gift comes back by itself: on BNB Chain it does not. */
export const BNB_SENT_WORDS = {
  waits: (day: string) => `Waits until ${day}. After that you can take it back here.`,
  ranOut: 'It ran out of time. Take it back to the wallet that sent it.',
  oldSite: 'from the old Moi site',
} as const

/** The one door a BNB Chain gift has back to its sender: what is offered, what is asked first, and the yes. */
export const BNB_TAKE_BACK_WORDS: Readonly<{ offer: string; ask: string; yes: string }> = {
  offer: 'Take it back',
  ask: 'This gift ran out of time. Take the shares back to the wallet that sent them? Your wallet pays a small BNB network fee.',
  yes: 'Yes, take it back',
}

/**
 * The facts line of a BNB Chain row. `usdcIn` is the dollars paid in millionths of a dollar; a record the first
 * BNB site kept holds '0' there, because that site kept no figure, and says where it came from instead.
 */
export function bnbFactsLine(usdcIn: string, day: string, chain: string): string {
  const paid = BigInt(usdcIn)
  if (paid === 0n) return `For one friend · sent ${day} ${BNB_SENT_WORDS.oldSite} on ${chain}`
  return `${dollarsText(paid)} for one friend · sent ${day} on ${chain}`
}

/**
 * The short label beside a version 3 gift, read with vaultGiftStanding at the reading's own block: the words the first
 * vaults' rows use for the same moments, and "Taken back" for a gift its sender's wallet took back. A gift whose
 * claims Moi has stopped is still waiting, as far as its sender is concerned.
 */
export function vaultSentChip(read: Pick<VaultGiftSnapshot, 'gift' | 'chainNow' | 'slotsLeft' | 'approverStopped'>): SentChip {
  const { gift } = read
  const drop = gift.slots > 1
  switch (vaultGiftStanding(gift, read.chainNow, read.slotsLeft, read.approverStopped)) {
    case 'ready':
    case 'not_open_yet':
    case 'claims_stopped':
      return { text: drop ? opened(gift) : 'Waiting to be opened', tone: 'waiting' }
    case 'full':
    case 'claimed':
      return { text: drop ? 'All opened' : 'Opened', tone: 'opened' }
    case 'declined':
      return { text: 'Returned to you', tone: 'back' }
    case 'taken_back':
      return { text: 'Taken back', tone: 'back' }
    case 'closed':
      return { text: `Closed, ${opened(gift)}`, tone: 'back' }
    case 'refunded':
      return { text: drop ? `Ran out, ${opened(gift)}` : 'Ran out, returned to you', tone: 'back' }
    case 'expired':
      return { text: drop ? `Ran out, ${opened(gift)}` : 'Ran out', tone: 'over' }
    case 'missing':
      return { text: 'Not on the chain', tone: 'over' }
  }
}

/** The lines a version 3 row says. `coin` is the chain's fee coin, ETH or BNB; `sender` is the wallet that sent the gift. */
export const VAULT_SENT_WORDS = {
  moiPays: 'Moi pays the fee. No wallet opens.',
  walletPays: (coin: string) => `Your wallet opens and pays a small ${coin} fee.`,
  takenBack: 'You took this gift back. The stock is in your wallet.',
  // A drop may be partly opened by then, so its line promises back only what is left.
  keeper: (day: string, isDrop: boolean) =>
    isDrop ? `Whatever nobody has opened by ${day}, Moi sends back to you by itself.` : `If nobody opens it by ${day}, Moi sends it back to you by itself.`,
  // Said in place of `keeper` while the chain's keeper is not known to work: the sender's own way back, which never needs Moi.
  bringBack: (day: string, isDrop: boolean) =>
    isDrop ? `Whatever nobody has opened by ${day}, you can bring back from Your gifts.` : `If nobody opens it by ${day}, you can bring it back from Your gifts.`,
  noKey: "This browser doesn't hold this gift's link, so only the wallet that sent it can take it back.",
  wrongWallet: (sender: string) => `This isn't the wallet that sent this gift. Connect ${shortAddress(sender)} to take it back.`,
  notSponsored: "Moi doesn't cover the fee for a gift this small. Your wallet can take it back instead.",
  fellBack: 'Your wallet can take it back instead.',
  confirming: 'Waiting for the chain to confirm.',
  notConfirmed: 'Sent, but not confirmed yet. Reload in a minute.',
} as const

/** Said before the tap, so the sender knows who pays: Moi for its hand-back, the sender's wallet for every other way. */
export function whoPaysLine(way: VaultTakeBackWay, coin: string): string {
  return VAULT_WAYS[way].payer === 'moi' ? VAULT_SENT_WORDS.moiPays : VAULT_SENT_WORDS.walletPays(coin)
}

/**
 * The line that promises a gift comes back by itself, or null wherever that would not be true (ruling L): only a gift
 * saved in a version 3 vault, whose slot was worth at least $0.50 when it was made (slotSponsored), while it is open
 * and before its expiry by the chain's clock. Even then the promise is made only while `keeperWorking`, the gift's
 * chain keeper having run clean in the last 48 hours; otherwise the same place says how the sender brings it back.
 * `day` is the expiry as the row writes dates; `isDrop` is the vault's own test for a drop, two or more slots.
 */
export function keeperLine(
  sent: Pick<SentGift, 'chainId' | 'vault' | 'usdcIn' | 'people'>,
  gift: Pick<VaultGift, 'state' | 'expiry'>,
  chainNow: bigint,
  day: string,
  isDrop: boolean,
  keeperWorking: boolean,
): string | null {
  if (v3VaultAddress(sent.chainId, sent.vault) === null || !slotSponsored(sent)) return null
  if (gift.state !== 'Open' || chainNow >= gift.expiry) return null
  return keeperWorking ? VAULT_SENT_WORDS.keeper(day, isDrop) : VAULT_SENT_WORDS.bringBack(day, isDrop)
}

/**
 * Why a personal version 3 gift's way back is its sender's wallet, or null when there is nothing to explain: this
 * browser lost the key, so only the sending wallet can take it back before its expiry; or Moi does not cover a gift
 * this small. `ways` is what vaultTakeBackWays answered with the same context.
 */
export function vaultWayNote(ways: readonly VaultTakeBackWay[], context: Readonly<{ holdsKey: boolean; isDrop: boolean }>): string | null {
  const first = ways[0]
  if (context.isDrop || first === undefined || first === 'moi_decline') return null
  if (context.holdsKey === true) return VAULT_SENT_WORDS.notSponsored
  return first === 'take_back' ? VAULT_SENT_WORDS.noKey : null
}

/** What each way back offers, asks before the sender agrees, and says on the button that does it. */
export const VAULT_TAKE_BACK_WORDS: Readonly<Record<VaultTakeBackWay, Readonly<{ offer: string; ask: string; yes: string }>>> = {
  moi_decline: TAKE_BACK_WORDS.decline,
  take_back: TAKE_BACK_WORDS.decline,
  close: TAKE_BACK_WORDS.close,
  refund: {
    offer: 'Bring it back now',
    ask: 'This gift ran out of time. Bring its shares back to the wallet that sent them?',
    yes: 'Bring it back now',
  },
}

// Why a version 3 vault undid a take-back, by the name of its own error.
const VAULT_BACK_WORDS: Readonly<Record<string, string>> = {
  NotSender: 'Only the wallet that sent this gift can take it back.',
  GiftExpired: "This gift has run out, so it can't be taken back now. Bring it back instead.",
  PayoutMismatch: 'The stock token moved a different amount than asked, so nothing changed. Try again in a minute.',
  BalanceReadGasTooLow: 'The wallet set too little gas for this. Try again and let the wallet set the fee.',
  GiftNotOpen: BACK_VAULT_WORDS.GiftNotOpen as string,
  GiftNotExpired: BACK_VAULT_WORDS.GiftNotExpired as string,
  NotADrop: 'This gift is for one person, so it is taken back, not closed.',
  NotPersonalGift: BACK_VAULT_WORDS.NotPersonalGift as string,
  BadKeySignature: BACK_VAULT_WORDS.BadKeySignature as string,
}

/** The words for a version 3 take-back the chain undid. `name` is the vault's error, when it could be read. */
export function vaultBackRevertWords(name: string | undefined): string {
  return name !== undefined && Object.hasOwn(VAULT_BACK_WORDS, name) ? (VAULT_BACK_WORDS[name] as string) : 'The chain turned that down. Nothing changed.'
}

/**
 * The words for a take-back the vault would undo, from the data it answered with: a version 3 vault's own words when
 * `v3`, the first vaults' otherwise, and the plain fallback for an error neither names.
 */
export function backRevertDataWords(chainId: number, v3: boolean, revertData: Hex): string {
  const name = backErrorName(chainId, v3, revertData)
  return v3 ? vaultBackRevertWords(name) : backRevertWords(name)
}
