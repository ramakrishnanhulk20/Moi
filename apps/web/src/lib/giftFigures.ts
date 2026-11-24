import type { CertificateProps } from '@/components/gift/Certificate.tsx'
import type { StockChoice } from './stockFeed.ts'

// The figures a gift shows before it is sent. They are worked in whole numbers, so a share count never comes out
// a hair bigger than the money buys.

const PLACES = 4
const FINEST = 12
const FINEST_UNIT = 10n ** BigInt(FINEST)

/**
 * How many shares `usdc` buys at `priceUsd8`, as text with up to four decimal places. `usdc` is in USDC's
 * smallest unit, a millionth of a dollar, and the price is in dollars with 8 decimals. The figure is cut, never
 * rounded up. One too small for four places keeps its first two digits that are not zero. Throws RangeError
 * unless the amount and the price are both above zero.
 */
export function sharesForUsdc(usdc: bigint, priceUsd8: bigint): string {
  if (typeof usdc !== 'bigint' || usdc <= 0n) throw new RangeError('The amount must be above zero.')
  if (typeof priceUsd8 !== 'bigint' || priceUsd8 <= 0n) throw new RangeError('The price must be above zero.')
  const fine = (usdc * 100n * FINEST_UNIT) / priceUsd8
  const whole = fine / FINEST_UNIT
  const fraction = (fine % FINEST_UNIT).toString().padStart(FINEST, '0')
  let keep = PLACES
  if (whole === 0n && fraction.startsWith('0'.repeat(PLACES))) {
    const first = fraction.search(/[1-9]/)
    if (first === -1) return '0'
    keep = Math.min(FINEST, first + 2)
  }
  const digits = fraction.slice(0, keep).replace(/0+$/, '')
  const wholeText = whole.toLocaleString('en-US')
  return digits === '' ? wholeText : `${wholeText}.${digits}`
}

/**
 * How many shares `amountUsd` whole dollars buy at `priceUsd8`, in the same form as sharesForUsdc. Throws
 * RangeError unless the amount is a whole number of dollars above zero and the price is above zero.
 */
export function shareCount(amountUsd: number, priceUsd8: bigint): string {
  if (!Number.isSafeInteger(amountUsd) || amountUsd <= 0) throw new RangeError('The amount must be a whole number of dollars above zero.')
  return sharesForUsdc(BigInt(amountUsd) * 1_000_000n, priceUsd8)
}

/** A dollar price with 8 decimals as text to the nearest cent, as in `$1,234.50`. Throws RangeError below zero. */
export function usdPrice(priceUsd8: bigint): string {
  if (typeof priceUsd8 !== 'bigint' || priceUsd8 < 0n) throw new RangeError('The price must not be below zero.')
  const cents = (priceUsd8 + 500_000n) / 1_000_000n
  return `$${(cents / 100n).toLocaleString('en-US')}.${(cents % 100n).toString().padStart(2, '0')}`
}

/**
 * What the certificate in the gift shows for a chosen stock and amount. With no stock yet, or no price for it,
 * the share count and the worth line are left out rather than guessed.
 */
export function giftCertificate(stock: StockChoice | undefined, amountUsd: number, loading: boolean): CertificateProps {
  if (stock === undefined) {
    return { figure: loading ? { state: 'loading' } : { state: 'error' }, holding: 'TOKENIZED SHARES OF A COMPANY YOU PICK', worth: null, heldOn: 'A PUBLIC CHAIN' }
  }
  const holding = `TOKENIZED SHARES OF ${stock.name.toUpperCase()}`
  const heldOn = stock.chain.toUpperCase()
  if (stock.priceUsd8 === null) return { figure: { state: 'error' }, holding, worth: null, heldOn }
  return {
    figure: { state: 'ready', text: shareCount(amountUsd, stock.priceUsd8) },
    holding,
    worth: `WORTH $${amountUsd.toLocaleString('en-US')} TODAY`,
    heldOn,
  }
}
