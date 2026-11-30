/** A refusal written for the sender. Its message never holds the claim key or the link (C12). */
export class GiftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GiftError";
  }
}

/** The sender answered no at a confirmation. Nothing after that question ran. */
export class GiftCancelled extends GiftError {
  constructor(message: string) {
    super(message);
    this.name = "GiftCancelled";
  }
}

// Moi's refusal codes from its BNB price, challenge, quote and relay routes, in the send page's own words
// (apps/web/src/lib/bnbBuyWords.ts), with "reload the page" turned into what a terminal user does instead.
const NOTHING = "Nothing was spent.";
const MINUTE = `${NOTHING} Try again in a minute.`;
const AGAIN = "Run the gift command again.";
const UPDATE = "Update the agent, then run the gift command again.";
const VENUE = `Binance changed how this trade works, and Moi waits until a person has checked it. ${NOTHING} Try again later.`;

const COMMON: Readonly<Record<string, string>> = {
  bad_request: `Moi could not read what the agent sent it. ${UPDATE}`,
  bad_reply: `Moi's answer could not be read, so the agent stopped. ${MINUTE}`,
  unavailable: `Moi's BNB Chain service is not ready yet. ${MINUTE}`,
  server_error: `Moi's server is not ready. ${MINUTE}`,
  blocked_place: "These stock tokens cannot be sent from the country you are in.",
  rate_limited: `Too many tries in a short time. ${NOTHING} Wait a minute and try again.`,
  store_unavailable: `Moi could not reach its records just now. ${MINUTE}`,
  no_buy_session: `The agent's session with Moi ran out. ${NOTHING} ${AGAIN}`,
  upstream_unavailable: `Binance's service did not answer just now. ${MINUTE}`,
  chain_unavailable: `BNB Chain did not answer just now. ${MINUTE}`,
  upstream_error: `BNB Chain or Binance did not answer just now. ${MINUTE}`,
  bad_token: "Moi does not sell this stock on BNB Chain. Pick another stock.",
  no_independent_price: "Moi has no second price to check this stock against, so it does not sell it. Pick another stock.",
  insufficient_balance: "This wallet holds less USDT on BNB Chain than the gift. Add USDT on BNB Chain and try again.",
  bad_key_proof: `The gift could not be sealed to this wallet. ${AGAIN}`,
  key_used: `This gift key was already used. ${AGAIN}`,
  route_too_long: "The trade for this amount is too long for Moi to send for you. Try a slightly different amount.",
  token_under_review: "This stock is on hold while Moi reviews a change its issuer made. Pick another stock, or try again later.",
  route_refused: `Binance offered a trade Moi does not accept. ${MINUTE}`,
  quote_refused: `Binance's price did not match this gift. ${MINUTE}`,
  bad_amount: "That amount cannot be bought as it is. Try a slightly different amount.",
  bad_payer: "Moi cannot buy for this wallet.",
  unknown_vault: `Moi does not take gifts in this vault any more. ${UPDATE}`,
  old_vault: `Moi does not take gifts in this vault any more. ${UPDATE}`,
  wrong_chain: `Moi does not take gifts in this vault any more. ${UPDATE}`,
  rfq_route: `Binance only offered a trade Moi cannot check right now. ${MINUTE}`,
  second_price_unavailable: `Moi could not read the second price it checks Binance against. ${NOTHING} Try again in a few minutes.`,
  second_price_stale: "The second price Moi checks against is out of date, often because the stock market is closed. Try again once it opens.",
  second_price_not_independent: `Moi could not find a second price that is truly separate from Binance's. ${NOTHING} Try again later.`,
  price_off: `Binance's price is too far from the stock's market price right now, so Moi will not buy. ${NOTHING} Try again later.`,
  declaration_required: `Moi asked for a declaration the agent did not send. ${UPDATE}`,
  over_cap: "That is more than Moi allows for one gift. Lower the amount.",
  too_little_each: "Each person needs at least $1.",
  payer_not_proven: `Moi could not confirm this wallet's ownership check. ${NOTHING} ${AGAIN}`,
  deadline_too_far: `Moi's approval asked for more time than allowed. ${NOTHING} Try again.`,
  approver_mismatch: `Moi's signing service is being updated. ${NOTHING} Try again in a few minutes.`,
  venue_not_reviewed: VENUE,
  venue_changed: VENUE,
  quote_unavailable: `Moi could not get a price just now. ${MINUTE}`,
  min_out_too_loose: `The price moved while Moi was checking it. ${NOTHING} Try again.`,
  bad_signature: `Moi's approval did not match this purchase. ${NOTHING} Try again.`,
};

// The relay's codes are unprefixed, so they are read only for a relay refusal.
const RELAY: Readonly<Record<string, string>> = {
  not_approved: `Moi's server did not find its own approval for this purchase, so it did not send it. ${NOTHING} ${AGAIN}`,
  route_expired: `Binance's trade ran out of time before Moi could send it. ${NOTHING} ${AGAIN}`,
  relayer_busy: `Moi's sender is busy with another purchase. ${MINUTE}`,
  lock_lost: `Moi's sender is catching up. ${MINUTE}`,
  relayer_unsettled: `Moi's sender is catching up. ${MINUTE}`,
  rpc_unavailable: `Moi could not reach its private BNB Chain connection. ${MINUTE}`,
  no_private_rpc: `Moi could not reach its private BNB Chain connection. ${MINUTE}`,
  simulation_failed: `Moi tried the purchase out just before sending it and it would fail, so Moi did not send it. ${MINUTE}`,
  bad_input: `Moi tried the purchase out just before sending it and it would fail, so Moi did not send it. ${MINUTE}`,
  gas_price_ceiling: `BNB Chain's network fees are too high right now for Moi to pay. ${NOTHING} Try again later.`,
  daily_cap: `Moi has paid all the network fees it pays in a day. ${NOTHING} Try again tomorrow.`,
  not_sponsored: `Moi has paid all the network fees it pays in a day. ${NOTHING} Try again tomorrow.`,
  reverted: "Moi sent the purchase and BNB Chain undid it, so no stock was bought. Your USDT is still in your wallet.",
  no_event: "Moi sent the purchase but could not find the gift it made.",
  timeout: "Moi sent the purchase and BNB Chain has not confirmed it yet.",
  in_flight: "Moi already sent this purchase and it is still on its way.",
  "relay_failed:timeout": "Moi sent the purchase and BNB Chain has not confirmed it yet.",
};

const UNKNOWN_CODE = `Moi could not prepare this gift just now. ${MINUTE}`;

/**
 * What to tell the sender about a refusal from Moi's BNB routes, by its code, prefix and all: the relay's own words
 * for a relay refusal (`relay`), otherwise the words for the part after a 'quote:', 'price:' or 'approval:' prefix,
 * and a plain "try again" for a code the agent was never taught. Moi's codes are short constants, so the caller may
 * show the code beside these words.
 */
export function moiRefusalWords(code: string, relay: boolean): string {
  if (relay && Object.hasOwn(RELAY, code)) return RELAY[code] as string;
  const at = code.indexOf(":");
  const prefix = at < 0 ? "" : code.slice(0, at);
  const tail = at < 0 ? code : code.slice(at + 1);
  if (prefix !== "" && prefix !== "quote" && prefix !== "approval" && prefix !== "price") return UNKNOWN_CODE;
  return Object.hasOwn(COMMON, tail) ? (COMMON[tail] as string) : UNKNOWN_CODE;
}
