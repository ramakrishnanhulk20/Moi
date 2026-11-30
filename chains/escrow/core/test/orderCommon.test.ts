// Not covered here: any order check that uses these readers and bounds (the BNB package's orderCheck tests do that),
// or the server's own use of MAX_BUY_WINDOW_SECONDS (serverOk.test.ts). These tests pin what each shared name means
// today: the two bounds, and the strict readers' answers for good and bad text.
import { maxUint64, type Address } from 'viem'
import { describe, expect, it } from 'vitest'
import { FLOOR_PERCENT, MAX_BUY_WINDOW_SECONDS, ORDER_WINDOW_SECONDS, addressOf, decimalBig, hexBytes } from '../src/orderCommon.ts'
import { MAX_BUY_WINDOW_SECONDS as SERVER_BUY_WINDOW_SECONDS } from '../src/serverOk.ts'

const PAYER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'

describe('the order bounds', () => {
  it('runs an order for at most the server\'s own buy window, 600 s', () => {
    expect(SERVER_BUY_WINDOW_SECONDS).toBe(MAX_BUY_WINDOW_SECONDS)
    expect(MAX_BUY_WINDOW_SECONDS).toBe(600n)
    expect(ORDER_WINDOW_SECONDS).toBe(600)
  })

  it('lets an order settle for no less than 99 percent of its quote', () => {
    expect(FLOOR_PERCENT).toBe(99n)
  })
})

describe('the strict readers', () => {
  it('reads decimal text up to its limit and nothing else', () => {
    expect(decimalBig('0', 10n)).toBe(0n)
    expect(decimalBig(maxUint64.toString(), maxUint64)).toBe(maxUint64)
    for (const bad of ['', '01', '-1', '+1', '1.0', ' 1', '0x1', '11', 1, 1n, null]) expect(() => decimalBig(bad, 10n)).toThrow(RangeError)
  })

  it('reads whole bytes of hex, lowercased, at an exact size when one is asked', () => {
    expect(hexBytes('0xABcd')).toBe('0xabcd')
    expect(hexBytes('0x', 0)).toBe('0x')
    for (const [bad, size] of [['0xabc', undefined], ['abcd', undefined], ['0xabcd', 3], [12, undefined]] as const) {
      expect(() => hexBytes(bad, size)).toThrow(RangeError)
    }
  })

  it('reads an address through the one parser, refusing a wrong checksum', () => {
    expect(addressOf(PAYER.toLowerCase())).toBe(PAYER)
    expect(addressOf('0x0000000000000000000000000000000000000000')).toBe('0x0000000000000000000000000000000000000000')
    expect(() => addressOf(PAYER.replace('AAc', 'aAc'))).toThrow(RangeError)
    expect(() => addressOf('0x1234')).toThrow(RangeError)
  })
})
