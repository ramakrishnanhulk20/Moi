// Not covered here: Moi's live routes (a separate dry run, not part of this suite, runs the client against the
// local site), whether an order is right for the gift (@moi/bnb/escrow/orderCheck), and each way a reply is refused
// once it arrives (the BNB package's escrowBuyOrder tests prove the readers). These tests prove what the agent's
// client posts and where, that it keeps the buy session from the challenge and sends it on, which origins it
// accepts, and that it answers refusals and odd replies exactly as the send page does.
import { randomBytes } from "node:crypto";
import { priceBody, quoteBody, relayBody, type BnbQuoteAsk, type BnbRelayAsk } from "@moi/bnb/escrow/buyOrder";
import type { GiftTerms } from "@moi/escrow/typedData";
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { makeBuyClient } from "../src/buyClient.ts";

const ORIGIN = "http://localhost:3010";
const VAULT: Address = "0x550B6Daa1559D044440dCb64403047698B7fDB37";
const PAYER: Address = "0x0376AAc07Ad725E01357B1725B5ceC61aE10473c";
const NVDAB: Address = "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436";
const KEY_ADDRESS: Address = "0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const E18 = 10n ** 18n;
const HASH: Hex = `0x${"ab".repeat(32)}`;
const SIG65: Hex = `0x${"11".repeat(64)}1b`;
const TERMS: GiftTerms = { token: NVDAB, slots: 1, opensAt: 0n, expiry: 1_800_000_000n, gateToken: ZERO, gateMin: 0n, claimKey: KEY_ADDRESS };

const QUOTE_ASK: BnbQuoteAsk = { vault: VAULT, payer: PAYER, terms: TERMS, note: "0x", amountIn: E18, keyProof: SIG65, path: "permit2", payerProof: { nonce: HASH, signature: SIG65 } };
const RELAY_ASK: BnbRelayAsk = {
  vault: VAULT,
  terms: TERMS,
  note: "0x",
  keyProof: SIG65,
  buy: { payer: PAYER, amountIn: E18, minStockOut: 6_544_204_104_645_796n, deadline: 1_796_019_868n },
  routeHash: HASH,
  permitNonce: 77n,
  permitSignature: SIG65,
  serverOk: SIG65,
};

const PRICE = { kind: "price", block: "136565146", stockOut: "6610307176409894", minStockOut: "6544204104645796", sharesPerSlotAtLeast: "6544204104645796" };
const CHALLENGE = { kind: "challenge", typedData: { domain: { name: "Moi" }, message: { payer: PAYER } } };
const ORDER = {
  kind: "order",
  path: "permit2",
  block: "136565146",
  deadline: "1796019868",
  amountIn: E18.toString(),
  minStockOut: "6544204104645796",
  stockOut: "6610307176409894",
  routeHash: HASH,
  termsHash: HASH,
  serverOk: SIG65,
  typedData: { primaryType: "PermitWitnessTransferFrom" },
  nonce: "77",
  permit2Allowance: { needed: E18.toString(), current: "0" },
};
const SENT = { kind: "sent", hash: HASH, blockNumber: "136565160", bought: { giftId: "7", amountIn: E18.toString(), received: "6600000000000000" }, reused: false };
const BAD_REPLY = { kind: "refused", code: "bad_reply" };

const newSession = () => randomBytes(32).toString("base64url");
const sessionLine = (value: string) => `moi_buy_session=${value}; Path=/api; Max-Age=1800; HttpOnly; SameSite=Strict`;

type Posted = { url: string; cookie: string | null; redirect: RequestInit["redirect"]; body: unknown };
type Reply = { status?: number; body: unknown; cookies?: string[] } | "endless";

// A reply body that never ends: only a reader with a size cap gets past it.
const endless = () => new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(4_096).fill(32)) });

/** A stand-in for Moi's site: answers each path from `replies` in turn and records every request. */
function site(replies: Record<string, Reply[]>): { fetch: typeof fetch; posted: Posted[] } {
  const posted: Posted[] = [];
  const fetchStub = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    posted.push({ url, cookie: new Headers(init?.headers).get("cookie"), redirect: init?.redirect, body: JSON.parse(String(init?.body)) });
    const reply = replies[new URL(url).pathname]?.shift();
    if (reply === undefined) throw new TypeError("fetch failed");
    if (reply === "endless") return new Response(endless(), { status: 200 });
    const headers = new Headers({ "content-type": "application/json" });
    for (const line of reply.cookies ?? []) headers.append("set-cookie", line);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers });
  };
  return { fetch: fetchStub as typeof fetch, posted };
}

describe("makeBuyClient", () => {
  it("keeps the session from the challenge and sends it on the quote and the relay only", async () => {
    const session = newSession();
    const { fetch, posted } = site({
      "/api/bnb/buy-price": [{ body: PRICE }],
      "/api/bnb/buy-challenge": [{ body: CHALLENGE, cookies: [sessionLine(session)] }],
      "/api/bnb/buy-quote": [{ body: ORDER }],
      "/api/bnb/buy-relay": [{ body: SENT }],
    });
    const client = makeBuyClient({ origin: ORIGIN, fetch });
    await client.price({ vault: VAULT, token: NVDAB, slots: 1, amountIn: E18 });
    expect(await client.challenge(VAULT, PAYER)).toEqual(CHALLENGE);
    expect(await client.quote(QUOTE_ASK)).toMatchObject({ kind: "order", deadline: 1_796_019_868n, nonce: 77n });
    expect(await client.relay(RELAY_ASK)).toMatchObject({ kind: "sent", bought: { giftId: 7n } });
    expect(posted.map((p) => [new URL(p.url).pathname, p.cookie])).toEqual([
      ["/api/bnb/buy-price", null],
      ["/api/bnb/buy-challenge", null],
      ["/api/bnb/buy-quote", `moi_buy_session=${session}`],
      ["/api/bnb/buy-relay", `moi_buy_session=${session}`],
    ]);
  });

  it("posts the shared bodies to the site's own origin, with redirects refused", async () => {
    const { fetch, posted } = site({
      "/api/bnb/buy-price": [{ body: PRICE }],
      "/api/bnb/buy-challenge": [{ body: CHALLENGE, cookies: [sessionLine(newSession())] }],
      "/api/bnb/buy-quote": [{ body: ORDER }],
      "/api/bnb/buy-relay": [{ body: SENT }],
    });
    const client = makeBuyClient({ origin: "https://moigift.site", fetch });
    const priceAsk = { vault: VAULT, token: NVDAB, slots: 1, amountIn: E18 };
    await client.price(priceAsk);
    await client.challenge(VAULT, PAYER);
    await client.quote(QUOTE_ASK);
    await client.relay(RELAY_ASK);
    expect(posted.map((p) => p.url)).toEqual([
      "https://moigift.site/api/bnb/buy-price",
      "https://moigift.site/api/bnb/buy-challenge",
      "https://moigift.site/api/bnb/buy-quote",
      "https://moigift.site/api/bnb/buy-relay",
    ]);
    expect(posted.map((p) => p.body)).toEqual([priceBody(priceAsk), { chainId: 56, vault: VAULT, payer: PAYER }, quoteBody(QUOTE_ASK), relayBody(RELAY_ASK)]);
    expect(posted.every((p) => p.redirect === "error")).toBe(true);
  });

  it("refuses an origin that is not https, except plain http on localhost or 127.0.0.1", () => {
    for (const good of ["https://moigift.site", "http://localhost:3010", "http://127.0.0.1:3010"]) {
      expect(() => makeBuyClient({ origin: good, fetch: site({}).fetch })).not.toThrow();
    }
    for (const bad of ["http://moigift.site", "http://localhost.evil.example", "http://[::1]:3010", "https://moigift.site/api", "https://user@moigift.site", "ftp://moigift.site", "moigift.site", ""]) {
      expect(() => makeBuyClient({ origin: bad, fetch: site({}).fetch })).toThrow(/https/);
    }
  });

  it("passes every refusal code through, and anything that is not one as bad_reply", async () => {
    const { fetch } = site({
      "/api/bnb/buy-price": [{ status: 409, body: { kind: "refused", code: "price:bad_token" } }],
      "/api/bnb/buy-challenge": [{ status: 403, body: { kind: "refused", code: "blocked_place" }, cookies: [sessionLine(newSession())] }],
      "/api/bnb/buy-quote": [{ status: 409, body: { kind: "refused", code: "quote:insufficient_balance" } }, { status: 502, body: { kind: "refused", code: "Upstream said <b>no</b>" } }],
      "/api/bnb/buy-relay": [{ status: 502, body: { kind: "refused", code: "relay_failed:timeout" } }],
    });
    const client = makeBuyClient({ origin: ORIGIN, fetch });
    expect(await client.price({ vault: VAULT, token: NVDAB, slots: 1, amountIn: E18 })).toEqual({ kind: "refused", code: "price:bad_token" });
    expect(await client.challenge(VAULT, PAYER)).toEqual({ kind: "refused", code: "blocked_place" });
    expect(await client.quote(QUOTE_ASK)).toEqual({ kind: "refused", code: "quote:insufficient_balance" });
    expect(await client.quote(QUOTE_ASK)).toEqual(BAD_REPLY);
    expect(await client.relay(RELAY_ASK)).toEqual({ kind: "refused", code: "relay_failed:timeout" });
  });

  it("refuses a reply with an extra key or a field of the wrong type, as the site does", async () => {
    const { fetch } = site({
      "/api/bnb/buy-challenge": [{ body: { ...CHALLENGE, session: "abc" }, cookies: [sessionLine(newSession())] }],
      "/api/bnb/buy-quote": [{ body: { ...ORDER, routerCallData: "0xad43f73d" } }, { body: { ...ORDER, deadline: 1_796_019_868 } }],
      "/api/bnb/buy-relay": [{ body: { ...SENT, reused: "false" } }],
    });
    const client = makeBuyClient({ origin: ORIGIN, fetch });
    expect(await client.challenge(VAULT, PAYER)).toEqual(BAD_REPLY);
    expect(await client.quote(QUOTE_ASK)).toEqual(BAD_REPLY);
    expect(await client.quote(QUOTE_ASK)).toEqual(BAD_REPLY);
    expect(await client.relay(RELAY_ASK)).toEqual(BAD_REPLY);
  });

  it("drops the old session, and answers bad_reply, when a challenge does not set exactly one well-formed session", async () => {
    const first = newSession();
    const { fetch, posted } = site({
      "/api/bnb/buy-challenge": [
        { body: CHALLENGE, cookies: [sessionLine(first)] },
        { body: CHALLENGE },
        { body: CHALLENGE, cookies: [sessionLine(newSession()), sessionLine(newSession())] },
        { body: CHALLENGE, cookies: [sessionLine("short")] },
      ],
      "/api/bnb/buy-quote": [{ status: 401, body: { kind: "refused", code: "no_buy_session" } }],
    });
    const client = makeBuyClient({ origin: ORIGIN, fetch });
    expect(await client.challenge(VAULT, PAYER)).toEqual(CHALLENGE);
    for (let i = 0; i < 3; i += 1) expect(await client.challenge(VAULT, PAYER)).toEqual(BAD_REPLY);
    expect(await client.quote(QUOTE_ASK)).toEqual({ kind: "refused", code: "no_buy_session" });
    expect(posted.at(-1)?.cookie).toBeNull();
  });

  it("calls no answer unreachable, and a reply larger than any Moi sends bad_reply", async () => {
    const { fetch } = site({ "/api/bnb/buy-price": ["endless"] });
    const client = makeBuyClient({ origin: ORIGIN, fetch });
    expect(await client.price({ vault: VAULT, token: NVDAB, slots: 1, amountIn: E18 })).toEqual(BAD_REPLY);
    expect(await client.relay(RELAY_ASK)).toEqual({ kind: "unreachable" });
  });
});
