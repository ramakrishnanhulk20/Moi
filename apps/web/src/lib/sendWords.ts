import type { RefusalWords } from './claimWords.ts'
import type { TermsProblem } from './sendTerms.ts'

// The words a sender reads when the server will not prepare a gift, or when the form itself is not right yet.
// As with a claim, the server answers in fixed codes and this is the only place they become sentences.

const later = 'Nothing was spent. Wait a minute and try again.'

const SEND_WORDS: Readonly<Record<string, RefusalWords>> = {
  bad_request: { text: 'Something on this page did not read correctly. Reload it and set the gift up again.', again: false },
  blocked_place: { text: 'These stock tokens cannot be sent from the country you are in.', again: false },
  declaration_required: { text: 'Tick the declaration first.', again: true },
  gate_token_not_listed: { text: 'This drop is set up in a way Moi does not accept.', again: false },
  bad_key_proof: { text: 'The gift could not be sealed to this wallet. Reload the page and try again.', again: false },
  rate_limited: { text: `Too many tries in a short time. ${later}`, again: true },
  token_under_review: { text: 'This stock is on hold while Moi reviews a change its issuer made. Pick another stock, or try again later.', again: false },
  pricing_hold: { text: 'This stock cannot be priced reliably right now, so gifts in it are on hold. Pick another stock, or try again later.', again: false },
  store_unavailable: { text: `Moi could not reach its records just now. ${later}`, again: true },
  price_unavailable: { text: `There is no fresh price for this stock right now. ${later}`, again: true },
  pool_unfair: { text: 'The market for this stock is far from its real price right now, so buying it would cost you too much. Try again later.', again: true },
  bad_amount: { text: 'That amount cannot be bought as it is. Try a slightly different amount.', again: false },
  too_close_to_cap: { text: 'This gift is right at the most Moi allows, and a small price move would push it over. Lower the amount a little.', again: false },
  simulation_failed: { text: 'Moi tried the purchase out and it did not go through, so nothing was sent to your wallet. Check that this wallet holds enough USDC on this chain.', again: true },
  upstream_error: { text: `The chain did not answer. ${later}`, again: true },
  vault_not_deployed: { text: 'Sending on this chain is not open yet. Everything else about this gift checked out: the stock, the price and the amount.', again: false },
  server_error: { text: `Moi's server is not ready. ${later}`, again: true },
}

const QUOTE_WORDS: Readonly<Record<string, RefusalWords>> = {
  stock_unverified: { text: 'Moi could not confirm this is the real stock token, so it will not buy it.', again: false },
  bad_amount: SEND_WORDS.bad_amount as RefusalWords,
  impact_too_high: { text: 'This much would move the price of the stock against you. Send a smaller amount.', again: false },
  partial_fill: { text: 'The market cannot fill this whole amount right now. Send a smaller amount.', again: false },
  zero_recipient: SEND_WORDS.bad_request as RefusalWords,
  recipient_not_buyer: SEND_WORDS.bad_request as RefusalWords,
  token_refuses: { text: 'The stock token itself will not allow this wallet to hold it. Its issuer has blocked the wallet.', again: false },
  multiplier_change: { text: 'This stock is in the middle of a split or a dividend, so gifts in it are on hold for a short while.', again: true },
  simulation_failed: SEND_WORDS.simulation_failed as RefusalWords,
  upstream_error: SEND_WORDS.upstream_error as RefusalWords,
}

const UNKNOWN: RefusalWords = { text: `Moi could not prepare this gift just now. ${later}`, again: true }

/** The words for a refusal from the send route. A code this page was never taught gets a plain "try again". */
export function sendRefusal(code: string): RefusalWords {
  const [head = '', tail] = code.split(':')
  if (tail !== undefined) return (head === 'quote_refused' ? QUOTE_WORDS[tail] : undefined) ?? UNKNOWN
  return SEND_WORDS[head] ?? UNKNOWN
}

/** True when `code` has words of its own, rather than the fallback. The tests use it. */
export function knowsSendCode(code: string): boolean {
  return sendRefusal(code) !== UNKNOWN
}

/** What to tell a sender whose amount or head count is not right yet. */
export const TERMS_WORDS: Readonly<Record<TermsProblem, string>> = {
  no_amount: 'Type an amount in dollars, like 25 or 25.50.',
  too_little: 'The least a gift can be is $1.',
  over_friend_limit: 'A gift for one friend can be worth up to $100.',
  over_drop_limit: 'A drop can be worth up to $1,000 in all.',
  bad_people: 'A drop is for 2 to 500 people.',
}
