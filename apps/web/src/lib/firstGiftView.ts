import type { GiftView } from '@moi/bnb/client/claim'

// What a first-form gift's page says, worked out from the gift as Moi's server read it from BNB Chain. Pure, so
// every branch is tested without a network.

/** Where a first-form gift stands, in the words the page needs. */
export type FirstGiftStanding = 'ready' | 'claimed' | 'refunded' | 'expired' | 'paused'

/**
 * A gift's standing at `chainNow`, the chain's own clock in seconds. The device clock is never used: a phone set
 * to the wrong day must not tell someone a gift has run out. The order matters: a gift that is already opened or
 * handed back stays that, even past its expiry, and a gift past its expiry is expired even if its sender has
 * since been blocked, because the block no longer matters once nobody can open it.
 */
export function firstGiftStanding(gift: Pick<GiftView, 'state' | 'expiry' | 'senderCompliant'>, chainNow: bigint): FirstGiftStanding {
  if (gift.state === 'Claimed') return 'claimed'
  if (gift.state === 'Refunded') return 'refunded'
  if (gift.expiry <= chainNow) return 'expired'
  if (!gift.senderCompliant) return 'paused'
  return 'ready'
}
