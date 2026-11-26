// Not covered here: Privy itself, or a real browser's storage. These tests prove which wallet the page picks to pay
// from, and that the list of dropped wallets survives a store that is empty, broken or blocked.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DROPPED_KEY, pickPayingWallet, readDropped, writeDropped } from '../src/lib/payingWallet.ts'

const ONE = '0x1111111111111111111111111111111111111111'
const TWO = '0x2222222222222222222222222222222222222222'
const MIXED = '0xAbCdEf0000000000000000000000000000000001'

const entry = (address: string, walletClientType = 'metamask') => ({ address, walletClientType })

function fakeStorage() {
  const held = new Map<string, string>()
  return {
    held,
    getItem: (name: string) => held.get(name) ?? null,
    setItem: (name: string, value: string) => void held.set(name, value),
    removeItem: (name: string) => void held.delete(name),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('pickPayingWallet', () => {
  it('skips the wallets Privy made', () => {
    expect(pickPayingWallet([entry(ONE, 'privy'), entry(TWO)], null, [])).toEqual(entry(TWO))
    expect(pickPayingWallet([entry(ONE, 'privy')], null, [])).toBeNull()
    expect(pickPayingWallet([entry(ONE, 'privy')], ONE, [])).toBeNull()
  })

  it('gives nothing when no wallet is connected', () => {
    expect(pickPayingWallet([], null, [])).toBeNull()
    expect(pickPayingWallet([], ONE, [])).toBeNull()
  })

  it('skips a dropped wallet, whatever the case of either address', () => {
    expect(pickPayingWallet([entry(MIXED), entry(TWO)], null, [MIXED.toLowerCase()])).toEqual(entry(TWO))
    expect(pickPayingWallet([entry(MIXED.toLowerCase()), entry(TWO)], null, [MIXED])).toEqual(entry(TWO))
    expect(pickPayingWallet([entry(MIXED)], null, [MIXED.toLowerCase()])).toBeNull()
  })

  it('does not pick a dropped wallet even when it is the chosen one', () => {
    expect(pickPayingWallet([entry(ONE), entry(TWO)], ONE, [ONE])).toEqual(entry(TWO))
  })

  it('prefers the chosen wallet, compared without case', () => {
    expect(pickPayingWallet([entry(ONE), entry(MIXED)], MIXED.toLowerCase(), [])).toEqual(entry(MIXED))
    expect(pickPayingWallet([entry(ONE), entry(TWO)], TWO, [])).toEqual(entry(TWO))
  })

  it('falls back to the first wallet when the chosen one is not connected', () => {
    expect(pickPayingWallet([entry(ONE), entry(TWO)], MIXED, [])).toEqual(entry(ONE))
    expect(pickPayingWallet([entry(ONE), entry(TWO)], null, [])).toEqual(entry(ONE))
  })

  it('gives the wallet that must pay, or nothing', () => {
    const wallets = [entry(ONE), entry(MIXED), entry(TWO, 'privy')]
    expect(pickPayingWallet(wallets, ONE, [], MIXED.toLowerCase())).toEqual(entry(MIXED))
    expect(pickPayingWallet(wallets, null, [], TWO)).toBeNull()
    expect(pickPayingWallet(wallets, ONE, [MIXED], MIXED)).toBeNull()
  })

  it('treats no must as no rule', () => {
    expect(pickPayingWallet([entry(ONE)], null, [], null)).toEqual(entry(ONE))
    expect(pickPayingWallet([entry(ONE)], null, [], undefined)).toEqual(entry(ONE))
  })

  it('keeps the type of the wallets it is given', () => {
    const rich = { address: ONE, walletClientType: 'okx_wallet', disconnect: () => 'gone' }
    expect(pickPayingWallet([rich], null, [])?.disconnect()).toBe('gone')
  })
})

describe('the dropped list', () => {
  it('reads as empty when nothing was saved', () => {
    vi.stubGlobal('localStorage', fakeStorage())
    expect(readDropped()).toEqual([])
  })

  it('saves lowercase addresses as a JSON list and reads them back', () => {
    const store = fakeStorage()
    vi.stubGlobal('localStorage', store)
    writeDropped([MIXED, ONE, MIXED.toLowerCase()])
    expect(JSON.parse(store.held.get(DROPPED_KEY) ?? 'null')).toEqual([MIXED.toLowerCase(), ONE])
    expect(readDropped()).toEqual([MIXED.toLowerCase(), ONE])
  })

  it('reads broken JSON as empty', () => {
    const store = fakeStorage()
    vi.stubGlobal('localStorage', store)
    store.held.set(DROPPED_KEY, '{not json')
    expect(readDropped()).toEqual([])
  })

  it('reads a value that is not a list as empty, and keeps only the text entries of a list', () => {
    const store = fakeStorage()
    vi.stubGlobal('localStorage', store)
    store.held.set(DROPPED_KEY, JSON.stringify({ address: ONE }))
    expect(readDropped()).toEqual([])
    store.held.set(DROPPED_KEY, JSON.stringify([ONE, 7, null, MIXED]))
    expect(readDropped()).toEqual([ONE, MIXED.toLowerCase()])
  })

  it('survives a store whose reads and writes throw', () => {
    const blocked = () => {
      throw new Error('blocked')
    }
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked })
    expect(readDropped()).toEqual([])
    expect(() => writeDropped([ONE])).not.toThrow()
  })

  it('survives a browser that throws when the store is asked for at all', () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => {
        throw new Error('SecurityError')
      },
    })
    try {
      expect(readDropped()).toEqual([])
      expect(() => writeDropped([ONE])).not.toThrow()
    } finally {
      if (before === undefined) Reflect.deleteProperty(globalThis, 'localStorage')
      else Object.defineProperty(globalThis, 'localStorage', before)
    }
  })

  it('survives a page with no store', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(readDropped()).toEqual([])
    expect(() => writeDropped([ONE])).not.toThrow()
  })
})
