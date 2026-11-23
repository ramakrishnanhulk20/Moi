import { decodeAbiParameters, isAddress, isAddressEqual, zeroHash, type Address, type Hex } from 'viem'
import { attestationIndexerAbi, easAbi } from './abi/eas.ts'
import { isBaseMainnet, type MainnetReader } from './aero.ts'
import { countryDecision, type CountryDecision } from './country.ts'

// Base mainnet addresses from Coinbase's verification documentation, each checked live on 15 November 2026.
export const EAS_ADDRESS: Address = '0x4200000000000000000000000000000000000021'
export const COINBASE_INDEXER: Address = '0x2c7eE1E5f416dfF40054c27A62f7B357C4E8619C'
export const COINBASE_ATTESTER: Address = '0x357458739F90461b99789350868CD7CF330Dd7EE'
export const VERIFIED_COUNTRY_SCHEMA: Hex = '0x1801901fabd0e6189356b4fb52bb0ab855276d84f7ec140839fbd1f6801ca065'

export type CountryStamp =
  | { kind: 'none' }
  | { kind: 'country'; code: string; uid: Hex }
  | { kind: 'refuse'; reason: 'upstream_error' }

export type StampDecision =
  | { allowed: true }
  | {
      allowed: false
      reason: Exclude<Extract<CountryDecision, { allowed: false }>['reason'], 'blocked_region'> | 'upstream_error'
    }

export type StampReader = Pick<MainnetReader, 'getChainId' | 'getBlock' | 'readContract'>

type Attestation = Readonly<{
  uid: Hex
  schema: Hex
  expirationTime: bigint
  revocationTime: bigint
  recipient: Address
  attester: Address
  data: Hex
}>

/**
 * The Verified Country stamp Coinbase issued to `address`, read on Base mainnet whatever network the claim is
 * on (C23). Asks Coinbase's Indexer for the stamp id, then EAS for the stamp, both at `blockNumber` (the latest
 * block when omitted, read once so both answers come from one block). The stamp counts only when the id is
 * non-zero and EAS returns that same id, issued to exactly `address` by Coinbase's attester under the country
 * schema, unrevoked, and with no expiry or an expiry after that block's time. Anything else is 'none'. The
 * Indexer can point at a stale stamp, which is why every field is checked here.
 * 'refuse' means the answer is unknown: a chain other than Base mainnet, a failed read, an RPC that answered
 * for another block, or a stamp that counts but whose country does not decode as a string.
 * Not covered: an address its owner never linked to Coinbase has no stamp, and Coinbase warns the stamp may lag
 * the account, so this can only ever deny (stampDecision).
 */
export async function readCountryStamp(
  mainnetClient: StampReader,
  address: Address,
  blockNumber?: bigint,
): Promise<CountryStamp> {
  try {
    return await readStamp(mainnetClient, address, blockNumber)
  } catch {
    return { kind: 'refuse', reason: 'upstream_error' }
  }
}

async function readStamp(client: StampReader, address: Address, blockNumber: bigint | undefined): Promise<CountryStamp> {
  if (typeof address !== 'string' || !isAddress(address)) throw new Error('Not an address.')
  const [onMainnet, block] = await Promise.all([
    isBaseMainnet(client),
    blockNumber === undefined ? client.getBlock({ blockTag: 'latest' }) : client.getBlock({ blockNumber }),
  ])
  if (!onMainnet) throw new Error('The RPC is not Base mainnet.')
  // The expiry check uses this block's time, so the block must be the one the reads are made at.
  if (blockNumber !== undefined && block.number !== blockNumber) throw new Error('The RPC returned a different block.')

  const uid = await client.readContract({
    address: COINBASE_INDEXER,
    abi: attestationIndexerAbi,
    functionName: 'getAttestationUid',
    args: [address, VERIFIED_COUNTRY_SCHEMA],
    blockNumber: block.number,
  })
  if (sameWord(uid, zeroHash)) return { kind: 'none' }

  const attestation = await client.readContract({
    address: EAS_ADDRESS,
    abi: easAbi,
    functionName: 'getAttestation',
    args: [uid],
    blockNumber: block.number,
  })
  if (!stampCounts(attestation, uid, address, block.timestamp)) return { kind: 'none' }

  // A stamp that counts but names no readable country could be any country, so it is refused, never ignored.
  const [code] = decodeAbiParameters([{ type: 'string' }], attestation.data)
  return { kind: 'country', code, uid }
}

// The checks Coinbase's own AttestationVerifier.verifyAttestation makes, plus the attester, which Coinbase's
// documentation marks optional and C23 requires.
function stampCounts(attestation: Attestation, uid: Hex, address: Address, blockTimestamp: bigint): boolean {
  return (
    sameWord(attestation.uid, uid) &&
    isAddressEqual(attestation.recipient, address) &&
    isAddressEqual(attestation.attester, COINBASE_ATTESTER) &&
    sameWord(attestation.schema, VERIFIED_COUNTRY_SCHEMA) &&
    attestation.revocationTime === 0n &&
    (attestation.expirationTime === 0n || attestation.expirationTime > blockTimestamp)
  )
}

function sameWord(a: Hex, b: Hex): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/**
 * What a stamp means for a claim (C23). It can only deny: no stamp, or a stamp naming a country countryDecision
 * allows, changes nothing. A stamp naming a blocked country is a denial with 'blocked_country'. A stamp carries
 * a country and never a region, so only country-level blocks apply here; the region blocks (Crimea, Sevastopol,
 * Donetsk, Luhansk) come from the request's platform region in the country check, and a Ukraine stamp does not
 * deny by itself. The code goes to countryDecision exactly as Coinbase wrote it, so anything but two upper-case
 * letters is 'no_country' and denied. A stamp whose read failed ('refuse') is a denial with 'upstream_error'.
 */
export function stampDecision(stamp: CountryStamp): StampDecision {
  if (stamp.kind === 'none') return { allowed: true }
  if (stamp.kind !== 'country') return { allowed: false, reason: 'upstream_error' }
  // countryDecision reads a missing region as possibly a blocked one; a stamp never has a region to give.
  const decision = countryDecision(stamp.code, null)
  if (decision.allowed || decision.reason === 'blocked_region') return { allowed: true }
  return { allowed: false, reason: decision.reason }
}
