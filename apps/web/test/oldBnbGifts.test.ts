// Not covered here: a real browser's storage, or whether a gift read here still exists on the chain (the sent
// list asks the vault for that). These tests prove the reading of the first BNB site's keys: both kinds come back
// as BNB Chain records of this site, junk of every kind is left out, nothing is ever written or deleted, and a
// storage that throws gives an empty answer instead of an error.
import { getAddress, zeroAddress } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { oldBnbGifts } from '../src/lib/oldBnbGifts.ts'

const SENDER = '0x96e854abddc5c618ca843956d1303017b586ab75'
const OTHER = '0x1111111111111111111111111111111111111111'
const KEY = `0x${'a1'.repeat(32)}`
const KEY_TWO = `0x${'b2'.repeat(32)}`
const LINK = `https://moi-gift.vercel.app/g/7#${'a1'.repeat(32)}`

function oldStorage(entries: Record<string, string>, mode: 'works' | 'throws' = 'works') {
  const held = new Map(Object.entries(entries))
  const writes: string[] = []
  const blocked = (): never => {
    throw new Error('blocked')
  }
  return {
    held,
    writes,
    get length() {
      return mode === 'throws' ? blocked() : held.size
    },
    key: (index: number) => [...held.keys()][index] ?? null,
    getItem: (name: string) => (mode === 'throws' ? blocked() : (held.get(name) ?? null)),
    setItem: (name: string) => void writes.push(`set ${name}`),
    removeItem: (name: string) => void writes.push(`remove ${name}`),
  }
}

const pending = { senderAddress: getAddress(SENDER), claimKey: KEY, sealedNote: '0x01ab', createdAt: 1_800_000_000, landsBefore: 1_802_588_400, declined: false }

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('oldBnbGifts', () => {
  it('reads both kinds of old key as BNB Chain records, and writes or deletes nothing', () => {
    const storage = oldStorage({
      [`moi:pending:${SENDER}`]: JSON.stringify([pending, { ...pending, claimKey: KEY_TWO, declined: true }]),
      [`moi:links:${SENDER}`]: JSON.stringify([
        { giftId: '7', link: LINK, symbol: 'NVDAB', createdAt: 1_800_000_123_456 },
        { giftId: '3', symbol: 'AAPLB', createdAt: 1_790_000_000_000, final: 'Claimed' },
      ]),
      'moi:sent': '[]',
    })
    const before = new Map(storage.held)
    vi.stubGlobal('localStorage', storage)
    const { making, sent } = oldBnbGifts()

    expect(making).toEqual([
      {
        chainId: 56,
        sender: getAddress(SENDER),
        claimKey: KEY,
        firstId: '1',
        stock: zeroAddress,
        ticker: '',
        name: '',
        usdcIn: '0',
        people: 1,
        expiry: '1802592000',
        note: '0x01ab',
        madeAt: 1_800_000_000,
        stage: 'started',
        stoppedAt: null,
        landsBefore: 1_802_588_400,
      },
      expect.objectContaining({ claimKey: KEY_TWO, stoppedAt: 1_800_000_000 }),
    ])
    expect(sent).toEqual([
      { chainId: 56, giftId: '7', sender: getAddress(SENDER), claimKey: KEY, ticker: 'NVDAB', name: '', usdcIn: '0', people: 1, madeAt: 1_800_000_123, final: null, wrapped: false },
      { chainId: 56, giftId: '3', sender: getAddress(SENDER), claimKey: null, ticker: 'AAPLB', name: '', usdcIn: '0', people: 1, madeAt: 1_790_000_000, final: 'claimed', wrapped: false },
    ])
    expect(storage.writes).toEqual([])
    expect(storage.held).toEqual(before)
  })

  it('leaves out junk of every kind', () => {
    vi.stubGlobal(
      'localStorage',
      oldStorage({
        [`moi:pending:${SENDER}`]: JSON.stringify([
          { ...pending, claimKey: '0x12' },
          { ...pending, senderAddress: OTHER },
          { ...pending, sealedNote: 'not hex' },
          { ...pending, landsBefore: 1.5 },
          null,
          'text',
        ]),
        [`moi:links:${SENDER}`]: JSON.stringify([
          { giftId: '8', link: LINK, symbol: 'NVDAB', createdAt: 1 },
          { giftId: '07', link: LINK, symbol: 'NVDAB', createdAt: 1 },
          { giftId: '7', link: 'https://moi-gift.vercel.app/g/7', symbol: 'NVDAB', createdAt: 1 },
          { giftId: '7', link: LINK, createdAt: 1 },
        ]),
        [`moi:links:${OTHER}`]: 'not json',
        [`moi:pending:${OTHER}`]: '{"not":"a list"}',
        [`moi:links:${SENDER.toUpperCase().replace('0X', '0x')}`]: JSON.stringify([{ giftId: '7', link: LINK, symbol: 'NVDAB', createdAt: 1 }]),
        'moi:links:': JSON.stringify([{ giftId: '7', link: LINK, symbol: 'NVDAB', createdAt: 1 }]),
      }),
    )
    expect(oldBnbGifts()).toEqual({ making: [], sent: [] })
  })

  it('answers nothing when storage throws or is missing', () => {
    vi.stubGlobal('localStorage', oldStorage({ [`moi:links:${SENDER}`]: '[]' }, 'throws'))
    expect(oldBnbGifts()).toEqual({ making: [], sent: [] })
    vi.stubGlobal('localStorage', undefined)
    expect(oldBnbGifts()).toEqual({ making: [], sent: [] })
  })
})
