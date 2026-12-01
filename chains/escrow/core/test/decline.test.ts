// Not covered here: a real node, the real store and the real relayer. The fake adapter in fakeAdapter.ts answers
// the chain, the value and the relayer by the contracts adapter.ts states, while the real decline.ts, gate.ts,
// registry.ts and typedData.ts run over them. So this file proves the order of the checks, every refusal code, the
// $0.50 floor (V3-C27) and that nothing is sent on a refusal; not how a node or the relayer really answer.
import { getAddress, type Address, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import type { ChainAdapter, EscrowGift } from '../src/adapter.ts'
import { handleDeclineRequest, type DeclineDeps, type DeclineLogLine } from '../src/decline.ts'
import { SPONSOR_GAS_FLOOR_USD8 } from '../src/gate.ts'
import { claimTypedData, declineTypedData, moiDomain, type MoiDomain } from '../src/typedData.ts'
import {
  adapterOf,
  BASE,
  BASE_VAULT,
  BNB,
  BNB_VAULT,
  bnbWorld,
  claimKey,
  CLIENT_IP,
  GIFT_ID,
  GIFT_SENDER,
  OLD_BASE_VAULT,
  sharedOf,
  TX_HASH,
  world,
  wrongKey,
  type World,
} from './fakeAdapter.ts'

const decks = new WeakMap<World, { deps: DeclineDeps; logs: DeclineLogLine[] }>()
function deckOf(w: World, adapter: ChainAdapter = adapterOf(w)) {
  let deck = decks.get(w)
  if (deck === undefined) {
    const logs: DeclineLogLine[] = []
    deck = { deps: { ...sharedOf(w), adapters: [adapter], log: (line) => logs.push(line) }, logs }
    decks.set(w, deck)
  }
  return deck
}
const logsOf = (w: World) => deckOf(w).logs

const domainOf = (w: World) => moiDomain(w.chainId, w.vault)
const signDecline = (w: World, key = claimKey, giftId = GIFT_ID, on: MoiDomain = domainOf(w)): Promise<Hex> =>
  key.signTypedData(declineTypedData(on, giftId))

async function declineRequest(w: World, overrides: Record<string, unknown> = {}) {
  return { chainId: w.chainId, vault: w.vault, giftId: String(GIFT_ID), keySignature: await signDecline(w), ...overrides }
}

const run = (w: World, input: unknown, clientIp = CLIENT_IP) => handleDeclineRequest(deckOf(w).deps, input, { clientIp })
const refused = (code: string) => ({ kind: 'refused', code })
const touched = (w: World) => [w.limits.length, w.chainCalls.length, w.store.calls.length, w.sent.length]

describe('handleDeclineRequest', () => {
  it('relayed: a decline signed by the claim key, open to anyone, with no country, declaration or sign-in', async () => {
    const w = world()
    const input = await declineRequest(w)
    expect(await run(w, input)).toEqual({ kind: 'relayed', hash: TX_HASH })
    expect(w.sent).toEqual([{ giftId: GIFT_ID, keySignature: input.keySignature.toLowerCase(), sender: GIFT_SENDER }])
    expect([w.limits, w.signInCalls]).toEqual([[`client ip:${CLIENT_IP}`], 0])
    expect(logsOf(w)).toEqual([{ event: 'decline_relayed', chainId: BASE, vault: BASE_VAULT, giftId: '12', txHash: TX_HASH }])
    expect(w.relayerLock).toBeUndefined()
  })

  it("BNB Chain's vault is declined the same way, and neither a stopped approver nor a pause stops it", async () => {
    const w = bnbWorld({}, { stopped: true, paused: true })
    expect(await run(w, await declineRequest(w))).toEqual({ kind: 'relayed', hash: TX_HASH })
    expect(logsOf(w)[0]).toMatchObject({ chainId: BNB, vault: BNB_VAULT })
  })

  it('the same request again is refused: the gift is no longer open, and nothing more is sent', async () => {
    const w = world()
    const input = await declineRequest(w)
    await run(w, input)
    expect(await run(w, input)).toEqual(refused('gift_not_open'))
    expect(w.sent).toHaveLength(1)
  })

  it.each([
    ['null', null],
    ['an extra field', { extra: 1 }],
    ['no vault', { vault: undefined }],
    ['the chain id as text', { chainId: '8453' }],
    ['gift id 0', { giftId: '0' }],
    ['a gift id with a leading zero', { giftId: '012' }],
    ['a gift id past uint256', { giftId: (2n ** 256n).toString() }],
    ['a short signature', { keySignature: '0x1234' }],
    ["Base's old vault", { vault: OLD_BASE_VAULT }],
    ['an address that is no Moi vault', { vault: getAddress('0x00000000000000000000000000000000000c0ffe') }],
    ["BNB Chain's vault, which no adapter here serves", { chainId: BNB, vault: BNB_VAULT }],
  ])('bad_request: %s, before any limit, chain or store call', async (_, change) => {
    const w = world()
    const input = change === null ? null : await declineRequest(w, change)
    expect(await run(w, input)).toEqual(refused('bad_request'))
    expect(touched(w)).toEqual([0, 0, 0, 0])
  })

  it('rate_limited: the client address is over its limit, or the platform gave no single address', async () => {
    const blocked = world({}, { blockedLimit: 'client' })
    expect(await run(blocked, await declineRequest(blocked))).toEqual(refused('rate_limited'))
    expect(blocked.chainCalls).toEqual([])
    const none = world()
    expect(await run(none, await declineRequest(none), '203.0.113.9, 10.0.0.1')).toEqual(refused('rate_limited'))
    expect(none.limits).toEqual([])
  })

  it('store_unavailable: the rate limit cannot be read', async () => {
    const w = world({}, { failingLimit: 'client' })
    expect(await run(w, await declineRequest(w))).toEqual(refused('store_unavailable'))
    expect(w.chainCalls).toEqual([])
  })

  it('chain_unavailable: the RPC reports another chain id, or cannot say, so the gift is never read', async () => {
    for (const chainId of [async () => 1, async (): Promise<number> => Promise.reject(new Error('timeout'))]) {
      const w = world()
      const adapter = adapterOf(w)
      deckOf(w, { ...adapter, reads: { ...adapter.reads, chainId } })
      expect(await run(w, await declineRequest(w))).toEqual(refused('chain_unavailable'))
      expect([w.chainCalls, w.sent]).toEqual([[], []])
      expect(logsOf(w)[0]).toMatchObject({ code: 'chain_unavailable', detail: 'chain_id' })
    }
  })

  it.each(['Claimed', 'Declined', 'TakenBack', 'Closed', 'Refunded', 'None'] as const)('gift_not_open: a gift %s, with nothing sent', async (state) => {
    const w = world({ state } as Partial<EscrowGift>)
    expect(await run(w, await declineRequest(w))).toEqual(refused('gift_not_open'))
    expect(w.sent).toEqual([])
  })

  it('not_a_personal_gift: a drop cannot be declined', async () => {
    const w = world({ slots: 3 })
    expect(await run(w, await declineRequest(w))).toEqual(refused('not_a_personal_gift'))
    expect(w.sent).toEqual([])
  })

  it('bad_key_signature: a wrong key, another gift id, a claim signed instead, a high-s copy, or the old vault', async () => {
    const probe = world()
    const good = await signDecline(probe)
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
    const s = BigInt(`0x${good.slice(66, 130)}`)
    const v = Number.parseInt(good.slice(130, 132), 16)
    const highS = `${good.slice(0, 66)}${(n - s).toString(16).padStart(64, '0')}${(v === 27 ? 28 : 27).toString(16)}` as Hex
    const oldDomain = { ...domainOf(probe), version: '2', verifyingContract: OLD_BASE_VAULT } as unknown as MoiDomain
    const signatures = [
      await signDecline(probe, wrongKey),
      await signDecline(probe, claimKey, GIFT_ID + 1n),
      await claimKey.signTypedData(claimTypedData(domainOf(probe), GIFT_ID, GIFT_SENDER as Address)),
      highS,
      await signDecline(probe, claimKey, GIFT_ID, oldDomain),
    ]
    for (const keySignature of signatures) {
      const w = world()
      expect(await run(w, await declineRequest(w, { keySignature }))).toEqual(refused('bad_key_signature'))
      expect([w.sent, w.store.calls, w.chainCalls]).toEqual([[], [], ['chainId', 'readGift']])
    }
  })

  it('Q7: a slot below $0.50 at creation is refused with nothing sent; exactly $0.50 is relayed', async () => {
    const below = world({}, { usd8PerSlot: SPONSOR_GAS_FLOOR_USD8 - 1n })
    expect(await run(below, await declineRequest(below))).toEqual(refused('gas_not_sponsored'))
    expect([below.sent, below.relayCalls]).toEqual([[], []])
    expect(logsOf(below)[0]).toMatchObject({ code: 'gas_not_sponsored', detail: 'below_floor' })
    const atFloor = world({}, { usd8PerSlot: SPONSOR_GAS_FLOOR_USD8 })
    expect((await run(atFloor, await declineRequest(atFloor))).kind).toBe('relayed')
  })

  it('gas_not_sponsored: a gift with no value, such as a BNB createGift gift (Q5); store_unavailable when the cache cannot say', async () => {
    const unpriced = bnbWorld({}, { value: { kind: 'refuse', detail: 'no_price_source', permanent: true } })
    expect(await run(unpriced, await declineRequest(unpriced))).toEqual(refused('gas_not_sponsored'))
    expect(logsOf(unpriced)[0]).toMatchObject({ detail: 'no_price_source' })
    const unsure = world({}, { value: { kind: 'store_unavailable', detail: 'verdict_read' } })
    expect(await run(unsure, await declineRequest(unsure))).toEqual(refused('store_unavailable'))
    expect([...unpriced.sent, ...unsure.sent]).toEqual([])
  })

  it('relayer_busy: another send holds the relayer lock, and a decline does not wait for it', async () => {
    const w = world({}, { relayerLock: 'another-holder' })
    expect(await run(w, await declineRequest(w))).toEqual(refused('relayer_busy'))
    expect(w.sent).toEqual([])
  })

  it('relay_failed: the simulation reverts, and nothing is sent', async () => {
    const w = world({}, { simulateFails: true })
    expect(await run(w, await declineRequest(w))).toEqual(refused('relay_failed:simulation_failed'))
    expect(w.sent).toEqual([])
  })

  it('a relayer detail holding a URL and a key reaches neither the reply nor the log', async () => {
    const secret = 'K3Y-1b2c3d4e5f60718293a4'
    const w = world({}, { simulateFails: true, relayDetail: `https://rpc.example/v2/${secret}` })
    expect(await run(w, await declineRequest(w))).toStrictEqual({ kind: 'refused', code: 'relay_failed:simulation_failed' })
    expect(JSON.stringify(logsOf(w))).not.toContain(secret)
  })

  it('a relayed decline comes back with only its own fields', async () => {
    const w = world()
    expect(Object.keys(await run(w, await declineRequest(w))).sort()).toEqual(['hash', 'kind'])
  })

  it('never logs the client address, IPv4 or IPv6, while the rate limiter still counts on it', async () => {
    // The fake's clientAddress reads IPv4 only, so the platform keys for each caller are given here, in the real form.
    const KEYS: Readonly<Record<string, { address: string; aggregate?: string }>> = {
      '203.0.113.7': { address: '203.0.113.7' },
      '2001:db8::1': { address: '2001:db8::/64', aggregate: '2001:db8::/48' },
    }
    for (const [ip, keys] of Object.entries(KEYS)) {
      const w = world()
      const logs: DeclineLogLine[] = []
      const deps: DeclineDeps = { ...sharedOf(w), clientAddress: () => keys, adapters: [adapterOf(w)], log: (line) => logs.push(line) }
      const input = await declineRequest(w)
      for (let i = 0; i < 2; i += 1) await handleDeclineRequest(deps, input, { clientIp: ip })
      expect(logs.map((l) => l.code ?? l.event)).toEqual(['decline_relayed', 'gift_not_open'])
      const written = JSON.stringify(logs)
      for (const leak of ['203.0.113', '2001:db8', 'clientKey']) expect(written, ip).not.toContain(leak)
      expect(w.limits, ip).toContain(`client ip:${keys.address}`)
    }
  })

  it('logs every request once and never the key signature', async () => {
    const w = world()
    const good = await declineRequest(w)
    const wrong = await declineRequest(w, { keySignature: await signDecline(w, wrongKey) })
    for (const input of [wrong, good, good, { ...good, extra: 1 }]) await run(w, input)
    expect(logsOf(w).map((l) => l.code ?? l.event)).toEqual(['bad_key_signature', 'decline_relayed', 'gift_not_open', 'bad_request'])
    const written = JSON.stringify(logsOf(w)).toLowerCase()
    expect(written).not.toContain(good.keySignature.slice(2).toLowerCase())
    expect(written).not.toContain(wrong.keySignature.slice(2).toLowerCase())
  })
})
