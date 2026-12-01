// Not covered here: how the page lays the words out, or whether each sentence is the best one (the head chef reads
// every line). These tests prove that every refusal code the BNB Chain purchase routes publish, as listed in the P2
// map (section 5) and the price route, and every stop reason of the run, has words of its own rather than the
// fallback, and that the words keep the house rules.
import { describe, expect, it } from 'vitest'
import type { BnbBuyStopReason } from '../src/lib/bnbBuyRun.ts'
import { bnbBuyWords } from '../src/lib/bnbBuyWords.ts'

const FRAME = ['bad_request', 'unavailable', 'server_error', 'bad_reply']
const CHALLENGE = ['blocked_place', 'rate_limited', 'store_unavailable', 'bad_request']
// alarm_raised comes from the route itself, before the quote's own checks, while the vault's purchase alarm is raised.
const QUOTE_PLAIN = ['blocked_place', 'rate_limited', 'store_unavailable', 'no_buy_session', 'bad_request', 'alarm_raised']
const VAULT_QUOTE = ['bad_request', 'bad_token', 'no_independent_price', 'bad_amount', 'bad_payer', 'unknown_vault', 'wrong_chain', 'chain_unavailable', 'upstream_unavailable', 'rfq_route', 'quote_refused', 'route_refused', 'second_price_unavailable', 'second_price_stale', 'price_off']
const QUOTE = ['bad_token', 'no_independent_price', 'chain_unavailable', 'insufficient_balance', 'bad_key_proof', 'key_used', 'route_too_long', 'token_under_review', 'route_refused', 'quote_refused', ...VAULT_QUOTE]
const APPROVAL = [
  'bad_request',
  'unknown_vault',
  'old_vault',
  'blocked_place',
  'declaration_required',
  'bad_amount',
  'over_cap',
  'too_little_each',
  'no_independent_price',
  'payer_not_proven',
  'store_unavailable',
  'wrong_chain',
  'deadline_too_far',
  'approver_mismatch',
  'venue_not_reviewed',
  'venue_changed',
  'quote_unavailable',
  'second_price_unavailable',
  'second_price_not_independent',
  'second_price_stale',
  'price_off',
  'min_out_too_loose',
  'bad_signature',
  'upstream_error',
]
const PRICE = ['blocked_place', 'rate_limited', 'store_unavailable', 'bad_request', 'bad_token', 'chain_unavailable', ...VAULT_QUOTE]
const RELAY = [
  'blocked_place',
  'rate_limited',
  'store_unavailable',
  'bad_request',
  'not_approved',
  'route_expired',
  'relayer_busy',
  'lock_lost',
  'relayer_unsettled',
  'rpc_unavailable',
  'simulation_failed',
  'gas_price_ceiling',
  'daily_cap',
  'reverted',
  'no_event',
  'timeout',
  'no_private_rpc',
  'in_flight',
  'bad_input',
  'not_sponsored',
  'relay_failed:timeout',
]
const STOCKS = ['upstream_unavailable']

const SERVER_CODES = [
  ...FRAME,
  ...CHALLENGE,
  ...QUOTE_PLAIN,
  ...QUOTE.map((code) => `quote:${code}`),
  ...APPROVAL.map((code) => `approval:${code}`),
  ...PRICE.map((code) => `price:${code}`),
  ...STOCKS,
]

const REASONS: readonly BnbBuyStopReason[] = [
  'no_storage',
  'bad_input',
  'bad_note',
  'not_offered',
  'no_vault',
  'chain_silent',
  'approval_refused',
  'approval_failed',
  'challenge_mismatch',
  'proof_refused',
  'no_typed_data',
  'lost_touch',
  'order_mismatch',
  'signature_refused',
  'deadline_passed',
  'purchase_failed',
  'wallet_failed',
  'no_fee',
  'not_read_back',
  'unexpected',
]

const EM_DASH = String.fromCodePoint(0x2014)
const fallback = bnbBuyWords({ reason: 'server_refused', code: 'quote:never_taught', keySaved: false })
const relayFallback = bnbBuyWords({ reason: 'relay_refused', code: 'never_taught', keySaved: false })

function every(): string[] {
  return [
    ...SERVER_CODES.map((code) => bnbBuyWords({ reason: 'server_refused', code, keySaved: false }).text),
    ...RELAY.map((code) => bnbBuyWords({ reason: 'relay_refused', code, keySaved: false }).text),
    ...REASONS.map((reason) => bnbBuyWords({ reason, keySaved: false }).text),
  ]
}

describe('bnbBuyWords', () => {
  it('every BNB refusal code has words', () => {
    const missing = SERVER_CODES.filter((code) => bnbBuyWords({ reason: 'server_refused', code, keySaved: false }) === fallback)
    const missingRelay = RELAY.filter((code) => bnbBuyWords({ reason: 'relay_refused', code, keySaved: false }) === relayFallback)
    expect([...missing, ...missingRelay]).toEqual([])
    expect(fallback).toBe(relayFallback)
  })

  it('every stop reason of the run has words of its own', () => {
    for (const reason of REASONS) {
      const text = bnbBuyWords({ reason, keySaved: false }).text
      expect(text.length).toBeGreaterThan(10)
      expect(text).not.toBe(fallback.text)
    }
  })

  it('says the key is kept when a purchase may still land, and not otherwise', () => {
    expect(bnbBuyWords({ reason: 'relay_refused', code: 'timeout', keySaved: true }).text).toContain('Your gifts')
    expect(bnbBuyWords({ reason: 'lost_touch', keySaved: true }).text).toContain("The gift's key is saved in this browser.")
    expect(bnbBuyWords({ reason: 'lost_touch', keySaved: false }).text).not.toContain('saved in this browser')
  })

  it('says new gifts are paused on this chain while the purchase alarm is raised, and that trying later can help', () => {
    expect(bnbBuyWords({ reason: 'server_refused', code: 'alarm_raised', keySaved: false })).toEqual({
      text: 'Moi has paused new gifts on this chain while it checks a purchase it did not expect. Gifts already made are safe in the vault. Try again later.',
      again: true,
    })
  })

  it('a relay code is read as the relay meant it, and only for a relay refusal', () => {
    expect(bnbBuyWords({ reason: 'relay_refused', code: 'reverted', keySaved: false }).text).toContain('BNB Chain undid it')
    expect(bnbBuyWords({ reason: 'server_refused', code: 'reverted', keySaved: false })).toBe(fallback)
  })

  it('keeps the house rules: no em-dash, no jargon words, short', () => {
    for (const text of every()) {
      expect(text.includes(EM_DASH)).toBe(false)
      expect(text).not.toMatch(/\b(seamless|leverage|robust|delve|unlock|empower|nonce|calldata|ServerOk|Permit2|revert|RPC)\b/i)
      expect(text.length).toBeLessThan(260)
    }
  })
})
