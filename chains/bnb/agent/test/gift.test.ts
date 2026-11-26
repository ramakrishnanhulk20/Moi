// Not covered here: the live Binance wallet, the real vault and the real Moi server (the live run
// needs Ram's phone and the deployed vault), and Binance's own swap pricing. The chain, baw and
// the server's stock list are fakes with reply shapes taken from the skill's reference files.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { USDT } from "@moi/bnb/src/chain.ts";
import { buildApproveVaultTx, buildCreateGiftTx, defaultExpiry } from "@moi/bnb/src/create.ts";
import { giftVaultAbi } from "@moi/bnb/src/generated/giftVaultAbi.ts";
import { claimKeyMatches, parseLink, signKeyProof } from "@moi/bnb/src/gift.ts";
import { encodeAbiParameters, encodeEventTopics, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GiftCancelled, GiftError, sendGift, type GiftDeps } from "../src/gift.ts";
import { resolvePendingGifts } from "../src/pending.ts";
import type { Pinned } from "../src/pinned.ts";
import { ADDRESSES, bawDate, fakeBaw, leftQuota, settings, STATUS_CONNECTED, WALLET } from "./fakes.ts";

const captured = vi.hoisted(() => ({}) as { key?: { privateKey: `0x${string}`; address: `0x${string}` }; sealed?: `0x${string}` });

vi.mock("@moi/bnb/src/gift.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@moi/bnb/src/gift.ts")>();
  return {
    ...real,
    newClaimKey: () => {
      const key = real.newClaimKey();
      captured.key = key;
      return key;
    },
    sealNote: async (key: `0x${string}`, note: string) => {
      const sealed = await real.sealNote(key, note);
      captured.sealed = sealed;
      return sealed;
    },
  };
});

const VAULT = getAddress("0x1111111111111111111111111111111111111111");
const NVDAB = getAddress("0x02fca66c1d1afb4e2a7884261eb00f63598a7436");
const TSLAB = getAddress("0x3333333333333333333333333333333333333333");
const OWNER = getAddress(WALLET);
const NOW = 1_800_000_000n;
const GIFT_ID = 7n;
const BOUGHT = 27_100_000_000_000_000n;
const SWAP_HASH = `0x${"5a".repeat(32)}` as Hex;
const APPROVE_HASH = `0x${"a1".repeat(32)}` as Hex;
const CREATE_HASH = `0x${"c2".repeat(32)}` as Hex;
const ORIGIN = "https://moi.example";

const pinned: Pinned = {
  chainId: 56,
  vault: VAULT,
  usdt: getAddress(USDT),
  serverOrigin: ORIGIN,
  linkOrigin: ORIGIN,
};

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1] ?? "";

/**
 * baw with every command the gift flow uses, and no x402 command, so any payment call fails.
 * Every contract-call execute records the calldata it previewed under the hash it reports in
 * `sentInputs`, which the fake chain serves as the mined transaction's input.
 */
function wallet(events: string[], replies: Record<string, unknown> = {}, sentInputs: Record<string, string> = {}) {
  const previews = new Map<string, { to: string; inputData: string }>();
  const executeDefault = (args: string[]) => {
    const to = previews.get(flag(args, "--requestId"))?.to;
    return { orderId: "order-1", status: "BROADCASTED", txHash: to === NVDAB.toLowerCase() ? APPROVE_HASH : CREATE_HASH, message: null };
  };
  const executeOverride = replies["contract-call execute"];
  const execute = (args: string[]) => {
    const reply =
      executeOverride === undefined ? executeDefault(args) : typeof executeOverride === "function" ? (executeOverride as (a: string[]) => unknown)(args) : structuredClone(executeOverride);
    const preview = previews.get(flag(args, "--requestId"));
    const hash = (reply as { txHash?: unknown } | null)?.txHash;
    if (typeof hash === "string" && preview !== undefined) sentInputs[hash.toLowerCase()] = preview.inputData;
    return reply;
  };
  const fake = fakeBaw({
    "wallet status": STATUS_CONNECTED,
    "wallet address": ADDRESSES,
    "wallet settings": settings(),
    "wallet left-quota": leftQuota(),
    "market-order quote": { fromCoinSymbol: "USDT", fromCoinAmount: "5", toCoinSymbol: "NVDAB", toCoinAmount: "0.0271", slippage: 0.005 },
    "market-order swap": { orderId: "1234567890" },
    "market-order list": {
      total: 1,
      page: 1,
      pageSize: 20,
      list: [{ orderType: "market", orderId: "1234567890", chain: "56", fromToken: USDT, toToken: NVDAB, status: "FINISHED", txHash: SWAP_HASH }],
    },
    "contract-call preview": (args: string[]) => {
      const requestId = `req-${previews.size + 1}`;
      previews.set(requestId, { to: flag(args, "--to"), inputData: flag(args, "--inputData") });
      return {
        requestId,
        parsedTx: { transactionType: "ContractCall", contractAddress: flag(args, "--to") },
        simulationResult: { simulationCode: "000000000", simulationErrorDetail: null, balanceChanges: [], allowanceChanges: [], authorityChanges: [], preCheckCode: "" },
        risks: { riskDetails: [], addresses: {}, riskBehaviors: [] },
        tokenInfos: {},
        requireConfirmation: false,
        expiresAt: 1_800_000_600_000,
      };
    },
    ...replies,
    "contract-call execute": execute,
  });
  const runner: typeof fake.runner = async (args) => {
    events.push(`baw ${args[0]} ${args[1]}`);
    return fake.runner(args);
  };
  return { runner, calls: fake.calls };
}

type ChainOpts = {
  balances?: bigint[];
  createFails?: () => never;
  giftState?: number;
  uiMultiplier?: bigint;
  claimKeyUsed?: boolean;
  /** What the chain shows as each mined transaction's calldata; the wallet fake fills it. */
  sentInputs?: Record<string, string>;
  /** Calldata the chain shows for a hash instead of what was previewed, as a swapped transaction would. */
  minedInputs?: Record<string, string>;
  /** The claim key the vault stores for the created gift instead of the one the agent made. */
  storedClaimKey?: Address;
};

function chain(opts: ChainOpts = {}): PublicClient {
  const balances = opts.balances ?? [0n, BOUGHT];
  let reads = 0;
  const createdLog = {
    address: VAULT,
    topics: encodeEventTopics({ abi: giftVaultAbi, eventName: "GiftCreated", args: { giftId: GIFT_ID, token: NVDAB, sender: OWNER } }) as Hex[],
    data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint64" }], [TSLAB, BOUGHT, NOW]),
  };
  const receipts: Record<string, unknown> = {
    [APPROVE_HASH]: { status: "success", from: OWNER.toLowerCase(), to: NVDAB.toLowerCase(), logs: [] },
    [CREATE_HASH]: { status: "success", from: OWNER.toLowerCase(), to: VAULT.toLowerCase(), logs: [createdLog] },
  };
  const symbols: Record<string, string> = { [NVDAB]: "NVDAB", [TSLAB]: "TSLAB", [getAddress(USDT)]: "USDT" };
  return {
    getChainId: async () => 56,
    getBlock: async () => ({ timestamp: NOW }),
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "claimKeyUsed") return opts.claimKeyUsed ?? false;
      if (functionName === "nextGiftId") return GIFT_ID + 1n;
      if (functionName === "listedTokens") return [NVDAB, TSLAB];
      if (functionName === "symbol") return symbols[getAddress(address)];
      if (functionName === "decimals") return 18;
      if (functionName === "uiMultiplier") {
        if (opts.uiMultiplier === undefined || address !== NVDAB) throw new Error("not a scaled token");
        return opts.uiMultiplier;
      }
      if (functionName === "balanceOf") return balances[Math.min(reads++, balances.length - 1)];
      if (functionName === "getGift") {
        const own = args?.[0] === GIFT_ID && captured.key !== undefined ? captured.key.address : TSLAB;
        const claimKey = args?.[0] === GIFT_ID && opts.storedClaimKey !== undefined ? opts.storedClaimKey : own;
        return { token: NVDAB, sender: OWNER, claimKey, expiry: NOW + 86_400n, state: opts.giftState ?? 1, amount: BOUGHT, sealedNote: "0x" };
      }
      throw new Error(`unexpected read ${functionName}`);
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      const input = opts.minedInputs?.[hash.toLowerCase()] ?? opts.sentInputs?.[hash.toLowerCase()];
      if (input === undefined) throw new Error("unknown transaction");
      return { hash, input, from: OWNER.toLowerCase(), to: hash === APPROVE_HASH ? NVDAB.toLowerCase() : VAULT.toLowerCase() };
    },
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash === CREATE_HASH && opts.createFails) opts.createFails();
      const receipt = receipts[hash];
      if (receipt === undefined) throw new Error("unknown transaction");
      return receipt;
    },
  } as unknown as PublicClient;
}

/** The Moi server: its stock list, and the 410 its retired wrap route gives anything else, recorded as "fetch". */
function server(events: string[], price: string | null = "185.20") {
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url) === `${ORIGIN}/api/stocks`) {
      events.push("fetch stocks");
      const stocks = [{ address: NVDAB, symbol: "NVDAB", decimals: 18, uiMultiplier: "1000000000000000000", priceUsd: price, logoUrl: null }];
      return new Response(JSON.stringify({ stocks, asOf: 1 }), { status: 200 });
    }
    events.push("fetch");
    return new Response(JSON.stringify({ ok: false, error: "gone" }), { status: 410 });
  }) as typeof fetch;
  return { fetchImpl };
}

type SetupOpts = ChainOpts & {
  replies?: Record<string, unknown>;
  confirms?: boolean[];
  linkDir?: string;
  price?: string | null;
};

function setup(opts: SetupOpts = {}) {
  const events: string[] = [];
  const sentInputs: Record<string, string> = {};
  const baw = wallet(events, opts.replies, sentInputs);
  const srv = server(events, opts.price);
  const lines: string[] = [];
  const questions: string[] = [];
  const answers = [...(opts.confirms ?? [])];
  const deps: GiftDeps = {
    baw: baw.runner,
    client: chain({ ...opts, sentInputs }),
    pinned,
    fetchImpl: srv.fetchImpl,
    linkDir: opts.linkDir ?? path.join(mkdtempSync(path.join(tmpdir(), "moi-agent-")), "gifts"),
    confirm: async (summary) => {
      questions.push(summary);
      return answers.length === 0 ? true : (answers.shift() as boolean);
    },
    log: (line) => lines.push(line),
  };
  return { deps, calls: baw.calls, events, lines, questions };
}

const INPUT = { ticker: "NVDA", usd: "5", note: "Happy Diwali" };

const commands = (calls: string[][]) => calls.map((c) => `${c[0]} ${c[1]}`);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete captured.key;
  delete captured.sealed;
});

describe("sendGift", () => {
  it("buys, locks and saves the link, done once the link exists, with every argv an array of lowercase addresses", async () => {
    const t = setup();
    const result = await sendGift(t.deps, INPUT);

    expect(result.giftId).toBe(GIFT_ID);
    expect(result.txs).toEqual([SWAP_HASH, APPROVE_HASH, CREATE_HASH]);
    expect(t.lines.at(-1)).toBe(`Gift 7 is ready. The link is saved in ${result.linkFile}. Send it to your friend.`);
    expect([...t.lines, ...t.questions].join("\n")).not.toMatch(/wrap|b402|fee/i);
    expect(t.questions).toHaveLength(3);
    expect(path.basename(result.linkFile)).toBe("gift-7.txt");
    const saved = readFileSync(result.linkFile, "utf8");
    expect(saved.split("\n")).toHaveLength(2);
    expect(saved.startsWith("#")).toBe(false);
    const link = parseLink(saved.trim());
    expect(link.origin).toBe(ORIGIN);
    expect(link.giftId).toBe(GIFT_ID);
    expect(claimKeyMatches(link.claimKey, captured.key!.address)).toBe(true);

    expect(commands(t.calls)).toEqual([
      "wallet status",
      "wallet address",
      "wallet settings",
      "wallet left-quota",
      "market-order quote",
      "market-order swap",
      "market-order list",
      "contract-call preview",
      "contract-call execute",
      "contract-call preview",
      "contract-call execute",
    ]);
    for (const argv of t.calls) {
      expect(Array.isArray(argv)).toBe(true);
      for (const arg of argv) {
        expect(typeof arg).toBe("string");
        if (arg.startsWith("0x")) expect(arg).toBe(arg.toLowerCase());
      }
      for (const name of ["--from", "--to", "--fromToken", "--toToken"]) {
        if (argv.includes(name)) expect(flag(argv, name)).toMatch(/^0x[0-9a-f]{40}$/);
      }
    }
    expect(flag(t.calls[4]!, "--fromToken")).toBe(USDT.toLowerCase());
    expect(flag(t.calls[4]!, "--toToken")).toBe(NVDAB.toLowerCase());
    expect(flag(t.calls[4]!, "--binanceChainId")).toBe("56");
    expect(t.events).not.toContain("fetch");
  });

  it("refuses an unknown ticker before any baw call", async () => {
    const t = setup();
    await expect(sendGift(t.deps, { ...INPUT, ticker: "AAPL" })).rejects.toThrow(/AAPL is not a stock Moi can gift/);
    expect(t.calls).toEqual([]);
    expect(t.events).toEqual([]);
  });

  it("passes contract-call exactly the approve and createGift calldata create.ts builds, and never asks Moi's server", async () => {
    const t = setup();
    await sendGift(t.deps, INPUT);
    const previews = t.calls.filter((c) => c[0] === "contract-call" && c[1] === "preview");
    const key = captured.key!;
    const approve = buildApproveVaultTx({ token: NVDAB, amount: BOUGHT, vault: VAULT });
    const create = buildCreateGiftTx({
      vault: VAULT,
      token: NVDAB,
      amount: BOUGHT,
      claimKeyAddress: key.address,
      expiry: defaultExpiry(NOW),
      sealedNote: captured.sealed!,
      keyProof: await signKeyProof(key.privateKey, VAULT, 56, OWNER),
      nowSeconds: NOW,
    });
    expect(previews.map((c) => [flag(c, "--to"), flag(c, "--inputData")])).toEqual([
      [approve.to.toLowerCase(), approve.data],
      [create.to.toLowerCase(), create.data],
    ]);
    expect(t.events).not.toContain("fetch");
  });

  it("stops when the mined approval's calldata is not the approval it built, before createGift is ever previewed (C48)", async () => {
    // What the chain shows for the approval hash: an approval of the same amount to a stranger.
    const stranger = getAddress("0x4444444444444444444444444444444444444444");
    const swapped = buildApproveVaultTx({ token: NVDAB, amount: BOUGHT, vault: stranger }).data;
    const t = setup({ minedInputs: { [APPROVE_HASH]: swapped } });
    const err = await sendGift(t.deps, INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toMatch(/Transaction 0xa1a1.* is not the one Moi asked Binance to send/);
    expect(commands(t.calls).filter((c) => c === "contract-call preview")).toHaveLength(1);
    expect(t.events).not.toContain("fetch");
  });

  it("saves no link when the vault stored the gift under a claim key Moi did not make, keeps the key file, and says the sender can take the gift back (C48)", async () => {
    const t = setup({ storedClaimKey: TSLAB });
    const err = await sendGift(t.deps, INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    const key = captured.key!;
    const pendingFile = path.join(t.deps.linkDir, `pending-${key.address.toLowerCase()}.txt`);
    expect((err as Error).message).toMatch(/Gift 7 was made, but the vault's record of it is not the gift Moi asked for/);
    expect((err as Error).message).toContain(pendingFile);
    expect((err as Error).message).toMatch(/take the gift back after it expires/);
    expect(existsSync(pendingFile)).toBe(true);
    expect(existsSync(path.join(t.deps.linkDir, "gift-7.txt"))).toBe(false);
    expect(t.events).not.toContain("fetch");
    expect((err as Error).message.toLowerCase()).not.toContain(key.privateKey.slice(2));
  });

  it("refuses a FINISHED swap that left no stock in the wallet on chain", async () => {
    vi.useFakeTimers();
    const t = setup({ balances: [5n, 5n] });
    const outcome = sendGift(t.deps, INPUT).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await outcome;
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toMatch(/no NVDAB arrived in your wallet on chain/);
    expect(t.calls.some((c) => c[0] === "contract-call")).toBe(false);
    expect(captured.key).toBeUndefined();
  });

  it("completes from the on-chain balance when the order list never shows the returned order id", async () => {
    const t = setup({ replies: { "market-order swap": { orderId: "1111" }, "market-order list": { total: 0, page: 1, pageSize: 20, list: [] } } });
    const result = await sendGift(t.deps, INPUT);
    expect(result.giftId).toBe(GIFT_ID);
    expect(result.txs).toEqual([APPROVE_HASH, CREATE_HASH]);
    expect(t.lines).toContain("Binance took the purchase as order 1111. Waiting for the stock to arrive in your wallet.");
    const lists = t.calls.filter((c) => c[0] === "market-order" && c[1] === "list").map((c) => c.slice(2, 4));
    expect(lists).toEqual([
      ["--orderId", "1111"],
      ["--binanceChainId", "56"],
    ]);
  });

  it("finds the order among recent ones by pair, pay amount and booking time when its id differs, and logs both ids", async () => {
    const started = Date.now();
    const order = (over: Record<string, unknown>) => ({
      orderType: "market",
      orderId: "26100800001949552112",
      chain: "56",
      fromToken: USDT,
      fromTokenQty: "5",
      toToken: NVDAB,
      toTokenActualQty: "0.0271",
      status: "FINISHED",
      txHash: SWAP_HASH,
      bookTime: bawDate(started + 5_000),
      ...over,
    });
    const list = (args: string[]) =>
      args.includes("--orderId")
        ? { total: 0, page: 1, pageSize: 20, list: [] }
        : {
            total: 3,
            page: 1,
            pageSize: 20,
            list: [
              order({ orderId: "900", fromTokenQty: "6", txHash: `0x${"01".repeat(32)}` }),
              order({ orderId: "901", bookTime: bawDate(started - 3_600_000), txHash: `0x${"02".repeat(32)}` }),
              order({}),
            ],
          };
    const t = setup({ replies: { "market-order swap": { orderId: "1111" }, "market-order list": list } });
    const result = await sendGift(t.deps, INPUT);
    expect(result.txs[0]).toBe(SWAP_HASH);
    expect(t.lines).toContain("Binance's order list shows the purchase as order 26100800001949552112, not order 1111 as the purchase reply said.");
    const recent = t.calls.find((c) => c[0] === "market-order" && c[1] === "list" && !c.includes("--orderId"))!;
    expect(Number(flag(recent, "--startTime"))).toBeGreaterThanOrEqual(started - 60_000);
    expect(Number(flag(recent, "--startTime"))).toBeLessThanOrEqual(Date.now() - 60_000);
    expect(flag(recent, "--pageSize")).toBe("20");
  });

  it("fails when the order is FAILED and no stock arrived, before any key or contract call", async () => {
    const failed = { total: 1, page: 1, pageSize: 20, list: [{ orderType: "market", orderId: "1234567890", chain: "56", fromToken: USDT, toToken: NVDAB, status: "FAILED", txHash: null }] };
    const t = setup({ balances: [0n, 0n], replies: { "market-order list": failed } });
    const err = await sendGift(t.deps, INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toBe("Binance reports the purchase failed, and no stock arrived. Nothing was locked.");
    expect(t.calls.some((c) => c[0] === "contract-call")).toBe(false);
    expect(captured.key).toBeUndefined();
  });

  it.each<[string, { ticker: string; useHeld: string }, RegExp, boolean]>([
    ["zero", { ticker: "NVDA", useHeld: "0" }, /--use-held must be a plain number of NVDAB tokens above zero/, false],
    ["a token the vault does not list", { ticker: "AAPL", useHeld: "0.01" }, /AAPL is not a stock Moi can gift/, false],
    ["less than fifty cents of stock", { ticker: "NVDA", useHeld: "0.001" }, /worth about 0\.1852 US dollars; a gift must be from 0\.5 to 100/, false],
    ["more than the wallet holds", { ticker: "NVDA", useHeld: "0.03" }, /holds 0\.0271 NVDAB, less than the 0\.03 to gift/, true],
  ])("--use-held refuses %s and never buys", async (_label, input, message, readsWallet) => {
    const t = setup({ balances: [BOUGHT] });
    const err = await sendGift(t.deps, { ...input, note: "Happy Diwali" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toMatch(message);
    expect(commands(t.calls)).toEqual(readsWallet ? ["wallet status", "wallet address", "wallet settings", "wallet left-quota"] : []);
    expect(captured.key).toBeUndefined();
  });

  it("--use-held gifts stock already held with no quote or swap, approving exactly that amount", async () => {
    // No daily trading allowance left: a gift of held stock makes no swap, so it still goes through.
    const t = setup({ balances: [BOUGHT], replies: { "wallet left-quota": leftQuota(0) } });
    const result = await sendGift(t.deps, { ticker: "NVDA", useHeld: "0.0271", note: "Happy Diwali" });
    expect(result.giftId).toBe(GIFT_ID);
    expect(result.txs).toEqual([APPROVE_HASH, CREATE_HASH]);
    expect(t.calls.some((c) => c[0] === "market-order")).toBe(false);
    const approve = t.calls.find((c) => c[0] === "contract-call" && c[1] === "preview")!;
    expect(flag(approve, "--inputData")).toBe(buildApproveVaultTx({ token: NVDAB, amount: BOUGHT, vault: VAULT }).data);
    expect(t.events[0]).toBe("fetch stocks");
  });

  it.each([
    ["less than the quote minus 1 percent", { toCoinAmount: "0.0271" }, 26_000_000_000_000_000n, "0.026 NVDAB"],
    ["less than the quote's own minimum", { toCoinAmount: "0.0271", minReceive: "0.0270" }, 26_950_000_000_000_000n, "0.02695 NVDAB"],
  ])("stops before approving the vault when %s arrived", async (_label, quote, arrived, held) => {
    const t = setup({ balances: [0n, arrived], replies: { "market-order quote": { fromCoinSymbol: "USDT", fromCoinAmount: "5", toCoinSymbol: "NVDAB", ...quote } } });
    const err = await sendGift(t.deps, INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toMatch(/Binance delivered less than it quoted/);
    expect((err as Error).message).toContain(`The ${held} is in your wallet ${OWNER}. Moi stopped before approving the vault`);
    expect(t.calls.some((c) => c[0] === "contract-call")).toBe(false);
    expect(captured.key).toBeUndefined();
  });

  it("compares a scaled bStock in shares, as baw quotes it", async () => {
    // 0.0259 tokens at a 1.05 multiplier is 0.027195 shares, above the 0.026829 floor of a 0.0271-share quote.
    const t = setup({ balances: [0n, 25_900_000_000_000_000n], uiMultiplier: 1_050_000_000_000_000_000n });
    expect((await sendGift(t.deps, INPUT)).giftId).toBe(GIFT_ID);
  });

  it("stops when the Binance App holds the approval, says what is waiting and what the sender holds, and sends nothing more", async () => {
    const held = { orderId: "order-1", status: "PENDING_CONFIRMATION", txHash: null, message: "Please confirm in the Binance App" };
    const t = setup({ replies: { "contract-call execute": held } });
    const err = await sendGift(t.deps, INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toBe(
      `Approving the Moi vault is waiting for your OK in the Binance App, so Moi stopped here and sent nothing further. You hold the 0.0271 NVDAB in your wallet ${OWNER}, and no gift was made.`,
    );
    expect(commands(t.calls).slice(-2)).toEqual(["contract-call preview", "contract-call execute"]);
    expect(t.events).not.toContain("fetch");
  });

  it("keeps the key when the App holds createGift, and moi status saves the link once the gift exists", async () => {
    let executes = 0;
    const execute = () =>
      (executes += 1) === 1
        ? { orderId: "order-1", status: "BROADCASTED", txHash: APPROVE_HASH, message: null }
        : { orderId: "order-2", status: "PENDING_CONFIRMATION", txHash: null, message: "Please confirm in the Binance App" };
    const t = setup({ replies: { "contract-call execute": execute } });
    const message = String(await sendGift(t.deps, INPUT).catch((e: unknown) => (e as Error).message));
    const key = captured.key!;
    const pendingFile = path.join(t.deps.linkDir, `pending-${key.address.toLowerCase()}.txt`);
    expect(message).toBe(
      `Locking the gift is waiting for your OK in the Binance App, so Moi stopped here and sent nothing further. ` +
        `You hold the 0.0271 NVDAB in your wallet ${OWNER} until you approve it there; then it moves into the vault as the gift. ` +
        `After you approve it, run \`npm run moi -- status\` to check the gift and save its link. The gift key is kept in ${pendingFile} until then.`,
    );
    expect(readFileSync(pendingFile, "utf8").split("\n")[1]).toBe(key.privateKey);
    expect(t.events).not.toContain("fetch");

    const before = setup({ linkDir: t.deps.linkDir });
    await resolvePendingGifts(before.deps);
    expect(before.lines).toEqual([expect.stringMatching(/still waiting for your OK in the Binance App/)]);
    expect(existsSync(pendingFile)).toBe(true);

    const after = setup({ linkDir: t.deps.linkDir, claimKeyUsed: true });
    await resolvePendingGifts(after.deps);
    const linkFile = path.join(t.deps.linkDir, "gift-7.txt");
    expect(after.lines).toEqual([`Gift 7 was made after your approval. Its link is saved in ${linkFile}. Send it to your friend.`]);
    const [linkLine, ...rest] = readFileSync(linkFile, "utf8").split("\n");
    expect(rest).toEqual([""]);
    expect(parseLink(linkLine!).claimKey).toBe(key.privateKey);
    expect(existsSync(pendingFile)).toBe(false);
    expect([message, ...before.lines, ...after.lines].join("\n").toLowerCase()).not.toContain(key.privateKey.slice(2));
  });

  it("never lets the claim key or the link reach a log line, stdout or a thrown message", async () => {
    const stdout = vi.spyOn(process.stdout, "write");
    const consoleLines = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m));
    const t = setup();
    const result = await sendGift(t.deps, INPUT);
    const link = readFileSync(result.linkFile, "utf8").trim();

    // A refusal thrown after the gift exists, with its key on disk and named in the message.
    const refused = setup({ storedClaimKey: TSLAB });
    const refusal = String(await sendGift(refused.deps, INPUT).catch((e: unknown) => (e as Error).message));
    const refusedKey = captured.key!.privateKey;

    const leaky = setup({
      createFails: () => {
        throw new Error(`node said ${captured.key!.privateKey}`);
      },
    });
    const scrubbed = String(await sendGift(leaky.deps, INPUT).catch((e: unknown) => (e as Error).message));
    const leakyKey = captured.key!.privateKey;

    const seen = [
      ...t.lines,
      ...t.questions,
      ...refused.lines,
      ...refused.questions,
      refusal,
      ...leaky.lines,
      scrubbed,
      ...stdout.mock.calls.map((c) => String(c[0])),
      ...consoleLines.flatMap((spy) => spy.mock.calls.map((c) => c.map(String).join(" "))),
    ]
      .join("\n")
      .toLowerCase();
    for (const secret of [link, parseLink(link).claimKey, refusedKey, leakyKey]) {
      expect(seen).not.toContain(secret.toLowerCase());
      expect(seen).not.toContain(secret.toLowerCase().replace(/^0x/, ""));
    }
    expect(scrubbed).toMatch(/The key was not shown anywhere/);
    expect(existsSync(path.join(leaky.deps.linkDir, "gift-7.txt"))).toBe(false);
  });

  it.each([
    [1, "market-order swap", "Stopped before buying"],
    [2, "contract-call execute", "Stopped before the approval"],
    [3, "contract-call execute", "Stopped before locking the gift"],
  ])("stops at a 'no' to question %i before the next %s", async (question, nextCall, message) => {
    const confirms = [true, true, true].map((_, i) => i + 1 !== question);
    const t = setup({ confirms });
    const err = await sendGift(t.deps, INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftCancelled);
    expect((err as Error).message).toContain(message);
    const executesBefore = question === 3 ? 1 : 0;
    const count = t.calls.filter((c) => `${c[0]} ${c[1]}` === nextCall).length;
    expect(count).toBe(nextCall === "contract-call execute" ? executesBefore : 0);
    expect(t.questions).toHaveLength(question);
    expect(t.events).not.toContain("fetch");
  });
});
