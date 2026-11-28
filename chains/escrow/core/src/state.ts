import type { Generation } from './registry.ts'

// A gift's state number means different things in different vaults: 4 is TakenBack in a version 3 vault and Closed
// in the first Base vault, and the first BNB vault has no 4 at all. So a state is only ever named together with
// the generation of the vault it was read from.

/** Each generation's State enum, in Solidity declaration order, so a state's number is its index. */
export const GIFT_STATES = Object.freeze({
  // GiftEscrow.State
  v3: Object.freeze(['None', 'Open', 'Claimed', 'Declined', 'TakenBack', 'Closed', 'Refunded'] as const),
  // Base GiftVault.State
  'v2-base': Object.freeze(['None', 'Open', 'Claimed', 'Declined', 'Closed', 'Refunded'] as const),
  // BNB Chain GiftVault.State
  'v1-bnb': Object.freeze(['None', 'Open', 'Claimed', 'Refunded'] as const),
})

/** The state names a vault of generation G can hold. */
export type GiftState<G extends Generation = Generation> = (typeof GIFT_STATES)[G][number]

/**
 * The named state behind `value`, a state number read from a vault of `generation`. Throws RangeError for a
 * generation this code does not know or a number that generation's enum does not have: an unknown state is never
 * read as Open or as any other state.
 */
export function giftState<G extends Generation>(generation: G, value: number): GiftState<G> {
  if (typeof generation !== 'string' || !Object.hasOwn(GIFT_STATES, generation)) {
    throw new RangeError('This vault generation has no known gift states.')
  }
  const names: readonly GiftState<G>[] = GIFT_STATES[generation]
  const name = Number.isInteger(value) && value >= 0 ? names[value] : undefined
  if (name === undefined) throw new RangeError(`A ${generation} vault has no gift state ${String(value)}.`)
  return name
}
