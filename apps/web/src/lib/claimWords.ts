// The words a person reads when the server will not open, or hand back, a gift. The server answers with a fixed
// code and nothing else; this is the only place those codes turn into sentences, so no raw text from a server,
// a wallet or a chain ever reaches the page.

/** What to tell someone, and whether pressing the button again could help. */
export type RefusalWords = Readonly<{ text: string; again: boolean }>

const later = 'Nothing was lost. Wait a minute and try again.'

const CLAIM_WORDS: Readonly<Record<string, RefusalWords>> = {
  bad_request: { text: 'Something in this link did not read correctly. Open the gift again from the link exactly as it was sent.', again: false },
  blocked_place: { text: 'These stock tokens cannot be received in the country you are in, so this gift cannot be opened here. It stays safe, and returns to the sender if nobody opens it.', again: false },
  declaration_required: { text: 'Tick the box above first.', again: true },
  rate_limited: { text: `Too many tries in a short time. ${later}`, again: true },
  store_unavailable: { text: `Moi could not reach its records just now. ${later}`, again: true },
  sign_in_required: { text: 'Your sign-in has run out. Sign in again, then open the gift.', again: true },
  linked_account_unsupported: { text: 'This account has more than one sign-in method attached, which Moi cannot accept for a gift. Sign in with an account that has only an email or only Google.', again: false },
  recipient_not_own: { text: 'The wallet for this gift is not the one your sign-in owns. Sign out, sign in again, and open the gift once more.', again: true },
  bad_key_signature: { text: 'The key in this link does not open this gift. Open the link exactly as it was sent, with nothing changed.', again: false },
  over_cap: { text: 'This gift is worth more than Moi is allowed to hand over. It stays safe and returns to the sender when it runs out.', again: false },
  price_unavailable: { text: `Moi could not price this gift just now, and it will not open a gift it cannot price. ${later}`, again: true },
  gas_not_sponsored: { text: 'This gift is too small for Moi to pay the network fee on it, so it cannot be opened from this page yet.', again: false },
  slot_taken: { text: 'You have already opened this gift. One person can open it once.', again: false },
  gift_full: { text: 'Every share in this drop has been opened already.', again: false },
  approval_pending: { text: 'Your gift is already on its way from an earlier try. Give it a minute, then reload this page.', again: false },
  cooling_down: { text: 'An earlier try was left unfinished, so there is a short wait. Try again in 15 minutes.', again: false },
  lapsed_too_often: { text: 'Too many tries on this gift were left unfinished, so it can no longer be opened from this account.', again: false },
  relayer_busy: { text: `Moi is sending other gifts right now. ${later}`, again: true },
  sender_daily_cap: { text: 'Moi has opened as many gifts from this sender as it can for today. Try again after midnight UTC, or ask the sender.', again: true },
  server_error: { text: `Moi's server is not ready. ${later}`, again: true },
}

const CHAIN_WORDS: Readonly<Record<string, RefusalWords>> = {
  wrong_chain: CLAIM_WORDS.bad_request as RefusalWords,
  vault_paused: { text: 'Gifts are paused for the moment. Yours is safe. Try again later.', again: true },
  bad_recipient: CLAIM_WORDS.recipient_not_own as RefusalWords,
  gift_not_open: { text: 'This gift is no longer waiting. It has been opened or has gone back to its sender.', again: false },
  not_open_yet: { text: 'This gift is still sealed. It opens at the time the sender chose.', again: false },
  too_close_to_expiry: { text: 'This gift is about to run out, too soon to open it safely. It returns to the sender.', again: false },
  already_claimed: CLAIM_WORDS.slot_taken as RefusalWords,
  bad_key_signature: CLAIM_WORDS.bad_key_signature as RefusalWords,
  gate_token_not_listed: { text: 'This drop is set up in a way Moi no longer accepts, so it cannot be opened.', again: false },
  not_a_holder: { text: 'This drop is only for people who already hold a certain stock, and your wallet does not hold enough of it.', again: false },
  token_refuses: { text: 'The stock token itself will not allow this transfer. Its issuer has blocked the sender or this wallet.', again: false },
  reserve_short: { text: 'Moi found a mismatch in its vault and stopped. Your gift has not moved. Please try again later.', again: true },
  token_under_review: { text: 'This stock token is under review after a change by its issuer, so gifts in it are on hold. Try again later.', again: true },
  approver_mismatch: { text: `Moi's signing key is being changed. ${later}`, again: true },
  store_unavailable: CLAIM_WORDS.store_unavailable as RefusalWords,
  upstream_error: { text: `The chain did not answer. ${later}`, again: true },
}

const RELAY_WORDS: Readonly<Record<string, RefusalWords>> = {
  lock_lost: { text: `Two tries crossed each other. ${later}`, again: true },
  relayer_unsettled: { text: `Moi is still finishing an earlier gift. ${later}`, again: true },
  store_unavailable: CLAIM_WORDS.store_unavailable as RefusalWords,
  rpc_unavailable: { text: `The chain did not answer. ${later}`, again: true },
  simulation_failed: { text: 'The chain would not accept this claim when Moi tried it out, so nothing was sent. Reload the page to see where the gift stands.', again: false },
  gas_price_ceiling: { text: 'The network is too busy and too costly right now. Try again in a few minutes.', again: true },
  daily_cap: { text: 'Moi has paid as many network fees as it allows itself in one day. Try again tomorrow.', again: false },
  reverted: { text: 'The chain turned the claim down. Reload the page to see where the gift stands.', again: false },
  no_event: { text: 'The claim was sent but the chain did not confirm it. Reload the page to see where the gift stands.', again: false },
  timeout: { text: 'The claim was sent but has not been confirmed yet. Wait a minute, then reload the page before trying again.', again: false },
}

const DECLINE_WORDS: Readonly<Record<string, RefusalWords>> = {
  bad_request: CLAIM_WORDS.bad_request as RefusalWords,
  rate_limited: CLAIM_WORDS.rate_limited as RefusalWords,
  store_unavailable: CLAIM_WORDS.store_unavailable as RefusalWords,
  gift_not_open: CHAIN_WORDS.gift_not_open as RefusalWords,
  not_a_personal_gift: { text: 'A drop cannot be handed back by one person. Leave it, and your share stays for someone else or returns to the sender.', again: false },
  bad_key_signature: CLAIM_WORDS.bad_key_signature as RefusalWords,
  gas_not_sponsored: { text: 'This gift is too small for Moi to pay the network fee on it. Leave it, and it returns to the sender when it runs out.', again: false },
  chain_unavailable: { text: `The chain did not answer. ${later}`, again: true },
  relayer_busy: CLAIM_WORDS.relayer_busy as RefusalWords,
  server_error: CLAIM_WORDS.server_error as RefusalWords,
}

const UNKNOWN: RefusalWords = { text: `Moi could not do that just now. ${later}`, again: true }

function words(table: Readonly<Record<string, RefusalWords>>, code: string): RefusalWords {
  const [head = '', tail] = code.split(':')
  if (tail !== undefined) {
    const sub = head === 'chain_refused' ? CHAIN_WORDS[tail] : head === 'relay_failed' ? RELAY_WORDS[tail] : undefined
    return sub ?? UNKNOWN
  }
  return table[head] ?? UNKNOWN
}

/** The words for a refusal from the claim route. A code this page was never taught gets a plain "try again". */
export function claimRefusal(code: string): RefusalWords {
  return words(CLAIM_WORDS, code)
}

/** The words for a refusal from the decline route. */
export function declineRefusal(code: string): RefusalWords {
  return words(DECLINE_WORDS, code)
}

/** True when `code` has words of its own for a claim, rather than the fallback. The tests use it. */
export function knowsClaimCode(code: string): boolean {
  return words(CLAIM_WORDS, code) !== UNKNOWN
}

/** True when `code` has words of its own for a decline. */
export function knowsDeclineCode(code: string): boolean {
  return words(DECLINE_WORDS, code) !== UNKNOWN
}
