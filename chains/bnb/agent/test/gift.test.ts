// Not covered here: Binance's real wallet and signing service, Moi's live routes and private relay, and the live
// vault (a separate dry run, not part of this suite, runs the real command against the local site). baw is the
// in-memory wallet from fakes.ts, signing as a key made for each test; Moi's four BNB routes are a stubbed fetch
// that answers as the server does, its ServerOk signed by a stand-in approver key handed to the flow; the chain is
// a stand-in that serves the receipt the relay names. The order check, the key proof, the sealed note, the saved
// key record and the link are the real shared code.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bStockGiftVaultAbi } from "@moi/bnb/escrow/abi";
import { parseGiftLink } from "@moi/escrow/link";
import { payerProofDigest, payerProofTypedData } from "@moi/escrow/payerProof";
import { loadBnbEscrowRecord } from "@moi/escrow/records";
import { BNB_USDT, PERMIT2, keyProofDigest, moiDomain, permit2BuyTypedData, recoverStrict, serverOkDigest, termsHash, type GiftTerms, type Purchase } from "@moi/escrow/typedData";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi, getAddress, hashTypedData, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { GiftCancelled, GiftError, sendGift, type GiftDeps } from "../src/gift.ts";
import { agentWallet, escrowChain, escrowGift, type ChainState } from "./fakes.ts";

const VAULT = loadBnbEscrowRecord().address as Address;
const NVDAB: Address = "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436";
const SPYB: Address = "0x7138b48df7D98D7e3cc221BfE7192D0a178182D8";
const TSLAB: Address = "0x5b1910eAaD6450E50f816082Aa078C41F10C292f";
const BSC_USD = getAddress(BNB_USDT);
const APPROVER = privateKeyToAccount(`0x${"e1".repeat(32)}`);
const STRANGER = privateKeyToAccount(`0x${"e2".repeat(32)}`);
const RELAYER: Address = "0x7a3B6D2f5C1e8A4D9B0C6e2f1A5D8c3b7E9f4a21";
const ORIGIN = "https://moi.example";
const LINK_ORIGIN = "https://moigift.example";
const NOW = 1_796_000_000n;
const DEADLINE = NOW + 300n;
const GIFT_ID = 41n;
const AMOUNT_IN = 5n * 10n ** 18n;
const STOCK_OUT = 26_900_000_000_000_000n;
const FLOOR = (STOCK_OUT * 99n + 99n) / 100n;
const ROUTE: Hex = `0x${"9c".repeat(32)}`;
const NONCE: Hex = `0x${"2d".repeat(32)}`;
const PERMIT_NONCE = 77n;
const RELAY_HASH: Hex = `0x${"b7".repeat(32)}`;
const APPROVE_HASH: Hex = `0x${"a1".repeat(32)}`;
const PLENTY = 99_900_000_000_000_000_000n;
const PERMIT = "PermitWitnessTransferFrom";
const INPUT = { ticker: "NVDA", usd: "5", note: "Happy Diwali" };

const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item)));

type Body = Record<string, any>;

function termsFrom(body: Body): GiftTerms {
  const t = body.terms as Record<string, string | number>;
  return {
    token: getAddress(String(t.token)),
    slots: Number(t.slots),
    opensAt: BigInt(t.opensAt as string),
    expiry: BigInt(t.expiry as string),
    gateToken: getAddress(String(t.gateToken)),
    gateMin: BigInt(t.gateMin as string),
    claimKey: getAddress(String(t.claimKey)),
  };
}

function createdLog(terms: GiftTerms, sender: Address) {
  return {
    address: VAULT.toLowerCase(),
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: "GiftCreated", args: { giftId: GIFT_ID, token: terms.token, sender } }) as Hex[],
    data: encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "uint32" }, { type: "uint64" }, { type: "uint64" }, { type: "address" }, { type: "uint256" }],
      [terms.claimKey, STOCK_OUT, terms.slots, terms.opensAt, terms.expiry, terms.gateToken, terms.gateMin],
    ),
  };
}

function boughtLog(payer: Address) {
  return {
    address: VAULT.toLowerCase(),
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: "GiftBought", args: { giftId: GIFT_ID, payer } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [AMOUNT_IN, STOCK_OUT, 0n]),
  };
}

type Options = {
  /** Changes Moi's honest order before it goes out; `purchase` is what that order was built for. */
  tamper?: (order: Body, purchase: Purchase) => Body | Promise<Body>;
  quoteRefusal?: string;
  relayRefusal?: string;
  /** What the order says the wallet already allows Permit2. */
  current?: bigint;
  /** The chain's answers for the wallet's allowance to Permit2, read after an approval. */
  allowances?: bigint[];
  flag?: string[];
  confirm?: boolean;
  /** Replaces the empty risks in the approval's contract-call preview. */
  callRisks?: Record<string, unknown>;
  /** The pre-check code the approval's contract-call preview carries. */
  callPreCheck?: string;
  /** The authorityChanges the approval's contract-call preview carries; left out when not given. */
  callAuthorityChanges?: unknown[] | null;
  /** A run with --yes: nobody reads the questions, and confirm always answers yes. */
  unattended?: boolean;
};

const savedRecords = (dir: string): Body[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^pending-0x[0-9a-f]{40}\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")) as Body);
};

/** The agent's wallet, Moi's routes and the chain, wired as one place a gift can be made. */
function world(options: Options = {}) {
  const linkDir = path.join(mkdtempSync(path.join(tmpdir(), "moi-gift-")), "gifts");
  const atPreview: { primaryType: string; records: Body[] }[] = [];
  const key = generatePrivateKey();
  const wallet = agentWallet(key, {
    flag: options.flag,
    hashes: [APPROVE_HASH],
    callRisks: options.callRisks,
    callPreCheck: options.callPreCheck,
    callAuthorityChanges: options.callAuthorityChanges,
    onPreview: (primaryType) => atPreview.push({ primaryType, records: savedRecords(linkDir) }),
  });
  const state: ChainState = {
    now: NOW,
    listed: [NVDAB, SPYB, TSLAB],
    symbols: { [NVDAB]: "NVDAB", [SPYB]: "SPYB", [TSLAB]: "TSLAB" },
    multipliers: { [NVDAB]: 10n ** 18n, [SPYB]: 10n ** 18n, [TSLAB]: 10n ** 18n },
    nextGiftId: GIFT_ID,
    gifts: new Map(),
    allowances: options.allowances ?? [PLENTY],
    receipts: { [APPROVE_HASH]: { status: "success", from: wallet.address, to: BSC_USD, logs: [] } },
  };
  const chain = escrowChain(state, wallet.sent);
  const posted: { path: string; body: Body; cookie: string | null }[] = [];

  const reply = (status: number, body: unknown, cookie?: string) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (cookie !== undefined) headers.append("set-cookie", cookie);
    return new Response(JSON.stringify(body), { status, headers });
  };
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body)) as Body;
    posted.push({ path: url.pathname, body, cookie: new Headers(init?.headers).get("cookie") });
    if (url.origin !== ORIGIN) throw new TypeError("fetch failed");
    switch (url.pathname) {
      case "/api/bnb/buy-price":
        return reply(200, { kind: "price", block: "40000000", stockOut: String(STOCK_OUT), minStockOut: String(FLOOR), sharesPerSlotAtLeast: String(FLOOR) });
      case "/api/bnb/buy-challenge": {
        const typedData = wire(payerProofTypedData(moiDomain(56, VAULT), getAddress(body.payer), NONCE, NOW + 300n));
        return reply(200, { kind: "challenge", typedData }, `moi_buy_session=${"s".repeat(43)}; Path=/api; HttpOnly; SameSite=Strict`);
      }
      case "/api/bnb/buy-quote": {
        if (options.quoteRefusal !== undefined) return reply(409, { kind: "refused", code: options.quoteRefusal });
        const terms = termsHash(termsFrom(body), body.note as Hex);
        const purchase: Purchase = { payer: getAddress(body.payer), terms, amountIn: BigInt(body.amountIn), minStockOut: FLOOR, route: ROUTE, deadline: DEADLINE };
        const order: Body = {
          kind: "order",
          path: "permit2",
          block: "40000000",
          deadline: String(DEADLINE),
          amountIn: body.amountIn,
          minStockOut: String(FLOOR),
          stockOut: String(STOCK_OUT),
          routeHash: ROUTE,
          termsHash: terms,
          serverOk: await APPROVER.sign({ hash: serverOkDigest(moiDomain(56, VAULT), purchase) }),
          typedData: wire(permit2BuyTypedData(VAULT, purchase, PERMIT_NONCE)),
          nonce: String(PERMIT_NONCE),
          permit2Allowance: { needed: body.amountIn, current: String(options.current ?? PLENTY) },
        };
        return reply(200, options.tamper === undefined ? order : await options.tamper(order, purchase));
      }
      case "/api/bnb/buy-relay": {
        if (options.relayRefusal !== undefined) return reply(409, { kind: "refused", code: options.relayRefusal });
        const terms = termsFrom(body);
        const payer = getAddress(body.buy.payer);
        state.receipts[RELAY_HASH] = { status: "success", from: RELAYER, to: VAULT, logs: [createdLog(terms, payer), boughtLog(payer)] };
        state.gifts.set(GIFT_ID, escrowGift({ sender: payer, token: terms.token, claimKey: terms.claimKey, amountPerSlot: STOCK_OUT, expiry: terms.expiry, note: body.note }));
        return reply(200, { kind: "sent", hash: RELAY_HASH, blockNumber: "40000010", bought: { giftId: String(GIFT_ID), amountIn: body.buy.amountIn, received: String(STOCK_OUT) }, reused: false });
      }
      default:
        throw new TypeError("fetch failed");
    }
  };

  const lines: string[] = [];
  const questions: string[] = [];
  const deps: GiftDeps = {
    baw: wallet.runner,
    client: chain.client,
    pinned: Object.freeze({ chainId: 56, vault: VAULT, serverOrigin: ORIGIN, linkOrigin: LINK_ORIGIN }),
    fetchImpl: fetchImpl as typeof fetch,
    approver: APPROVER.address,
    linkDir,
    unattended: options.unattended ?? false,
    confirm: async (question) => {
      questions.push(question);
      return options.confirm ?? true;
    },
    log: (line) => lines.push(line),
  };
  const routes = () => posted.map((p) => p.path.replace("/api/bnb/", ""));
  const signed = (primaryType: string) => wallet.calls.filter((c) => c.cmd === "sign-message execute" && c.primaryType === primaryType).length;
  const previewed = (primaryType: string) => wallet.calls.filter((c) => c.cmd === "sign-message preview" && c.primaryType === primaryType).length;
  return { deps, wallet, state, posted, lines, questions, linkDir, atPreview, routes, signed, previewed };
}

async function refused(run: Promise<unknown>): Promise<GiftError> {
  const err = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GiftError);
  return err as GiftError;
}

describe("sendGift", () => {
  it("buys through Moi's routes, signs only checked messages, and saves a link that reads back as this gift", async () => {
    const w = world();
    const result = await sendGift(w.deps, INPUT);

    expect(result.giftId).toBe(GIFT_ID);
    expect(result.txs).toEqual([RELAY_HASH]);
    expect(path.basename(result.linkFile)).toBe("gift-41.txt");
    const [link, ...rest] = readFileSync(result.linkFile, "utf8").split("\n");
    expect(rest).toEqual([""]);
    const relay = w.posted.find((p) => p.path.endsWith("buy-relay"))!.body;
    const terms = termsFrom(relay);
    const back = parseGiftLink(link!);
    expect(back?.vault.address).toBe(VAULT);
    expect(back?.vault.generation).toBe("v3");
    expect(back?.giftId).toBe(GIFT_ID);
    expect(privateKeyToAddress(back!.claimKey)).toBe(terms.claimKey);
    expect(link!.startsWith(`${LINK_ORIGIN}/g/bnb/`)).toBe(true);

    expect(w.routes()).toEqual(["buy-price", "buy-challenge", "buy-quote", "buy-relay"]);
    expect(w.posted.map((p) => p.cookie)).toEqual([null, null, `moi_buy_session=${"s".repeat(43)}`, `moi_buy_session=${"s".repeat(43)}`]);
    expect(w.wallet.calls.map((c) => `${c.cmd}${c.primaryType === undefined ? "" : ` ${c.primaryType}`}`)).toEqual([
      "wallet status",
      "wallet address",
      "wallet settings",
      "sign-message preview PayerProof",
      "sign-message execute PayerProof",
      `sign-message preview ${PERMIT}`,
      `sign-message execute ${PERMIT}`,
    ]);

    // The key's record existed before the first signature, and moved to the order's deadline before the payment one.
    expect(w.atPreview.map((p) => [p.primaryType, p.records.map((r) => [r.landsBefore, r.firstId, r.createdAt])])).toEqual([
      ["PayerProof", [[Number(NOW) + 900, "41", Number(NOW)]]],
      [PERMIT, [[Number(DEADLINE), "41", Number(NOW)]]],
    ]);
    expect(savedRecords(w.linkDir)).toEqual([]);

    const wallet = w.wallet.address;
    const quote = w.posted.find((p) => p.path.endsWith("buy-quote"))!.body;
    expect(await recoverStrict(payerProofDigest(moiDomain(56, VAULT), wallet, NONCE, NOW + 300n), quote.payerProof.signature)).toBe(wallet);
    expect(await recoverStrict(keyProofDigest(moiDomain(56, VAULT), wallet), quote.keyProof)).toBe(terms.claimKey);
    expect(quote.amountIn).toBe(AMOUNT_IN.toString());
    expect(terms).toMatchObject({ token: NVDAB, slots: 1, opensAt: 0n, expiry: NOW + 30n * 86_400n });
    const purchase: Purchase = { payer: wallet, terms: termsHash(terms, relay.note), amountIn: AMOUNT_IN, minStockOut: FLOOR, route: ROUTE, deadline: DEADLINE };
    expect(await recoverStrict(hashTypedData(permit2BuyTypedData(VAULT, purchase, PERMIT_NONCE)), relay.permitSignature)).toBe(wallet);

    expect(w.lines).toContain("For 5 USDT, your friend gets at least 0.0263 shares of NVDAB.");
    expect(w.questions).toHaveLength(1);
    expect(w.lines.at(-1)).toBe(`Gift 41 is ready. The link is saved in ${result.linkFile}. Send it to your friend.`);
    const shown = [...w.lines, ...w.questions].join("\n").toLowerCase();
    expect(shown).not.toContain(link!.toLowerCase());
    expect(shown).not.toContain(back!.claimKey.slice(2));
    expect(shown).not.toContain(link!.split("#")[1]!.toLowerCase());
  });

  it.each<[string, string, Options["tamper"]]>([
    ["a ServerOk from another key", "bad_server_ok", async (order, purchase) => ({ ...order, serverOk: await STRANGER.sign({ hash: serverOkDigest(moiDomain(56, VAULT), purchase) }) })],
    ["a Permit2 message that pays a stranger", "wrong_typed_data", (order, purchase) => ({ ...order, typedData: wire(permit2BuyTypedData(STRANGER.address, purchase, PERMIT_NONCE)) })],
    ["a floor looser than 99 percent of the quote", "loose_floor", (order) => ({ ...order, minStockOut: "1" })],
    ["another amount", "wrong_amount", (order) => ({ ...order, amountIn: "6000000000000000000" })],
  ])("never lets %s reach a Permit2 signature, drops the key's record, and names the fault", async (_label, fault, tamper) => {
    const w = world({ tamper });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toContain(fault);
    expect(err.message).toMatch(/Nothing was spent/);
    expect(w.previewed(PERMIT)).toBe(0);
    expect(w.wallet.calls.some((c) => c.cmd.startsWith("contract-call"))).toBe(false);
    expect(w.routes()).toEqual(["buy-price", "buy-challenge", "buy-quote"]);
    expect(savedRecords(w.linkDir)).toEqual([]);
  });

  it("refuses an order whose floor is under the shares the sender agreed to, even one Moi's approver signed", async () => {
    // The price fell 3 percent between the price step and the quote: the order is honest about it and passes the
    // shared check, but its floor buys fewer shares than the "at least" the sender said yes to.
    const moved = (STOCK_OUT * 97n) / 100n;
    const floor = (moved * 99n + 99n) / 100n;
    const w = world({
      tamper: async (order, purchase) => {
        const repriced: Purchase = { ...purchase, minStockOut: floor };
        const serverOk = await APPROVER.sign({ hash: serverOkDigest(moiDomain(56, VAULT), repriced) });
        return { ...order, stockOut: String(moved), minStockOut: String(floor), serverOk, typedData: wire(permit2BuyTypedData(VAULT, repriced, PERMIT_NONCE)) };
      },
    });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toBe("The price moved since you confirmed. Nothing was spent. Run the gift command again for a fresh price.");
    expect(w.previewed(PERMIT)).toBe(0);
    expect(w.wallet.calls.some((c) => c.cmd.startsWith("contract-call"))).toBe(false);
    expect(w.routes()).toEqual(["buy-price", "buy-challenge", "buy-quote"]);
    expect(savedRecords(w.linkDir)).toEqual([]);
  });

  it("stops at Moi's refusal of the quote with Moi's words for it, and drops the key's record", async () => {
    const w = world({ quoteRefusal: "quote:insufficient_balance" });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toBe("This wallet holds less USDT on BNB Chain than the gift. Add USDT on BNB Chain and try again. Nothing was spent. (Moi: quote:insufficient_balance)");
    expect(w.previewed(PERMIT)).toBe(0);
    expect(savedRecords(w.linkDir)).toEqual([]);
  });

  it("stops when Binance flags the Permit2 preview, never executes it, and keeps the key's record", async () => {
    const w = world({ flag: [PERMIT] });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toMatch(/Binance flagged Moi purchase/);
    expect(w.previewed(PERMIT)).toBe(1);
    expect(w.signed(PERMIT)).toBe(0);
    expect(w.routes()).not.toContain("buy-relay");
    const [record] = savedRecords(w.linkDir);
    expect(record?.landsBefore).toBe(Number(DEADLINE));
    expect(err.message).toContain(path.join(w.linkDir, "pending-"));
  });

  it("keeps the key's record when Moi refuses the relay after the Permit2 signature, and says how to check later", async () => {
    const w = world({ relayRefusal: "route_expired" });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(w.signed(PERMIT)).toBe(1);
    expect(err.message).toMatch(/^Binance's trade ran out of time before Moi could send it\./);
    expect(err.message).toMatch(/npm run moi -- status/);
    const records = savedRecords(w.linkDir);
    expect(records).toHaveLength(1);
    expect(records[0]?.landsBefore).toBe(Number(DEADLINE));
    expect(existsSync(path.join(w.linkDir, "gift-41.txt"))).toBe(false);
  });

  it("approves exactly the gift's USDT to Permit2 when the chain says the allowance is short, though the order says enough, then pays", async () => {
    const w = world({ current: PLENTY, allowances: [0n, AMOUNT_IN] });
    const result = await sendGift(w.deps, INPUT);
    expect(result.txs).toEqual([APPROVE_HASH, RELAY_HASH]);
    const previews = w.wallet.calls.filter((c) => c.cmd === "contract-call preview");
    expect(previews).toHaveLength(1);
    const flag = (name: string) => previews[0]!.args[previews[0]!.args.indexOf(name) + 1];
    expect(flag("--to")).toBe(BSC_USD.toLowerCase());
    expect(flag("--from")).toBe(w.wallet.address.toLowerCase());
    expect(flag("--binanceChainId")).toBe("56");
    expect(flag("--inputData")).toBe(encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, AMOUNT_IN] }).toLowerCase());
    const order = w.wallet.calls.map((c) => `${c.cmd}${c.primaryType === undefined ? "" : ` ${c.primaryType}`}`);
    expect(order.indexOf("contract-call execute")).toBeLessThan(order.indexOf(`sign-message preview ${PERMIT}`));
    expect(w.questions).toHaveLength(2);
  });

  it("asks for no approval when the chain says the allowance is enough, though the order says it is short", async () => {
    const w = world({ current: 0n, allowances: [AMOUNT_IN] });
    const result = await sendGift(w.deps, INPUT);
    expect(result.txs).toEqual([RELAY_HASH]);
    expect(w.wallet.calls.some((c) => c.cmd.startsWith("contract-call"))).toBe(false);
    expect(w.questions).toHaveLength(1);
  });

  it("never asks for the payment signature when the order has too little time left by then, and drops the record", async () => {
    const w = world({ allowances: [0n, AMOUNT_IN] });
    // The sender sat on the approval question until 14 seconds were left, under the 15 the relay needs.
    w.deps.confirm = async (question) => {
      w.questions.push(question);
      if (question.startsWith("Let Permit2")) w.state.now = DEADLINE - 14n;
      return true;
    };
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toBe("Moi's price ran out of time before the payment was signed, so the agent did not ask for that signature. No USDT was spent. Run the gift command again for a fresh price.");
    expect(w.wallet.calls.map((c) => c.cmd)).toContain("contract-call execute");
    expect(w.previewed(PERMIT)).toBe(0);
    expect(w.routes()).not.toContain("buy-relay");
    expect(savedRecords(w.linkDir)).toEqual([]);
  });

  it("stops before any approval or payment signature when the chain gives no allowance to judge by, and drops the record", async () => {
    const w = world({ allowances: [] });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toMatch(/could not read what your wallet lets Permit2 spend/);
    expect(err.message).toMatch(/Nothing was spent/);
    expect(w.wallet.calls.some((c) => c.cmd.startsWith("contract-call"))).toBe(false);
    expect(w.previewed(PERMIT)).toBe(0);
    expect(savedRecords(w.linkDir)).toEqual([]);
  });

  it.each<[string, Pick<Options, "callRisks" | "callPreCheck">, string]>([
    ["a risk item", { callRisks: { riskDetails: [{ code: "RISK_APPROVE", title: "Token approval", riskType: "CAUTION" }] } }, "RISK_APPROVE"],
    ["a flagged address", { callRisks: { addresses: { [PERMIT2]: { riskDetails: [{ code: "RISK_ADDRESS", title: "Address linked to phishing" }] } } } }, "RISK_ADDRESS"],
    ["a risk behaviour", { callRisks: { riskBehaviors: [{ code: "UNLIMITED_APPROVAL", level: "HIGH" }] } }, "UNLIMITED_APPROVAL"],
    ["a pre-check code", { callPreCheck: "TX_TO_RISKY_CONTRACT" }, "TX_TO_RISKY_CONTRACT"],
  ])("with --yes, never executes an approval Binance flags with %s, names it, and drops the key's record", async (_label, flags, code) => {
    const w = world({ ...flags, unattended: true, current: 0n, allowances: [0n, AMOUNT_IN] });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toContain(code);
    expect(err.message).toMatch(/--yes/);
    expect(err.message).toMatch(/Stopped before the approval\. Nothing was spent\.$/);
    const commands = w.wallet.calls.map((c) => c.cmd);
    expect(commands).toContain("contract-call preview");
    expect(commands).not.toContain("contract-call execute");
    expect(w.previewed(PERMIT)).toBe(0);
    expect(savedRecords(w.linkDir)).toEqual([]);
  });

  it("never sends an approval whose preview says it changes who controls the wallet, even attended with a yes waiting, and drops the record", async () => {
    const entry = { authorityType: "OWNER", newAuthority: STRANGER.address };
    const w = world({ callAuthorityChanges: [entry], unattended: false, confirm: true, current: 0n, allowances: [0n, AMOUNT_IN] });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toBe(
      "Binance says this transaction would change who controls your wallet, which no Moi transaction does, so Moi did not send it. Stopped before the approval. Nothing was spent.",
    );
    expect(w.lines).toContain(`Binance says this transaction changes who controls your wallet: ${JSON.stringify(entry)}`);
    expect(w.questions).toHaveLength(1);
    expect(w.questions.some((q) => q.startsWith("Let Permit2"))).toBe(false);
    const commands = w.wallet.calls.map((c) => c.cmd);
    expect(commands).toContain("contract-call preview");
    expect(commands).not.toContain("contract-call execute");
    expect(w.previewed(PERMIT)).toBe(0);
    expect(w.signed(PERMIT)).toBe(0);
    expect(savedRecords(w.linkDir)).toEqual([]);
  });

  it("stops before the payment signature when the allowance is still short after the approval, and drops the record", async () => {
    const w = world({ current: 0n, allowances: [AMOUNT_IN - 1n] });
    const err = await refused(sendGift(w.deps, INPUT));
    expect(err.message).toMatch(/still lets Permit2 spend less than this gift/);
    expect(w.previewed(PERMIT)).toBe(0);
    expect(w.routes()).not.toContain("buy-relay");
    expect(savedRecords(w.linkDir)).toEqual([]);
  });

  it("refuses SPYB with the website's words, before Moi's routes are asked or any key is made", async () => {
    const w = world();
    const err = await refused(sendGift(w.deps, { ...INPUT, ticker: "SPY" }));
    expect(err.message).toBe("Moi does not sell this stock on BNB Chain. Pick another stock.");
    expect(w.posted).toEqual([]);
    expect(w.wallet.calls.some((c) => c.cmd.startsWith("sign-message"))).toBe(false);
    expect(existsSync(w.linkDir)).toBe(false);
  });

  it("stops at a 'no' to the price, before any key is saved or anything is signed", async () => {
    const w = world({ confirm: false });
    await expect(sendGift(w.deps, INPUT)).rejects.toBeInstanceOf(GiftCancelled);
    expect(w.routes()).toEqual(["buy-price"]);
    expect(w.wallet.calls.some((c) => c.cmd.startsWith("sign-message"))).toBe(false);
    expect(existsSync(w.linkDir)).toBe(false);
  });
});

const AGENT_DIR = fileURLToPath(new URL("..", import.meta.url));
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");

describe("npm run moi -- gift with --use-held", () => {
  it("is refused with the new vault's words, and nothing else runs", { timeout: 60_000 }, async () => {
    const run = await new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [TSX_CLI, "src/cli.ts", "gift", "NVDA", "--use-held", "0.01"], { cwd: AGENT_DIR, windowsHide: true }, (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : error.code, stdout, stderr }),
      );
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr.trim()).toBe(
      "A gift of stock you already hold cannot be opened in Moi's new BNB Chain vault, so the agent only sends gifts it buys. Use: npm run moi -- gift <STOCK> <USD>",
    );
  });
});
