import type { Gift } from '@moi/base/vault'
import type { RefusalWords } from './claimWords.ts'
import { giftStanding } from './giftView.ts'
import type { TakeBackWay } from './takeBack.ts'
import type { WalletFault } from './walletFault.ts'

// What the list of sent gifts says about each one, worked out from the vault's record at the chain's own time.

/** 'waiting': still open. 'opened': it reached its people. 'back': it returned to the sender. 'over': out of time, or not found. */
export type SentTone = 'waiting' | 'opened' | 'back' | 'over'

export type SentChip = Readonly<{ text: string; tone: SentTone }>

type Counted = Pick<Gift, 'state' | 'opensAt' | 'expiry' | 'slots' | 'claimed'>

const opened = (gift: Counted) => `${gift.claimed.toLocaleString('en-US')} of ${gift.slots.toLocaleString('en-US')} opened`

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
    ask: 'This gift ran out of time. It comes back to the wallet that sent it by itself within a day, or any wallet can bring it back now by paying the network fee.',
    yes: 'Bring it back now',
  },
}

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
  return (name === undefined ? undefined : BACK_VAULT_WORDS[name]) ?? 'The chain turned that down. Nothing changed.'
}

/** The words for a wallet that did not send a take-back. `coin` is what the chain's fee is paid in. */
export function backFaultWords(fault: WalletFault, coin: string): string {
  if (fault === 'refused') return 'You said no in your wallet. Nothing changed.'
  if (fault === 'no_fee') return `This wallet does not hold enough ${coin} to pay the network fee. Nothing changed.`
  return 'Your wallet could not send that. Nothing changed.'
}

/** Said when Moi's server could not be heard after being asked to take a gift back. */
export const BACK_LOST_TOUCH: RefusalWords = { text: 'This page lost touch with Moi before it heard back. Look again in a minute to see where the gift stands.', again: true }
