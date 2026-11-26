import { MAX_PUBLIC_TEXT_BYTES, MAX_SEALED_TEXT_BYTES, cleanNoteText } from '@moi/base/note'

// The terms of a gift as a sender sets them, and the limits they must stay inside. Money is worked in whole
// numbers of USDC's smallest unit (a millionth of a dollar), so nothing a sender types is ever rounded by a float.

/** The limits on a gift on Base, in USDC units. The server enforces them; the page states them before it asks. */
export const BASE_LIMITS = Object.freeze({
  /** The least a gift may cost: one dollar. */
  least: 1_000_000n,
  /** The least each person on a drop may get: one dollar, so every share is big enough for Moi to open. */
  leastEach: 1_000_000n,
  /** The most a sender may pay for a gift for one friend: 100 dollars. The vault allows 5 percent more, for price moves. */
  friendMost: 100_000_000n,
  /** The most a sender may pay for a whole drop: 1,000 dollars, with the same 5 percent of room at the vault. */
  dropMost: 1_000_000_000n,
  /** The most people on one drop. */
  mostPeople: 500,
})

/**
 * The limits on a gift on BNB Chain, in the same millionths of a dollar the page keeps for Base. One friend and
 * nothing else: BNB Chain has no drops. The BNB server and the BNB core hold the same two figures.
 */
export const BNB_LIMITS = Object.freeze({
  /** The least a gift may cost: one dollar. */
  least: 1_000_000n,
  /** The most a gift may cost: 100 dollars. */
  most: 100_000_000n,
})

/** How long a gift may wait before it returns to its sender: the choices the send page offers, in seconds. */
export const WAITS = Object.freeze([
  { label: '1 day', seconds: 86_400 },
  { label: '7 days', seconds: 7 * 86_400 },
  { label: '30 days', seconds: 30 * 86_400 },
  { label: '90 days', seconds: 90 * 86_400 },
] as const)

export type Wait = (typeof WAITS)[number]

/**
 * The WAITS a gift made at `now` may still use: those whose expiry, `now` plus the wait, is on or before
 * `serviceEnd`, the last second the vault takes as an expiry. Both are Unix seconds. A null `serviceEnd` is a
 * vault with no end date, as on BNB Chain, and offers every wait. A time that is not a whole number offers no
 * wait, so an unreadable clock or record never offers one the vault would refuse.
 */
export function waitsWithin(now: number, serviceEnd: number | null): readonly Wait[] {
  if (!Number.isSafeInteger(now)) return []
  if (serviceEnd === null) return WAITS
  if (!Number.isSafeInteger(serviceEnd)) return []
  return WAITS.filter((wait) => now + wait.seconds <= serviceEnd)
}

/**
 * True when a note fits what the vault takes for this kind of gift: MAX_SEALED_TEXT_BYTES of UTF-8 for one
 * friend, whose note is sealed, and MAX_PUBLIC_TEXT_BYTES for a drop. Counted on the text as the note module
 * stores it, through its own cleanNoteText, so the box and the sealing agree. Blank text is no note and fits.
 * Characters cleanNoteText removes are refused by the sealing itself, for what they are.
 */
export function noteFits(text: string, people: number): boolean {
  const stored = cleanNoteText(text)
  if (stored.trim() === '') return true
  const most = people === 1 ? MAX_SEALED_TEXT_BYTES : MAX_PUBLIC_TEXT_BYTES
  return new TextEncoder().encode(stored).length <= most
}

const DOLLARS = /^(0|[1-9][0-9]{0,6})(?:\.([0-9]{1,2}))?$/

/**
 * Dollars as typed ("25", "25.5", "25.50") in USDC units, or undefined for anything else: no signs, no spaces
 * inside, no more than two decimal places, no thousands separators.
 */
export function usdcFromDollars(typed: string): bigint | undefined {
  const match = DOLLARS.exec(typeof typed === 'string' ? typed.trim() : '')
  if (match === null) return undefined
  const [, whole = '0', cents = ''] = match
  return BigInt(whole) * 1_000_000n + BigInt(cents.padEnd(2, '0')) * 10_000n
}

/** USDC units as dollars for showing: "$25", "$25.50", "$0.33". Cut to the cent, never rounded up. */
export function dollarsText(usdc: bigint): string {
  const cents = usdc / 10_000n
  const whole = (cents / 100n).toLocaleString('en-US')
  const rest = cents % 100n
  return rest === 0n ? `$${whole}` : `$${whole}.${rest.toString().padStart(2, '0')}`
}

/** What is wrong with a gift's size, if anything. The first problem found is the one shown. */
export type TermsProblem = 'no_amount' | 'too_little' | 'over_friend_limit' | 'over_drop_limit' | 'too_little_each' | 'bad_people'

/** A gift's size, checked: the total, how many people share it, and what each one gets. */
export type CheckedTerms =
  | Readonly<{ ok: true; total: bigint; people: number; each: bigint }>
  | Readonly<{ ok: false; problem: TermsProblem }>

/**
 * Checks a total and a head count against the limits. `each` is cut, not rounded, so the people never get
 * promised more than the total holds, and a drop's cut share must still be at least BASE_LIMITS.leastEach.
 */
export function checkTerms(total: bigint | undefined, people: number): CheckedTerms {
  if (total === undefined) return { ok: false, problem: 'no_amount' }
  if (!Number.isInteger(people) || people < 1 || people > BASE_LIMITS.mostPeople) return { ok: false, problem: 'bad_people' }
  if (total < BASE_LIMITS.least) return { ok: false, problem: 'too_little' }
  if (people === 1 && total > BASE_LIMITS.friendMost) return { ok: false, problem: 'over_friend_limit' }
  if (total > BASE_LIMITS.dropMost) return { ok: false, problem: 'over_drop_limit' }
  const each = total / BigInt(people)
  if (people > 1 && each < BASE_LIMITS.leastEach) return { ok: false, problem: 'too_little_each' }
  return { ok: true, total, people, each }
}

/**
 * Checks a total against BNB Chain's limits. A BNB gift is for one friend, so `each` is the whole total, and the
 * only problems are no amount, too little and over the one-friend limit.
 */
export function checkBnbTerms(total: bigint | undefined): CheckedTerms {
  if (total === undefined) return { ok: false, problem: 'no_amount' }
  if (total < BNB_LIMITS.least) return { ok: false, problem: 'too_little' }
  if (total > BNB_LIMITS.most) return { ok: false, problem: 'over_friend_limit' }
  return { ok: true, total, people: 1, each: total }
}
