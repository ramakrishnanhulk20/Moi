import { concat, encodeAbiParameters, getAddress, keccak256, pad, type Address, type Hex } from 'viem'
import { EXPECTED_ROUTER } from '@moi/bnb/checks'
import { FEE_RECIPIENT, INNER_ROUTER, INNER_SELECTOR, TRADE_SELECTOR } from '@moi/bnb/escrow/routeCheck'
import type { VenueFingerprint, VenueReading } from '@moi/escrow/serverOk'
import type { VenueReviews } from './venueReview.ts'

// The BNB side of V3-C83 (ruling 4). Every BNB purchase runs one function of Binance's trading contract, which hands
// the route to one inner router, so the venue is that pair whatever the stock. Both forward their calls to code held
// elsewhere: the trading contract looks up a facet for each selector in its own storage and delegates to it, and the
// inner router is an ERC-1967 proxy. So the fingerprint is the two contracts' code hashes, as ruling 4 names them,
// and a settings hash over where each forwards (the trading function's facet, the router's implementation and admin)
// with the code at each, read at one block: an upgrade behind either proxy changes it. A person records it with
// apps/web/scripts/review-bnb-venue.ts, and any change stops every ServerOk with venue_changed until it is reviewed.
// Not covered: storage the facet or the implementation reads for its own settings, and who may change the admin's
// own settings; a change there that leaves every pointer and every code hash as it was is not seen.

export const BNB_VENUE_CHAIN_ID = 56
/** The venue id BNB reviews are stored under: the trading contract every purchase calls. */
export const BNB_VENUE: Address = getAddress(EXPECTED_ROUTER)
/**
 * The trading contract's facet table: its 180-byte code delegates each call to the address stored at
 * keccak256(abi.encode(bytes32(selector), BNB_TRADER_FACET_TABLE)), masked to 160 bits. Read from that code on 30
 * November 2026 by two live probes of BSC mainnet, which are not part of the test suite; a different code hash would
 * show first.
 */
export const BNB_TRADER_FACET_TABLE: Hex = '0x5e12654f390e4153c4f63b3dfcc122cf7876a5cdfb496dccf7284c10517a35c5'
/** ERC-1967's implementation slot, keccak256("eip1967.proxy.implementation") - 1. */
export const ERC1967_IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
/** ERC-1967's admin slot, keccak256("eip1967.proxy.admin") - 1. */
export const ERC1967_ADMIN_SLOT: Hex = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'

const ROUTER = getAddress(INNER_ROUTER)
const ADDRESS_MASK = (1n << 160n) - 1n
const EMPTY_CODE_HASH = keccak256('0x')

/** The trading contract's storage slot holding the facet its trading function runs on. */
export const BNB_TRADE_FACET_SLOT: Hex = keccak256(
  encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [pad(TRADE_SELECTOR, { dir: 'right', size: 32 }), BNB_TRADER_FACET_TABLE]),
)

/** The reads the fingerprint makes. A viem public client fits. */
export type VenueCodeReader = Readonly<{
  getCode: (args: { address: Address; blockNumber: bigint }) => Promise<Hex | undefined>
  getStorageAt: (args: { address: Address; slot: Hex; blockNumber: bigint }) => Promise<Hex | undefined>
}>

export type VenuePart = Readonly<{ address: Address; codeHash: Hex }>

/** Everything the fingerprint covers, as read at one block. */
export type BnbVenue = Readonly<{
  blockNumber: bigint
  fingerprint: VenueFingerprint
  trader: VenuePart
  router: VenuePart
  facet: VenuePart
  implementation: VenuePart
  admin: VenuePart
}>

function codeHashOf(code: Hex | undefined, what: string | null): Hex {
  if (typeof code === 'string' && code !== '0x' && code.length >= 4) return keccak256(code)
  if (what !== null) throw new Error(`The ${what} has no code at this block.`)
  return EMPTY_CODE_HASH
}

// A proxy uses only the low 160 bits of the word it stores an address in, so those bits are the address.
function slotAddress(word: Hex | undefined): Address {
  const value = typeof word === 'string' && word !== '0x' ? BigInt(word) & ADDRESS_MASK : 0n
  return getAddress(`0x${value.toString(16).padStart(40, '0')}`)
}

/**
 * The BNB venue at `blockNumber`, with every part it covers: the trading contract and the inner router with their
 * code; the facet the trading contract runs its trading function on (BNB_TRADE_FACET_SLOT) and the router's ERC-1967
 * implementation, each with its code; and the router's ERC-1967 admin with its code, if any. The fingerprint's venue
 * is the trading contract, its code hash keccak256 over the trading contract's and the inner router's code hashes
 * (ruling 4), and its settings hash keccak256 over the pins below, each pointer and each pointer's code hash. Throws
 * when a read fails, when the trading contract, the router, the facet or the implementation has no code there, or
 * when the trading function has no facet or the router no implementation, so a missing venue is never read as one.
 */
export async function readBnbVenueParts(client: VenueCodeReader, blockNumber: bigint): Promise<BnbVenue> {
  if (typeof blockNumber !== 'bigint' || blockNumber < 0n) throw new TypeError('The block number must be a whole number.')
  const at = { blockNumber }
  const [traderCode, routerCode, facetWord, implementationWord, adminWord] = await Promise.all([
    client.getCode({ address: BNB_VENUE, ...at }),
    client.getCode({ address: ROUTER, ...at }),
    client.getStorageAt({ address: BNB_VENUE, slot: BNB_TRADE_FACET_SLOT, ...at }),
    client.getStorageAt({ address: ROUTER, slot: ERC1967_IMPLEMENTATION_SLOT, ...at }),
    client.getStorageAt({ address: ROUTER, slot: ERC1967_ADMIN_SLOT, ...at }),
  ])
  const trader = { address: BNB_VENUE, codeHash: codeHashOf(traderCode, 'trading contract') }
  const router = { address: ROUTER, codeHash: codeHashOf(routerCode, 'inner router') }
  const facetAddress = slotAddress(facetWord)
  const implementationAddress = slotAddress(implementationWord)
  const adminAddress = slotAddress(adminWord)
  if (BigInt(facetAddress) === 0n) throw new Error('The trading contract names no facet for the trading function.')
  if (BigInt(implementationAddress) === 0n) throw new Error('The inner router names no implementation.')
  const [facetCode, implementationCode, adminCode] = await Promise.all([
    client.getCode({ address: facetAddress, ...at }),
    client.getCode({ address: implementationAddress, ...at }),
    BigInt(adminAddress) === 0n ? Promise.resolve(undefined) : client.getCode({ address: adminAddress, ...at }),
  ])
  const facet = { address: facetAddress, codeHash: codeHashOf(facetCode, 'trading facet') }
  const implementation = { address: implementationAddress, codeHash: codeHashOf(implementationCode, 'inner router implementation') }
  const admin = { address: adminAddress, codeHash: codeHashOf(adminCode, null) }
  const settingsHash = keccak256(
    encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'bytes4' },
        { type: 'address' },
        { type: 'bytes4' },
        { type: 'address' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'bytes32' },
      ],
      [
        BNB_VENUE,
        TRADE_SELECTOR,
        ROUTER,
        INNER_SELECTOR,
        getAddress(FEE_RECIPIENT),
        facet.address,
        facet.codeHash,
        implementation.address,
        implementation.codeHash,
        admin.address,
        admin.codeHash,
      ],
    ),
  )
  const fingerprint = Object.freeze({ venue: BNB_VENUE, codeHash: keccak256(concat([trader.codeHash, router.codeHash])), settingsHash })
  return Object.freeze({ blockNumber, fingerprint, trader, router, facet, implementation, admin })
}

/** The BNB venue fingerprint at `blockNumber` (readBnbVenueParts). */
export async function readBnbVenue(client: VenueCodeReader, blockNumber: bigint): Promise<VenueFingerprint> {
  return (await readBnbVenueParts(client, blockNumber)).fingerprint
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
