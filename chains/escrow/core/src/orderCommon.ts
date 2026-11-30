import type { Address, Hex } from 'viem'
import { parseAddress } from './registry.ts'

// The bounds and strict readers every check of a purchase order shares, wherever the check runs: the server that
// signs it, the send page before the wallet signs, and the sender agent before its own wallet does. One copy, so
// none of them can judge the same order differently. The send page loads this file, so it must never import a
// module that needs node:crypto or holds server logic (gate.ts, payerProof.ts, serverOk.ts).

/** GiftEscrow.MAX_BUY_WINDOW. No ServerOk deadline is ever more than this past the server's own clock (V3-C89). */
export const MAX_BUY_WINDOW_SECONDS = 600n
/** The longest an order may run, from chain time to its deadline. A quote asking for longer is not one Moi signs. */
export const ORDER_WINDOW_SECONDS = Number(MAX_BUY_WINDOW_SECONDS)
/** The least stock, as a percent of the quoted amount, an order may settle for: one percent of price room at most. */
export const FLOOR_PERCENT = 99n

const DECIMAL = /^(0|[1-9][0-9]*)$/
const WHOLE_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/

/**
 * A whole number Moi's server wrote as decimal text, from 0 to `max`. Throws RangeError for anything else: a
 * number, a sign, a leading zero, spaces, hex, or a value over `max`.
 */
export function decimalBig(text: unknown, max: bigint): bigint {
  if (typeof text !== 'string' || text.length > max.toString().length || !DECIMAL.test(text)) {
    throw new RangeError('Not a whole number written in decimal.')
  }
  const value = BigInt(text)
  if (value > max) throw new RangeError('The number is over its limit.')
  return value
}

/**
 * Whole bytes of hex, lowercased so that two readings of one value always compare equal, and exactly `size` bytes
 * when a size is given. Throws RangeError for anything else.
 */
export function hexBytes(text: unknown, size?: number): Hex {
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) throw new RangeError('The byte count must be a whole number.')
  if (typeof text !== 'string' || !WHOLE_BYTES.test(text)) throw new RangeError('Not whole bytes of hex.')
  if (size !== undefined && text.length !== 2 + size * 2) throw new RangeError(`Not exactly ${size} bytes.`)
  return text.toLowerCase() as Hex
}

/**
 * An address, checksummed, read by the registry's one address parser so the page and the server agree on what
 * an address is: a mixed-case address with a wrong checksum is none. The zero address is an address here, since
 * a gift with no gate names it. Throws RangeError for anything else.
 */
export function addressOf(text: unknown): Address {
  const address = parseAddress(text)
  if (address === null) throw new RangeError('Not an address.')
  return address
}
