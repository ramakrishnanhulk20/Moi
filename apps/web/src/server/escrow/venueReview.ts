import type { Hex } from 'viem'
import type { Store } from '@moi/base/store'
import { parseAddress } from '@moi/escrow/registry'
import type { VenueFingerprint } from '@moi/escrow/serverOk'

// The store side of V3-C83 (ruling 4): the fingerprint a person last reviewed for each venue a purchase can trade
// on, under `<prefix>venue_review:{<chainId>}:<venue id>`. A ServerOk is signed only while the venue's fingerprint now
// matches the one recorded here, so a venue whose code or settings changed stops purchases until it is reviewed
// again. How a chain computes its fingerprint is its own; this module stores and reads it. The per-block fee is never
// stored, because venueCheck never compares it.

export type VenueReviews = Readonly<{
  /** The recorded review, null when there is none, 'store_unavailable' when the store fails or holds something else. */
  readReviewed: (chainId: number, venueId: string) => Promise<VenueFingerprint | null | 'store_unavailable'>
  /** Records a review, replacing the last one. 'recorded' only once the store holds exactly it. */
  record: (chainId: number, venueId: string, fingerprint: VenueFingerprint) => Promise<'recorded' | 'store_unavailable'>
}>

const HEX32 = /^0x[0-9a-fA-F]{64}$/
const VENUE_ID = /^[a-z0-9][a-z0-9:_.-]{0,95}$/

// One normaliser for reading and recording: an address becomes lowercase, anything else must already be a lowercase
// id. A checksummed address and its lowercase form are one venue; a wrong checksum is no venue at all.
function venueKey(store: Store, chainId: number, venueId: string): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new TypeError('chainId must be a positive integer.')
  const address = parseAddress(venueId)
  const id = address === null ? venueId : address.toLowerCase()
  if (typeof id !== 'string' || !VENUE_ID.test(id)) throw new TypeError('A venue id is an address or 1 to 96 lowercase letters, digits, ":", "_", "." or "-".')
  return `${store.prefix}venue_review:{${chainId}}:${id}`
}

// The same parser venueCheck holds both sides to: the address through the registry's parser, the hashes lowercased.
function fingerprintOf(value: unknown): VenueFingerprint | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { venue, codeHash, settingsHash } = value as Record<string, unknown>
  const at = parseAddress(venue)
  if (at === null || typeof codeHash !== 'string' || !HEX32.test(codeHash) || typeof settingsHash !== 'string' || !HEX32.test(settingsHash)) {
    return undefined
  }
  return { venue: at, codeHash: codeHash.toLowerCase() as Hex, settingsHash: settingsHash.toLowerCase() as Hex }
}

/**
 * The venue reviews on `store`. Each call throws, before any request, for a chain id that is not a positive integer
 * or a venue id that is neither an address nor a lowercase id of 1 to 96 characters; record also throws for a
 * fingerprint whose venue is not an address or whose hashes are not 32 bytes of hex. A lost reply to record is
 * settled by reading the key back.
 */
export function venueReviews(store: Store): VenueReviews {
  return Object.freeze({
    readReviewed: async (chainId: number, venueId: string) => {
      const key = venueKey(store, chainId, venueId)
      let raw: unknown
      try {
        raw = await store.redis.get(key)
      } catch {
        return 'store_unavailable'
      }
      if (raw === null) return null
      if (typeof raw !== 'string') return 'store_unavailable'
      let json: unknown
      try {
        json = JSON.parse(raw)
      } catch {
        return 'store_unavailable'
      }
      return fingerprintOf(json) ?? 'store_unavailable'
    },

    record: async (chainId: number, venueId: string, fingerprint: VenueFingerprint) => {
      const key = venueKey(store, chainId, venueId)
      const parsed = fingerprintOf(fingerprint)
      if (parsed === undefined) throw new TypeError('A venue fingerprint is an address and two 32-byte hashes.')
      const value = JSON.stringify(parsed)
      let reply: unknown
      try {
        reply = await store.redis.set(key, value)
      } catch {
        reply = undefined
      }
      if (reply === 'OK') return 'recorded'
      try {
        return (await store.redis.get(key)) === value ? 'recorded' : 'store_unavailable'
      } catch {
        return 'store_unavailable'
      }
    },
  })
}
