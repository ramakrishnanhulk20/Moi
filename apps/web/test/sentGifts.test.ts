// Not covered here: a real browser's storage, its limits or its private mode, or how the pages read a gift from
// its vault. These tests prove what the page does with a store that works and with one that refuses: a key is
// only reported saved when it can be read back, a gift goes on the sent list before its saved key is let go, an
// ended gift never keeps its key, entries this version of the page does not recognise are never erased, and a
// gift is named by its chain, its vault and its id, with records saved before version 3 read as first-vault gifts.
import type { Address, Hex } from 'viem'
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
  sentGiftKey,
  sentGiftsVersion,
  storageWorks,
  type MakingGift,
  type SentGift,
} from '../src/lib/sentGifts.ts'
import { currentVaultOn, firstVaultOn, type VaultRecord } from '../src/lib/vaults.ts'

function addressOf(vault: VaultRecord | null): Address {
  if (vault === null) throw new Error('The vault list is missing a vault these tests read.')
  return vault.address
}

const BASE_FIRST = addressOf(firstVaultOn(8453))
const BASE_V3 = addressOf(currentVaultOn(8453))
const BNB_FIRST = addressOf(firstVaultOn(56))
const BNB_V3 = addressOf(currentVaultOn(56))
const STRANGER = '0x2222222222222222222222222222222222222222'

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

  it('ends a gift its sender took back as taken_back, erases its key, and reads that final back', () => {
    keepSent(sent({ vault: BASE_V3 }))
    expect(sealEnded({ [`8453:${BASE_V3}:41`]: 'taken_back' })).toBe(true)
    expect(listSent()).toEqual([sent({ vault: BASE_V3, claimKey: null, final: 'taken_back' })])
    expect(storage.held.get('moi:sent')).not.toContain(KEY.slice(2))
    storage.held.set('moi:sent', JSON.stringify([{ ...sent({ vault: BASE_V3 }), final: 'taken_back' }, { ...sent({ giftId: '42' }), final: 'given_up' }]))
    expect(listSent().map((entry) => [entry.giftId, entry.final, entry.claimKey])).toEqual([
      ['42', null, KEY],
      ['41', 'taken_back', null],
    ])
  })
})

describe('gifts in two vaults on one chain', () => {
  // Exactly what a page before version 3 left in a browser: no vault in any record.
  const TODAY_MAKING =
    '[{"chainId":8453,"sender":"0x1111111111111111111111111111111111111111","claimKey":"0x00000000000000000000000000000000000000000000000000000000000000a1","firstId":"40","stock":"0xb200000000000000000000C2e324d24d7eEcd1fb","ticker":"NVDA","name":"NVIDIA","usdcIn":"25000000","people":1,"expiry":"1800604800","note":"0x","madeAt":1800000000,"stage":"bought","stoppedAt":null,"landsBefore":1802588400,"batch":true}]'
  const TODAY_SENT =
    '[{"chainId":8453,"giftId":"41","sender":"0x1111111111111111111111111111111111111111","claimKey":"0x00000000000000000000000000000000000000000000000000000000000000a1","ticker":"NVDA","name":"NVIDIA","usdcIn":"25000000","people":1,"madeAt":1800000000,"final":null},' +
    '{"chainId":56,"giftId":"9","sender":"0x1111111111111111111111111111111111111111","claimKey":null,"ticker":"NVDA","name":"NVIDIA","usdcIn":"25000000","people":1,"madeAt":1700000000,"final":"refunded"}]'

  it('loads the records a page before version 3 saved, as they were, as gifts in the first vault of their chain', () => {
    storage.held.set('moi:making', TODAY_MAKING)
    storage.held.set('moi:sent', TODAY_SENT)
    expect(listMaking()).toEqual([making({ stage: 'bought', landsBefore: 1_802_588_400, batch: true })])
    expect(listSent()).toEqual([sent(), sent({ chainId: 56, giftId: '9', claimKey: null, madeAt: 1_700_000_000, final: 'refunded' })])
    for (const entry of [...listMaking(), ...listSent()]) expect(entry).not.toHaveProperty('vault')
    expect(listSent().map(sentGiftKey)).toEqual([`8453:${BASE_FIRST}:41`, `56:${BNB_FIRST}:9`])
    expect(sealEnded({ [`8453:${BASE_V3}:41`]: 'claimed' })).toBe(false)
    expect(listSent()[0]?.claimKey).toBe(KEY)
    expect(sealEnded({ [`8453:${BASE_FIRST.toLowerCase()}:41`]: 'claimed' })).toBe(true)
    expect(listSent()[0]).toEqual(sent({ claimKey: null, final: 'claimed' }))
  })

  it('names a saved gift by its chain, its vault and its id', () => {
    expect(sentGiftKey({ chainId: 8453, giftId: '41' })).toBe(`8453:${BASE_FIRST}:41`)
    expect(sentGiftKey({ chainId: 8453, vault: BASE_V3.toLowerCase(), giftId: 41n })).toBe(`8453:${BASE_V3}:41`)
    expect(sentGiftKey({ chainId: 56, vault: BNB_V3, giftId: '7' })).toBe(`56:${BNB_V3}:7`)
    expect(sentGiftKey({ chainId: 8453, vault: STRANGER, giftId: '41' })).toBe('8453::41')
    expect(sentGiftKey({ chainId: 8453, vault: BNB_V3, giftId: '41' })).toBe('8453::41')
    expect(sentGiftKey({ chainId: 1, giftId: '41' })).toBe('1::41')
  })

  it('keeps gift 41 of the first vault and gift 41 of the version 3 vault as two gifts', () => {
    keepSent(sent())
    keepSent(sent({ vault: BASE_V3, claimKey: KEY_TWO, madeAt: 1_800_000_100 }))
    expect(listSent().map(sentGiftKey)).toEqual([`8453:${BASE_V3}:41`, `8453:${BASE_FIRST}:41`])
    keepSent(sent({ vault: BASE_V3, claimKey: KEY_TWO, madeAt: 1_800_000_100, people: 3 }))
    keepSent(sent({ vault: BASE_FIRST, people: 2 }))
    expect(listSent().map((entry) => [sentGiftKey(entry), entry.people])).toEqual([
      [`8453:${BASE_V3}:41`, 3],
      [`8453:${BASE_FIRST}:41`, 2],
    ])
    expect(sealEnded({ '8453:41': 'claimed' })).toBe(true)
    expect(listSent().map((entry) => [entry.vault, entry.claimKey, entry.final])).toEqual([
      [BASE_V3, KEY_TWO, null],
      [BASE_FIRST, null, 'claimed'],
    ])
    expect(dropSent(8453, '41', BASE_V3)).toBe(true)
    expect(listSent().map(sentGiftKey)).toEqual([`8453:${BASE_FIRST}:41`])
    expect(dropSent(8453, '41')).toBe(true)
    expect(listSent()).toEqual([])
  })

  it('saves the vault checksummed and carries it from the gift being made to the sent list', () => {
    expect(keepMaking(making({ vault: BASE_V3.toLowerCase() as Address }))).toBe(true)
    expect(listMaking()[0]?.vault).toBe(BASE_V3)
    expect(storage.held.get('moi:making')).toContain(BASE_V3)
    const saved = listMaking()[0]
    if (saved === undefined) throw new Error('The gift being made was not saved.')
    expect(finishMaking(saved, 41n)).toBe(true)
    expect(listMaking()).toEqual([])
    expect(listSent()).toEqual([sent({ vault: BASE_V3 })])
  })

  it('does not read a record whose vault is not one of Moi\'s on its chain, and does not erase it', () => {
    const odd = [
      { ...sent(), vault: STRANGER },
      { ...sent({ giftId: '42' }), vault: BNB_V3 },
      { ...sent({ giftId: '43' }), vault: BASE_V3.replace(/[a-f]/, (letter) => letter.toUpperCase()) },
      { ...sent({ giftId: '44' }), vault: null },
    ]
    storage.held.set('moi:sent', JSON.stringify([...odd, sent({ giftId: '45' })]))
    storage.held.set('moi:making', JSON.stringify([{ ...making(), vault: STRANGER }]))
    expect(listSent().map((entry) => entry.giftId)).toEqual(['45'])
    expect(listMaking()).toEqual([])
    expect(keepSent(sent({ giftId: '46' }))).toBe(true)
    expect(JSON.parse(storage.held.get('moi:sent') ?? '[]')).toHaveLength(6)
    expect(JSON.parse(storage.held.get('moi:making') ?? '[]')).toEqual([{ ...making(), vault: STRANGER }])
  })

  it('refuses to save a gift that names a vault Moi does not have on its chain, and writes nothing', () => {
    expect(keepSent(sent({ vault: STRANGER }))).toBe(false)
    expect(keepMaking(making({ vault: BNB_V3 }))).toBe(false)
    expect(storage.held.size).toBe(0)
  })

  it('skips a finals key it cannot read, so no gift is ended by a wrong one', () => {
    keepSent(sent())
    expect(sealEnded({ [`8453:${STRANGER}:41`]: 'claimed', [`56:${BASE_FIRST}:41`]: 'claimed', '08453:41': 'claimed', '8453:41:x': 'claimed', nonsense: 'claimed' })).toBe(false)
    expect(listSent()[0]?.claimKey).toBe(KEY)
  })
})
