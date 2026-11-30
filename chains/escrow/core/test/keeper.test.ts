// Not covered here: a real node, the real store, either chain's relayer and either chain's value at creation. Fakes
// stand in for every port EscrowKeeperPorts names, keeping the contracts it states, while the real keeper.ts,
// registry.ts and state.ts run over them. So this file proves which gifts are refunded, skipped and passed, the
// cursor, the caps and the lock, not how Base, BNB Chain or the store answer; the chain wiring proves those.
import { getAddress, zeroAddress, type Address, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import type { EscrowGift, GiftRef, GiftValueReading } from '../src/adapter.ts'
import { SPONSOR_GAS_FLOOR_USD8 } from '../src/gate.ts'
import {
  ESCROW_KEEPER_DEFAULT_MAX_REFUNDS,
  ESCROW_KEEPER_MAX_VALUATIONS,
  ESCROW_KEEPER_SCAN_BATCH,
  runEscrowKeeper,
  type EscrowKeeperLogLine,
  type EscrowKeeperPorts,
  type EscrowKeeperRun,
  type KeeperRefund,
} from '../src/keeper.ts'
import { vaultsOn } from '../src/registry.ts'

const BASE = 8453
const BNB = 56
const SEPOLIA = 84532
const [baseOld, baseV3] = vaultsOn(BASE)
const [bnbOld, bnbV3] = vaultsOn(BNB)
const [sepoliaVault] = vaultsOn(SEPOLIA)
if (baseOld === undefined || baseV3 === undefined || bnbOld === undefined || bnbV3 === undefined || sepoliaVault === undefined) {
  throw new Error('the registry lost a vault')
}
const VAULT = baseV3.address
const LATEST = 2_000n
const NOW = 1_800_000_000n
const FLOOR = SPONSOR_GAS_FLOOR_USD8
// The fake values a slot at its amountPerSlot, so these read directly as dollars with 8 decimals.
const WORTH = 100_000_000n
const DUST = FLOOR - 1n
const sender: Address = getAddress('0x874068141b2ec5b49215ec532689fe10091dbdf2')
const otherSender: Address = getAddress('0x000000000000000000000000000000000000beef')

type Tip = { blockNumber: bigint; chainNow: bigint; nextGiftId: bigint }
type Port = 'withLock' | 'readCursor' | 'advanceCursor' | 'readBelowFloor' | 'recordBelowFloor'

type World = {
  gifts: EscrowGift[]
  tip?: Tip | (() => Tip)
  /** What readGifts answers in place of the stored gifts, for the batch starting at a given id. */
  giftReply?: (ids: readonly bigint[]) => readonly EscrowGift[]
  failGiftsFrom?: bigint
  cursor?: bigint
  floor: Set<bigint>
  locked: boolean
  held: () => boolean
  failing: Set<Port>
  values: Map<bigint, GiftValueReading | Error>
  relay?: (giftId: bigint) => KeeperRefund | Error
  onRelay?: () => Promise<void>
  calls: string[]
  ttls: number[]
  giftReads: Array<{ ids: readonly bigint[]; blockNumber: bigint }>
  valuedRefs: GiftRef[]
  valued: Map<bigint, number>
  relayed: Array<[bigint, Address]>
  advances: bigint[]
  logs: EscrowKeeperLogLine[]
}

const gift = (more: Partial<EscrowGift> = {}): EscrowGift => ({
  sender,
  token: getAddress('0xb2000000000000000000003885bfe5e8e724848a'),
  claimKey: getAddress('0x00000000000000000000000000000000000c1a1e'),
  gateToken: zeroAddress,
  amountPerSlot: WORTH,
  gateMin: 0n,
  opensAt: NOW - 90_000n,
  expiry: NOW - 10n,
  slots: 1,
  claimed: 0,
  state: 'Open',
  note: '0x',
  ...more,
})

function world(gifts: EscrowGift[], more: Partial<World> = {}): World {
  return {
    gifts,
    floor: new Set(),
    locked: false,
    held: () => true,
    failing: new Set(),
    values: new Map(),
    calls: [],
    ttls: [],
    giftReads: [],
    valuedRefs: [],
    valued: new Map(),
    relayed: [],
    advances: [],
    logs: [],
    ...more,
  }
}

const hashOf = (giftId: bigint): Hex => `0x${giftId.toString(16).padStart(64, '0')}`

function portsOf(w: World, more: Partial<EscrowKeeperPorts> = {}): EscrowKeeperPorts {
  const giftAt = (id: bigint) => w.gifts[Number(id) - 1]
  return {
    ref: { chainId: BASE, vault: VAULT },
    readTip: async () => {
      w.calls.push('readTip')
      const tip = typeof w.tip === 'function' ? w.tip() : w.tip
      return tip ?? { blockNumber: LATEST, chainNow: NOW, nextGiftId: BigInt(w.gifts.length + 1) }
    },
    readGifts: async (ids, blockNumber) => {
      w.calls.push('readGifts')
      w.giftReads.push({ ids, blockNumber })
      const [first] = ids
      if (w.failGiftsFrom !== undefined && first !== undefined && first >= w.failGiftsFrom) throw new Error('rpc down')
      if (w.giftReply !== undefined) return w.giftReply(ids)
      return ids.map((id) => giftAt(id) ?? gift({ state: 'None', slots: 0 }))
    },
    valueAtCreation: async (g, ref) => {
      w.calls.push('valueAtCreation')
      w.valuedRefs.push(ref)
      w.valued.set(ref.giftId, (w.valued.get(ref.giftId) ?? 0) + 1)
      const set = w.values.get(ref.giftId)
      if (set instanceof Error) throw set
      return set ?? { kind: 'priced', perSlotUsd8: g.amountPerSlot, totalUsd8: g.amountPerSlot * BigInt(g.slots) }
    },
    relayRefund: async (giftId, to) => {
      w.calls.push('relayRefund')
      w.relayed.push([giftId, to])
      await w.onRelay?.()
      const answer = w.relay?.(giftId)
      if (answer instanceof Error) throw answer
      if (answer !== undefined) return answer
      const refunded = giftAt(giftId) as EscrowGift
      w.gifts[Number(giftId) - 1] = { ...refunded, state: 'Refunded' }
      return { kind: 'refunded', hash: hashOf(giftId) }
    },
    state: {
      withLock: async <T>(ttlMs: number, fn: (stillHeld: () => Promise<boolean>) => Promise<T>) => {
        w.calls.push('withLock')
        w.ttls.push(ttlMs)
        if (w.failing.has('withLock')) return { ran: false, reason: 'store_unavailable' } as const
        if (w.locked) return { ran: false, reason: 'busy' } as const
        w.locked = true
        try {
          const value = await fn(async () => {
            w.calls.push('stillHeld')
            return w.held()
          })
          return { ran: true, value } as const
        } finally {
          w.locked = false
        }
      },
      readCursor: async () => {
        w.calls.push('readCursor')
        if (w.failing.has('readCursor')) return 'store_unavailable'
        return w.cursor ?? 1n
      },
      advanceCursor: async (to) => {
        w.calls.push('advanceCursor')
        w.advances.push(to)
        if (w.failing.has('advanceCursor')) return 'store_unavailable'
        if (w.cursor === undefined || to > w.cursor) w.cursor = to
        return w.cursor
      },
      readBelowFloor: async (ids) => {
        w.calls.push('readBelowFloor')
        if (w.failing.has('readBelowFloor')) return 'store_unavailable'
        return ids.map((id) => w.floor.has(id))
      },
      recordBelowFloor: async (ids) => {
        w.calls.push('recordBelowFloor')
        if (w.failing.has('recordBelowFloor')) return 'store_unavailable'
        for (const id of ids) w.floor.add(id)
        return 'recorded'
      },
    },
    floorUsd8: FLOOR,
    maxRefunds: ESCROW_KEEPER_DEFAULT_MAX_REFUNDS,
    lockTtlMs: 300_000,
    log: (line) => w.logs.push(line),
    ...more,
  }
}

const keep = (w: World, more: Partial<EscrowKeeperPorts> = {}) => runEscrowKeeper(portsOf(w, more))

function ran(run: EscrowKeeperRun) {
  if (!run.ran) throw new Error(`the keeper did not run: ${run.reason}`)
  return run
}

const count = (w: World, port: string) => w.calls.filter((c) => c === port).length

describe('runEscrowKeeper: refunds', () => {
  it('refunds every expired open gift worth the floor to its sender, at one block, and moves the cursor to the first gift still due later', async () => {
    const w = world([
      gift({ state: 'Claimed' }),
      gift(),
      gift({ sender: otherSender, slots: 3, claimed: 1 }),
      gift({ expiry: NOW + 3_600n }),
      gift(),
    ])
    expect(await keep(w)).toEqual({
      ran: true,
      scanned: 5,
      valuations: 3,
      refunded: [
        { giftId: 2n, hash: hashOf(2n) },
        { giftId: 3n, hash: hashOf(3n) },
        { giftId: 5n, hash: hashOf(5n) },
      ],
      skipped: [],
      cursorBefore: 1n,
      cursorAfter: 4n,
    })
    expect(w.relayed).toEqual([
      [2n, sender],
      [3n, otherSender],
      [5n, sender],
    ])
    expect([count(w, 'readTip'), count(w, 'stillHeld'), w.advances, w.ttls]).toEqual([1, 3, [4n], [300_000]])
    expect(w.giftReads).toEqual([{ ids: [1n, 2n, 3n, 4n, 5n], blockNumber: LATEST }])
    expect(w.valuedRefs).toEqual([2n, 3n, 5n].map((giftId) => ({ chainId: BASE, vault: VAULT, giftId })))
    expect(w.logs.every((line) => line.chainId === BASE && line.vault === VAULT)).toBe(true)
    expect(w.logs.at(-1)).toEqual({
      event: 'keeper_run',
      chainId: BASE,
      vault: VAULT,
      scanned: 5,
      valuations: 3,
      refunded: 3,
      skipped: 0,
      cursorBefore: '1',
      cursorAfter: '4',
    })
    expect(w.logs.filter((line) => line.event === 'keeper_refunded').map((line) => line.txHash)).toEqual([2n, 3n, 5n].map(hashOf))
  })

  it('an expiry exactly at chain time is due; one second later is not', async () => {
    const w = world([gift({ expiry: NOW }), gift({ expiry: NOW + 1n })])
    expect(await keep(w)).toMatchObject({ refunded: [{ giftId: 1n }], skipped: [], cursorAfter: 2n })
  })

  it('a second run refunds nothing and starts from the cursor', async () => {
    const w = world([gift(), gift({ expiry: NOW + 3_600n }), gift()])
    expect(await keep(w)).toMatchObject({ refunded: [{ giftId: 1n }, { giftId: 3n }], cursorAfter: 2n })
    expect(await keep(w)).toMatchObject({ scanned: 2, valuations: 0, refunded: [], cursorBefore: 2n, cursorAfter: 2n })
    expect(w.giftReads.at(-1)?.ids).toEqual([2n, 3n])
    expect(w.relayed).toHaveLength(2)
  })

  it('a busy lock runs nothing, a store that cannot take the lock runs nothing, and of two runs at once only one works', async () => {
    const busy = world([gift()], { locked: true })
    expect(await keep(busy)).toEqual({ ran: false, reason: 'busy' })
    const down = world([gift()], { failing: new Set(['withLock']) })
    expect(await keep(down)).toEqual({ ran: false, reason: 'store_unavailable' })
    for (const w of [busy, down]) expect([w.calls, w.logs]).toEqual([['withLock'], []])

    const w = world([gift(), gift()])
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    w.onRelay = () => held
    const first = keep(w)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = await keep(w)
    release()
    expect(second).toEqual({ ran: false, reason: 'busy' })
    expect(ran(await first).refunded.map((r) => r.giftId)).toEqual([1n, 2n])
    expect(w.relayed.map(([id]) => id)).toEqual([1n, 2n])
  })

  it('maxRefunds: stops refunding after the limit, values nothing more, and the cursor waits at the first gift left', async () => {
    const w = world([gift(), gift(), gift(), gift()])
    expect(await keep(w, { maxRefunds: 2 })).toMatchObject({
      refunded: [{ giftId: 1n }, { giftId: 2n }],
      skipped: [
        { giftId: 3n, reason: 'max_refunds' },
        { giftId: 4n, reason: 'max_refunds' },
      ],
      valuations: 2,
      cursorAfter: 3n,
    })
    expect(await keep(w, { maxRefunds: 2 })).toMatchObject({ refunded: [{ giftId: 3n }, { giftId: 4n }], cursorAfter: 5n })

    const none = world([gift(), gift()])
    expect(await keep(none, { maxRefunds: 0 })).toMatchObject({ valuations: 0, refunded: [], cursorAfter: 1n })
    expect(none.relayed).toEqual([])
  })

  it('a TakenBack, Claimed, Declined, Closed or Refunded gift passes, unvalued and unrefunded', async () => {
    const finals = (['TakenBack', 'Claimed', 'Declined', 'Closed', 'Refunded'] as const).map((state) => gift({ state }))
    const w = world(finals)
    expect(await keep(w)).toMatchObject({ scanned: 5, valuations: 0, refunded: [], skipped: [], cursorAfter: 6n })
    expect([count(w, 'valueAtCreation'), count(w, 'readBelowFloor'), count(w, 'relayRefund')]).toEqual([0, 0, 0])
  })
})

describe('runEscrowKeeper: the floor, the below-floor set and the cursor', () => {
  it('below_floor: a dust gift is valued once, recorded, skipped and passed; a slot worth exactly the floor is refunded', async () => {
    const w = world([gift({ amountPerSlot: DUST }), gift({ amountPerSlot: FLOOR }), gift()])
    expect(await keep(w)).toMatchObject({
      valuations: 3,
      refunded: [{ giftId: 2n }, { giftId: 3n }],
      skipped: [{ giftId: 1n, reason: 'below_floor' }],
      cursorAfter: 4n,
    })
    expect([...w.floor]).toEqual([1n])
    expect(w.relayed.map(([id]) => id)).toEqual([2n, 3n])
  })

  it('a recorded dust gift is never valued again, and the cursor passes it to an unexpired gift', async () => {
    const w = world([gift({ expiry: NOW + 3_600n }), gift({ amountPerSlot: DUST }), gift({ amountPerSlot: DUST })])
    expect(await keep(w)).toMatchObject({ valuations: 2, cursorAfter: 1n })
    expect(await keep(w)).toMatchObject({ valuations: 0, skipped: [], refunded: [], cursorAfter: 1n })
    w.gifts[0] = { ...(w.gifts[0] as EscrowGift), state: 'Claimed' }
    expect(await keep(w)).toMatchObject({ valuations: 0, cursorAfter: 4n })
    expect([w.valued.get(2n), w.valued.get(3n)]).toEqual([1, 1])
  })

  it('a permanent refusal passes and a temporary one pins', async () => {
    const w = world([gift(), gift(), gift()])
    w.values.set(1n, { kind: 'refuse', detail: 'created_without_purchase', permanent: true })
    w.values.set(2n, { kind: 'refuse', detail: 'price_refused: upstream_error', permanent: false })
    expect(await keep(w)).toMatchObject({
      refunded: [{ giftId: 3n }],
      skipped: [
        { giftId: 1n, reason: 'price_refused' },
        { giftId: 2n, reason: 'price_unavailable' },
      ],
      cursorAfter: 2n,
    })
    expect([...w.floor]).toEqual([1n])
    const skips = w.logs.filter((line) => line.event === 'keeper_skipped')
    expect(skips.map((line) => [line.giftId, line.detail])).toEqual([
      ['1', 'created_without_purchase'],
      ['2', 'price_refused: upstream_error'],
    ])
    w.values.delete(2n)
    expect(await keep(w)).toMatchObject({ refunded: [{ giftId: 2n }], cursorAfter: 4n })
    expect(w.valued.get(1n)).toBe(1)

    // A refusal that does not say it is permanent is treated as one a retry might change.
    const unsure = world([gift()])
    unsure.values.set(1n, { kind: 'refuse', detail: 'no_flag' } as unknown as GiftValueReading)
    expect(await keep(unsure)).toMatchObject({ skipped: [{ giftId: 1n, reason: 'price_unavailable' }], cursorAfter: 1n })
  })

  it('a valuation that throws, a store that cannot answer, a reading of the wrong shape, or a failed below-floor write pins the gift', async () => {
    const w = world([gift(), gift(), gift(), gift()])
    w.values.set(1n, new Error('HTTP request failed. URL: https://rpc.example/key-123'))
    w.values.set(2n, { kind: 'store_unavailable', detail: 'verdict_read' })
    w.values.set(3n, { kind: 'priced', perSlotUsd8: 5, totalUsd8: 5 } as unknown as GiftValueReading)
    expect(await keep(w)).toMatchObject({
      refunded: [{ giftId: 4n }],
      skipped: [
        { giftId: 1n, reason: 'valuation_failed' },
        { giftId: 2n, reason: 'store_unavailable' },
        { giftId: 3n, reason: 'valuation_failed' },
      ],
      cursorAfter: 1n,
    })
    expect(JSON.stringify(w.logs)).not.toContain('key-123')

    const unrecorded = world([gift({ amountPerSlot: DUST })], { failing: new Set(['recordBelowFloor']) })
    expect(await keep(unrecorded)).toMatchObject({ skipped: [{ giftId: 1n, reason: 'store_unavailable' }], cursorAfter: 1n })
    expect(unrecorded.floor.size).toBe(0)
  })

  it(`valuation_cap: at most ${ESCROW_KEEPER_MAX_VALUATIONS} new valuations a run, read in batches of 100; the rest wait, and the next run carries on`, async () => {
    expect([ESCROW_KEEPER_SCAN_BATCH, ESCROW_KEEPER_MAX_VALUATIONS, ESCROW_KEEPER_DEFAULT_MAX_REFUNDS]).toEqual([100, 200, 50])
    const w = world(Array.from({ length: ESCROW_KEEPER_MAX_VALUATIONS + 2 }, () => gift({ amountPerSlot: DUST })))
    const first = ran(await keep(w))
    expect(first.valuations).toBe(ESCROW_KEEPER_MAX_VALUATIONS)
    expect(first.skipped.filter((s) => s.reason === 'valuation_cap').map((s) => s.giftId)).toEqual([201n, 202n])
    expect(first.cursorAfter).toBe(201n)
    expect(w.giftReads.map((read) => [read.ids[0], read.ids.length])).toEqual([
      [1n, 100],
      [101n, 100],
      [201n, 2],
    ])
    expect(await keep(w)).toMatchObject({ valuations: 2, cursorAfter: 203n })
  })

  it('a relayer refusal keeps the gift and the cursor for the next run', async () => {
    const w = world([gift(), gift()])
    w.relay = () => ({ kind: 'refused', code: 'simulation_failed', detail: 'GiftNotOpen' })
    expect(await keep(w)).toMatchObject({
      refunded: [],
      skipped: [
        { giftId: 1n, reason: 'relay_failed:simulation_failed' },
        { giftId: 2n, reason: 'relay_failed:simulation_failed' },
      ],
      cursorAfter: 1n,
    })
    expect(w.logs.find((line) => line.giftId === '1')).toMatchObject({ reason: 'relay_failed:simulation_failed', detail: 'GiftNotOpen' })
    expect(w.gifts.map((g) => g.state)).toEqual(['Open', 'Open'])
    delete w.relay
    expect(await keep(w)).toMatchObject({ refunded: [{ giftId: 1n }, { giftId: 2n }], cursorAfter: 3n })
  })

  it('a relayer that throws, or answers a malformed hash or code, pins the gift', async () => {
    const w = world([gift(), gift(), gift()])
    const answers: Record<string, KeeperRefund | Error> = {
      '1': new Error('socket hang up'),
      '2': { kind: 'refunded', hash: '0x12' },
      '3': { kind: 'refused', code: 'see https://rpc.example/key-123' },
    }
    w.relay = (giftId) => answers[giftId.toString()] as KeeperRefund | Error
    expect(await keep(w)).toMatchObject({
      refunded: [],
      skipped: [
        { giftId: 1n, reason: 'relay_failed:relay_error' },
        { giftId: 2n, reason: 'relay_failed:malformed_reply' },
        { giftId: 3n, reason: 'relay_failed:malformed_reply' },
      ],
      cursorAfter: 1n,
    })
    expect(JSON.stringify(w.logs)).not.toContain('key-123')
  })

  it('the cursor never moves backwards, and the scan starts at the stored cursor', async () => {
    const behind = world([gift(), gift(), gift()], { cursor: 10n })
    behind.tip = { blockNumber: LATEST, chainNow: NOW, nextGiftId: 4n }
    expect(await keep(behind)).toMatchObject({ scanned: 0, refunded: [], cursorBefore: 10n, cursorAfter: 10n })
    expect([behind.advances, count(behind, 'readGifts')]).toEqual([[], 0])

    const waiting = world([gift(), gift(), gift({ expiry: NOW + 3_600n }), gift()], { cursor: 3n })
    expect(await keep(waiting)).toMatchObject({ scanned: 2, refunded: [{ giftId: 4n }], cursorBefore: 3n, cursorAfter: 3n })
    expect([waiting.advances, waiting.giftReads.map((read) => read.ids)]).toEqual([[], [[3n, 4n]]])
    expect(waiting.valued.has(1n) || waiting.valued.has(2n)).toBe(false)
  })
})

describe('runEscrowKeeper: failures and limits', () => {
  it('lock lost: checked before each refund; nothing is sent once it is gone, and the run stops at that gift', async () => {
    const w = world([gift({ amountPerSlot: DUST }), gift(), gift()], { held: () => false })
    expect(await keep(w)).toMatchObject({
      refunded: [],
      skipped: [
        { giftId: 1n, reason: 'below_floor' },
        { giftId: 2n, reason: 'keeper_lock_lost' },
      ],
      cursorAfter: 2n,
      stopped: 'keeper_lock_lost',
    })
    expect([w.relayed, w.valued.has(3n)]).toEqual([[], false])

    let checks = 0
    const midway = world([gift(), gift(), gift()], { held: () => (checks += 1) === 1 })
    expect(await keep(midway)).toMatchObject({
      refunded: [{ giftId: 1n }],
      skipped: [{ giftId: 2n, reason: 'keeper_lock_lost' }],
      cursorAfter: 2n,
      stopped: 'keeper_lock_lost',
    })
    expect(midway.relayed.map(([id]) => id)).toEqual([1n])
    expect(midway.logs.at(-1)).toMatchObject({ event: 'keeper_run', stopped: 'keeper_lock_lost' })
  })

  it('a failed gift read ends the run early and keeps the work done before it', async () => {
    const w = world(Array.from({ length: 150 }, () => gift()), { failGiftsFrom: 101n })
    const run = ran(await keep(w, { maxRefunds: 1_000 }))
    expect([run.refunded.length, run.refunded.at(-1)?.giftId, run.cursorAfter, run.stopped]).toEqual([100, 100n, 101n, 'rpc_unavailable'])
    expect(w.valued.has(101n)).toBe(false)
    delete w.failGiftsFrom
    expect(await keep(w, { maxRefunds: 1_000 })).toMatchObject({ cursorBefore: 101n, cursorAfter: 151n })
    expect(w.relayed).toHaveLength(150)
  })

  it('a failed or malformed tip read stops before any gift is read; a failed cursor read stops before the tip', async () => {
    const down = world([gift()], {
      tip: () => {
        throw new Error('rpc down')
      },
    })
    const noGifts = world([gift()], { tip: { blockNumber: LATEST, chainNow: NOW, nextGiftId: 0n } })
    for (const w of [down, noGifts]) {
      expect(await keep(w)).toMatchObject({ scanned: 0, cursorBefore: 1n, cursorAfter: 1n, stopped: 'rpc_unavailable' })
      expect([count(w, 'readGifts'), w.relayed]).toEqual([0, []])
    }
    const noCursor = world([gift()], { failing: new Set(['readCursor']) })
    expect(await keep(noCursor)).toMatchObject({ cursorBefore: 0n, cursorAfter: 0n, stopped: 'store_unavailable' })
    expect(count(noCursor, 'readTip')).toBe(0)
  })

  it('a gift read that cannot be right (a gift in no state, an unknown state, or one gift too few) stops the run with nothing valued', async () => {
    const replies: Array<(ids: readonly bigint[]) => readonly EscrowGift[]> = [
      (ids) => ids.map((_, i) => gift(i === 1 ? { state: 'None' } : {})),
      (ids) => ids.map((_, i) => (i === 1 ? ({ ...gift(), state: 'Paused' } as unknown as EscrowGift) : gift())),
      (ids) => ids.slice(1).map(() => gift()),
    ]
    for (const giftReply of replies) {
      const w = world([gift(), gift()], { giftReply })
      expect(await keep(w)).toMatchObject({ scanned: 0, refunded: [], cursorAfter: 1n, stopped: 'rpc_unavailable' })
      expect([count(w, 'valueAtCreation'), w.relayed, w.advances]).toEqual([0, [], []])
    }
  })

  it('stops early when the below-floor set cannot be read, with nothing valued or sent', async () => {
    const w = world([gift()], { failing: new Set(['readBelowFloor']) })
    expect(await keep(w)).toMatchObject({ stopped: 'store_unavailable', valuations: 0, cursorAfter: 1n })
    expect(w.relayed).toEqual([])
  })

  it('a failed cursor write is stopped store_unavailable, with the refunds already sent still in the report', async () => {
    const w = world([gift()], { failing: new Set(['advanceCursor']) })
    expect(await keep(w)).toMatchObject({ refunded: [{ giftId: 1n }], cursorBefore: 1n, cursorAfter: 1n, stopped: 'store_unavailable' })
  })

  it('a ref that is not a v3 vault, or a maxRefunds, floor or lock time out of range, throws before any read', async () => {
    const w = world([gift()])
    // The vault's own address with one letter's case changed, so its checksum no longer holds.
    const wrongChecksum = VAULT.replace(/[a-f]/, (letter) => letter.toUpperCase())
    const refs = [
      { chainId: BASE, vault: baseOld.address },
      { chainId: BNB, vault: bnbOld.address },
      { chainId: SEPOLIA, vault: sepoliaVault.address },
      { chainId: BNB, vault: VAULT },
      { chainId: BASE, vault: getAddress('0x00000000000000000000000000000000000Fa017') },
      { chainId: BASE, vault: wrongChecksum as Address },
    ]
    for (const ref of refs) await expect(keep(w, { ref })).rejects.toThrow(TypeError)
    for (const maxRefunds of [-1, 1.5, 1_001, Number.NaN]) await expect(keep(w, { maxRefunds })).rejects.toThrow(TypeError)
    for (const floorUsd8 of [0n, -1n, 50 as unknown as bigint]) await expect(keep(w, { floorUsd8 })).rejects.toThrow(TypeError)
    for (const lockTtlMs of [0, 1.5]) await expect(keep(w, { lockTtlMs })).rejects.toThrow(TypeError)
    expect([w.calls, w.logs]).toEqual([[], []])

    expect(await keep(world([gift()]), { maxRefunds: 1_000 })).toMatchObject({ ran: true, refunded: [{ giftId: 1n }] })
    const bnb = world([gift()])
    const lower = bnbV3.address.toLowerCase() as Address
    expect(await keep(bnb, { ref: { chainId: BNB, vault: lower } })).toMatchObject({ ran: true, refunded: [{ giftId: 1n }] })
    expect(bnb.valuedRefs).toEqual([{ chainId: BNB, vault: bnbV3.address, giftId: 1n }])
    expect(bnb.logs.every((line) => line.chainId === BNB && line.vault === bnbV3.address)).toBe(true)
  })
})
