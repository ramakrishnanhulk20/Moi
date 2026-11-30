import { concat, encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from 'viem'
import { EXPECTED_ROUTER } from '@moi/bnb/checks'
import { FEE_RECIPIENT, INNER_ROUTER, INNER_SELECTOR, TRADE_SELECTOR } from '@moi/bnb/escrow/routeCheck'
import type { VenueFingerprint, VenueReading } from '@moi/escrow/serverOk'
import type { VenueReviews } from './venueReview.ts'

// The BNB side of V3-C83 (ruling 4). Every BNB purchase runs one function of Binance's trading contract, which hands
// the route to one inner router, so the venue is that pair whatever the stock: the fingerprint is keccak256 over the
// code hashes of the two contracts, read at one block. A person records it with apps/web/scripts/review-bnb-venue.ts,
// and any change to either contract's code stops every ServerOk with venue_changed until it is reviewed again.
// Not covered: both contracts forward their calls to code held elsewhere (the trading contract looks up a facet by
// selector in its own storage, the inner router is an ERC-1967 proxy), so an upgrade behind either one leaves both
// code hashes as they were.

export const BNB_VENUE_CHAIN_ID = 56
/** The venue id BNB reviews are stored under: the trading contract every purchase calls. */
export const BNB_VENUE: Address = getAddress(EXPECTED_ROUTER)

/**
 * What the server pins about the venue in its own code: the trading contract and its one function, the inner router
 * and its one function, and the fee recipient routeCheck.ts holds every route to. A change to any of these pins is a
 * new venue, so it needs a new review too.
 */
export const BNB_VENUE_SETTINGS_HASH: Hex = keccak256(
  encodeAbiParameters(
    [{ type: 'address' }, { type: 'bytes4' }, { type: 'address' }, { type: 'bytes4' }, { type: 'address' }],
    [BNB_VENUE, TRADE_SELECTOR, getAddress(INNER_ROUTER), INNER_SELECTOR, getAddress(FEE_RECIPIENT)],
  ),
)

/** The one read the fingerprint makes. A viem public client fits. */
export type VenueCodeReader = Readonly<{ getCode: (args: { address: Address; blockNumber: bigint }) => Promise<Hex | undefined> }>

function codeHashOf(code: Hex | undefined, what: string): Hex {
  if (typeof code !== 'string' || code === '0x' || code.length < 4) throw new Error(`The ${what} has no code at this block.`)
  return keccak256(code)
}

/**
 * The BNB venue as it is at `blockNumber`: the trading contract as the venue, keccak256 of its code hash followed by
 * the inner router's as the code hash, and BNB_VENUE_SETTINGS_HASH as the settings hash. Throws when either read
 * fails or either contract has no code there, so a missing venue is never read as a reviewed one.
 */
export async function readBnbVenue(client: VenueCodeReader, blockNumber: bigint): Promise<VenueFingerprint> {
  if (typeof blockNumber !== 'bigint' || blockNumber < 0n) throw new TypeError('The block number must be a whole number.')
  const [trader, router] = await Promise.all([
    client.getCode({ address: BNB_VENUE, blockNumber }),
    client.getCode({ address: getAddress(INNER_ROUTER), blockNumber }),
  ])
  const codeHash = keccak256(concat([codeHashOf(trader, 'trading contract'), codeHashOf(router, 'inner router')]))
  return Object.freeze({ venue: BNB_VENUE, codeHash, settingsHash: BNB_VENUE_SETTINGS_HASH })
}

/**
 * The venue reading the ServerOk check takes at one block: the review recorded for BNB_VENUE and the venue as it is
 * at that block. Throws when the store cannot say what was reviewed, so the approver refuses 'upstream_error'.
 */
export function bnbVenueReading(client: VenueCodeReader, reviews: Pick<VenueReviews, 'readReviewed'>): (blockNumber: bigint) => Promise<VenueReading> {
  return async (blockNumber: bigint) => {
    const [current, reviewed] = await Promise.all([readBnbVenue(client, blockNumber), reviews.readReviewed(BNB_VENUE_CHAIN_ID, BNB_VENUE)])
    if (reviewed === 'store_unavailable') throw new Error('The venue review could not be read.')
    return { reviewed, current }
  }
}
