// A small in-memory BNB Smart Chain for the one-confirmation tests: approvals, a router swap, the
// vault's createGift (key proof included) and the view reads proveBatch makes. It also answers
// eth_simulateV1 in the shape bsc-dataseed.bnbchain.org returned on 26 Nov 2026, so a real viem
// client parses what the node would send. Not a test file: the batch tests import it.
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  numberToHex,
  parseAbi,
  recoverAddress,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { bsc } from "viem/chains";
import { USDT as USDT_TEXT } from "../src/chain.ts";
import { EXPECTED_ROUTER } from "../src/checks.ts";
import { giftVaultAbi } from "../src/generated/giftVaultAbi.ts";
import { registerDigest } from "../src/gift.ts";

export const USDT = getAddress(USDT_TEXT);
export const STOCK = getAddress("0x02fca66c1d1afb4e2a7884261eb00f63598a7436");
export const VAULT = getAddress("0x5fbdb2315678afecb367f032d93f642f64180aa3");
export const POOL = getAddress("0x00000000000000000000000000000000000b0011");
export const SWAP_SELECTOR = "0x7ff36ab5";

/** A swap of `usdt` USDT as the fake router reads it: the selector, then the amount in one word. */
export const swapData = (usdt: bigint): Hex => `${SWAP_SELECTOR}${usdt.toString(16).padStart(64, "0")}`;
const approveAbi = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);
export const approveData = (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: approveAbi, functionName: "approve", args: [spender, amount] });
const word = (value: bigint): Hex => encodeAbiParameters([{ type: "uint256" }], [value]);

export type Log = { address: Address; topics: Hex[]; data: Hex };
export type Gift = { token: Address; sender: Address; claimKey: Address; expiry: bigint; state: number; amount: bigint; sealedNote: Hex };

export function createLedger() {
  return {
    balances: new Map<string, bigint>(),
    allowances: new Map<string, bigint>(),
    liabilities: new Map<string, bigint>(),
    gifts: new Map<bigint, Gift>(),
    usedKeys: new Set<string>(),
    nextGiftId: 1n,
  };
}
export type Ledger = ReturnType<typeof createLedger>;

const key = (...parts: string[]) => parts.map((p) => p.toLowerCase()).join(":");
export const balanceIn = (l: Ledger, token: Address, owner: Address) => l.balances.get(key(token, owner)) ?? 0n;
export const allowanceIn = (l: Ledger, token: Address, owner: Address, spender: Address) => l.allowances.get(key(token, owner, spender)) ?? 0n;
export const setBalance = (l: Ledger, token: Address, owner: Address, value: bigint) => l.balances.set(key(token, owner), value);
export const setAllowance = (l: Ledger, token: Address, owner: Address, spender: Address, value: bigint) => l.allowances.set(key(token, owner, spender), value);

/** How the market behaves: what the swap delivers, extra logs it emits, and who emits GiftCreated. */
export type Market = { deliver: bigint; extraSwapLogs?: (from: Address) => Log[]; giftCreatedBy?: Address };

export type Applied = { ok: boolean; returnData: Hex; logs: Log[]; gasUsed: bigint };

export const transferLog = (token: Address, from: Address, to: Address, amount: bigint): Log => ({
  address: token,
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }) as Hex[],
  data: word(amount),
});
export const approvalLog = (token: Address, owner: Address, spender: Address, amount: bigint): Log => ({
  address: token,
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Approval", args: { owner, spender } }) as Hex[],
  data: word(amount),
});
export const giftCreatedLog = (emitter: Address, giftId: bigint, token: Address, sender: Address, claimKey: Address, amount: bigint, expiry: bigint): Log => ({
  address: emitter,
  topics: encodeEventTopics({ abi: giftVaultAbi, eventName: "GiftCreated", args: { giftId, token, sender } }) as Hex[],
  data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint64" }], [claimKey, amount, expiry]),
});

function move(l: Ledger, token: Address, from: Address, to: Address, amount: bigint): Log {
  setBalance(l, token, from, balanceIn(l, token, from) - amount);
  setBalance(l, token, to, balanceIn(l, token, to) + amount);
  return transferLog(token, from, to, amount);
}

/**
 * Applies one call from `from` as BSC would. USDT spends lower the allowance with an Approval
 * event, as Binance-Peg USDT does; the stock's do not, as OpenZeppelin 5 does. A call that fails
 * leaves the ledger as it found it.
 */
export async function apply(ledger: Ledger, from: Address, call: { to: Address; data: Hex }, market: Market): Promise<Applied> {
  const l = structuredClone(ledger);
  const to = getAddress(call.to);
  const fail: Applied = { ok: false, returnData: "0x", logs: [], gasUsed: 30_000n };
  const done = (returnData: Hex, logs: Log[], gasUsed: bigint): Applied => {
    Object.assign(ledger, l);
    return { ok: true, returnData, logs, gasUsed };
  };
  const data = call.data.toLowerCase() as Hex;
  if (data.startsWith("0x095ea7b3")) {
    const { args } = decodeFunctionData({ abi: approveAbi, data });
    setAllowance(l, to, from, args[0], args[1]);
    return done(word(1n), [approvalLog(to, from, args[0], args[1])], 46_000n);
  }
  if (to === EXPECTED_ROUTER && data.startsWith(SWAP_SELECTOR)) {
    const usdt = BigInt(`0x${data.slice(10, 74)}`);
    const allowed = allowanceIn(l, USDT, from, EXPECTED_ROUTER);
    if (allowed < usdt || balanceIn(l, USDT, from) < usdt) return fail;
    setAllowance(l, USDT, from, EXPECTED_ROUTER, allowed - usdt);
    const logs = [move(l, USDT, from, EXPECTED_ROUTER, usdt), approvalLog(USDT, from, EXPECTED_ROUTER, allowed - usdt)];
    setBalance(l, STOCK, POOL, market.deliver);
    logs.push(move(l, STOCK, POOL, from, market.deliver), ...(market.extraSwapLogs?.(from) ?? []));
    return done("0x", logs, 310_000n);
  }
  if (to === VAULT) {
    let decoded: ReturnType<typeof decodeFunctionData<typeof giftVaultAbi>>;
    try {
      decoded = decodeFunctionData({ abi: giftVaultAbi, data });
    } catch {
      return fail;
    }
    if (decoded.functionName === "liabilities") return done(word(l.liabilities.get(key(decoded.args[0] as Address)) ?? 0n), [], 24_000n);
    if (decoded.functionName !== "createGift") return fail;
    const [token, amount, claimKey, expiry, sealedNote, keyProof] = decoded.args as unknown as [Address, bigint, Address, bigint, Hex, Hex];
    const prover = await recoverAddress({ hash: registerDigest(VAULT, 56, from), signature: keyProof }).catch(() => zeroAddress);
    if (prover !== getAddress(claimKey) || l.usedKeys.has(key(claimKey)) || allowanceIn(l, token, from, VAULT) < amount || balanceIn(l, token, from) < amount) return fail;
    setAllowance(l, token, from, VAULT, allowanceIn(l, token, from, VAULT) - amount);
    const logs = [move(l, token, from, VAULT, amount)];
    const giftId = l.nextGiftId++;
    l.usedKeys.add(key(claimKey));
    l.liabilities.set(key(token), (l.liabilities.get(key(token)) ?? 0n) + amount);
    l.gifts.set(giftId, { token: getAddress(token), sender: from, claimKey: getAddress(claimKey), expiry, state: 1, amount, sealedNote });
    logs.push(giftCreatedLog(market.giftCreatedBy ?? VAULT, giftId, getAddress(token), from, getAddress(claimKey), amount, expiry));
    return done(word(giftId), logs, 233_000n);
  }
  try {
    const read = decodeFunctionData({ abi: erc20Abi, data });
    if (read.functionName === "allowance") return done(word(allowanceIn(l, to, read.args[0], read.args[1])), [], 26_000n);
    if (read.functionName === "balanceOf") return done(word(balanceIn(l, to, read.args[0])), [], 25_000n);
  } catch {
    // Not an ERC-20 read; the call fails below.
  }
  return fail;
}

/** Runs `calls` in order on a copy of `ledger`, each its own transaction, as eth_simulateV1 does. */
export async function simulateOn(ledger: Ledger, from: Address, calls: readonly { to: Address; data: Hex }[], market: Market): Promise<Applied[]> {
  const copy = structuredClone(ledger);
  const out: Applied[] = [];
  for (const call of calls) out.push(await apply(copy, getAddress(from), call, market));
  return out;
}

// The block fields bsc-dataseed.bnbchain.org sent with its eth_simulateV1 answer on 26 Nov 2026.
const RECORDED_BLOCK = {
  baseFeePerGas: "0x0",
  blobGasUsed: "0x0",
  difficulty: "0x2",
  excessBlobGas: "0x0",
  extraData: "0x",
  gasLimit: "0x4bd8f13",
  gasUsed: "0xc451",
  hash: "0x8d172726dfa891f81b64389d18c656de40011e451291e9d7eb9a32a495375ec8",
  logsBloom: `0x${"0".repeat(512)}`,
  miner: "0xfc1004c0f296ec3df4f6762e9eabfcf20eb304a2",
  mixHash: `0x${"0".repeat(64)}`,
  nonce: "0x0000000000000000",
  number: "0x81923ce",
  parentBeaconBlockRoot: `0x${"0".repeat(64)}`,
  parentHash: "0x8538b6c07ceead0e536662e702a6e17867eadcdfd3f1efa2b2fc81a7ba52cb18",
  receiptsRoot: "0x657557a99416648e56370a7f908096133442e84f931789b7ea8a75700e6ee9b7",
  requestsHash: "0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  sha3Uncles: "0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347",
  size: "0x328",
  stateRoot: `0x${"0".repeat(64)}`,
  timestamp: "0x6b0846b4",
  totalDifficulty: "0x10295680",
  transactionsRoot: "0x708b36b8f584ed3467a13e950bfbcf9fbcb29f27719a896b206abeee903b2f45",
  uncles: [],
  withdrawals: [],
  withdrawalsRoot: "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421",
};

/** One call's result as the node writes it: hex status and gas, and logs carrying block fields. */
export function rawCall(applied: Applied, index: number): Record<string, unknown> {
  const txHash = keccak256(toHex(`sim-${index}`));
  return {
    returnData: applied.returnData,
    logs: applied.logs.map((log, logIndex) => ({
      address: log.address.toLowerCase(),
      topics: log.topics,
      data: log.data,
      blockNumber: RECORDED_BLOCK.number,
      transactionHash: txHash,
      transactionIndex: numberToHex(index),
      blockHash: RECORDED_BLOCK.hash,
      blockTimestamp: RECORDED_BLOCK.timestamp,
      logIndex: numberToHex(logIndex),
      removed: false,
    })),
    gasUsed: numberToHex(applied.gasUsed),
    maxUsedGas: numberToHex(applied.gasUsed),
    status: applied.ok ? "0x1" : "0x0",
  };
}

export type SimRequest = { method: string; params: unknown };
export type SimAnswer = (calls: { from: Address; to: Address; data: Hex }[]) => Promise<Record<string, unknown>[]>;

/**
 * The node's reply to eth_simulateV1 `params`: `answer` gets the calls viem sent, with its own
 * trailing call to the zero address removed, and returns raw call results (or throws, as a node
 * that refuses the method does). viem's trailing call is answered here.
 */
export async function answerSimulateV1(params: unknown, answer: SimAnswer): Promise<unknown> {
  const [{ blockStateCalls }] = params as [{ blockStateCalls: { calls: { from: Address; to: Address; data: Hex }[] }[] }];
  const sent = blockStateCalls[0]!.calls;
  const mine = sent.slice(0, -1).map((c) => ({ from: getAddress(c.from), to: getAddress(c.to), data: c.data }));
  const results = await answer(mine);
  const trailing = { returnData: "0x", logs: [], gasUsed: "0x5208", maxUsedGas: "0x5208", status: "0x1" };
  return [{ ...RECORDED_BLOCK, transactions: [], calls: [...results, trailing] }];
}

/**
 * A viem client whose node answers eth_chainId with `chainId` and eth_simulateV1 through
 * answerSimulateV1, or never answers it when `hang` is set. `requests` records every request.
 */
export function simulatingClient(answer: SimAnswer, opts: { chainId?: number; hang?: boolean } = {}) {
  const requests: SimRequest[] = [];
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        requests.push({ method, params });
        if (method === "eth_chainId") return numberToHex(opts.chainId ?? 56);
        if (method !== "eth_simulateV1") throw new Error(`unexpected ${method}`);
        if (opts.hang) return new Promise(() => undefined);
        return answerSimulateV1(params, answer);
      },
    },
    { retryCount: 0 },
  );
  return { client: createPublicClient({ chain: bsc, transport }) as PublicClient, requests };
}

/** A node that runs every simulated batch on `ledger` under `market`. */
export const ledgerAnswer = (ledger: Ledger, market: Market) => async (calls: { from: Address; to: Address; data: Hex }[]) =>
  (await simulateOn(ledger, calls[0]!.from, calls, market)).map((applied, i) => rawCall(applied, i));
