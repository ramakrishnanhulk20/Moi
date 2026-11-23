// The gift's opening is one number: seconds since it began. The 3D scene turns that number into poses, and the
// page around it draws the signature from the same number, so the two can never drift apart.

/** The landing page gift. A click plays 0 to `end`; a second click plays it back. */
export const TOUCH = Object.freeze({
  sealEnd: 0.25,
  flapEnd: 0.9,
  riseStart: 0.5,
  riseEnd: 1.3,
  travelStart: 1.3,
  travelEnd: 2.4,
  handStart: 2.1,
  end: 2.9,
})

/**
 * The claim page gift. The certificate rises halfway between `riseStart` and `hold` and waits there until the
 * claim lands; the page then lets the clock run on, and the certificate settles over `settle` more seconds.
 */
export const CLAIM = Object.freeze({
  sealEnd: 0.25,
  flapEnd: 1,
  riseStart: 0.6,
  hold: 1.6,
  settle: 1.2,
  handStart: 2.5,
  end: 3.3,
})

/** How far `value` is through the stretch from `from` to `to`, held between 0 and 1. */
export function span(value: number, from: number, to: number): number {
  return Math.min(1, Math.max(0, (value - from) / (to - from)))
}

/** How much of the signature is drawn (0 to 1) at a moment of the landing page gift's opening. */
export function touchHand(seconds: number): number {
  return span(seconds, TOUCH.handStart, TOUCH.end)
}

/** How much of the signature is drawn (0 to 1) at a moment of the claim page gift's opening. */
export function claimHand(seconds: number): number {
  return span(seconds, CLAIM.handStart, CLAIM.end)
}
