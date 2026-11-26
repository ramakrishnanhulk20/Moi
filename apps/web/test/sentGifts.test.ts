// Not covered here: a real browser's storage, its limits or its private mode. These tests prove what the page
// does with a store that works and with one that refuses: a key is only reported saved when it can be read
// back, a gift goes on the sent list before its saved key is let go, an ended gift never keeps its key, and
// entries this version of the page does not recognise are never erased.
import type { Hex } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dropMaking,
  dropSent,
  finishMaking,
  keepMaking,
  keepSent,
  listMaking,
  listSent,
  patchMaking,
  sealEnded,
  sentGiftsVersion,
  storageWorks,
  type MakingGift,
  type SentGift,
} from '../src/lib/sentGifts.ts'

const KEY: Hex = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const KEY_TWO: Hex = '0x00000000000000000000000000000000000000000000000000000000000000b2'
const SENDER = '0x1111111111111111111111111111111111111111'
const STOCK = '0xb200000000000000000000C2e324d24d7eEcd1fb'

function fakeStorage(mode: 'works' | 'throws' | 'forgets' = 'works') {
  const held = new Map<string, string>()
  return {
    held,
    getItem: (name: string) => (mode === 'throws' ? fail() : (held.get(name) ?? null)),
    setItem: (name: string, value: string) => {
      if (mode === 'throws') fail()
      if (mode === 'works') held.set(name, value)
    },
    removeItem: (name: string) => void held.delete(name),
  }
}

function fail(): never {
  throw new Error('blocked')
}

const making = (patch: Partial<MakingGift> = {}): MakingGift => ({
  chainId: 8453,
  sender: SENDER,
  claimKey: KEY,
  firstId: '40',
  stock: STOCK,
  ticker: 'NVDA',
  name: 'NVIDIA',
  usdcIn: '25000000',
  people: 1,
  expiry: '1800604800',
  note: '0x',
  madeAt: 1_800_000_000,
  stage: 'started',
  stoppedAt: null,
  ...patch,
})

const sent = (patch: Partial<SentGift> = {}): SentGift => ({
  chainId: 8453,
  giftId: '41',
  sender: SENDER,
  claimKey: KEY,
  ticker: 'NVDA',
  name: 'NVIDIA',
  usdcIn: '25000000',
  people: 1,
  madeAt: 1_800_000_000,
  final: null,
  ...patch,
})

let storage: ReturnType<typeof fakeStorage>

beforeEach(() => {
  storage = fakeStorage()
  vi.stubGlobal('localStorage', storage)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a gift being made', () => {
  it('is saved, read back whole, moved on and let go', () => {
    expect(storageWorks()).toBe(true)
    expect(keepMaking(making())).toBe(true)
    expect(listMaking()).toEqual([making()])
    expect(patchMaking(KEY, { stage: 'bought' })).toBe(true)
    expect(listMaking()[0]?.stage).toBe('bought')
    expect(patchMaking(KEY, { stoppedAt: 1_800_000_500 })).toBe(true)
    expect(listMaking()[0]?.stoppedAt).toBe(1_800_000_500)
    expect(dropMaking(KEY)).toBe(true)
    expect(listMaking()).toEqual([])
    expect(storage.held.size).toBe(0)
  })

  it('is not reported saved by a browser that throws, or by one that takes the write and keeps nothing', () => {
    vi.stubGlobal('localStorage', fakeStorage('throws'))
    expect(storageWorks()).toBe(false)
    expect(keepMaking(making())).toBe(false)
    vi.stubGlobal('localStorage', fakeStorage('forgets'))
    expect(storageWorks()).toBe(false)
    expect(keepMaking(making())).toBe(false)
    vi.stubGlobal('localStorage', undefined)
    expect(storageWorks()).toBe(false)
    expect(keepMaking(making())).toBe(false)
    expect(listMaking()).toEqual([])
  })

  it('replaces a record with the same key and keeps other keys beside it', () => {
    keepMaking(making())
    keepMaking(making({ claimKey: KEY_TWO, firstId: '50' }))
    keepMaking(making({ people: 3 }))
    expect(listMaking().map((entry) => [entry.claimKey, entry.people])).toEqual([
      [KEY_TWO, 1],
      [KEY, 3],
    ])
  })

  it('does not show a damaged record, and does not erase what it cannot read', () => {
    storage.held.set('moi:making', JSON.stringify([{ claimKey: 'not a key' }, { ...making(), usdcIn: '-5' }, { future: 'shape', claimKey: KEY_TWO }, making()]))
    expect(listMaking()).toEqual([making()])
    patchMaking(KEY, { stage: 'bought' })
    const kept = JSON.parse(storage.held.get('moi:making') ?? '[]') as unknown[]
    expect(kept).toHaveLength(4)
    expect(kept[2]).toEqual({ future: 'shape', claimKey: KEY_TWO })
    storage.held.set('moi:making', 'not json')
    expect(listMaking()).toEqual([])
    expect(keepMaking(making())).toBe(false)
  })

  it('keeps the batch flag through a save and a read, and never writes it onto a plain record', () => {
    keepMaking(making({ chainId: 56, landsBefore: 1_802_588_400, batch: true }))
    keepMaking(making({ claimKey: KEY_TWO, firstId: '50' }))
    expect(listMaking().find((entry) => entry.claimKey === KEY)?.batch).toBe(true)
    expect(listMaking().find((entry) => entry.claimKey === KEY_TWO)).not.toHaveProperty('batch')
    storage.held.set('moi:making', JSON.stringify([{ ...making(), batch: 'yes' }, { ...making({ claimKey: KEY_TWO }), batch: false }]))
    for (const entry of listMaking()) expect(entry).not.toHaveProperty('batch')
  })

  it('gives a batch record no stoppedAt, whoever asks, and still lets its stage move', () => {
    keepMaking(making({ chainId: 56, batch: true }))
    keepMaking(making({ claimKey: KEY_TWO, chainId: 56 }))
    expect(patchMaking(KEY, { stoppedAt: 1_800_000_500 })).toBe(true)
    expect(patchMaking(KEY_TWO, { stoppedAt: 1_800_000_500 })).toBe(true)
    expect(listMaking().find((entry) => entry.claimKey === KEY)?.stoppedAt).toBeNull()
    expect(listMaking().find((entry) => entry.claimKey === KEY_TWO)?.stoppedAt).toBe(1_800_000_500)
    expect(patchMaking(KEY, { stage: 'bought', stoppedAt: 1_800_000_500 })).toBe(true)
    expect(listMaking().find((entry) => entry.claimKey === KEY)).toMatchObject({ stage: 'bought', stoppedAt: null, batch: true })
  })
})

describe('gifts that were sent', () => {
  it('puts a made gift on the list before its saved key is let go', () => {
    keepMaking(making({ stage: 'bought' }))
    expect(finishMaking(making({ stage: 'bought' }), 41n)).toBe(true)
    expect(listMaking()).toEqual([])
    expect(listSent()).toEqual([sent()])
  })

  it('keeps the saved key when the list will not take the gift', () => {
    keepMaking(making())
    const real = storage.setItem
    storage.setItem = (name: string, value: string) => (name === 'moi:sent' ? fail() : real(name, value))
    expect(finishMaking(making(), 41n)).toBe(false)
    expect(listMaking()).toEqual([making()])
  })

  it('lists newest first, and tells two chains with the same gift id apart', () => {
    keepSent(sent({ giftId: '41', madeAt: 100 }))
    keepSent(sent({ giftId: '42', madeAt: 300 }))
    keepSent(sent({ giftId: '41', chainId: 84532, madeAt: 200, claimKey: KEY_TWO }))
    expect(listSent().map((entry) => `${entry.chainId}:${entry.giftId}`)).toEqual(['8453:42', '84532:41', '8453:41'])
    expect(dropSent(84532, '41')).toBe(true)
    expect(listSent().map((entry) => `${entry.chainId}:${entry.giftId}`)).toEqual(['8453:42', '8453:41'])
  })

  it('erases the key of a gift that has ended, and never puts it back', () => {
    keepSent(sent())
    keepSent(sent({ giftId: '42', claimKey: KEY_TWO }))
    const before = sentGiftsVersion()
    expect(sealEnded({ '8453:41': 'claimed' })).toBe(true)
    expect(sentGiftsVersion()).toBeGreaterThan(before)
    expect(listSent().find((entry) => entry.giftId === '41')).toEqual(sent({ claimKey: null, final: 'claimed' }))
    expect(listSent().find((entry) => entry.giftId === '42')?.claimKey).toBe(KEY_TWO)
    expect(storage.held.get('moi:sent')).not.toContain(KEY.slice(2))
    expect(sealEnded({ '8453:41': 'claimed' })).toBe(false)
    expect(keepSent(sent())).toBe(true)
    expect(listSent().find((entry) => entry.giftId === '41')?.claimKey).toBeNull()
  })

  it('keeps a BNB Chain gift\'s making window, and reads records written before it existed', () => {
    keepMaking(making({ chainId: 56, landsBefore: 1_802_588_400 }))
    expect(listMaking()[0]?.landsBefore).toBe(1_802_588_400)
    expect(finishMaking(making({ chainId: 56 }), 7n)).toBe(true)
    expect(listSent()[0]).toEqual(sent({ chainId: 56, giftId: '7' }))
    expect(listSent()[0]).not.toHaveProperty('wrapped')

    storage.held.set('moi:making', JSON.stringify([making()]))
    storage.held.set('moi:sent', JSON.stringify([sent(), sent({ chainId: 56, giftId: '9' })]))
    expect(listMaking()[0]).not.toHaveProperty('landsBefore')
  })

  it('reads a stored record that still carries the old wrap field, ignores the field, and does not write it back', () => {
    const old = { ...sent({ chainId: 56, giftId: '9' }), wrapped: false }
    storage.held.set('moi:sent', JSON.stringify([old, { ...old, giftId: '10', wrapped: true }]))
    expect(listSent().map((entry) => entry.giftId).sort()).toEqual(['10', '9'])
    for (const entry of listSent()) expect(entry).not.toHaveProperty('wrapped')
    expect(keepSent(sent({ chainId: 56, giftId: '11' }))).toBe(true)
    expect(JSON.parse(storage.held.get('moi:sent') ?? '[]').find((entry: { giftId: string }) => entry.giftId === '11')).not.toHaveProperty('wrapped')
  })

  it('does not read a key left beside an ended gift by an older page', () => {
    storage.held.set('moi:sent', JSON.stringify([{ ...sent(), final: 'refunded' }]))
    expect(listSent()).toEqual([sent({ claimKey: null, final: 'refunded' })])
    expect(sealEnded({ '8453:41': 'refunded' })).toBe(true)
    expect(storage.held.get('moi:sent')).not.toContain(KEY.slice(2))
  })
})
