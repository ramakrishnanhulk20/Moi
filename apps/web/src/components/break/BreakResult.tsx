import type { ReactNode } from 'react'
import { formatUnits, isAddressEqual, type Address } from 'viem'
import type { BreakChain } from '@/lib/breakGifts.ts'
import { ORDINARY_RECIPIENT, type BreakGiftRead, type BreakOutcome } from '@/lib/breakSim.ts'

export const CHAIN_NAMES: Readonly<Record<BreakChain, string>> = { base: 'Base', bnb: 'BNB Chain' }

/** What the token's own list said about the address a sanctioned run named, read right after the run. */
export type CheckedAddress = Readonly<{ address: Address; blocked: boolean }>

const SIGNIFICANT_DIGITS = 6
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const two = (value: number) => String(value).padStart(2, '0')

// Worked out by hand, not with Intl, so a server and a browser can never print the same moment two ways.
const moment = (seconds: bigint) => new Date(Number(seconds) * 1000)

export function utcDate(seconds: bigint): string {
  const date = moment(seconds)
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ''} ${date.getUTCFullYear()} UTC`
}

export function utcDateTime(seconds: bigint): string {
  const date = moment(seconds)
  const clock = `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}`
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ''} ${date.getUTCFullYear()}, ${clock} UTC`
}

export function utcClock(seconds: bigint): string {
  const date = moment(seconds)
  return `${two(date.getUTCHours())}:${two(date.getUTCMinutes())} UTC`
}

const groupWhole = (text: string) => {
  const [whole = '0', fraction] = text.split('.')
  const grouped = BigInt(whole).toLocaleString('en-US')
  return fraction === undefined ? grouped : `${grouped}.${fraction}`
}

/** A token amount in words a person reads: 6 significant digits, no trailing zeros, whole numbers never rounded. */
export function formatAmount(amount: bigint, decimals: number): string {
  const whole = amount / 10n ** BigInt(decimals)
  // With six whole digits there is no room for a fraction, and rounding the whole part would change the number.
  if (whole.toString().length >= SIGNIFICANT_DIGITS) return groupWhole(whole.toString())
  const digits = amount.toString().length
  if (digits <= SIGNIFICANT_DIGITS) return groupWhole(formatUnits(amount, decimals))
  const step = 10n ** BigInt(digits - SIGNIFICANT_DIGITS)
  return groupWhole(formatUnits(((amount + step / 2n) / step) * step, decimals))
}

const UNAVAILABLE_WORDS: Readonly<Record<string, string>> = {
  rate_limited: 'it is busy',
  timeout: 'it took too long',
  method_refused: 'it does not run simulations right now',
  GiftNotOpen: 'the gift is not open',
  no_gift: 'there is no demo gift yet',
}

export function unavailableWords(reason: string | null): string {
  // hasOwn, so a reason named like an object's own method can never pick up that method.
  const known = reason !== null && Object.hasOwn(UNAVAILABLE_WORDS, reason)
  return (known ? UNAVAILABLE_WORDS[reason] : undefined) ?? 'it gave an answer this page cannot read'
}

type Tone = 'ok' | 'gold-deep' | 'pending'

type Props = Readonly<{
  outcome: BreakOutcome
  gift: BreakGiftRead
  checked: CheckedAddress | null
}>

/**
 * The place under a row where its answer will appear. It is on the page before any run, empty, because a screen
 * reader announces only what is put into a live region that was already there.
 */
export function BreakLive({ children }: Readonly<{ children?: ReactNode }>) {
  return (
    <div className="break-live" role="status" aria-live="polite">
      {children}
    </div>
  )
}

/** One run's answer: a chip, one sentence, and the lines that let a visitor check it. */
export function BreakResult({ outcome, gift, checked }: Props) {
  const name = CHAIN_NAMES[outcome.chain]
  const who = outcome.recipient
  const whoText = who === null ? null : <span className="proof-address">{who}</span>
  const moved = who === null ? undefined : outcome.moved.find((move) => isAddressEqual(move.to, who))
  const amount = `${formatAmount(moved?.amount ?? gift.amount, gift.decimals)} ${gift.symbol}`
  const reason = <span className="proof-mono">{outcome.reason ?? 'unknown'}</span>

  let tone: Tone = 'gold-deep'
  let chip = 'Refused, as it should be'
  let sentence: ReactNode

  if (outcome.result === 'paid') {
    tone = 'ok'
    chip = 'Paid'
    sentence =
      who !== null && isAddressEqual(who, ORDINARY_RECIPIENT) ? (
        <>
          The vault would send {amount} to {whoText}, a test address standing in for a friend, the way a friend&rsquo;s gift opens.
        </>
      ) : (
        <>
          The vault would send {amount} to {whoText}, the way a friend&rsquo;s gift opens.
        </>
      )
  } else if (outcome.result === 'returned') {
    tone = 'ok'
    chip = 'Returned'
    sentence = (
      <>
        The vault sends {amount} back to the sender {whoText}. Anyone can send this once the time is up, and the shares can only go to the sender.
      </>
    )
  } else if (outcome.result === 'unavailable' && outcome.reason === 'disagreement') {
    // The node did answer here, so "try again in a minute" would be untrue: the chain refused for a reason this row
    // does not test, or the token's list and the simulation disagreed.
    tone = 'pending'
    chip = 'Not shown'
    sentence = <>The chain answered with a refusal this test does not check, so this run shows nothing.</>
  } else if (outcome.result === 'unavailable') {
    tone = 'pending'
    chip = 'No answer'
    sentence = <>The chain&rsquo;s public node did not answer just now ({unavailableWords(outcome.reason)}). Try again in a minute.</>
  } else if (outcome.scenario === 'claim_sanctioned') {
    sentence = (
      <>
        Refused by the stock token: {reason}. That address is on the token&rsquo;s sanctions list today, so the whole claim is undone: nothing moves, and the gift stays in the vault for its
        sender.
      </>
    )
  } else if (outcome.scenario === 'claim_expired') {
    sentence = (
      <>
        Refused by the vault: {reason}. Once a gift&rsquo;s time is up, nobody can open it.
      </>
    )
  } else if (outcome.scenario === 'take_back_stranger') {
    sentence = (
      <>
        Refused by the vault: {reason}. Only the wallet that sent a gift can take it back.
      </>
    )
  } else if (outcome.scenario === 'decline_wrong_key') {
    sentence = (
      <>
        Refused by the vault: {reason}. Only the key in the gift&rsquo;s link can hand it back to its sender.
      </>
    )
  } else {
    sentence = <>Refused: {reason}. Nothing moved.</>
  }

  // When the run moved the vault's clock forward, the clock a reader sees is not the real time of the block, and the
  // line says so. A gift that had already run out needed no move, so it keeps the plain line.
  const blockText =
    outcome.block === null
      ? null
      : outcome.clockMoved && outcome.blockTime !== null
        ? `Simulated at block ${outcome.block.toLocaleString('en-US')} on the public ${name} node, with the vault's clock moved forward to ${utcClock(outcome.blockTime)} so the gift has run out. Nothing was sent.`
        : `Simulated at block ${outcome.block.toLocaleString('en-US')}${outcome.blockTime === null ? '' : ` (${utcClock(outcome.blockTime)})`} on the public ${name} node. Nothing was sent.`

  return (
    <div className="break-result">
      <span className="break-chip" data-tone={tone}>
        {chip}
      </span>
      <p className="break-said">{sentence}</p>
      {checked !== null ? (
        <p className="break-small">
          Address checked: <span className="proof-address">{checked.address}</span>, {checked.blocked ? 'on the list' : 'not on the list'} at that moment.
        </p>
      ) : null}
      {blockText !== null ? <p className="break-small">{blockText}</p> : null}
    </div>
  )
}
