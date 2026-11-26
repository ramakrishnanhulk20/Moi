// Covers batchSim.ts: reading an eth_simulateV1 answer in the shape bsc-dataseed.bnbchain.org sent
// on 26 Nov 2026, and proving a purchase (proveBuy) and a whole one-confirmation gift (proveBatch)
// from it. Not covered here: a real node running the real router and vault (the live run in
// scratchpad/bnb-batch/simulate-live.ts does that), and anything that changes between the
// simulation and inclusion.
import { encodeEventTopics, erc20Abi, getAddress, maxUint256, numberToHex, type Address, type Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { batchReads, proveBatch, proveBuy, simulateBatch, SIMULATION_TIMEOUT_MS, type SimCall, type SimulatedBatch } from "../src/batchSim.ts";
import { EXPECTED_ROUTER } from "../src/checks.ts";
import { buildApproveVaultTx, buildCreateGiftTx } from "../src/create.ts";
import { newClaimKey, signKeyProof } from "../src/gift.ts";
import {
  approvalLog,
  approveData,
  createLedger,
  ledgerAnswer,
  setAllowance,
  setBalance,
  simulatingClient,
  STOCK,
  swapData,
  USDT,
  VAULT,
  type Log,
  type Market,
} from "./batch-chain.ts";

const WALLET = getAddress("0x96e854abddc5c618ca843956d1303017b586ab75");
const OTHER = getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
const TSLAB = getAddress("0x16cd4fe7e8880ecc3ba222795229e20489fc2c76");
const E18 = 10n ** 18n;
const PAY = 5n * E18;
const EXPECTED_OUT = 26_000_000_000_000_000n;
const G = (EXPECTED_OUT * 9_900n) / 10_000n;
const NOW = 1_800_000_000n;

afterEach(() => {
  vi.useRealTimers();
});

function ledger(opts: { usdt?: bigint; stock?: bigint; routerAllowance?: bigint } = {}) {
  const l = createLedger();
  setBalance(l, USDT, WALLET, opts.usdt ?? 10n * E18);
  if (opts.stock !== undefined) setBalance(l, STOCK, WALLET, opts.stock);
  if (opts.routerAllowance !== undefined) setAllowance(l, USDT, WALLET, EXPECTED_ROUTER, opts.routerAllowance);
  return l;
}

async function giftCalls(opts: { approveUsdt?: boolean; vaultAsk?: bigint } = {}) {
  const key = newClaimKey();
  const keyProof = await signKeyProof(key.privateKey, VAULT, 56, WALLET);
  const create = buildCreateGiftTx({ vault: VAULT, token: STOCK, amount: G, claimKeyAddress: key.address, expiry: NOW + 30n * 86_400n, sealedNote: "0x", keyProof, nowSeconds: NOW });
  const calls: SimCall[] = [
    ...(opts.approveUsdt === false ? [] : [{ to: USDT, data: approveData(EXPECTED_ROUTER, PAY) }]),
    { to: EXPECTED_ROUTER, data: swapData(PAY) },
    { to: STOCK, data: buildApproveVaultTx({ token: STOCK, amount: opts.vaultAsk ?? G, vault: VAULT }).data },
    { to: VAULT, data: create.data },
  ];
  return { key, calls };
}

const reads = () => batchReads({ wallet: WALLET, stock: STOCK, vault: VAULT });
const want = (claimKeyAddress: Address) => ({ wallet: WALLET, usdtAmount: PAY, stock: STOCK, gift: G, vault: VAULT, claimKeyAddress });

async function simulateGift(l: ReturnType<typeof ledger>, market: Market, opts: Parameters<typeof giftCalls>[0] = {}) {
  const { key, calls } = await giftCalls(opts);
  const { client } = simulatingClient(ledgerAnswer(l, market));
  const sim = await simulateBatch(client, WALLET, [...reads(), ...calls, ...reads()]);
  return { key, sim: sim! };
}

async function simulateBuy(l: ReturnType<typeof ledger>, market: Market, approve: Hex = approveData(EXPECTED_ROUTER, PAY)) {
  const { client } = simulatingClient(ledgerAnswer(l, market));
  return (await simulateBatch(client, WALLET, [
    { to: USDT, data: approve },
    { to: EXPECTED_ROUTER, data: swapData(PAY) },
  ]))!;
}

const transfer = (token: Address, from: Address, to: Address, amount: bigint): Log => ({
  address: token,
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }) as Hex[],
  data: numberToHex(amount, { size: 32 }),
});

describe("simulateBatch", () => {
  it("reads every call's status, return data, gas and logs in order, from one eth_simulateV1 on latest with validation off and no overrides", async () => {
    const l = ledger();
    const { key, calls } = await giftCalls();
    const { client, requests } = simulatingClient(ledgerAnswer(l, { deliver: EXPECTED_OUT }));
    const sim = await simulateBatch(client, WALLET, calls);
    expect(sim).not.toBeNull();
    expect(sim!.from).toBe(WALLET);
    expect(sim!.calls.map((c) => [c.to, c.status, c.gasUsed])).toEqual([
      [USDT, "success", 46_000n],
      [EXPECTED_ROUTER, "success", 310_000n],
      [STOCK, "success", 46_000n],
      [VAULT, "success", 233_000n],
    ]);
    // Log addresses come back checksummed, whatever case the node used.
    expect(sim!.calls[3]!.logs.map((log) => log.address)).toEqual([STOCK, VAULT]);
    expect(key.address).toMatch(/^0x/);

    const asked = requests.filter((r) => r.method === "eth_simulateV1");
    expect(asked).toHaveLength(1);
    const [body, block] = asked[0]!.params as [{ blockStateCalls: { calls: { from: string }[]; stateOverrides?: unknown }[]; validation: boolean }, string];
    expect(block).toBe("latest");
    expect(body.validation).toBe(false);
    expect(body.blockStateCalls).toHaveLength(1);
    expect(body.blockStateCalls[0]!.stateOverrides).toBeUndefined();
    expect(body.blockStateCalls[0]!.calls.slice(0, -1).every((c) => getAddress(c.from) === WALLET)).toBe(true);
  });

  it("returns a reverted call as status failure, not as null", async () => {
    // No USDT approval and no allowance: the swap reverts, and the node still answers.
    const { client } = simulatingClient(ledgerAnswer(ledger(), { deliver: EXPECTED_OUT }));
    const sim = await simulateBatch(client, WALLET, [{ to: EXPECTED_ROUTER, data: swapData(PAY) }]);
    expect(sim!.calls.map((c) => c.status)).toEqual(["failure"]);
  });

  it("returns null when the node refuses the method, reports another chain, or answers the wrong number of results or a malformed log", async () => {
    const calls: SimCall[] = [{ to: USDT, data: approveData(EXPECTED_ROUTER, PAY) }];
    const refusing = simulatingClient(async () => {
      throw Object.assign(new Error("the method eth_simulateV1 does not exist/is not available"), { code: -32601 });
    });
    expect(await simulateBatch(refusing.client, WALLET, calls)).toBeNull();

    const otherChain = simulatingClient(ledgerAnswer(ledger(), { deliver: EXPECTED_OUT }), { chainId: 97 });
    expect(await simulateBatch(otherChain.client, WALLET, calls)).toBeNull();
    expect(otherChain.requests.some((r) => r.method === "eth_simulateV1")).toBe(false);

    const short = simulatingClient(async () => []);
    expect(await simulateBatch(short.client, WALLET, calls)).toBeNull();

    const badLog = simulatingClient(async () => [{ returnData: "0x", gasUsed: "0x1", status: "0x1", logs: [{ address: "0x12", topics: [], data: "0x" }] }]);
    expect(await simulateBatch(badLog.client, WALLET, calls)).toBeNull();
  });

  it("returns null when the node takes longer than 5 seconds", async () => {
    vi.useFakeTimers();
    const { client } = simulatingClient(async () => [], { hang: true });
    const run = simulateBatch(client, WALLET, [{ to: USDT, data: approveData(EXPECTED_ROUTER, PAY) }]);
    await vi.advanceTimersByTimeAsync(SIMULATION_TIMEOUT_MS);
    expect(await run).toBeNull();
  });

  it("refuses no calls, more than 16 calls and malformed calldata without asking the node", async () => {
    const { client, requests } = simulatingClient(async () => []);
    expect(await simulateBatch(client, WALLET, [])).toBeNull();
    expect(await simulateBatch(client, WALLET, Array.from({ length: 17 }, () => ({ to: USDT, data: "0x" as Hex })))).toBeNull();
    expect(await simulateBatch(client, WALLET, [{ to: USDT, data: "0x123" as Hex }])).toBeNull();
    expect(requests).toHaveLength(0);
  });
});

describe("proveBuy", () => {
  const buy = { wallet: WALLET, usdtAmount: PAY, stock: STOCK, minOut: G };

  it("passes the server's approval and swap when exactly the USDT leaves and at least minOut arrives", async () => {
    expect(proveBuy(await simulateBuy(ledger(), { deliver: EXPECTED_OUT }), buy)).toBe(true);
    expect(proveBuy(await simulateBuy(ledger(), { deliver: G }), buy)).toBe(true);
  });

  it("fails a short delivery and a swap that reverted", async () => {
    expect(proveBuy(await simulateBuy(ledger(), { deliver: G - 1n }), buy)).toBe(false);
    expect(proveBuy(await simulateBuy(ledger({ usdt: PAY - 1n }), { deliver: EXPECTED_OUT }), buy)).toBe(false);
  });

  it("fails an extra approval, a USDT approval above the amount, and another token leaving the wallet", async () => {
    const extraApproval = { deliver: EXPECTED_OUT, extraSwapLogs: (from: Address) => [approvalLog(TSLAB, from, OTHER, 1n)] };
    expect(proveBuy(await simulateBuy(ledger(), extraApproval), buy)).toBe(false);
    expect(proveBuy(await simulateBuy(ledger(), { deliver: EXPECTED_OUT }, approveData(EXPECTED_ROUTER, PAY + 1n)), buy)).toBe(false);
    const drains = { deliver: EXPECTED_OUT, extraSwapLogs: (from: Address) => [transfer(TSLAB, from, OTHER, 1n)] };
    expect(proveBuy(await simulateBuy(ledger(), drains), buy)).toBe(false);
  });

  it("fails an NFT or malformed Transfer that names the wallet, because it cannot be counted", async () => {
    const nft: Log = { ...transfer(TSLAB, WALLET, OTHER, 0n), topics: [...transfer(TSLAB, WALLET, OTHER, 0n).topics, numberToHex(7n, { size: 32 })], data: "0x" };
    expect(proveBuy(await simulateBuy(ledger(), { deliver: EXPECTED_OUT, extraSwapLogs: () => [nft] }), buy)).toBe(false);
  });

  it("fails a simulation run from another sender", async () => {
    const sim = await simulateBuy(ledger(), { deliver: EXPECTED_OUT });
    expect(proveBuy({ ...sim, from: OTHER } as SimulatedBatch, buy)).toBe(false);
  });
});

describe("proveBatch", () => {
  it("passes the whole batch with its USDT approval, and with none when an older unlimited router allowance is spent", async () => {
    const first = await simulateGift(ledger(), { deliver: EXPECTED_OUT });
    expect(proveBatch(first.sim, want(first.key.address))).toBe(true);

    // Binance-Peg USDT announces the spend with an Approval for what is left of the unlimited
    // allowance, a figure far above the gift; the end-state read shows nothing was raised.
    const unlimited = await simulateGift(ledger({ routerAllowance: maxUint256 }), { deliver: EXPECTED_OUT }, { approveUsdt: false });
    expect(proveBatch(unlimited.sim, want(unlimited.key.address))).toBe(true);
  });

  it("fails when the swap delivered less than the gift and the sender's older stock covered createGift (C54)", async () => {
    const { key, sim } = await simulateGift(ledger({ stock: E18 }), { deliver: G - 1n });
    expect(sim.calls.every((c) => c.status === "success")).toBe(true);
    expect(proveBatch(sim, want(key.address))).toBe(false);
  });

  it("fails when GiftCreated comes from another emitter, or names another key or amount", async () => {
    const wrongEmitter = await simulateGift(ledger(), { deliver: EXPECTED_OUT, giftCreatedBy: OTHER });
    expect(proveBatch(wrongEmitter.sim, want(wrongEmitter.key.address))).toBe(false);
    const right = await simulateGift(ledger(), { deliver: EXPECTED_OUT });
    expect(proveBatch(right.sim, want(newClaimKey().address))).toBe(false);
    expect(proveBatch(right.sim, { ...want(right.key.address), gift: G - 1n })).toBe(false);
  });

  it("fails an extra approval, and a vault allowance left above where it started", async () => {
    const extra = await simulateGift(ledger(), { deliver: EXPECTED_OUT, extraSwapLogs: (from) => [approvalLog(STOCK, from, OTHER, 1n)] });
    expect(proveBatch(extra.sim, want(extra.key.address))).toBe(false);
    const left = await simulateGift(ledger(), { deliver: EXPECTED_OUT }, { vaultAsk: G + 1n });
    expect(left.sim.calls.every((c) => c.status === "success")).toBe(true);
    expect(proveBatch(left.sim, want(left.key.address))).toBe(false);
  });

  it("fails without the reads at both ends, and when the USDT leaving is not exactly the amount", async () => {
    const { key, calls } = await giftCalls();
    const { client } = simulatingClient(ledgerAnswer(ledger(), { deliver: EXPECTED_OUT }));
    const bare = (await simulateBatch(client, WALLET, calls))!;
    expect(proveBatch(bare, want(key.address))).toBe(false);
    const full = (await simulateBatch(client, WALLET, [...reads(), ...calls, ...reads()]))!;
    expect(proveBatch(full, want(key.address))).toBe(true);
    expect(proveBatch(full, { ...want(key.address), usdtAmount: PAY - 1n })).toBe(false);
  });

  it("fails a batch where any call reverted", async () => {
    const { key, sim } = await simulateGift(ledger(), { deliver: G - 1n });
    expect(sim.calls.some((c) => c.status === "failure")).toBe(true);
    expect(proveBatch(sim, want(key.address))).toBe(false);
  });
});
