// Not covered here: whether Base's registry lists the code (it lives on Base mainnet only) or how Base counts
// attributed transactions. This file proves the suffix's bytes, that ox reads our code back from it, and that
// the strip check looks only at the closing bytes. The suffix on each built call is proven in relayer.test.ts
// and quote.test.ts.
import { Attribution } from 'ox/erc8021'
import { concat, toHex } from 'viem'
import { describe, expect, it } from 'vitest'
import { BUILDER_CODE, carriesBuilderCode, DATA_SUFFIX, withBuilderCode, withoutBuilderCode } from '../src/builderCode.ts'

const MARKER = '80218021802180218021802180218021'

describe('the Builder Code suffix', () => {
  it('is the code, its length, schema 0 and the 8021 marker, 29 bytes in all', () => {
    expect(BUILDER_CODE).toBe('bc_p21amm1z')
    expect(DATA_SUFFIX).toBe(concat([toHex(BUILDER_CODE), '0x0b', '0x00', `0x${MARKER}`]))
    expect((DATA_SUFFIX.length - 2) / 2).toBe(29)
  })

  it('reads back as bc_p21amm1z from any call data it ends, of any length', () => {
    for (const body of ['0x', '0x1d0c95ae', `0x24aa249b${'00'.repeat(400)}`] as const) {
      const data = withBuilderCode(body)
      expect(Attribution.fromData(data)).toEqual({ codes: [BUILDER_CODE], id: 0 })
      expect(carriesBuilderCode(data)).toBe(true)
      expect(withoutBuilderCode(data)).toBe(body)
    }
  })

  it('finds no code in plain call data, and strips nothing that does not end with our suffix', () => {
    expect(carriesBuilderCode('0x1d0c95ae')).toBe(false)
    expect(withoutBuilderCode('0x1d0c95ae')).toBeUndefined()
    const otherCode = concat(['0x1d0c95ae', Attribution.toDataSuffix({ codes: ['bc_b7k3p9da'] })])
    expect(carriesBuilderCode(otherCode)).toBe(false)
    expect(withoutBuilderCode(otherCode)).toBeUndefined()
    expect(withoutBuilderCode('not hex' as `0x${string}`)).toBeUndefined()
  })

  it('refuses to suffix anything that is not hex', () => {
    expect(() => withBuilderCode('0xzz' as `0x${string}`)).toThrow(TypeError)
  })
})
