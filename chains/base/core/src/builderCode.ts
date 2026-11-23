import { Attribution } from 'ox/erc8021'
import { concat, isHex, type Hex } from 'viem'

/** Moi's Builder Code from the project's Base Dashboard. Public by design, like a username. */
export const BUILDER_CODE = 'bc_p21amm1z'

/**
 * The ERC-8021 suffix for BUILDER_CODE, as ox builds it: the code's bytes, its length, schema id 0 and the
 * 16-byte 8021 marker, 29 bytes in all. Contracts ignore trailing call data, which is how attribution rides along.
 */
export const DATA_SUFFIX: Hex = Attribution.toDataSuffix({ codes: [BUILDER_CODE] })

/** `data` with DATA_SUFFIX added after it. Applied only after encoding, so no argument ever moves (C43). */
export function withBuilderCode(data: Hex): Hex {
  if (!isHex(data, { strict: true })) throw new TypeError('data must be hex.')
  return concat([data, DATA_SUFFIX])
}

/**
 * The call data before DATA_SUFFIX, or undefined when `data` does not end with exactly our suffix. The check is
 * on the closing bytes and never on the length, so a longer or shorter call is judged the same way (C43).
 */
export function withoutBuilderCode(data: Hex): Hex | undefined {
  if (typeof data !== 'string' || !isHex(data, { strict: true })) return undefined
  const body = data.toLowerCase()
  const suffix = DATA_SUFFIX.slice(2).toLowerCase()
  if (!body.endsWith(suffix)) return undefined
  return body.slice(0, body.length - suffix.length) as Hex
}

/** True when ox reads BUILDER_CODE back out of `data`, the same check Base's attribution tools make. */
export function carriesBuilderCode(data: Hex): boolean {
  try {
    return Attribution.fromData(data)?.codes?.includes(BUILDER_CODE) === true
  } catch {
    return false
  }
}
