import {
  BAD_REPLY,
  priceBody,
  quoteBody,
  readChallenge,
  readOrder,
  readPrice,
  readRelayed,
  readReply,
  relayBody,
  type BnbChallenge,
  type BnbOrder,
  type BnbPrice,
  type BnbPriceAsk,
  type BnbQuoteAsk,
  type BnbRefused,
  type BnbRelayAsk,
  type BnbRelayed,
} from "@moi/bnb/escrow/buyOrder";
import type { Address } from "viem";
import { GiftError } from "./errors.ts";

// Moi's four BNB Chain purchase routes as the sender agent asks them, with the same bodies the send page posts and
// the same readers for every reply (@moi/bnb/escrow/buyOrder). A browser keeps the buy session cookie on its own;
// here the client keeps it, from the challenge that issued it to the quote and the relay. Nothing here judges
// whether an order is right for the gift (@moi/bnb/escrow/orderCheck does), and nothing here logs: the session, the
// signatures and the key proof in these requests never reach a terminal or a file.

const CHAIN_ID = 56;
const PRICE_PATH = "/api/bnb/buy-price";
const CHALLENGE_PATH = "/api/bnb/buy-challenge";
const QUOTE_PATH = "/api/bnb/buy-quote";
const RELAY_PATH = "/api/bnb/buy-relay";

// Each route's own time limit on Moi's server (its maxDuration) plus 15 seconds, so the agent never gives up on a
// request the server is still working on. A relay that runs out is no answer, never a refusal: it may have been sent.
const TIMEOUT_MS: Readonly<Record<string, number>> = {
  [PRICE_PATH]: 75_000,
  [CHALLENGE_PATH]: 45_000,
  [QUOTE_PATH]: 105_000,
  [RELAY_PATH]: 165_000,
};

// The site's own cap (buyCommon.ts MAX_REPLY_BYTES): Moi's largest answer, a quote, is a few kilobytes.
const MAX_REPLY_BYTES = 65_536;

// buySession.ts issues 32 random bytes in base64url, exactly 43 characters. Anything else was not written by Moi.
const SESSION_COOKIE = "moi_buy_session";
const SESSION_VALUE = /^[A-Za-z0-9_-]{43}$/;

// Loopback by name or number only. The standard URL parser reads the host, so "localhost.example" is not localhost.
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

/** No answer at all: the network failed, the request ran out of time, or the reply could not be read to its end. */
export type BnbUnreachable = Readonly<{ kind: "unreachable" }>;
export type BuyAnswer<T> = T | BnbRefused | BnbUnreachable;

export type BuyClient = Readonly<{
  /** POST /api/bnb/buy-challenge { chainId: 56, vault, payer }. Keeps the buy session it sets; any earlier one is dropped first. */
  challenge: (vault: Address, payer: Address) => Promise<BuyAnswer<BnbChallenge>>;
  /** POST /api/bnb/buy-quote with quoteBody(ask) and the buy session. Answers the order on ask.path, or a refusal. */
  quote: (ask: BnbQuoteAsk) => Promise<BuyAnswer<BnbOrder>>;
  /** POST /api/bnb/buy-relay with relayBody(ask) and the buy session. A 'sent' answer is a lead to read back from the chain, never proof of a gift. */
  relay: (ask: BnbRelayAsk) => Promise<BuyAnswer<BnbRelayed>>;
  /** POST /api/bnb/buy-price with priceBody(ask), no session. */
  price: (ask: BnbPriceAsk) => Promise<BuyAnswer<BnbPrice>>;
}>;

export type BuyClientOptions = Readonly<{ origin: string; fetch?: typeof fetch }>;

const UNREACHABLE: BnbUnreachable = Object.freeze({ kind: "unreachable" });

class TooLarge extends Error {}

/** The origin as the URL parser writes it, or null unless it is https, or plain http on localhost or 127.0.0.1, with nothing after the host. */
function siteOrigin(text: unknown): string | null {
  if (typeof text !== "string") return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const schemeOk = url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  // A path, query, fragment or user name hidden in the setting would change where the routes go.
  return schemeOk && url.href === `${url.origin}/` ? url.origin : null;
}

// Reads at most MAX_REPLY_BYTES. The read count is capped too, so a stream of empty pieces cannot keep it going.
async function readCapped(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_REPLY_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new TooLarge();
  }
  const stream = response.body;
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const pieces: Uint8Array[] = [];
  let size = 0;
  for (let reads = 0; ; reads += 1) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REPLY_BYTES || reads > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    pieces.push(value);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const piece of pieces) {
    whole.set(piece, at);
    at += piece.byteLength;
  }
  return whole;
}

function parsed(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) return null;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

/**
 * The one buy session a challenge reply sets, or null when it sets none, more than one, or one not in the shape Moi
 * issues: the same rule buySession.ts reads a request's cookie by, so a value Moi did not write is never sent back.
 */
function sessionFrom(headers: Headers): string | null {
  const values: string[] = [];
  for (const line of headers.getSetCookie()) {
    const pair = line.split(";", 1)[0] ?? "";
    const at = pair.indexOf("=");
    if (at < 0 || pair.slice(0, at).trim() !== SESSION_COOKIE) continue;
    values.push(pair.slice(at + 1).trim());
  }
  const [only] = values;
  return values.length === 1 && only !== undefined && SESSION_VALUE.test(only) ? only : null;
}

/**
 * Moi's BNB Chain purchase routes at `origin` for one sender. `origin` must be https, or plain http on localhost or
 * 127.0.0.1 (a developer's own server), with no path, query or user name; anything else throws GiftError, which never
 * repeats the value. `fetch` stands in for the global fetch in tests. Every request is a JSON POST that refuses
 * redirects, runs out of time a little after the route itself would, and reads at most 64 KB of reply. A reply is
 * read with readReply and its route's reader: a refusal keeps Moi's own code, anything else is 'bad_reply', and no
 * answer at all is 'unreachable'. Nothing the server or the network does makes a call throw; an ask that is not its
 * type rejects before anything is sent. Nothing is logged.
 */
export function makeBuyClient(options: BuyClientOptions): BuyClient {
  const checked = siteOrigin(options?.origin);
  if (checked === null) throw new GiftError("Moi's server address must be https, or http on localhost or 127.0.0.1, with no path.");
  const origin: string = checked;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  let session: string | null = null;

  type Posted = Readonly<{ status: number; body: unknown; headers: Headers }> | "unreachable" | "too_large";

  async function post(path: string, body: unknown, withSession: boolean): Promise<Posted> {
    const text = JSON.stringify(body);
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (withSession && session !== null) headers.cookie = `${SESSION_COOKIE}=${session}`;
    try {
      const response = await fetchImpl(new URL(path, origin).href, {
        method: "POST",
        headers,
        body: text,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS[path] ?? 60_000),
      });
      return { status: response.status, body: parsed(await readCapped(response)), headers: response.headers };
    } catch (error) {
      return error instanceof TooLarge ? "too_large" : "unreachable";
    }
  }

  async function ask<T>(path: string, body: unknown, read: (reply: unknown) => T, withSession: boolean): Promise<BuyAnswer<T>> {
    const reply = await post(path, body, withSession);
    if (reply === "unreachable") return UNREACHABLE;
    if (reply === "too_large") return BAD_REPLY;
    return readReply(reply.status, reply.body, read);
  }

  return {
    async challenge(vault, payer) {
      // Dropped before asking: a quote after a failed challenge must not carry a session from an earlier one.
      session = null;
      const reply = await post(CHALLENGE_PATH, { chainId: CHAIN_ID, vault, payer }, false);
      if (reply === "unreachable") return UNREACHABLE;
      if (reply === "too_large") return BAD_REPLY;
      const answer = readReply(reply.status, reply.body, readChallenge);
      if (answer.kind !== "challenge") return answer;
      // A challenge is bound to the session that asked for it, so one without a session Moi issued cannot be answered.
      const issued = sessionFrom(reply.headers);
      if (issued === null) return BAD_REPLY;
      session = issued;
      return answer;
    },
    quote: async (quoteAsk) => ask(QUOTE_PATH, quoteBody(quoteAsk), (reply) => readOrder(reply, quoteAsk.path), true),
    relay: async (relayAsk) => ask(RELAY_PATH, relayBody(relayAsk), readRelayed, true),
    price: async (priceAsk) => ask(PRICE_PATH, priceBody(priceAsk), (reply) => readPrice(reply, priceAsk.slots), false),
  };
}
