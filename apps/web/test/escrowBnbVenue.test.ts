// Not covered here: BNB Chain itself. A fake node answers the code and storage reads the fingerprint makes, with the
// facet table slot worked out here from the trading contract's selector independently of the module, so this proves
// what changes the fingerprint, not that the live contracts still forward this way; review-bnb-venue.ts and
// a separate live check, not part of this suite, read them live.
import { encodeAbiParameters, getAddress, keccak256, pad, toHex, type Address, type Hex } from 'viem'
import { describe, expect, it, vi } from 'vitest'
import { venueCheck } from '@moi/escrow/serverOk'
import { BNB_VENUE, ERC1967_ADMIN_SLOT, ERC1967_IMPLEMENTATION_SLOT, readBnbVenueParts, type VenueCodeReader } from '../src/server/escrow/bnbVenue.ts'

vi.mock('server-only', () => ({}))

const ROUTER = getAddress('0x3d90f66B534Dd8482b181e24655A9e8265316BE9')
const FACET_SLOT = keccak256(
  encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [pad('0xad43f73d', { dir: 'right', size: 32 }), '0x5e12654f390e4153c4f63b3dfcc122cf7876a5cdfb496dccf7284c10517a35c5']),
)
const addressOf = (seed: string): Address => getAddress(`0x${keccak256(toHex(seed)).slice(26)}`)
const word = (address: Address): Hex => pad(address, { size: 32 })

type Chain = { code: Map<Address, Hex>; storage: Map<string, Hex> }

function chain(over: Partial<{ facet: Address; implementation: Address; admin: Address; facetCode: Hex; implementationCode: Hex }> = {}): Chain {
  const facet = over.facet ?? addressOf('facet')
  const implementation = over.implementation ?? addressOf('implementation')
  const admin = over.admin ?? addressOf('admin')
  return {
    code: new Map<Address, Hex>([
      [BNB_VENUE, '0x60806040523615607c57'],
      [ROUTER, '0x60806040526004361061'],
      [facet, over.facetCode ?? '0x6102206040526004'],
      [implementation, over.implementationCode ?? '0x6080604052600436'],
      [admin, '0x608060405234801561'],
    ]),
    storage: new Map<string, Hex>([
      [`${BNB_VENUE}:${FACET_SLOT}`, word(facet)],
      [`${ROUTER}:${ERC1967_IMPLEMENTATION_SLOT}`, word(implementation)],
      [`${ROUTER}:${ERC1967_ADMIN_SLOT}`, word(admin)],
    ]),
  }
}

function reader(c: Chain): VenueCodeReader {
  return {
    getCode: async ({ address }) => c.code.get(getAddress(address)) ?? '0x',
    getStorageAt: async ({ address, slot }) => c.storage.get(`${getAddress(address)}:${slot}`) ?? `0x${'0'.repeat(64)}`,
  }
}

describe('the BNB venue fingerprint', () => {
  it('an upgrade behind either BNB proxy changes the venue fingerprint', async () => {
    const reviewed = await readBnbVenueParts(reader(chain()), 100n)
    expect(reviewed.facet.address).toBe(addressOf('facet'))
    expect(reviewed.implementation.address).toBe(addressOf('implementation'))
    expect(reviewed.admin.address).toBe(addressOf('admin'))
    // The code hash is still over the two contracts' own code, so the pointers change the settings hash.
    expect(reviewed.fingerprint.codeHash).toBe(keccak256(`${keccak256('0x60806040523615607c57')}${keccak256('0x60806040526004361061').slice(2)}` as Hex))
    expect(venueCheck({ reviewed: reviewed.fingerprint, current: (await readBnbVenueParts(reader(chain()), 101n)).fingerprint }).verdict).toBe('unchanged')

    const upgrades: Array<[string, Chain]> = [
      ['the trading function moved to another facet with the same code', chain({ facet: addressOf('another facet') })],
      ['the facet code changed', chain({ facetCode: '0x6102206040526005' })],
      ['the router points at another implementation', chain({ implementation: addressOf('another implementation') })],
      ['the implementation code changed', chain({ implementationCode: '0x6080604052600437' })],
      ['the router has another admin', chain({ admin: addressOf('another admin') })],
    ]
    for (const [what, upgraded] of upgrades) {
      const now = await readBnbVenueParts(reader(upgraded), 100n)
      expect(now.fingerprint.codeHash, what).toBe(reviewed.fingerprint.codeHash)
      expect(venueCheck({ reviewed: reviewed.fingerprint, current: now.fingerprint }).verdict, what).toBe('changed')
    }

    // A proxy with nowhere to forward, or forwarding to no code, is no venue at all.
    const noFacet = chain()
    noFacet.storage.delete(`${BNB_VENUE}:${FACET_SLOT}`)
    await expect(readBnbVenueParts(reader(noFacet), 100n)).rejects.toThrow('no facet')
    const emptyImplementation = chain()
    emptyImplementation.code.delete(addressOf('implementation'))
    await expect(readBnbVenueParts(reader(emptyImplementation), 100n)).rejects.toThrow('no code')
    // The proxy reads only the low 160 bits of the facet word, and so does the fingerprint.
    const dirty = chain()
    dirty.storage.set(`${BNB_VENUE}:${FACET_SLOT}`, `0xffffffffffffffffffffffff${addressOf('facet').slice(2).toLowerCase()}`)
    expect((await readBnbVenueParts(reader(dirty), 100n)).fingerprint).toEqual(reviewed.fingerprint)
  })
})
