// Not covered here: how the page lays the words out, or whether a sender understands them. These tests prove that every
// Base refusal code listed below and every stop reason of the Base send has words of its own, written
// without the long dash or the engine's own terms, and that a code the page was never taught gets the plain fallback.
import { describe, expect, it } from 'vitest'
import type { BuyStopReason } from '../src/lib/buyRun.ts'
import { FALLBACK_WORDS, wordsFor } from '../src/lib/buyWords.ts'

const prefixed = (prefix: string, codes: readonly string[]) => codes.map((code) => `${prefix}:${code}`)

// Every refusal code the Base send can meet, grouped by the route that answers it and the prefix it carries.
const FRAME = ['bad_request', 'unavailable', 'server_error']
const CHALLENGE = ['blocked_place', 'rate_limited', 'store_unavailable', 'bad_request']
const QUOTE_OWN = ['blocked_place', 'rate_limited', 'store_unavailable', 'no_session', 'bad_request', 'upstream_error', 'insufficient_balance', 'bad_key_proof', 'key_used', 'stale_block', 'token_under_review', 'pricing_hold']
const QUOTE_BUY = ['unknown_vault', 'wrong_chain', 'unlisted_token', 'bad_slots', 'bad_amount', 'over_cap', 'too_little_each', 'route_mismatch', 'pool_changed', 'vault_paused', 'quote_failed', 'impact_too_high']
const APPROVAL = [
  'bad_request', 'unknown_vault', 'old_vault', 'blocked_place', 'declaration_required', 'bad_amount', 'over_cap', 'too_little_each',
  'no_independent_price', 'payer_not_proven', 'store_unavailable', 'wrong_chain', 'deadline_too_far', 'approver_mismatch', 'venue_not_reviewed',
  'venue_changed', 'quote_unavailable', 'second_price_unavailable', 'second_price_not_independent', 'second_price_stale', 'price_off',
  'min_out_too_loose', 'bad_signature', 'upstream_error',
]
const SIMULATE = ['not_ready', 'not_a_purchase', 'wrong_chain', 'reverted', 'approve_reverted', 'gas_short', 'gas_over_cap', 'no_stock', 'upstream_error']
const RELAY = ['blocked_place', 'rate_limited', 'store_unavailable', 'bad_request', 'not_approved', 'relayer_busy']
const RELAY_FAILED = ['lock_lost', 'relayer_unsettled', 'store_unavailable', 'rpc_unavailable', 'simulation_failed', 'gas_price_ceiling', 'daily_cap', 'reverted', 'no_event', 'timeout', 'not_relayable']
const RELAYED_BEFORE = ['pending', 'sent', 'reverted', 'no_event', 'timeout']
// The read-only price route (ruling 1) answers the gate's codes and quoteBuy's behind its own prefix.
const PRICE = ['blocked_place', 'rate_limited', 'store_unavailable', 'bad_request', 'upstream_error', ...QUOTE_BUY]
// buy-quote answers this bare, before its own prefixed checks, while the vault's purchase alarm is raised (purchaseAlarm.ts).
const ALARM_RAISED = 'alarm_raised'

const BASE_CODES = [
  ...FRAME,
  ...CHALLENGE,
  ...prefixed('quote', [...QUOTE_OWN, ...QUOTE_BUY]),
  ...prefixed('approval', APPROVAL),
  ...prefixed('simulate', SIMULATE),
  ...RELAY,
  ...prefixed('relay_failed', RELAY_FAILED),
  ...prefixed('relayed_before', RELAYED_BEFORE),
  ...prefixed('price', PRICE),
  ALARM_RAISED,
  'bad_reply',
  'no_reply',
]

// Typed over every reason, so a new stop reason cannot be added to buyRun.ts without being listed here.
const STOPS: Readonly<Record<BuyStopReason, true>> = {
  bad_input: true,
  no_storage: true,
  chain_silent: true,
  proof_mismatch: true,
  proof_refused: true,
  proof_failed: true,
  server_refused: true,
  lost_touch: true,
  order_mismatch: true,
  batch_refused: true,
  batch_failed: true,
  no_batch: true,
  no_fee: true,
  wallet_failed: true,
  signature_refused: true,
  signature_failed: true,
  deadline_passed: true,
  relay_refused: true,
  relay_lost: true,
  approve_refused: true,
  approve_failed: true,
  buy_refused: true,
  purchase_reverted: true,
  unconfirmed: true,
  not_read_back: true,
}

const LONG_DASH = String.fromCharCode(0x2014)
const ENGINE_TERMS = /serverok|nonce|calldata|approver|relayer|simulat|batch|\bgas\b|payer|eip|erc|0x/i

describe('buyWords', () => {
  it('every Base refusal code has words', () => {
    expect(BASE_CODES.length).toBeGreaterThan(100)
    const missing = BASE_CODES.filter((code) => wordsFor(code) === FALLBACK_WORDS)
    expect(missing).toEqual([])
  })

  it('every stop reason of the Base send has words', () => {
    const missing = Object.keys(STOPS).filter((reason) => wordsFor(reason) === FALLBACK_WORDS)
    expect(missing).toEqual([])
  })

  it('writes short plain sentences, with no long dash and none of the engine\'s own terms', () => {
    for (const code of [...BASE_CODES, ...Object.keys(STOPS)]) {
      const words = wordsFor(code)
      expect(words.includes(LONG_DASH), code).toBe(false)
      expect(words, code).not.toMatch(ENGINE_TERMS)
      expect(words.length, code).toBeLessThanOrEqual(220)
      expect(words, code).toMatch(/[.!]$/)
    }
  })

  it('says new gifts are paused on this chain while the purchase alarm is raised', () => {
    expect(wordsFor(ALARM_RAISED)).toBe(
      'Moi has paused new gifts on this chain while it checks a purchase it did not expect. Gifts already made are safe in the vault. Try again later.',
    )
  })

  it('gives a code it was never taught the plain fallback', () => {
    expect(wordsFor('quote:something_new')).toBe(FALLBACK_WORDS)
    expect(wordsFor('toString')).toBe(FALLBACK_WORDS)
  })
})
