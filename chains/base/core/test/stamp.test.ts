// Not covered here: Base mainnet itself. A fake client answers every read, so this file proves which stamps
// count, the block the reads and the expiry check use, and what each stamp means for a claim, not what Coinbase
// has issued to any real address or how quickly it revokes. prove-gate-reads reads a real stamp on mainnet.
import { encodeAbiParameters, getAddress, zeroAddress, zeroHash, type Address, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { BASE_MAINNET_CHAIN_ID } from '../src/aero.ts'
import {
  COINBASE_ATTESTER,
  COINBASE_INDEXER,
  EAS_ADDRESS,
  readCountryStamp,
  stampDecision,
  VERIFIED_COUNTRY_SCHEMA,
  type CountryStamp,
  type StampReader,
} from '../src/stamp.ts'

const holder: Address = '0xcC69d9C9202baa086AB3943AE8d3eDCAE689c3e0'
const UID: Hex = '0x93cc1214bf18b8b1fc8a09855f56b71e48d75d2e52ecf77289d3d970eb4f4388'
const OTHER_SCHEMA: Hex = '0xf8b05c79f090979bf4a80270aba232dff11a10d9ca55c4f88de95317970f0de9'
const LATEST = 57_642_800n
const PINNED = 57_000_000n
const T = 1_794_717_453n
const countryData = (code: string) => encodeAbiParameters([{ type: 'string' }], [code])

type Stored = {
  uid: Hex
  schema: Hex
  time: bigint
  expirationTime: bigint
  revocationTime: bigint
  refUID: Hex
  recipient: Address
  attester: Address
  revocable: boolean
  data: Hex
}

type StampWorld = {
  chainId: number
  indexed: Hex
  stored: Stored
  blockTimestamp: bigint
  blockReturned?: bigint
  failOn?: 'getAttestationUid' | 'getAttestation' | 'getBlock'
  reads: Array<{ functionName: string; address: string; blockNumber?: bigint }>
  blockRequests: unknown[]
}

function stampWorld(overrides: Partial<StampWorld> = {}, stored: Partial<Stored> = {}): StampWorld {
  return {
    chainId: BASE_MAINNET_CHAIN_ID,
    indexed: UID,
    stored: {
      uid: UID,
      schema: VERIFIED_COUNTRY_SCHEMA,
      time: T,
      expirationTime: 0n,
      revocationTime: 0n,
      refUID: zeroHash,
      recipient: holder,
      attester: COINBASE_ATTESTER,
      revocable: true,
      data: countryData('US'),
      ...stored,
    },
    blockTimestamp: T + 1_000n,
    reads: [],
    blockRequests: [],
    ...overrides,
  }
}

// EAS answers an unknown id with an empty record rather than a revert, as a live read found.
const EMPTY: Stored = {
  uid: zeroHash,
  schema: zeroHash,
  time: 0n,
  expirationTime: 0n,
  revocationTime: 0n,
  refUID: zeroHash,
  recipient: zeroAddress,
  attester: zeroAddress,
  revocable: false,
  data: '0x',
}

function stampClient(w: StampWorld): StampReader {
  const fake = {
    getChainId: async () => w.chainId,
    getBlock: async (args: { blockTag?: string; blockNumber?: bigint }) => {
      w.blockRequests.push(args)
      if (w.failOn === 'getBlock') throw new Error('The request took too long to respond.')
      const asked = args.blockNumber ?? LATEST
      return { number: w.blockReturned ?? asked, timestamp: w.blockTimestamp }
    },
    readContract: async (args: { address: string; functionName: string; args: readonly unknown[]; blockNumber?: bigint }) => {
      w.reads.push({ functionName: args.functionName, address: args.address, blockNumber: args.blockNumber })
      if (w.failOn === args.functionName) throw new Error('HTTP request failed. Status: 429')
      if (args.functionName === 'getAttestationUid') return w.indexed
      if (args.functionName === 'getAttestation') return args.args[0] === w.stored.uid ? w.stored : EMPTY
      throw new Error(`unexpected read ${args.functionName}`)
    },
  }
  return fake as unknown as StampReader
}

const read = (w: StampWorld, address: Address = holder, blockNumber?: bigint) =>
  readCountryStamp(stampClient(w), address, blockNumber)
const NONE = { kind: 'none' }
const REFUSE = { kind: 'refuse', reason: 'upstream_error' }

describe('readCountryStamp', () => {
  it("returns the country and id of a stamp Coinbase issued to this address, reading the Indexer then EAS", async () => {
    const w = stampWorld()
    expect(await read(w)).toEqual({ kind: 'country', code: 'US', uid: UID })
    expect(w.reads.map((r) => [r.functionName, r.address])).toEqual([
      ['getAttestationUid', COINBASE_INDEXER],
      ['getAttestation', EAS_ADDRESS],
    ])
  })

  it('reads the latest block once and makes both reads at its number when no block is given', async () => {
    const w = stampWorld()
    await read(w)
    expect(w.blockRequests).toEqual([{ blockTag: 'latest' }])
    expect(w.reads.map((r) => r.blockNumber)).toEqual([LATEST, LATEST])
  })

  it('makes both reads at the given block and judges expiry by that block, not the latest', async () => {
    const w = stampWorld({ blockTimestamp: T + 50n }, { expirationTime: T + 100n })
    expect((await read(w, holder, PINNED)).kind).toBe('country')
    expect(w.blockRequests).toEqual([{ blockNumber: PINNED }])
    expect(w.reads.map((r) => r.blockNumber)).toEqual([PINNED, PINNED])
  })

  it('compares the recipient by address, not by letter case', async () => {
    expect((await read(stampWorld(), holder.toLowerCase() as Address)).kind).toBe('country')
  })

  it('none: the Indexer returns a zero id, and EAS is never asked', async () => {
    const w = stampWorld({ indexed: zeroHash })
    expect(await read(w)).toEqual(NONE)
    expect(w.reads.map((r) => r.functionName)).toEqual(['getAttestationUid'])
  })

  it('none: the Indexer points at an id EAS does not hold, so EAS returns an empty record', async () => {
    expect(await read(stampWorld({}, { uid: `0x${'ab'.repeat(32)}` }))).toEqual(NONE)
  })

  it('none: issued by another attester', async () => {
    const other = getAddress('0x44ACE9abB148e8412AC4492e9A1AE6bd88226803')
    expect(await read(stampWorld({}, { attester: other }))).toEqual(NONE)
  })

  it('none: issued to another address', async () => {
    const other = getAddress('0x000000000000000000000000000000000000dEaD')
    expect(await read(stampWorld({}, { recipient: other }))).toEqual(NONE)
  })

  it('none: issued under another schema, such as Verified Account', async () => {
    expect(await read(stampWorld({}, { schema: OTHER_SCHEMA }))).toEqual(NONE)
  })

  it('none: revoked', async () => {
    expect(await read(stampWorld({}, { revocationTime: T + 10n }))).toEqual(NONE)
  })

  it('none: expired at the block, including an expiry equal to the block time; one second later still counts', async () => {
    expect(await read(stampWorld({}, { expirationTime: T + 999n }))).toEqual(NONE)
    expect(await read(stampWorld({}, { expirationTime: T + 1_000n }))).toEqual(NONE)
    expect((await read(stampWorld({}, { expirationTime: T + 1_001n }))).kind).toBe('country')
  })

  it('refuse: the RPC is not Base mainnet', async () => {
    expect(await read(stampWorld({ chainId: 84532 }))).toEqual(REFUSE)
  })

  it('refuse: the RPC answers for a block other than the one asked', async () => {
    expect(await read(stampWorld({ blockReturned: PINNED + 1n }), holder, PINNED)).toEqual(REFUSE)
  })

  it.each(['getBlock', 'getAttestationUid', 'getAttestation'] as const)('refuse: the %s read fails', async (failOn) => {
    expect(await read(stampWorld({ failOn }))).toEqual(REFUSE)
  })

  it('refuse: a stamp that counts but whose data does not decode as a string', async () => {
    expect(await read(stampWorld({}, { data: '0x1234' }))).toEqual(REFUSE)
  })

  it('refuse: the address does not parse', async () => {
    expect(await read(stampWorld(), 'not-an-address' as Address)).toEqual(REFUSE)
  })
})

describe('stampDecision', () => {
  const country = (code: string): CountryStamp => ({ kind: 'country', code, uid: UID })

  it('changes nothing for no stamp or an allowed country', () => {
    expect(stampDecision({ kind: 'none' })).toEqual({ allowed: true })
    expect(stampDecision(country('FR'))).toEqual({ allowed: true })
  })

  it('denies a blocked country, using the same list as the platform country', () => {
    expect(stampDecision(country('US'))).toEqual({ allowed: false, reason: 'blocked_country' })
    expect(stampDecision(country('SG'))).toEqual({ allowed: false, reason: 'blocked_country' })
  })

  it('changes nothing for a Ukraine stamp: region blocks come from the platform region, never a stamp', () => {
    expect(stampDecision(country('UA'))).toEqual({ allowed: true })
  })

  it('denies a code that is not two upper-case letters, rather than reading it some other way', () => {
    expect(stampDecision(country('us'))).toEqual({ allowed: false, reason: 'no_country' })
    expect(stampDecision(country('USA'))).toEqual({ allowed: false, reason: 'no_country' })
  })

  it('denies when the stamp could not be read', () => {
    expect(stampDecision({ kind: 'refuse', reason: 'upstream_error' })).toEqual({
      allowed: false,
      reason: 'upstream_error',
    })
  })
})
