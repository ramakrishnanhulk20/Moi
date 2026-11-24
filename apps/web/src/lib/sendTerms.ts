// The terms of a gift as a sender sets them, and the limits they must stay inside. Money is worked in whole
// numbers of USDC's smallest unit (a millionth of a dollar), so nothing a sender types is ever rounded by a float.

/** The limits on a gift on Base, in USDC units. The server enforces them; the page states them before it asks. */
export const BASE_LIMITS = Object.freeze({
  /** The least a gift may cost: one dollar. */
  least: 1_000_000n,
  /** The most a gift for one friend may be worth: 100 dollars. */
  friendMost: 100_000_000n,
  /** The most a whole drop may be worth: 1,000 dollars. */
  dropMost: 1_000_000_000n,
  /** Below this per person, 50 cents, Moi does not pay the network fee for opening. */
  feePaidFrom: 500_000n,
  /** The most people on one drop. */
  mostPeople: 500,
})

/** How long a gift may wait before it returns to its sender: the choices the send page offers, in seconds. */
export const WAITS = Object.freeze([
  { label: '1 day', seconds: 86_400 },
  { label: '7 days', seconds: 7 * 86_400 },
  { label: '30 days', seconds: 30 * 86_400 },
  { label: '90 days', seconds: 90 * 86_400 },
] as const)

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
export type TermsProblem = 'no_amount' | 'too_little' | 'over_friend_limit' | 'over_drop_limit' | 'bad_people'

/** A gift's size, checked: the total, how many people share it, and what each one gets. */
export type CheckedTerms =
  | Readonly<{ ok: true; total: bigint; people: number; each: bigint; feePaid: boolean }>
  | Readonly<{ ok: false; problem: TermsProblem }>

/**
 * Checks a total and a head count against the limits. `each` is cut, not rounded, so the people never get
 * promised more than the total holds. `feePaid` says whether Moi will pay the opening fee for each person.
 */
export function checkTerms(total: bigint | undefined, people: number): CheckedTerms {
  if (total === undefined) return { ok: false, problem: 'no_amount' }
  if (!Number.isInteger(people) || people < 1 || people > BASE_LIMITS.mostPeople) return { ok: false, problem: 'bad_people' }
  if (total < BASE_LIMITS.least) return { ok: false, problem: 'too_little' }
  if (people === 1 && total > BASE_LIMITS.friendMost) return { ok: false, problem: 'over_friend_limit' }
  if (total > BASE_LIMITS.dropMost) return { ok: false, problem: 'over_drop_limit' }
  const each = total / BigInt(people)
  return { ok: true, total, people, each, feePaid: each >= BASE_LIMITS.feePaidFrom }
}
