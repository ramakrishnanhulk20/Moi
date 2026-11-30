import { GiftState, type Gift } from '@moi/base/vault'
import type { GiftState as EscrowGiftState } from '@moi/escrow/state'

// What a gift's page says, worked out from the gift as the chain holds it. Pure, so every branch is tested
// without a network.

/** Where a gift stands, in the words the page needs. */
export type GiftStanding = 'missing' | 'not_open_yet' | 'ready' | 'full' | 'expired' | 'claimed' | 'declined' | 'closed' | 'refunded'

/**
 * A gift's standing at `chainNow`, the chain's own clock in seconds. The device clock is never used: a phone
 * set to the wrong day must not tell someone a gift has run out.
 */
export function giftStanding(gift: Pick<Gift, 'state' | 'opensAt' | 'expiry' | 'slots' | 'claimed'>, chainNow: bigint): GiftStanding {
  switch (gift.state) {
    case GiftState.None:
      return 'missing'
    case GiftState.Claimed:
      return 'claimed'
    case GiftState.Declined:
      return 'declined'
    case GiftState.Closed:
      return 'closed'
    case GiftState.Refunded:
      return 'refunded'
    case GiftState.Open:
      if (chainNow >= gift.expiry) return 'expired'
      if (gift.claimed >= gift.slots) return 'full'
      if (chainNow < gift.opensAt) return 'not_open_yet'
      return 'ready'
    default:
      // A state this page was never taught: say nothing is there rather than guess.
      return 'missing'
  }
}

/** Where a version 3 gift stands. Its vault adds a sender's take-back and Moi stopping every claim. */
export type VaultGiftStanding =
  | 'missing'
  | 'not_open_yet'
  | 'ready'
  | 'full'
  | 'expired'
  | 'claimed'
  | 'declined'
  | 'taken_back'
  | 'closed'
  | 'refunded'
  | 'claims_stopped'

/**
 * A version 3 gift's standing at `chainNow`, the chain's own clock in seconds, with `slotsLeft` and
 * `approverStopped` read at the same block. An open gift is checked in the vault's own order: past its expiry, then
 * no slot left, then before its open time, then claims stopped by Moi; only a gift that passes all four is 'ready'.
 * A state this page does not know is 'missing', never 'ready'.
 */
export function vaultGiftStanding(
  gift: Readonly<{ state: EscrowGiftState<'v3'>; opensAt: bigint; expiry: bigint; slots: number; claimed: number }>,
  chainNow: bigint,
  slotsLeft: number,
  approverStopped: boolean,
): VaultGiftStanding {
  switch (gift.state) {
    case 'None':
      return 'missing'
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
    case 'Open':
      if (chainNow >= gift.expiry) return 'expired'
      if (!(slotsLeft > 0) || gift.claimed >= gift.slots) return 'full'
      if (chainNow < gift.opensAt) return 'not_open_yet'
      if (approverStopped !== false) return 'claims_stopped'
      return 'ready'
    default:
      return 'missing'
  }
}

const PLACES = 4
const FINEST = 12

/**
 * A token amount as a share count: `units` in the token's smallest unit, with `decimals` places. Up to four
 * decimal places, cut and never rounded up; an amount too small for four keeps its first two digits that are not
 * zero. Throws RangeError for a negative amount or decimals outside 0 to 36.
 */
export function sharesText(units: bigint, decimals: number): string {
  if (typeof units !== 'bigint' || units < 0n) throw new RangeError('The amount must not be below zero.')
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new RangeError('Decimals run from 0 to 36.')
  const digits = units.toString().padStart(decimals + 1, '0')
  const whole = BigInt(digits.slice(0, digits.length - decimals))
  const fraction = digits.slice(digits.length - decimals).padEnd(FINEST, '0').slice(0, FINEST)
  let keep = PLACES
  if (whole === 0n && fraction.startsWith('0'.repeat(PLACES))) {
    const first = fraction.search(/[1-9]/)
    if (first === -1) return '0'
    keep = Math.min(FINEST, first + 2)
  }
  const shown = fraction.slice(0, keep).replace(/0+$/, '')
  const wholeText = whole.toLocaleString('en-US')
  return shown === '' ? wholeText : `${wholeText}.${shown}`
}

const PLAIN_NAME = /^[\x20-\x7e]{1,64}$/
const PLAIN_SYMBOL = /^[A-Za-z0-9.]{1,16}$/

/**
 * The name to show for a token. A token writes its own name, so it is shown only when it is short, plain text;
 * otherwise its symbol is, and failing that a neutral phrase.
 */
export function tokenLabel(name: unknown, symbol: unknown): string {
  if (typeof name === 'string' && PLAIN_NAME.test(name) && name.trim() !== '') return name.trim()
  if (typeof symbol === 'string' && PLAIN_SYMBOL.test(symbol)) return symbol
  return 'a stock token'
}
