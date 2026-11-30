import type { BnbBuyStop, BnbBuyStopReason } from './bnbBuyRun.ts'
import type { RefusalWords } from './claimWords.ts'

// The only place a BNB Chain purchase's codes become sentences: Moi's refusal codes from the price, challenge, quote
// and relay routes, and the run's own stop reasons. Each says what happened and what to do next.

const NOTHING = 'Nothing was spent.'
const MINUTE = `${NOTHING} Try again in a minute.`
const RELOAD = 'This page is out of date. Reload it and try again.'
const KEY_KEPT = "The gift's key is saved in this browser. If the purchase lands, Moi finds the gift and puts its link under Your gifts."

const words = (text: string, again: boolean): RefusalWords => Object.freeze({ text, again })

// Codes that read the same whichever route answered them, and the part after any prefix.
const COMMON: Readonly<Record<string, RefusalWords>> = {
  bad_request: words('This page sent Moi something it could not read. Reload the page and set the gift up again.', false),
  bad_reply: words(`Moi's answer could not be read, so this page stopped. ${MINUTE}`, true),
  unavailable: words(`Moi's BNB Chain service is not ready yet. ${MINUTE}`, true),
  server_error: words(`Moi's server is not ready. ${MINUTE}`, true),
  blocked_place: words('These stock tokens cannot be sent from the country you are in.', false),
  rate_limited: words(`Too many tries in a short time. ${NOTHING} Wait a minute and try again.`, true),
  store_unavailable: words(`Moi could not reach its records just now. ${MINUTE}`, true),
  no_buy_session: words(`This page's session with Moi ran out. ${NOTHING} Press Send again.`, true),
  upstream_unavailable: words(`Binance's service did not answer just now. ${MINUTE}`, true),
  chain_unavailable: words(`BNB Chain did not answer just now. ${MINUTE}`, true),
  upstream_error: words(`BNB Chain or Binance did not answer just now. ${MINUTE}`, true),
  bad_token: words('Moi does not sell this stock on BNB Chain. Pick another stock.', false),
  no_independent_price: words('Moi has no second price to check this stock against, so it does not sell it. Pick another stock.', false),
  insufficient_balance: words('This wallet holds less USDT on BNB Chain than the gift. Add USDT on BNB Chain and try again.', true),
  bad_key_proof: words('The gift could not be sealed to this wallet. Reload the page and try again.', false),
  key_used: words('This gift key was already used. Reload the page to start a new gift.', false),
  route_too_long: words('The trade for this amount is too long for Moi to send for you. Try a slightly different amount.', false),
  token_under_review: words('This stock is on hold while Moi reviews a change its issuer made. Pick another stock, or try again later.', false),
  route_refused: words(`Binance offered a trade Moi does not accept. ${MINUTE}`, true),
  quote_refused: words(`Binance's price did not match this gift. ${MINUTE}`, true),
  bad_amount: words('That amount cannot be bought as it is. Try a slightly different amount.', false),
  bad_payer: words('Moi cannot buy for this wallet. Use another wallet.', false),
  unknown_vault: words(RELOAD, false),
  old_vault: words(RELOAD, false),
  wrong_chain: words(RELOAD, false),
  rfq_route: words(`Binance only offered a trade Moi cannot check right now. ${MINUTE}`, true),
  second_price_unavailable: words(`Moi could not read the second price it checks Binance against. ${NOTHING} Try again in a few minutes.`, true),
  second_price_stale: words('The second price Moi checks against is out of date, often because the stock market is closed. Try again once it opens.', true),
  second_price_not_independent: words(`Moi could not find a second price that is truly separate from Binance's. ${NOTHING} Try again later.`, true),
  price_off: words(`Binance's price is too far from the stock's market price right now, so Moi will not buy. ${NOTHING} Try again later.`, true),
  declaration_required: words('Tick the declaration first.', true),
  over_cap: words('That is more than Moi allows for one gift. Lower the amount.', false),
  too_little_each: words('Each person needs at least $1.', false),
  payer_not_proven: words(`Moi could not confirm this wallet's ownership check. ${NOTHING} Press Send again and sign it.`, true),
  deadline_too_far: words(`Moi's approval asked for more time than allowed. ${NOTHING} Try again.`, true),
  approver_mismatch: words(`Moi's signing service is being updated. ${NOTHING} Try again in a few minutes.`, true),
  venue_not_reviewed: words(`Binance changed how this trade works, and Moi waits until a person has checked it. ${NOTHING} Try again later.`, false),
  venue_changed: words(`Binance changed how this trade works, and Moi waits until a person has checked it. ${NOTHING} Try again later.`, false),
  quote_unavailable: words(`Moi could not get a price just now. ${MINUTE}`, true),
  min_out_too_loose: words(`The price moved while Moi was checking it. ${NOTHING} Try again.`, true),
  bad_signature: words(`Moi's approval did not match this purchase. ${NOTHING} Try again.`, true),
}

// The trial run of the whole batch on the server. Nothing reached the wallet.
const SIMULATE: Readonly<Record<string, RefusalWords>> = {
  not_a_purchase: words(`Moi's trial of the purchase did not match this gift, so your wallet was not asked. ${NOTHING} Reload the page and try again.`, false),
  wrong_chain: words(RELOAD, false),
  reverted: words(`Moi tried the purchase out and it would fail, so your wallet was not asked. ${NOTHING} Check this wallet holds the USDT, then try again.`, true),
  approve_reverted: words(`Moi tried the USDT approval out and it would fail, so your wallet was not asked. ${MINUTE}`, true),
  gas_short: words(`Moi tried the purchase out and it ran short of network fee room, so your wallet was not asked. ${MINUTE}`, true),
  gas_over_cap: words('This trade needs more network fee than Moi allows for one gift. Try a slightly different amount.', false),
  no_stock: words(`Moi tried the purchase out and the stock did not arrive as it should, so your wallet was not asked. ${NOTHING} Try again later.`, true),
  upstream_error: words(`BNB Chain did not answer while Moi tried the purchase out. ${MINUTE}`, true),
}

// Moi's relay of a signed Permit2 purchase. Its codes are unprefixed, so they are read only for a relay refusal.
const RELAY: Readonly<Record<string, RefusalWords>> = {
  not_approved: words(`Moi's server did not find its own approval for this purchase, so it did not send it. ${NOTHING} Start the gift again.`, false),
  route_expired: words(`Binance's trade ran out of time before Moi could send it. ${NOTHING} Start the gift again.`, true),
  relayer_busy: words(`Moi's sender is busy with another purchase. ${MINUTE}`, true),
  lock_lost: words(`Moi's sender is catching up. ${MINUTE}`, true),
  relayer_unsettled: words(`Moi's sender is catching up. ${MINUTE}`, true),
  rpc_unavailable: words(`Moi could not reach its private BNB Chain connection. ${MINUTE}`, true),
  no_private_rpc: words(`Moi could not reach its private BNB Chain connection. ${MINUTE}`, true),
  simulation_failed: words(`Moi tried the purchase out just before sending it and it would fail, so Moi did not send it. ${MINUTE}`, true),
  bad_input: words(`Moi tried the purchase out just before sending it and it would fail, so Moi did not send it. ${MINUTE}`, true),
  gas_price_ceiling: words(`BNB Chain's network fees are too high right now for Moi to pay. ${NOTHING} Try again later.`, true),
  daily_cap: words(`Moi has paid all the network fees it pays in a day. ${NOTHING} Try again tomorrow.`, true),
  not_sponsored: words(`Moi has paid all the network fees it pays in a day. ${NOTHING} Try again tomorrow.`, true),
  reverted: words('Moi sent the purchase and BNB Chain undid it, so no stock was bought. Your USDT is still in your wallet.', true),
  no_event: words('Moi sent the purchase but could not find the gift it made. Look under Your gifts in a minute: it may be there.', false),
  timeout: words('Moi sent the purchase and BNB Chain has not confirmed it yet. Look under Your gifts in a minute.', false),
  in_flight: words('Moi already sent this purchase and it is still on its way. Look under Your gifts in a minute.', false),
  'relay_failed:timeout': words('Moi sent the purchase and BNB Chain has not confirmed it yet. Look under Your gifts in a minute.', false),
}

const UNKNOWN = words(`Moi could not prepare this gift just now. ${MINUTE}`, true)

type OwnReason = Exclude<BnbBuyStopReason, 'server_refused' | 'relay_refused'>

const REASONS: Readonly<Record<OwnReason, RefusalWords>> = {
  no_storage: words("This browser would not save the gift's key, so Moi stopped before your wallet was asked for anything. Allow this site to keep data, or use another browser.", false),
  bad_input: words('Something about this gift did not read correctly. Reload the page and set it up again.', false),
  bad_note: words('The note is too long or has characters that cannot be stored. Shorten it or remove unusual symbols.', false),
  not_offered: words('Moi does not sell this stock on BNB Chain. Pick another stock.', false),
  no_vault: words('Sending on BNB Chain is not open right now.', false),
  chain_silent: words('BNB Chain did not answer just now. Wait a minute and try again.', true),
  approval_refused: words('You said no to the USDT approval in your wallet, so nothing was signed.', true),
  approval_failed: words('The USDT approval did not go through on BNB Chain. Check your wallet holds a little BNB for the fee, then try again.', true),
  challenge_mismatch: words("Moi's ownership check did not match this wallet, so your wallet was not asked to sign it. Nothing was spent. Reload the page and try again.", false),
  proof_refused: words('You said no to the ownership check. It is free and moves nothing. Press Send again to sign it.', true),
  no_typed_data: words('This wallet cannot sign the messages Moi needs for a gift. Use another wallet, such as MetaMask.', false),
  lost_touch: words('This page lost touch with Moi before it heard back. Try again in a minute.', true),
  order_mismatch: words("Moi's answer did not match the gift you set up, so your wallet was not asked to pay. Nothing was spent. Reload the page and try again.", false),
  batch_refused: words('You said no in your wallet.', true),
  batch_failed: words('BNB Chain did not go through with the purchase. It was sent as one piece that either all happens or not at all, so your USDT should not have moved. Look at your wallet before trying again.', true),
  unconfirmed: words('Your wallet sent the purchase, but BNB Chain has not confirmed it yet.', false),
  signature_refused: words('You said no to the payment signature, so nothing was spent.', true),
  deadline_passed: words("Moi's price ran out of time before the purchase was sent. Nothing was spent. Press Send again for a fresh price.", true),
  transaction_refused: words('You said no in your wallet.', true),
  purchase_failed: words('The purchase did not go through on BNB Chain. The price may have moved, or its time ran out. Your USDT should still be in your wallet.', true),
  wallet_failed: words('Your wallet could not do that just now. Try again, or use another wallet.', true),
  no_fee: words('This wallet does not hold enough BNB for the network fee. Add a little BNB, about 0.001, and try again.', true),
  not_read_back: words('The purchase was sent, but this page could not read the gift back from BNB Chain yet.', false),
  unexpected: words('Something unexpected went wrong, so Moi stopped here. Look at your wallet before trying again.', false),
}

function codeWords(code: string, relay: boolean): RefusalWords {
  if (relay && Object.hasOwn(RELAY, code)) return RELAY[code] as RefusalWords
  const at = code.indexOf(':')
  const prefix = at < 0 ? '' : code.slice(0, at)
  const tail = at < 0 ? code : code.slice(at + 1)
  if (prefix === 'simulate') return SIMULATE[tail] ?? UNKNOWN
  if (prefix !== '' && prefix !== 'quote' && prefix !== 'approval' && prefix !== 'price') return UNKNOWN
  return COMMON[tail] ?? UNKNOWN
}

/**
 * What to tell the sender about a stop, in plain words: what happened, then what to do. A refusal from Moi
 * ('server_refused', 'relay_refused') is read by its code, prefix and all; a code this page was never taught gets a
 * plain "try again". When the key stays saved because a purchase may still land, the words say so.
 */
export function bnbBuyWords(stop: BnbBuyStop): RefusalWords {
  const base =
    stop.reason === 'server_refused' || stop.reason === 'relay_refused' ? codeWords(stop.code ?? '', stop.reason === 'relay_refused') : REASONS[stop.reason]
  return stop.keySaved ? words(`${base.text} ${KEY_KEPT}`, base.again) : base
}
