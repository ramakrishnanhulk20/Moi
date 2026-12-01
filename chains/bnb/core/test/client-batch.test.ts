// Covers client/batch.ts: the one-confirmation send, from the wallet's capabilities to the link,
// over the in-memory chain in batch-chain.ts. The wallet port mines a batch all or nothing, as an
// atomic EIP-5792 wallet does; its status replies are scripted per test. Not covered here: a real
// wallet's wallet_sendCalls and wallet_getCallsStatus (the page's adapter is the next step), a real
// router's calldata, and a mainnet run (a separate live run, not part of this suite, simulates
// one, read only).
import { decodeFunctionData, formatUnits, getAddress, keccak256, toHex, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { batchAllowed, checkBatchCalls, sendGiftBatch, type BatchCall, type BatchOutcome, type BatchStep, type BatchWallet } from "../src/client/batch.ts";
import { SendGiftError, type SendGiftDeps } from "../src/client/send.ts";
import { EXPECTED_ROUTER } from "../src/checks.ts";
import { buildCreateGiftTx } from "../src/create.ts";
import { giftVaultAbi } from "../src/generated/giftVaultAbi.ts";
import { claimKeyMatches, openNote, parseLink, signKeyProof } from "../src/gift.ts";
import {
  allowanceIn,
  apply,
  approveData,
  balanceIn,
  createLedger,
  setAllowance,
  setBalance,
  simulateOn,
  STOCK,
  swapData,
  USDT,
  VAULT,
  type Log,
  type Market,
} from "./batch-chain.ts";

const ORIGIN = "https://moi.example";
const OTHER = getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
const E18 = 10n ** 18n;
const GIFT_USDT = 5n * E18;
const EXPECTED_OUT = 26_000_000_000_000_000n;
const G = (EXPECTED_OUT * 9_900n) / 10_000n;
const START_MS = 1_800_000_000_000;
const NOTE = "Happy birthday, from me";
const SWAP = swapData(GIFT_USDT);
const SUPPORTED = { "0x38": { atomic: { status: "supported" } } };

const stringify = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

type Receipt = { status: "success" | "reverted"; transactionHash: Hex; blockNumber: bigint; logs: Log[] };
type StatusReply = Record<string, unknown>;

function createWorld(opts: { routerAllowance?: bigint; stockHeld?: bigint; capabilities?: () => Promise<unknown>; quote?: (body: Record<string, unknown>) => { status: number; body: unknown } | undefined } = {}) {
  let now = START_MS;
  const sleeps: number[] = [];
  const ledger = createLedger();
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = account.address;
  setBalance(ledger, USDT, wallet, 10n * E18);
  if (opts.routerAllowance !== undefined) setAllowance(ledger, USDT, wallet, EXPECTED_ROUTER, opts.routerAllowance);
  if (opts.stockHeld !== undefined) setBalance(ledger, STOCK, wallet, opts.stockHeld);

  const markets: { sim: Market; mine: Market } = { sim: { deliver: EXPECTED_OUT }, mine: { deliver: EXPECTED_OUT } };
  const node = { refuseSimulation: false, simulations: [] as unknown[], reads: [] as unknown[] };
  const receipts = new Map<Hex, Receipt>();
  let block = 100n;

  const client = {
    getChainId: async () => 56,
    getBlock: async () => ({ timestamp: BigInt(Math.floor(now / 1000)), number: block }),
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      node.reads.push({ address, functionName, args });
      const at = getAddress(address);
      switch (functionName) {
        case "listedTokens":
          return [STOCK];
        case "decimals":
          return 18;
        case "symbol":
          return at === STOCK ? "NVDAB" : "USDT";
        case "uiMultiplier":
          if (at === STOCK) return E18;
          throw new Error("no uiMultiplier");
        case "balanceOf":
          return balanceIn(ledger, at, args![0] as Address);
        case "allowance":
          return allowanceIn(ledger, at, args![0] as Address, args![1] as Address);
        case "getGift": {
          const gift = ledger.gifts.get(args![0] as bigint);
          return gift ?? { token: VAULT, sender: VAULT, claimKey: VAULT, expiry: 0n, state: 0, amount: 0n, sealedNote: "0x" };
        }
        default:
          throw new Error(`unexpected read ${functionName}`);
      }
    },
    simulateCalls: async ({ account: from, calls }: { account: Address; calls: { to: Address; data: Hex }[] }) => {
      node.simulations.push(calls);
      if (node.refuseSimulation) throw Object.assign(new Error("the method eth_simulateV1 does not exist/is not available"), { code: -32601 });
      const applied = await simulateOn(ledger, from, calls, markets.sim);
      return { results: applied.map((a) => ({ status: a.ok ? "success" : "failure", data: a.returnData, gasUsed: a.gasUsed, logs: a.logs })) };
    },
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const receipt = receipts.get(hash);
      if (receipt === undefined) throw new Error("receipt not found");
      return receipt;
    },
  };

  // An atomic wallet: the batch is mined as one transaction that reverts whole if any call fails.
  const port = {
    sendError: null as unknown,
    statusAs: null as null | ((reply: StatusReply) => unknown),
    sent: [] as (readonly BatchCall[])[],
    statusCalls: 0,
  };
  const batches = new Map<string, Receipt>();
  const batchWallet: BatchWallet = {
    capabilities: opts.capabilities ?? (async () => SUPPORTED),
    sendCalls: async (calls) => {
      port.sent.push(calls);
      if (port.sendError !== null) throw port.sendError;
      block += 1n;
      const trial = structuredClone(ledger);
      const logs: Log[] = [];
      let ok = true;
      for (const call of calls) {
        const result = await apply(trial, wallet, call, markets.mine);
        ok &&= result.ok;
        logs.push(...result.logs);
      }
      if (ok) Object.assign(ledger, trial);
      const transactionHash = keccak256(toHex(`batch-${block}`));
      const receipt: Receipt = { status: ok ? "success" : "reverted", transactionHash, blockNumber: block, logs: ok ? logs : [] };
      receipts.set(transactionHash, receipt);
      const id = `0x${"ab".repeat(31)}${block.toString(16).padStart(2, "0")}`;
      batches.set(id, receipt);
      return { id };
    },
    callsStatus: async (id) => {
      port.statusCalls += 1;
      const receipt = batches.get(id)!;
      const reply: StatusReply = {
        version: "2.0.0",
        id,
        chainId: "0x38",
        status: receipt.status === "success" ? 200 : 500,
        atomic: true,
        receipts: [{ transactionHash: receipt.transactionHash, status: receipt.status === "success" ? "0x1" : "0x0", logs: receipt.logs, blockNumber: toHex(receipt.blockNumber) }],
      };
      return port.statusAs === null ? reply : port.statusAs(reply);
    },
  };

  const requests: { url: string; body: string | null }[] = [];
  const fetchFake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? init.body : null;
    requests.push({ url: url.href, body });
    if (url.pathname !== "/api/quote") return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
    const asked = JSON.parse(body ?? "{}") as Record<string, unknown>;
    const scripted = opts.quote?.(asked);
    if (scripted !== undefined) return new Response(JSON.stringify(scripted.body), { status: scripted.status });
    const short = allowanceIn(ledger, USDT, getAddress(asked.wallet as string), EXPECTED_ROUTER) < GIFT_USDT;
    return new Response(JSON.stringify(short ? batchQuote() : swapQuote()), { status: 200 });
  };

  const signerCalls: string[] = [];
  const deps: SendGiftDeps & { wallet: BatchWallet } = {
    fetch: fetchFake,
    origin: ORIGIN,
    vault: VAULT,
    publicClient: client as unknown as PublicClient,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    signer: {
      address: wallet,
      signTypedData: async () => {
        signerCalls.push("signTypedData");
        return "0x";
      },
      signMessage: async () => {
        signerCalls.push("signMessage");
        return "0x";
      },
      sendTransaction: async () => {
        signerCalls.push("sendTransaction");
        throw new Error("the batch path never sends a single transaction");
      },
    },
    wallet: batchWallet,
  };
  return { deps, ledger, wallet, markets, node, port, requests, sleeps, signerCalls, receipts };
}

const common = { stock: STOCK, usdAmount: "5", expectedOut: EXPECTED_OUT.toString(), minOut: G.toString(), priceUsd: "190.5" };
function batchQuote(patch: Record<string, unknown> = {}) {
  return { ok: true, step: "batch", ...common, approveTx: { to: USDT, data: approveData(EXPECTED_ROUTER, GIFT_USDT), value: "0" }, swapTx: { to: EXPECTED_ROUTER, data: SWAP, value: "0" }, ...patch };
}
function swapQuote(patch: Record<string, unknown> = {}) {
  return { ok: true, step: "swap", ...common, swapTx: { to: EXPECTED_ROUTER, data: SWAP, value: "0" }, vaultApproveTx: { to: STOCK, data: approveData(VAULT, G), value: "0" }, ...patch };
}

async function collect(gen: AsyncGenerator<BatchStep, BatchOutcome, void>) {
  const steps: BatchStep[] = [];
  let error: SendGiftError | null = null;
  let result: BatchOutcome | null = null;
  try {
    for (;;) {
      const next = await gen.next();
      if (next.done) {
        result = next.value;
        break;
      }
      steps.push(next.value);
    }
  } catch (err) {
    if (!(err instanceof SendGiftError)) throw err;
    error = err;
  }
  return { steps, kinds: steps.map((s) => s.kind), error, result };
}

const gift = (input: Partial<{ usdAmount: string; note: string; expiryDays: number }> = {}) => ({ stock: STOCK, usdAmount: "5", note: NOTE, ...input });
const stepOf = <K extends BatchStep["kind"]>(steps: BatchStep[], kind: K) => steps.find((s) => s.kind === kind) as Extract<BatchStep, { kind: K }>;

describe("sendGiftBatch", () => {
  it("makes the gift in one wallet request: key-pending before the batch, then a link to exactly G, with the rest left with the sender", async () => {
    const w = createWorld();
    const run = await collect(sendGiftBatch(w.deps, gift({ expiryDays: 7 })));
    expect(run.error).toBeNull();
    expect(run.kinds).toEqual(["quote", "key-pending", "batch", "batch-sent", "link-ready", "done"]);
    const ready = stepOf(run.steps, "link-ready");
    expect(run.result).toEqual({ kind: "made", giftId: 1n, link: ready.link });
    expect(stepOf(run.steps, "done")).toEqual({ kind: "done", giftId: 1n, link: ready.link });

    // The wallet got exactly the calls the batch step showed, approval included, and nothing else.
    const shown = stepOf(run.steps, "batch");
    expect(w.port.sent).toEqual([shown.calls]);
    expect(w.port.sent[0]).toBe(shown.calls);
    expect(Object.isFrozen(shown.calls) && shown.calls.every((c) => Object.isFrozen(c))).toBe(true);
    expect(shown.calls.map((c) => [c.to, c.data.slice(0, 10), c.value])).toEqual([
      [USDT, "0x095ea7b3", 0n],
      [EXPECTED_ROUTER, SWAP.slice(0, 10), 0n],
      [STOCK, "0x095ea7b3", 0n],
      [VAULT, shown.calls[3]!.data.slice(0, 10), 0n],
    ]);
    expect(shown.calls[0]!.data).toBe(approveData(EXPECTED_ROUTER, GIFT_USDT));
    expect(shown.calls[1]!.data).toBe(SWAP);
    expect(shown.calls[2]!.data).toBe(approveData(VAULT, G));
    const create = decodeFunctionData({ abi: giftVaultAbi, data: shown.calls[3]!.data });
    expect((create.args as unknown as [Address, bigint])[1]).toBe(G);
    expect(shown.allow).toEqual([
      { amount: "5", symbol: "USDT" },
      { amount: formatUnits(G, 18), symbol: "NVDAB" },
    ]);
    expect(w.signerCalls).toEqual([]);

    // The vault holds exactly G; the up to 1 percent above it stays with the sender.
    const link = parseLink(ready.link);
    expect(link).toMatchObject({ origin: ORIGIN, giftId: 1n });
    const stored = w.ledger.gifts.get(1n)!;
    expect(stored).toMatchObject({ token: STOCK, sender: w.wallet, amount: G, state: 1 });
    expect(claimKeyMatches(link.claimKey, stored.claimKey)).toBe(true);
    expect(await openNote(link.claimKey, stored.sealedNote)).toBe(NOTE);
    expect(balanceIn(w.ledger, STOCK, w.wallet)).toBe(EXPECTED_OUT - G);
    expect(allowanceIn(w.ledger, STOCK, w.wallet, VAULT)).toBe(0n);

    const pending = stepOf(run.steps, "key-pending").pending;
    expect(pending).toEqual({ senderAddress: w.wallet, claimKey: link.claimKey, sealedNote: stored.sealedNote, createdAt: START_MS / 1000, landsBefore: Number(stored.expiry) - 3_600 });
    // The quote asked for the batch, and the simulation ran before the wallet was asked.
    expect(JSON.parse(w.requests[0]!.body!)).toEqual({ stock: STOCK, usdAmount: "5", wallet: w.wallet, batch: true });
    expect(w.node.simulations).toHaveLength(1);

    // C12: the claim key is in no request, no node read, no simulation and no call the wallet got.
    const bare = link.claimKey.slice(2);
    expect(stringify([w.requests, w.node.reads, w.node.simulations, w.port.sent]).toLowerCase()).not.toContain(bare);
  });

  it("leaves the USDT approval out when the router allowance already covers the gift", async () => {
    const w = createWorld({ routerAllowance: GIFT_USDT });
    const run = await collect(sendGiftBatch(w.deps, gift()));
    expect(run.error).toBeNull();
    expect(run.result).toMatchObject({ kind: "made", giftId: 1n });
    const shown = stepOf(run.steps, "batch");
    expect(shown.calls.map((c) => c.to)).toEqual([EXPECTED_ROUTER, STOCK, VAULT]);
    expect(shown.allow).toEqual([{ amount: formatUnits(G, 18), symbol: "NVDAB" }]);
    expect(w.ledger.gifts.get(1n)).toMatchObject({ amount: G });
  });

  it("returns plain no_batch, before any quote, when the capabilities call fails or does not offer an atomic batch on chain 56", async () => {
    const answers: (() => Promise<unknown>)[] = [
      async () => {
        throw new Error("wallet_getCapabilities is not supported");
      },
      async () => ({ "0x38": { atomic: { status: "unsupported" } } }),
      async () => ({ "0x1": { atomic: { status: "supported" } } }),
      async () => "supported",
    ];
    for (const capabilities of answers) {
      const w = createWorld({ capabilities });
      const run = await collect(sendGiftBatch(w.deps, gift()));
      expect(run.error).toBeNull();
      expect(run.result).toEqual({ kind: "plain", reason: "no_batch" });
      expect(run.steps).toEqual([]);
      expect(w.requests).toHaveLength(0);
    }
  });

  it("returns plain holds_stock when the sender already holds the stock, before any key is made (C54)", async () => {
    const w = createWorld({ stockHeld: 1n });
    const run = await collect(sendGiftBatch(w.deps, gift()));
    expect(run.result).toEqual({ kind: "plain", reason: "holds_stock" });
    expect(run.kinds).toEqual(["quote"]);
    expect(w.port.sent).toHaveLength(0);
  });

  it("returns plain simulation_failed when the simulated swap delivers less than G, and never asks the wallet", async () => {
    const w = createWorld();
    w.markets.sim.deliver = G - 1n;
    const run = await collect(sendGiftBatch(w.deps, gift()));
    expect(run.result).toEqual({ kind: "plain", reason: "simulation_failed" });
    expect(run.kinds).toEqual(["quote", "key-pending"]);
    expect(w.port.sent).toHaveLength(0);
    expect(w.ledger.gifts.size).toBe(0);
  });

  it("returns plain simulation_unavailable when the node refuses eth_simulateV1, or the server could only offer the approval", async () => {
    const refused = createWorld();
    refused.node.refuseSimulation = true;
    const a = await collect(sendGiftBatch(refused.deps, gift()));
    expect(a.result).toEqual({ kind: "plain", reason: "simulation_unavailable" });
    expect(refused.port.sent).toHaveLength(0);

    const approveOnly = createWorld({ quote: () => ({ status: 200, body: { ok: true, step: "approve", approveTx: { to: USDT, data: approveData(EXPECTED_ROUTER, GIFT_USDT), value: "0" } } }) });
    const b = await collect(sendGiftBatch(approveOnly.deps, gift()));
    expect(b.result).toEqual({ kind: "plain", reason: "simulation_unavailable" });
    expect(b.kinds).toEqual(["quote"]);
  });

  it("stops before the wallet when the call list would target the sender's own address (C53)", async () => {
    const w = createWorld();
    const run = await collect(sendGiftBatch({ ...w.deps, vault: w.wallet }, gift()));
    expect(run.error).toMatchObject({ code: "quote_refused", giftId: null, stillHeld: "Nothing was spent." });
    expect(run.kinds).toEqual(["quote", "key-pending"]);
    expect(w.port.sent).toHaveLength(0);
    expect(w.node.simulations).toHaveLength(0);
  });

  it("refuses a quote that breaks the call rules before any key is made", async () => {
    const bad = [
      batchQuote({ approveTx: { to: USDT, data: approveData(EXPECTED_ROUTER, GIFT_USDT + 1n), value: "0" } }),
      batchQuote({ approveTx: { to: USDT, data: approveData(OTHER, GIFT_USDT), value: "0" } }),
      batchQuote({ swapTx: { to: OTHER, data: SWAP, value: "0" } }),
      batchQuote({ swapTx: { to: EXPECTED_ROUTER, data: SWAP, value: "1" } }),
      batchQuote({ minOut: (G - 1n).toString() }),
      batchQuote({ stock: OTHER }),
      batchQuote({ extra: "field" }),
      // A swap answer while the allowance is short would leave the approval out of the batch.
      swapQuote(),
    ];
    for (const body of bad) {
      const w = createWorld({ quote: () => ({ status: 200, body }) });
      const run = await collect(sendGiftBatch(w.deps, gift()));
      expect(run.error?.code).toBe("quote_refused");
      expect(run.kinds).toEqual(["quote"]);
      expect(w.port.sent).toHaveLength(0);
    }
  });

  it("throws declined on a wallet rejection, saying the USDT is still held and the key stays", async () => {
    const w = createWorld();
    w.port.sendError = { code: 4001, message: "User rejected the request." };
    const run = await collect(sendGiftBatch(w.deps, gift()));
    expect(run.error).toMatchObject({ code: "declined", giftId: null });
    expect(run.error!.stillHeld).toBe("Your 5 USDT is still in your wallet. The saved gift key stays until the chain shows it made no gift.");
    expect(run.kinds).toEqual(["quote", "key-pending", "batch"]);
  });

  it("returns plain nothing_sent for an EIP-5792 code meaning nothing was sent, wrapped or not (C59)", async () => {
    for (const sendError of [{ code: 5760, message: "Atomicity not supported" }, new Error("wrapped", { cause: { code: 5750, message: "Upgrade rejected" } })]) {
      const w = createWorld();
      w.port.sendError = sendError;
      const run = await collect(sendGiftBatch(w.deps, gift()));
      expect(run.error).toBeNull();
      expect(run.result).toEqual({ kind: "plain", reason: "nothing_sent" });
      expect(run.kinds).toEqual(["quote", "key-pending", "batch"]);
    }
  });

  it("throws batch_unproven, keeping the key, for any other wallet error", async () => {
    for (const sendError of [{ code: -32603, message: "Internal error" }, new Error("connection lost"), { code: 5740, message: "Batch too large" }]) {
      const w = createWorld();
      w.port.sendError = sendError;
      const run = await collect(sendGiftBatch(w.deps, gift()));
      expect(run.error?.code).toBe("batch_unproven");
      expect(run.error!.stillHeld).toContain("Keep the saved gift key and check Your gifts");
      expect(run.kinds).not.toContain("link-ready");
    }
  });

  it("never yields link-ready for success with no receipt, two receipts, atomic false, another chain or a pending report past 2 minutes (C57)", async () => {
    const tampers: ((r: StatusReply) => unknown)[] = [
      (r) => ({ ...r, receipts: [] }),
      (r) => ({ ...r, receipts: undefined }),
      (r) => ({ ...r, receipts: [...(r.receipts as unknown[]), ...(r.receipts as unknown[])] }),
      (r) => ({ ...r, atomic: false }),
      (r) => ({ ...r, chainId: "0x1" }),
      (r) => ({ ...r, status: 500 }),
      (r) => ({ ...r, receipts: [{ transactionHash: "0x1234" }] }),
    ];
    for (const statusAs of tampers) {
      const w = createWorld();
      w.port.statusAs = statusAs;
      const run = await collect(sendGiftBatch(w.deps, gift()));
      expect(run.error?.code).toBe("batch_unproven");
      expect(run.error!.stillHeld).toContain("Keep the saved gift key");
      expect(run.kinds).toEqual(["quote", "key-pending", "batch", "batch-sent"]);
    }

    const slow = createWorld();
    slow.port.statusAs = (r) => ({ ...r, status: 100, receipts: undefined });
    const run = await collect(sendGiftBatch(slow.deps, gift()));
    expect(run.error?.code).toBe("batch_unproven");
    expect(run.error!.message).toContain("after 2 minutes");
    expect(new Set(slow.sleeps)).toEqual(new Set([1_500]));
    expect(slow.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(120_000);
    expect(slow.port.statusCalls).toBeGreaterThan(70);
  });

  it("never yields link-ready when Moi's node shows no such receipt, or a GiftCreated from another emitter, or a vault record that differs (C56)", async () => {
    const unknownHash = createWorld();
    unknownHash.port.statusAs = (r) => ({ ...r, receipts: [{ transactionHash: keccak256(toHex("never mined")) }] });
    const a = await collect(sendGiftBatch(unknownHash.deps, gift()));
    expect(a.error?.code).toBe("batch_unproven");

    const lookalike = createWorld();
    lookalike.markets.mine.giftCreatedBy = OTHER;
    const b = await collect(sendGiftBatch(lookalike.deps, gift()));
    expect(b.error?.code).toBe("batch_unproven");
    expect(b.error!.giftId).toBeNull();
    expect(b.kinds).not.toContain("link-ready");

    const changed = createWorld();
    changed.port.statusAs = (r) => {
      const made = changed.ledger.gifts.get(1n)!;
      changed.ledger.gifts.set(1n, { ...made, state: 3 });
      return r;
    };
    const c = await collect(sendGiftBatch(changed.deps, gift()));
    expect(c.error).toMatchObject({ code: "batch_unproven", giftId: 1n });
    expect(c.kinds).not.toContain("link-ready");
  });

  it("refuses bad input before asking the wallet anything", async () => {
    for (const input of [gift({ usdAmount: "100.01" }), gift({ usdAmount: "11" }), gift({ expiryDays: 0 }), gift({ note: "x".repeat(484) })]) {
      const w = createWorld();
      const asked: string[] = [];
      const run = await collect(sendGiftBatch({ ...w.deps, wallet: { ...w.deps.wallet, capabilities: async () => (asked.push("capabilities"), SUPPORTED) } }, input));
      expect(run.error?.code).toBe("bad_input");
      expect(asked).toEqual([]);
      expect(w.requests).toHaveLength(0);
    }
  });
});

describe("batchAllowed", () => {
  it("reads chain 56 under 56, 0x38 and eip155:56, with atomic status supported or ready", () => {
    expect(batchAllowed({ 56: { atomic: { status: "supported" } } })).toBe(true);
    expect(batchAllowed({ "0x38": { atomic: { status: "ready" } } })).toBe(true);
    expect(batchAllowed({ "eip155:56": { atomic: { status: "supported" } } })).toBe(true);
    expect(batchAllowed({ "0x38": { atomic: { status: "supported" } }, "0x1": { atomic: { status: "unsupported" } } })).toBe(true);
  });

  it("is false for any other status, shape, chain, or two entries for chain 56", () => {
    const no: unknown[] = [
      null,
      "0x38",
      [],
      {},
      { "0x38": { atomic: { status: "unsupported" } } },
      { "0x38": { atomic: { status: "Supported" } } },
      { "0x38": { atomicBatch: { supported: true } } },
      { "0x38": { atomic: { supported: true } } },
      { "0x61": { atomic: { status: "supported" } } },
      { "0x0": { atomic: { status: "supported" } } },
      { "0x38": { atomic: { status: "supported" } }, 56: { atomic: { status: "supported" } } },
      { "0x38 ": { atomic: { status: "supported" } } },
      { "eip155:0x38": { atomic: { status: "supported" } } },
    ];
    for (const reply of no) expect(batchAllowed(reply)).toBe(false);
    const throwing = { get "0x38"() {
      throw new Error("boom");
    } };
    expect(batchAllowed(throwing)).toBe(false);
  });
});

describe("checkBatchCalls", () => {
  const wallet = getAddress("0x96e854abddc5c618ca843956d1303017b586ab75");
  const claimKey = privateKeyToAccount(generatePrivateKey()).address;

  async function list(amount = G, key: Address = claimKey) {
    const proof = await signKeyProof(generatePrivateKey(), VAULT, 56, wallet);
    const create = buildCreateGiftTx({ vault: VAULT, token: STOCK, amount, claimKeyAddress: key, expiry: 1_800_000_000n + 86_400n, sealedNote: "0x", keyProof: proof, nowSeconds: 1_800_000_000n });
    const calls: BatchCall[] = [
      { to: USDT, data: approveData(EXPECTED_ROUTER, GIFT_USDT), value: 0n },
      { to: EXPECTED_ROUTER, data: SWAP, value: 0n },
      { to: STOCK, data: approveData(VAULT, G), value: 0n },
      { to: VAULT, data: create.data, value: 0n },
    ];
    return calls;
  }
  const expectList = { wallet, vault: VAULT, stock: STOCK, usdtAmount: GIFT_USDT, approveUsdt: true, gift: G, claimKeyAddress: claimKey };

  it("passes the exact list, with and without the USDT approval", async () => {
    const calls = await list();
    expect(checkBatchCalls(calls, expectList)).toBe(true);
    expect(checkBatchCalls(calls.slice(1), { ...expectList, approveUsdt: false })).toBe(true);
  });

  it("fails a reordered, longer or shorter list, a changed amount or key, a call with value, and a call to the sender", async () => {
    const calls = await list();
    const [approve, swap, vaultApprove, create] = calls as [BatchCall, BatchCall, BatchCall, BatchCall];
    const cases: BatchCall[][] = [
      [swap, approve, vaultApprove, create],
      [...calls, swap],
      calls.slice(1),
      [approve, swap, { ...vaultApprove, data: approveData(VAULT, G + 1n) }, create],
      [approve, swap, vaultApprove, (await list(G + 1n))[3]!],
      [approve, swap, vaultApprove, (await list(G, OTHER))[3]!],
      [approve, swap, vaultApprove, { ...create, data: `${create.data}00` as Hex }],
      [approve, { ...swap, value: 1n as unknown as 0n }, vaultApprove, create],
      [approve, { ...swap, to: wallet }, vaultApprove, create],
      [{ ...approve, data: approveData(EXPECTED_ROUTER, GIFT_USDT * 2n) }, swap, vaultApprove, create],
    ];
    for (const bad of cases) expect(checkBatchCalls(bad, expectList)).toBe(false);
    expect(checkBatchCalls(calls, { ...expectList, vault: wallet })).toBe(false);
  });
});
