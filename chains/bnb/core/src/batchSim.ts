import {
  decodeAbiParameters,
  decodeEventLog,
  encodeFunctionData,
  erc20Abi,
  getAbiItem,
  getAddress,
  isAddress,
  isHex,
  toEventSelector,
  toFunctionSelector,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { assertChain, USDT } from "./chain.ts";
import { EXPECTED_ROUTER } from "./checks.ts";
import { giftVaultAbi } from "./generated/giftVaultAbi.ts";

/** One call to run from the sender's own address: no value, no gas fields. */
export type SimCall = Readonly<{ to: Address; data: Hex }>;

/** A log as the simulation reported it. `address` is checksummed. */
export type SimLog = Readonly<{ address: Address; topics: readonly Hex[]; data: Hex }>;

/** One call's result: the call itself, whether it succeeded, what it returned, its gas and its logs. */
export type SimulatedCall = Readonly<{
  to: Address;
  data: Hex;
  status: "success" | "failure";
  returnData: Hex;
  gasUsed: bigint;
  logs: readonly SimLog[];
}>;

/** Every call of one simulated block, in the order they ran, all from `from`. */
export type SimulatedBatch = Readonly<{ from: Address; calls: readonly SimulatedCall[] }>;

/** The whole simulation, node round trip included, gets this long before it counts as unavailable. */
export const SIMULATION_TIMEOUT_MS = 5_000;
// Ten calls is the longest batch Moi simulates: three reads, four calls, three reads.
const MAX_SIM_CALLS = 16;
// A swap's calldata is a few KB, the same bound the page holds a handed-out swap to.
const MAX_CALL_DATA_CHARS = 32_768;
// A routed swap emits a few dozen logs; far more is not a swap Moi quoted.
const MAX_LOGS_PER_CALL = 512;

const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)");
const APPROVAL_TOPIC = toEventSelector("Approval(address,address,uint256)");
// Allowance events beyond ERC-20's own: an operator for every token of a collection, and
// Permit2's allowances. Any of them with the sender as owner fails the proof.
const OTHER_ALLOWANCE_TOPICS: ReadonlySet<string> = new Set([
  toEventSelector("ApprovalForAll(address,address,bool)"),
  toEventSelector("Approval(address,address,address,uint160,uint48)"),
  toEventSelector("Permit(address,address,address,uint160,uint48,uint48)"),
]);
const GIFT_CREATED_TOPIC = toEventSelector(getAbiItem({ abi: giftVaultAbi, name: "GiftCreated" }));
const CREATE_GIFT_SELECTOR = toFunctionSelector(getAbiItem({ abi: giftVaultAbi, name: "createGift" }));
const WORD = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_TOPIC = /^0x0{24}[0-9a-fA-F]{40}$/;

type Raw = { status?: unknown; data?: unknown; gasUsed?: unknown; logs?: unknown };

function readLog(raw: unknown): SimLog | null {
  const { address, topics, data } = (raw ?? {}) as { address?: unknown; topics?: unknown; data?: unknown };
  if (typeof address !== "string" || !isAddress(address, { strict: false })) return null;
  if (!Array.isArray(topics) || topics.length > 4 || !topics.every((t) => typeof t === "string" && WORD.test(t))) return null;
  if (typeof data !== "string" || !isHex(data, { strict: true }) || data.length % 2 !== 0) return null;
  return Object.freeze({ address: getAddress(address), topics: Object.freeze(topics.map((t: string) => t.toLowerCase() as Hex)), data: data.toLowerCase() as Hex });
}

function readCall(call: SimCall, raw: Raw): SimulatedCall | null {
  const status = raw.status;
  if (status !== "success" && status !== "failure") return null;
  const returnData = raw.data ?? "0x";
  if (typeof returnData !== "string" || !isHex(returnData, { strict: true })) return null;
  if (typeof raw.gasUsed !== "bigint" || raw.gasUsed < 0n) return null;
  const rawLogs = raw.logs ?? [];
  if (!Array.isArray(rawLogs) || rawLogs.length > MAX_LOGS_PER_CALL) return null;
  const logs: SimLog[] = [];
  for (const entry of rawLogs) {
    const log = readLog(entry);
    if (log === null) return null;
    logs.push(log);
  }
  return Object.freeze({ to: call.to, data: call.data, status, returnData: returnData as Hex, gasUsed: raw.gasUsed, logs: Object.freeze(logs) });
}

/**
 * Runs `calls` in order from `from` in one simulated block on the node's latest state, through
 * eth_simulateV1 (viem simulateCalls), with no state or storage overrides and validation off, so
 * the sender needs no BNB for the fee. Returns each call's status, return data, gas and logs, in
 * order. Returns null, and never throws, when: an address or calldata is malformed; there are no
 * calls or more than 16; the node reports a chain other than 56, refuses the method, errors or
 * takes longer than 5 seconds; or the reply has the wrong number of results or an unreadable
 * field. A call that reverts is a result with status "failure", not a null.
 */
export async function simulateBatch(client: PublicClient, from: Address, calls: readonly SimCall[]): Promise<SimulatedBatch | null> {
  let sender: Address;
  let list: SimCall[];
  try {
    sender = getAddress(from);
    if (!Array.isArray(calls) || calls.length === 0 || calls.length > MAX_SIM_CALLS) return null;
    list = calls.map((c) => {
      if (typeof c.data !== "string" || !isHex(c.data, { strict: true }) || c.data.length % 2 !== 0 || c.data.length > MAX_CALL_DATA_CHARS) throw new TypeError("calldata");
      return { to: getAddress(c.to), data: c.data.toLowerCase() as Hex };
    });
  } catch {
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = (async () => {
    await assertChain(client);
    return client.simulateCalls({ account: sender, calls: list.map((c) => ({ to: c.to, data: c.data })), blockTag: "latest", validation: false });
  })();
  // The node may still answer after the timer wins; that answer is dropped, never left unhandled.
  run.catch(() => undefined);
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SIMULATION_TIMEOUT_MS);
    });
    const out = await Promise.race([run, timeout]);
    if (out === null) return null;
    const results = (out as { results?: unknown }).results;
    if (!Array.isArray(results) || results.length !== list.length) return null;
    const read: SimulatedCall[] = [];
    for (const [index, call] of list.entries()) {
      const one = readCall(call, (results[index] ?? {}) as Raw);
      if (one === null) return null;
      read.push(one);
    }
    return Object.freeze({ from: sender, calls: Object.freeze(read) });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The address in an indexed topic, or null when the high 12 bytes are not zero.
function topicAddress(topic: Hex | undefined): Address | null {
  return topic !== undefined && ADDRESS_TOPIC.test(topic) ? getAddress(`0x${topic.slice(26)}`) : null;
}

// Whether a topic's low 20 bytes are `who`, dirty high bytes or not, so a malformed topic naming
// the sender is caught instead of skipped.
function names(topic: Hex | undefined, who: Address): boolean {
  return topic !== undefined && WORD.test(topic) && topic.slice(26).toLowerCase() === who.slice(2).toLowerCase();
}

type Flow = { in: bigint; out: bigint; outTo: Address[] };

/**
 * Every ERC-20 Transfer that names `wallet`, per token, over `calls`. Null when a Transfer naming
 * the wallet is not a plain ERC-20 one (an NFT moving, a malformed topic or amount), because an
 * asset the proof cannot count is an asset the proof cannot clear.
 */
function walletFlows(calls: readonly SimulatedCall[], wallet: Address): Map<Address, Flow> | null {
  const flows = new Map<Address, Flow>();
  for (const call of calls) {
    for (const log of call.logs) {
      if (log.topics[0] !== TRANSFER_TOPIC || !(names(log.topics[1], wallet) || names(log.topics[2], wallet))) continue;
      const from = topicAddress(log.topics[1]);
      const to = topicAddress(log.topics[2]);
      if (log.topics.length !== 3 || !WORD.test(log.data) || from === null || to === null) return null;
      const value = BigInt(log.data);
      const flow = flows.get(log.address) ?? { in: 0n, out: 0n, outTo: [] };
      if (from === wallet) {
        flow.out += value;
        flow.outTo.push(to);
      }
      if (to === wallet) flow.in += value;
      flows.set(log.address, flow);
    }
  }
  return flows;
}

const NO_FLOW: Flow = { in: 0n, out: 0n, outTo: [] };

/**
 * The purchase over `calls`: exactly usdtAmount of USDT leaves the wallet, net; at least `minIn`
 * of the stock arrives, net; and no other token leaves the wallet.
 */
function purchaseHolds(calls: readonly SimulatedCall[], wallet: Address, usdtAmount: bigint, stock: Address, minIn: bigint): boolean {
  const flows = walletFlows(calls, wallet);
  if (flows === null) return false;
  const usdt = getAddress(USDT);
  const paid = flows.get(usdt) ?? NO_FLOW;
  const got = flows.get(stock) ?? NO_FLOW;
  if (paid.out - paid.in !== usdtAmount || got.in - got.out < minIn) return false;
  for (const [token, flow] of flows) {
    if (token !== usdt && token !== stock && flow.out > 0n) return false;
  }
  return true;
}

type AllowedApproval = Readonly<{ token: Address; spender: Address; max?: bigint }>;

/**
 * Every allowance event with `wallet` as owner, over every call: an ERC-20 Approval from one of
 * the `allowed` (token, spender) pairs, at most its `max` when one is set. Any other Approval with
 * the wallet as owner, and any ApprovalForAll or Permit2 allowance event, fails. Covers tokens
 * that announce allowance changes with these standard events; a token that changes an allowance
 * without an event is not seen here, which is why proveBatch also reads the two allowances.
 */
function approvalsHold(calls: readonly SimulatedCall[], wallet: Address, allowed: readonly AllowedApproval[]): boolean {
  for (const call of calls) {
    for (const log of call.logs) {
      const topic = log.topics[0];
      if (topic === undefined || !names(log.topics[1], wallet)) continue;
      if (OTHER_ALLOWANCE_TOPICS.has(topic)) return false;
      if (topic !== APPROVAL_TOPIC) continue;
      const spender = topicAddress(log.topics[2]);
      if (log.topics.length !== 3 || !WORD.test(log.data) || spender === null) return false;
      const rule = allowed.find((a) => a.token === log.address && a.spender === spender);
      if (rule === undefined || (rule.max !== undefined && BigInt(log.data) > rule.max)) return false;
    }
  }
  return true;
}

/**
 * Proves a purchase from its own simulation: every call succeeded; exactly `usdtAmount` of USDT
 * left `wallet`, net, by ERC-20 Transfer logs; at least `minOut` of `stock` arrived, net; no other
 * token left the wallet; and the only allowance events with the wallet as owner are USDT
 * Approvals to the pinned router of at most `usdtAmount`. Made for a batch that carries its own
 * exact USDT approval (the server's [approve, swap]): an older, larger router allowance spent here
 * would show above `usdtAmount` and fail. Never throws; anything unreadable is false.
 */
export function proveBuy(sim: SimulatedBatch, want: Readonly<{ wallet: Address; usdtAmount: bigint; stock: Address; minOut: bigint }>): boolean {
  try {
    const wallet = getAddress(want.wallet);
    const stock = getAddress(want.stock);
    const usdt = getAddress(USDT);
    if (getAddress(sim.from) !== wallet || want.usdtAmount <= 0n || want.minOut <= 0n || stock === usdt) return false;
    if (sim.calls.length === 0 || sim.calls.some((c) => c.status !== "success")) return false;
    return purchaseHolds(sim.calls, wallet, want.usdtAmount, stock, want.minOut) && approvalsHold(sim.calls, wallet, [{ token: usdt, spender: EXPECTED_ROUTER, max: want.usdtAmount }]);
  } catch {
    return false;
  }
}

/**
 * The view calls proveBatch reads in the same simulated block, once before the batch and once
 * after it, in this order: the vault's liabilities for the stock, the wallet's USDT allowance to
 * the pinned router, and the wallet's stock allowance to the vault. A batch to prove is simulated
 * as [...reads, ...calls, ...reads].
 */
export function batchReads(want: Readonly<{ wallet: Address; stock: Address; vault: Address }>): readonly SimCall[] {
  const wallet = getAddress(want.wallet);
  const stock = getAddress(want.stock);
  const vault = getAddress(want.vault);
  return Object.freeze([
    { to: vault, data: encodeFunctionData({ abi: giftVaultAbi, functionName: "liabilities", args: [stock] }) },
    { to: getAddress(USDT), data: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [wallet, EXPECTED_ROUTER] }) },
    { to: stock, data: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [wallet, vault] }) },
  ]);
}

const sameCall = (a: SimCall, b: SimCall) => a.to === b.to && a.data.toLowerCase() === b.data.toLowerCase();

function uintOf(returnData: Hex): bigint {
  if (!WORD.test(returnData)) throw new TypeError("not one word");
  return decodeAbiParameters([{ type: "uint256" }], returnData)[0];
}

/**
 * Proves a whole one-confirmation gift from its simulation (C61), simulated as [...batchReads,
 * ...calls, ...batchReads] from `wallet`. Passes only when:
 * - the reads are exactly batchReads for this wallet, stock and vault at both ends, every call
 *   succeeded, and exactly one call is createGift on the vault;
 * - before that createGift: exactly `usdtAmount` of USDT left the wallet, net, at least `gift` of
 *   the stock arrived, net, and no other token left (the purchase rules of proveBuy);
 * - from createGift on: no USDT moves for the wallet, no stock arrives, and exactly `gift` of the
 *   stock leaves, all of it to the vault, and no other token leaves;
 * - exactly one GiftCreated log comes from the vault (getAddress on both sides), inside that
 *   createGift, naming this sender, token, claim key and amount `gift`;
 * - the vault's liabilities for the stock rose by exactly `gift`;
 * - the only allowance events with the wallet as owner are ERC-20 Approvals for the batch's own two
 *   pairs, USDT to the pinned router and the stock to the vault, and neither allowance ends above
 *   where it started. A spend lowers an allowance and its event can show any older figure, so the
 *   bound is on the end state, read from the token.
 * Never throws; anything unreadable is false.
 */
export function proveBatch(
  sim: SimulatedBatch,
  want: Readonly<{ wallet: Address; usdtAmount: bigint; stock: Address; gift: bigint; vault: Address; claimKeyAddress: Address }>,
): boolean {
  try {
    const wallet = getAddress(want.wallet);
    const stock = getAddress(want.stock);
    const vault = getAddress(want.vault);
    const claimKey = getAddress(want.claimKeyAddress);
    const usdt = getAddress(USDT);
    const { usdtAmount, gift } = want;
    if (getAddress(sim.from) !== wallet || usdtAmount <= 0n || gift <= 0n) return false;
    if (new Set([wallet, stock, vault, usdt, EXPECTED_ROUTER]).size !== 5) return false;

    const reads = batchReads({ wallet, stock, vault });
    const calls = sim.calls;
    const k = reads.length;
    const end = calls.length - k;
    if (end - k < 1 || calls.some((c) => c.status !== "success")) return false;
    for (const [i, read] of reads.entries()) {
      if (!sameCall(calls[i]!, read) || !sameCall(calls[end + i]!, read)) return false;
    }
    const creates = calls.map((c, i) => (c.to === vault && c.data.toLowerCase().startsWith(CREATE_GIFT_SELECTOR) ? i : -1)).filter((i) => i >= k && i < end);
    if (creates.length !== 1 || calls.slice(0, k).concat(calls.slice(end)).some((c) => c.data.toLowerCase().startsWith(CREATE_GIFT_SELECTOR))) return false;
    const c = creates[0]!;

    if (!purchaseHolds(calls.slice(k, c), wallet, usdtAmount, stock, gift)) return false;
    const after = walletFlows(calls.slice(c), wallet);
    if (after === null) return false;
    const usdtAfter = after.get(usdt) ?? NO_FLOW;
    const stockAfter = after.get(stock) ?? NO_FLOW;
    if (usdtAfter.in !== 0n || usdtAfter.out !== 0n || stockAfter.in !== 0n || stockAfter.out !== gift || stockAfter.outTo.some((to) => to !== vault)) return false;
    for (const [token, flow] of after) {
      if (token !== usdt && token !== stock && flow.out > 0n) return false;
    }

    const created = calls.flatMap((call, i) => call.logs.filter((log) => log.address === vault && log.topics[0] === GIFT_CREATED_TOPIC).map((log) => ({ i, log })));
    if (created.length !== 1 || created[0]!.i !== c) return false;
    const { log } = created[0]!;
    const event = decodeEventLog({ abi: giftVaultAbi, eventName: "GiftCreated", topics: log.topics as [Hex, ...Hex[]], data: log.data, strict: true });
    if (getAddress(event.args.sender) !== wallet || getAddress(event.args.token) !== stock || getAddress(event.args.claimKey) !== claimKey || event.args.amount !== gift) return false;

    if (uintOf(calls[end]!.returnData) - uintOf(calls[0]!.returnData) !== gift) return false;
    if (uintOf(calls[end + 1]!.returnData) > uintOf(calls[1]!.returnData)) return false;
    if (uintOf(calls[end + 2]!.returnData) > uintOf(calls[2]!.returnData)) return false;
    return approvalsHold(calls, wallet, [
      { token: usdt, spender: EXPECTED_ROUTER },
      { token: stock, spender: vault },
    ]);
  } catch {
    return false;
  }
}
