// Not covered here: the /api/proof route and the chain scans behind it (proofCount.test.ts), and how the home page
// draws the count (checked by eye in a browser). These tests hold what the page accepts from the server: a whole
// number of people or nothing at all, never a number made up.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchProof, readProofReply } from '../src/lib/proofFeed.ts'

const chain = {
  chainId: 56,
  chain: 'BNB Chain',
  vault: '0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C',
  people: 9,
  peopleFromTeamGifts: 9,
  claims: 13,
  scannedTo: '135652712',
  latest: '135652727',
  complete: true,
}
const reply = (people: unknown) => ({ chains: [chain], people, teamWallets: 9, asOf: 1795608755151 })
const error = { state: 'error' }

describe('readProofReply', () => {
  it('reads a good reply as the number of people', () => {
    expect(readProofReply(reply(9))).toEqual({ state: 'ready', people: 9 })
  })

  it('reads 0 and 1 as real counts', () => {
    expect(readProofReply(reply(0))).toEqual({ state: 'ready', people: 0 })
    expect(readProofReply(reply(1))).toEqual({ state: 'ready', people: 1 })
  })

  it('accepts an empty chain list and the top of the range', () => {
    expect(readProofReply({ chains: [], people: 0 })).toEqual({ state: 'ready', people: 0 })
    expect(readProofReply(reply(10_000_000))).toEqual({ state: 'ready', people: 10_000_000 })
  })

  it('reads a refusal as an error', () => {
    expect(readProofReply({ kind: 'refused', code: 'server_error' })).toEqual(error)
    expect(readProofReply({ kind: 'refused', code: 'rate_limited' })).toEqual(error)
  })

  it.each([
    ['negative', -1],
    ['negative zero', -0],
    ['fractional', 9.5],
    ['over the top of the range', 10_000_001],
    ['huge', 1e21],
    ['infinite', Infinity],
    ['not a number', Number.NaN],
    ['a string', '9'],
    ['a bigint', 9n],
    ['null', null],
    ['missing', undefined],
  ])('reads people that is %s as an error', (_name, people) => {
    expect(readProofReply(reply(people))).toEqual(error)
  })

  it('reads a reply with no chains array as an error', () => {
    expect(readProofReply({ people: 9 })).toEqual(error)
    expect(readProofReply({ people: 9, chains: null })).toEqual(error)
    expect(readProofReply({ people: 9, chains: 'BNB Chain' })).toEqual(error)
    expect(readProofReply({ people: 9, chains: { length: 1 } })).toEqual(error)
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 9],
    ['a string', '9'],
    ['an array', [reply(9)]],
    ['an empty object', {}],
  ])('reads %s as an error', (_name, value) => {
    expect(readProofReply(value)).toEqual(error)
  })
})

describe('fetchProof', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const answer = (body: unknown, status = 200) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }))

  it('asks /api/proof once and reads the count', async () => {
    const stub = answer(reply(9))
    vi.stubGlobal('fetch', stub)
    await expect(fetchProof()).resolves.toEqual({ state: 'ready', people: 9 })
    expect(stub).toHaveBeenCalledTimes(1)
    expect(stub.mock.calls[0]?.[0]).toBe('/api/proof')
  })

  it('reads a refusal with an error status as an error', async () => {
    vi.stubGlobal('fetch', answer({ kind: 'refused', code: 'server_error' }, 500))
    await expect(fetchProof()).resolves.toEqual(error)
  })

  it('reads a good-looking body behind an error status as an error', async () => {
    vi.stubGlobal('fetch', answer(reply(9), 503))
    await expect(fetchProof()).resolves.toEqual(error)
  })

  it('reads a body that is not JSON as an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200 })))
    await expect(fetchProof()).resolves.toEqual(error)
  })

  it('reads a failed request as an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))
    await expect(fetchProof()).resolves.toEqual(error)
  })
})
