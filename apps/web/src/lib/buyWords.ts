// The words a Base sender reads when a purchase into the version 3 vault is turned down or stops partway. Moi's
// server and this page answer in fixed codes, and this is the only place they become sentences. A stop reason says
// what happened to the sender's money; a server code says why Moi said no and what to do next.

const LATER = 'Wait a minute and try again.'
const RELOAD = 'Reload the page and try again.'
const UNDER_GIFTS = 'the gift and its link appear under your gifts'

const PLACE = 'Stock gifts cannot be sent from the country or region you are in.'
const BUSY = `Too many tries in a short time. ${LATER}`
const RECORDS = `Moi could not reach its records just now. ${LATER}`
const UNREAD = `Moi could not read what this page sent. ${RELOAD}`
const CHAIN_DOWN = `Base did not answer Moi just now. ${LATER}`
const WRONG_NETWORK = 'Moi is not connected to Base properly right now. Try again later.'
const UNKNOWN_VAULT = `This page named a vault Moi does not run. ${RELOAD}`
const NOT_LISTED = 'The vault is not taking gifts in this stock right now. Pick another stock.'
const PEOPLE = 'A gift is for 1 to 500 people. Change the number of people.'
const AMOUNT = 'That amount cannot be bought as it is. Try a slightly different amount.'
const OVER_CAP = 'That is more than Moi allows: $100 for one friend, or $1,000 for a drop. Lower the amount.'
const EACH = 'Each person needs at least $1. Raise the amount or send to fewer people.'
const MARKET_CHANGED = 'The market for this stock changed in a way Moi has not checked yet, so gifts in it are on hold. Pick another stock, or try later.'
const PAUSED = 'New gifts are paused right now. Gifts already made are not affected. Try later.'
const NO_QUOTE = `The market could not price this amount just now. ${LATER}`
const IMPACT = 'This much would move the price of the stock against you. Send a smaller amount.'
const TRIED_FAILED = 'Moi tried the purchase out first and Base would not go through with it. Check that this wallet holds enough USDC on Base, then try again.'
const REVERTED = 'Base turned the purchase down, so your USDC did not move. Press Send to set up the gift again.'
const NO_EVENT = 'Base took the purchase, but Moi could not find the gift in it. Check your gifts and your wallet before trying again.'
const STILL_GOING = `Moi sent your purchase but has not seen it land yet. If it goes through, ${UNDER_GIFTS}.`

const GATE = {
  blocked_place: PLACE,
  rate_limited: BUSY,
  store_unavailable: RECORDS,
  bad_request: UNREAD,
} as const

// quoteBuy's own codes, which the price and quote routes both pass on behind their prefix.
const QUOTE_BUY = {
  unknown_vault: UNKNOWN_VAULT,
  wrong_chain: WRONG_NETWORK,
  unlisted_token: NOT_LISTED,
  bad_slots: PEOPLE,
  bad_amount: AMOUNT,
  over_cap: OVER_CAP,
  too_little_each: EACH,
  route_mismatch: MARKET_CHANGED,
  pool_changed: MARKET_CHANGED,
  vault_paused: PAUSED,
  quote_failed: NO_QUOTE,
  impact_too_high: IMPACT,
  upstream_error: CHAIN_DOWN,
} as const

const QUOTE = {
  ...GATE,
  ...QUOTE_BUY,
  no_session: 'Moi lost track of this send, which happens when the page sits open too long or blocks cookies. Press Send again, and allow cookies for this site if it repeats.',
  insufficient_balance: 'This wallet does not hold enough USDC on Base for this gift. Add USDC or lower the amount.',
  bad_key_proof: `The gift's key did not sign for this wallet. ${RELOAD}`,
  key_used: "This gift's key was already used. Reload the page to set up a fresh gift.",
  stale_block: `Moi's view of Base fell behind for a moment. ${LATER}`,
  token_under_review: 'This stock is on hold while Moi reviews a change its issuer made. Pick another stock, or try later.',
  pricing_hold: 'This stock cannot be priced reliably right now, so gifts in it are on hold. Pick another stock, or try later.',
} as const

const APPROVAL = {
  bad_request: UNREAD,
  unknown_vault: UNKNOWN_VAULT,
  old_vault: `This page is sending to Moi's older vault. ${RELOAD}`,
  blocked_place: PLACE,
  declaration_required: 'The declaration on this page is out of date. Reload the page, read it again and tick it.',
  bad_amount: AMOUNT,
  over_cap: OVER_CAP,
  too_little_each: EACH,
  no_independent_price: 'Moi has no second price for this stock to check against right now, so gifts in it are on hold. Pick another stock, or try later.',
  payer_not_proven: 'Moi could not confirm this wallet signed the ownership check. Press Send again and sign it in your wallet.',
  store_unavailable: RECORDS,
  wrong_chain: `This page asked for the wrong network. ${RELOAD}`,
  deadline_too_far: `Moi's clock and Base's clock disagree just now. ${LATER}`,
  approver_mismatch: "Moi's approval key does not match the vault right now, so new gifts are on hold. Try later.",
  venue_not_reviewed: 'Moi has not checked the market for this stock yet, so gifts in it are on hold. Pick another stock, or try later.',
  venue_changed: MARKET_CHANGED,
  quote_unavailable: NO_QUOTE,
  second_price_unavailable: `Moi could not get a second price to check this one against. ${LATER}`,
  second_price_not_independent: "Moi's second price for this stock does not come from a separate source, so gifts in it are on hold. Pick another stock, or try later.",
  second_price_stale: "Moi's second price for this stock is too old to trust, which can happen while markets are closed. Try again later.",
  price_off: "The market price is too far from the stock's real price right now, so buying would cost you too much. Try later.",
  min_out_too_loose: 'The price moved while Moi was checking it. Press Send again.',
  bad_signature: `Moi could not approve this purchase just now. ${LATER}`,
  upstream_error: CHAIN_DOWN,
} as const

const SIMULATE = {
  not_ready: 'Moi had not finished approving this purchase. Press Send again.',
  not_a_purchase: `Moi built a purchase it could not check. ${RELOAD}`,
  wrong_chain: WRONG_NETWORK,
  reverted: TRIED_FAILED,
  approve_reverted: 'Moi tried the purchase out first and USDC would not let this wallet approve the payment. Check this wallet on Base, then try again.',
  gas_short: `The purchase needs more room for its network fee than Moi allows right now. ${LATER}`,
  gas_over_cap: 'This purchase would need a bigger network fee than Moi allows. Try a different amount or stock.',
  no_stock: 'Moi tried the purchase out first and the vault would not have received the stock. Try again later.',
  upstream_error: CHAIN_DOWN,
} as const

const RELAY_FAILED = {
  lock_lost: `Moi was interrupted before sending your purchase. ${LATER}`,
  relayer_unsettled: `Moi is still finishing an earlier purchase. ${LATER}`,
  store_unavailable: RECORDS,
  rpc_unavailable: `Moi could not reach Base to send your purchase. ${LATER}`,
  simulation_failed: TRIED_FAILED,
  gas_price_ceiling: 'Network fees on Base are unusually high right now, so Moi is holding off. Try again later.',
  daily_cap: 'Moi has paid the fees for as many purchases as it can today. Try tomorrow, or use a wallet that holds a little ETH on Base.',
  reverted: REVERTED,
  no_event: NO_EVENT,
  timeout: STILL_GOING,
  not_relayable: 'Moi cannot send this purchase for this wallet. Use a wallet that holds a little ETH on Base.',
} as const

const RELAYED_BEFORE = {
  pending: `Moi is already sending this purchase. If it goes through, ${UNDER_GIFTS}.`,
  sent: `Moi already sent this purchase. Once Base confirms it, ${UNDER_GIFTS}.`,
  reverted: REVERTED,
  no_event: NO_EVENT,
  timeout: STILL_GOING,
} as const

const UNPREFIXED = {
  ...GATE,
  // buy-quote answers this bare, ahead of its own prefixed checks, while the vault's purchase alarm is raised.
  alarm_raised: 'Moi has paused new gifts on this chain while it checks a purchase it did not expect. Gifts already made are safe in the vault. Try again later.',
  unavailable: `Moi is not ready to take gifts just now. ${LATER}`,
  server_error: `Something went wrong on Moi's side. ${LATER}`,
  not_approved: 'Moi has no record of approving this purchase, so it will not send it. Press Send again.',
  relayer_busy: `Moi is busy sending another purchase. ${LATER}`,
  bad_reply: `Moi's answer did not read correctly. ${LATER}`,
  no_reply: 'This page could not reach Moi. Check your connection and try again.',
} as const

// One for each of buyRun.ts's stop reasons. These say what became of the sender's money; a refusal's own code adds why.
const STOPS = {
  bad_input: `This page could not set the gift up, so nothing was sent. ${RELOAD}`,
  no_storage: "This browser would not save the gift's key, so Moi stopped before your wallet was asked for anything. Allow this site to keep data, or use another browser.",
  chain_silent: `Base did not answer just now, so nothing was bought and your USDC is still in your wallet. ${LATER}`,
  proof_mismatch: "Moi's ownership check did not look right, so this page did not ask your wallet to sign it. Nothing was spent. Reload the page and try again.",
  proof_refused: 'You said no to the ownership signature, so nothing was spent. Press Send to try again.',
  proof_failed: 'Your wallet could not sign the ownership check. Nothing was spent. Try again, or use another wallet.',
  server_refused: 'Moi stopped before your wallet was asked to pay, so nothing was spent.',
  lost_touch: 'This page lost touch with Moi before your wallet was asked to pay. Nothing was spent. Check your connection and try again.',
  order_mismatch: "Moi's answer did not match the gift you set up, so this page did not let your wallet pay. Nothing was spent. Reload the page and try again.",
  batch_refused: `You said no in your wallet. If the purchase went through anyway, ${UNDER_GIFTS}.`,
  batch_failed: 'Base did not go through with the purchase. It was sent as one piece that happens whole or not at all, so your USDC should still be in your wallet. Check your wallet before trying again.',
  no_batch: 'Your wallet could not send the purchase in one step, and too little time was left to switch to another way. Press Send to try again.',
  no_fee: 'This wallet does not hold enough ETH on Base to pay the network fee. Add a little ETH and try again.',
  wallet_failed: `Your wallet could not send that. If anything went through, ${UNDER_GIFTS}. Otherwise try again, or use another wallet.`,
  signature_refused: 'You said no to the USDC signature, so nothing was spent. Press Send to try again.',
  signature_failed: 'Your wallet could not sign the USDC payment, so nothing was spent. Try again, or use another wallet.',
  deadline_passed: 'The price Moi approved ran out before the purchase could be sent, so nothing was bought. Press Send for a fresh price.',
  relay_refused: `Your payment was signed, but Moi did not confirm the purchase. If it goes through, ${UNDER_GIFTS}.`,
  relay_lost: `This page lost touch with Moi after handing over your signed payment. If the purchase goes through, ${UNDER_GIFTS}.`,
  approve_refused: 'You said no to the USDC approval, so nothing was bought. Press Send to try again.',
  approve_failed: `The USDC approval did not go through, so nothing was bought. ${LATER}`,
  buy_refused: `You said no to the purchase. If it went through anyway, ${UNDER_GIFTS}.`,
  purchase_reverted: 'Base turned the purchase down, so your USDC did not move. Press Send to try again.',
  unconfirmed: `Your wallet sent the purchase, but Base has not confirmed it after two minutes. If it lands, ${UNDER_GIFTS}.`,
  not_read_back: `The purchase was sent, but this page could not read the gift back from Base yet. Once Base catches up, ${UNDER_GIFTS}.`,
} as const

const prefixed = (prefix: string, words: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(words).map(([code, text]) => [`${prefix}:${code}`, text]))

const WORDS: Readonly<Record<string, string>> = Object.freeze({
  ...UNPREFIXED,
  ...prefixed('price', { ...GATE, ...QUOTE_BUY }),
  ...prefixed('quote', QUOTE),
  ...prefixed('approval', APPROVAL),
  ...prefixed('simulate', SIMULATE),
  ...prefixed('relay_failed', RELAY_FAILED),
  ...prefixed('relayed_before', RELAYED_BEFORE),
  ...STOPS,
})

/** What a code this page was never taught says: true whatever happened, and pointing at where to look. */
export const FALLBACK_WORDS = 'Moi could not finish this step. Check your gifts and your wallet before trying again.'

/**
 * Plain words for one code: a refusal code from Moi's Base purchase routes exactly as the server sent it, one of the
 * page's own codes ('bad_reply', 'no_reply'), or a stop reason of runBaseBuy. For a stop with a `code`, show the
 * stop reason's words and then the code's. A code with no words of its own gets FALLBACK_WORDS.
 */
export function wordsFor(code: string): string {
  return Object.hasOwn(WORDS, code) ? (WORDS[code] as string) : FALLBACK_WORDS
}
