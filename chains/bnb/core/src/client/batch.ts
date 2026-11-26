import { decodeEventLog, decodeFunctionData, encodeFunctionData, erc20Abi, formatUnits, getAbiItem, getAddress, isHex, toEventSelector, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { z } from "zod";
import { parseAmount } from "../amounts.ts";
import { batchReads, proveBatch, simulateBatch } from "../batchSim.ts";
import { SLIPPAGE_BPS } from "../buy.ts";
import { assertChain, CHAIN_ID, readTokenInfo, USDT } from "../chain.ts";
import { checkApproveTx, EXPECTED_ROUTER } from "../checks.ts";
import { buildApproveVaultTx, buildCreateGiftTx, defaultExpiry, MAX_GIFT_USD } from "../create.ts";
import { giftVaultAbi } from "../generated/giftVaultAbi.ts";
import { buildLink, MAX_NOTE_PLAINTEXT_BYTES, newClaimKey, sealNote, signKeyProof } from "../gift.ts";
import { readGift, readListedTokens } from "../vault.ts";
import { canonicalOrigin } from "../wrap.ts";
import {
  addressText,
  balanceAt,
  callMoi,
  DAY_SECONDS,
  defaultSleep,
  errorCodeOf,
  handedTxSchema,
  isUserRejection,
  MAX_EXPIRY_DAYS,
  moiErrorText,
  QUOTE_TEXT,
  QUOTE_TIMEOUT_MS,
  SendGiftError,
  shown,
  TX_HASH_TEXT,
  typedError,
  uintText,
  usableAddress,
  VAULT_MIN_LIFETIME_S,
  type AllowAmount,
  type FlowState,
  type MoiReply,
  type PendingGift,
  type SendGiftDeps,
  type SendGiftInput,
  type Stop,
} from "./send.ts";

/** One call of a one-confirmation gift, exactly as the wallet is asked to send it. */
export type BatchCall = Readonly<{ to: Address; data: Hex; value: 0n }>;

/**
 * The sender's wallet as the batch path uses it (EIP-5792). `capabilities` returns the wallet's
 * own wallet_getCapabilities reply, keyed by chain. `sendCalls` sends exactly these calls with
 * wallet_sendCalls: the page's adapter adds atomicRequired true, from the quoted wallet, chainId
 * 0x38, and no gas field or capability Moi did not name (C52, C34). `callsStatus` returns the
 * wallet's own wallet_getCallsStatus reply for `id`.
 */
export type BatchWallet = Readonly<{
  capabilities: () => Promise<unknown>;
  sendCalls: (calls: readonly BatchCall[]) => Promise<unknown>;
  callsStatus: (id: string) => Promise<unknown>;
}>;

/**
 * The steps of sendGiftBatch, in order. key-pending carries the claim key: the page stores it
 * before asking for the next step and never logs or sends it (C58). "batch" comes right before the
 * wallet is asked for exactly `calls`, with `allow` the approval amounts among them. link-ready
 * carries the link.
 */
export type BatchStep =
  | { kind: "quote" }
  | { kind: "key-pending"; pending: PendingGift }
  | { kind: "batch"; calls: readonly BatchCall[]; allow: readonly AllowAmount[] }
  | { kind: "batch-sent"; id: string }
  | { kind: "link-ready"; giftId: bigint; link: string }
  | { kind: "done"; giftId: bigint; link: string };

/**
 * Why the batch path handed back to the separate steps. Every reason but nothing_sent comes before
 * the wallet is asked; nothing_sent is an EIP-5792 code that means the wallet sent nothing (C59).
 * The page starts the plain path from a fresh quote in every case.
 */
export type PlainReason = "no_batch" | "holds_stock" | "simulation_unavailable" | "simulation_failed" | "nothing_sent";

export type BatchOutcome = { kind: "plain"; reason: PlainReason } | { kind: "made"; giftId: bigint; link: string };

// EIP-5792 codes for a batch the wallet refused before sending anything: a capability it does not
// take, a chain it does not support, an account upgrade its owner turned down, and no atomic batch.
const NOTHING_SENT_CODES: ReadonlySet<number> = new Set([5700, 5710, 5750, 5760]);
const CAPABILITIES_TIMEOUT_MS = 10_000;
const STATUS_CALL_TIMEOUT_MS = 10_000;
const STATUS_POLL_MS = 1_500;
const STATUS_WAIT_MS = 120_000;
const RECEIPT_WAIT_MS = 60_000;
// EIP-5792 lets a batch id be up to 4096 bytes; anything longer, or not plain text, is not one.
const BATCH_ID_TEXT = /^[\x21-\x7e]{1,4096}$/;
const MAX_CAPABILITY_KEYS = 256;
const GIFT_CREATED_TOPIC = toEventSelector(getAbiItem({ abi: giftVaultAbi, name: "GiftCreated" }));
const KEEP_KEY = "Keep the saved gift key and check Your gifts before trying again: if the gift was made, the key is the only way to reach it.";
const TIMED_OUT = Symbol("timed out");

/**
 * The one chain-id parser for wallet replies: the number 56, the hex text "0x38" and the decimal
 * text "56" or "eip155:56" all read as 56. Anything else is null.
 */
function chainIdOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== "string") return null;
  const hex = /^0x([0-9a-fA-F]{1,13})$/.exec(value);
  if (hex !== null) return Number.parseInt(hex[1]!, 16);
  const decimal = /^(?:eip155:)?([1-9][0-9]{0,14})$/.exec(value);
  return decimal === null ? null : Number(decimal[1]);
}

/**
 * True only when a wallet_getCapabilities reply has exactly one entry for chain 56, by any of the
 * keys chainIdOf reads, and that entry's atomic.status is "supported" or "ready" (C52). Any other
 * value, a missing entry, two entries for chain 56, an unknown shape or a reply that throws when
 * read is false.
 */
export function batchAllowed(reply: unknown): boolean {
  try {
    if (typeof reply !== "object" || reply === null || Array.isArray(reply)) return false;
    const keys = Object.keys(reply);
    if (keys.length > MAX_CAPABILITY_KEYS) return false;
    const ours = keys.filter((key) => chainIdOf(key) === CHAIN_ID);
    if (ours.length !== 1) return false;
    const entry: unknown = (reply as Record<string, unknown>)[ours[0]!];
    const atomic: unknown = typeof entry === "object" && entry !== null ? (entry as { atomic?: unknown }).atomic : undefined;
    const status: unknown = typeof atomic === "object" && atomic !== null ? (atomic as { status?: unknown }).status : undefined;
    return status === "supported" || status === "ready";
  } catch {
    return false;
  }
}

/**
 * C53: the call list of a one-confirmation gift, checked like an input, exact and in order:
 * [approve(pinned router, exactly usdtAmount) on USDT, only when `approveUsdt`]; the swap to the
 * pinned router; approve(vault, exactly gift) on the stock; createGift on the vault for this
 * stock, exactly `gift` and this claim key, encoding back to the same bytes. Every call carries no
 * value, and none targets the sender's own address or any other contract. Never throws.
 */
export function checkBatchCalls(
  calls: readonly BatchCall[],
  expect: Readonly<{ wallet: Address; vault: Address; stock: Address; usdtAmount: bigint; approveUsdt: boolean; gift: bigint; claimKeyAddress: Address }>,
): boolean {
  try {
    const wallet = getAddress(expect.wallet);
    const vault = getAddress(expect.vault);
    const stock = getAddress(expect.stock);
    const usdt = getAddress(USDT);
    if (new Set([wallet, vault, stock, usdt, EXPECTED_ROUTER]).size !== 5 || expect.gift <= 0n || expect.usdtAmount <= 0n) return false;
    if (!Array.isArray(calls) || calls.length !== (expect.approveUsdt ? 4 : 3)) return false;
    if (calls.some((c) => c.value !== 0n || typeof c.data !== "string" || !isHex(c.data, { strict: true }))) return false;
    const [swap, approveVault, create] = expect.approveUsdt ? calls.slice(1) : calls;
    if (expect.approveUsdt) {
      const approve = calls[0]!;
      if (getAddress(approve.to) !== usdt || !checkApproveTx(approve, { token: usdt, spender: EXPECTED_ROUTER, amount: expect.usdtAmount }).ok) return false;
    }
    if (getAddress(swap!.to) !== EXPECTED_ROUTER || swap!.data.length < 10) return false;
    const vaultAsk = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [vault, expect.gift] });
    if (getAddress(approveVault!.to) !== stock || approveVault!.data.toLowerCase() !== vaultAsk) return false;
    if (getAddress(create!.to) !== vault) return false;
    const call = decodeFunctionData({ abi: giftVaultAbi, data: create!.data });
    if (call.functionName !== "createGift") return false;
    const [token, amount, claimKey] = call.args;
    if (getAddress(token) !== stock || amount !== expect.gift || getAddress(claimKey) !== getAddress(expect.claimKeyAddress)) return false;
    // The decoder drops stray bytes, so only a call that encodes back to the same bytes is this createGift.
    return encodeFunctionData({ abi: giftVaultAbi, functionName: "createGift", args: call.args }) === create!.data.toLowerCase();
  } catch {
    return false;
  }
}

// A wallet that never answers counts as a refusal, not a wait without end.
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  promise.catch(() => undefined);
  try {
    return await Promise.race([promise, new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

// The first error code on the way down the cause chain, so a wrapper's own code is never skipped.
function firstCode(err: unknown): number | null {
  let node: unknown = err;
  for (let depth = 0; depth < 8 && typeof node === "object" && node !== null; depth += 1) {
    const code = (node as { code?: unknown }).code;
    if (typeof code === "number" && Number.isInteger(code)) return code;
    node = (node as { cause?: unknown }).cause;
  }
  return null;
}

function batchIdOf(reply: unknown): string | null {
  const id = typeof reply === "string" ? reply : typeof reply === "object" && reply !== null ? (reply as { id?: unknown }).id : undefined;
  return typeof id === "string" && BATCH_ID_TEXT.test(id) ? id : null;
}

type StatusRead = { kind: "pending" } | { kind: "confirmed"; hash: Hex } | { kind: "unproven"; why: string };

/**
 * One wallet_getCallsStatus reply, read as a lead (C57). The status code is `status` when it is a
 * whole number (the EIP-5792 reply) or else `statusCode` (viem's form of it). 1xx is pending; no
 * code at all is no answer yet. 200 counts only with chain 56 by chainIdOf, atomic exactly true and
 * exactly one receipt whose transaction hash parses; any other code or shape is final and unproven.
 */
function readCallsStatus(reply: unknown): StatusRead {
  if (typeof reply !== "object" || reply === null) return { kind: "pending" };
  const r = reply as { status?: unknown; statusCode?: unknown; chainId?: unknown; atomic?: unknown; receipts?: unknown };
  const code = Number.isInteger(r.status) ? (r.status as number) : Number.isInteger(r.statusCode) ? (r.statusCode as number) : null;
  if (code === null || (code >= 100 && code < 200)) return { kind: "pending" };
  if (code !== 200) return { kind: "unproven", why: "Your wallet reports that the gift was not made." };
  if (chainIdOf(r.chainId) !== CHAIN_ID || r.atomic !== true || !Array.isArray(r.receipts) || r.receipts.length !== 1) {
    return { kind: "unproven", why: "Your wallet's report of the gift is not one Moi can check." };
  }
  const hash: unknown = (r.receipts[0] as { transactionHash?: unknown } | null)?.transactionHash;
  if (typeof hash !== "string" || !TX_HASH_TEXT.test(hash)) return { kind: "unproven", why: "Your wallet's report of the gift is not one Moi can check." };
  return { kind: "confirmed", hash: hash.toLowerCase() as Hex };
}

type Found = { giftId: bigint; token: Address; amount: bigint };

// C56: the one GiftCreated emitted by the pinned vault for this sender and this key, read from
// Moi's own copy of the receipt. Another emitter, another sender or key, or two matches is null.
function giftInReceipt(receipt: TransactionReceipt, vault: Address, wallet: Address, keyAddress: Address): Found | null {
  const found: Found[] = [];
  for (const log of receipt.logs) {
    let emitter: Address;
    try {
      emitter = getAddress(log.address);
    } catch {
      continue;
    }
    if (emitter !== vault || log.topics[0]?.toLowerCase() !== GIFT_CREATED_TOPIC) continue;
    const event = decodeEventLog({ abi: giftVaultAbi, eventName: "GiftCreated", topics: log.topics as [Hex, ...Hex[]], data: log.data, strict: true });
    if (getAddress(event.args.sender) === wallet && getAddress(event.args.claimKey) === keyAddress) {
      found.push({ giftId: event.args.giftId, token: getAddress(event.args.token), amount: event.args.amount });
    }
  }
  return found.length === 1 ? found[0]! : null;
}

const batchQuoteSchema = z.discriminatedUnion("step", [
  z.strictObject({ ok: z.literal(true), step: z.literal("approve"), approveTx: handedTxSchema }),
  z.strictObject({
    ok: z.literal(true),
    step: z.literal("swap"),
    stock: addressText,
    usdAmount: z.string().max(40),
    swapTx: handedTxSchema,
    vaultApproveTx: handedTxSchema,
    expectedOut: uintText,
    minOut: uintText,
    priceUsd: z.string().max(80),
  }),
  z.strictObject({
    ok: z.literal(true),
    step: z.literal("batch"),
    stock: addressText,
    usdAmount: z.string().max(40),
    approveTx: handedTxSchema,
    swapTx: handedTxSchema,
    expectedOut: uintText,
    minOut: uintText,
    priceUsd: z.string().max(80),
  }),
]);
type BatchQuote = z.infer<typeof batchQuoteSchema>;

async function requestBatchQuote(deps: SendGiftDeps, body: { stock: Address; usdAmount: string; wallet: Address; batch: true }, stop: Stop): Promise<BatchQuote> {
  let reply: MoiReply;
  try {
    reply = await callMoi(deps, "POST", "/api/quote", { json: body, timeoutMs: QUOTE_TIMEOUT_MS });
  } catch {
    throw stop("server_unreachable", "Moi's server could not be reached for a price. Try again in a minute.");
  }
  if (reply.status !== 200) throw stop("quote_refused", moiErrorText(errorCodeOf(reply.body), QUOTE_TEXT));
  const parsed = batchQuoteSchema.safeParse(reply.body);
  if (!parsed.success) throw stop("quote_refused", "Moi's price quote came back in a shape this page does not expect, so nothing was bought.");
  return parsed.data;
}

type BatchState = FlowState & { asked: boolean };
type BatchDeps = SendGiftDeps & { wallet: BatchWallet };

/**
 * Sends a gift from a wallet that can batch, with one wallet confirmation, yielding each BatchStep
 * before what it names:
 * 1. checks the input, that the stock is on the vault's list (C22) and that the wallet holds the
 *    USDT, as sendGift does; then asks the wallet's capabilities: anything but atomic "supported"
 *    or "ready" for chain 56 (batchAllowed, C52) returns plain no_batch;
 * 2. "quote" (POST /api/quote with batch true). An approve answer means the server could not prove
 *    the approval and swap together: plain simulation_unavailable. A batch answer must carry
 *    exactly approve(router, this amount) on USDT and comes only while the router allowance is
 *    short; a swap answer only while it is not (C53). The swap must be for this stock and amount,
 *    to the pinned router, with no value and a minimum exactly 1 percent under the expected
 *    amount, which is parsed once into G (C55);
 * 3. a sender who already holds the stock gets plain holds_stock (C54 (ii): the router's calldata
 *    minimum cannot be decoded, so only an empty balance makes createGift's exact pull prove the
 *    swap delivered G);
 * 4. a claim key from Web Crypto (C11), its key proof and the sealed note; "key-pending" with the
 *    record the page stores before going on (C58);
 * 5. the exact call list from Moi's constants and the vault's list, the swap alone from the reply,
 *    checked by checkBatchCalls (C53), then simulated as one block from the sender and proven by
 *    proveBatch (C61): a node that refuses or times out is plain simulation_unavailable, a failed
 *    proof plain simulation_failed;
 * 6. "batch" with the calls and the approval amounts, then wallet.sendCalls with exactly those
 *    frozen calls. A rejection (4001) throws declined; an EIP-5792 code meaning nothing was sent
 *    (5700, 5710, 5750, 5760) returns plain nothing_sent (C59); any other error throws
 *    batch_unproven;
 * 7. "batch-sent", then wallet.callsStatus every 1.5 s for at most 2 minutes, read as a lead
 *    (C57). Only a confirmed atomic chain-56 report with one receipt counts, and its hash is read
 *    from Moi's own node: a successful receipt with exactly one GiftCreated from the pinned vault
 *    for this sender and key, in this stock for exactly G, then the vault's record of that gift:
 *    Open, from the wallet, this stock, this key, exactly G (C56);
 * 8. "link-ready" with the link, then "done", and returns made.
 * Before "batch" the wallet was never asked, and every error says nothing was spent. After it the
 * only errors are declined and batch_unproven, whose stillHeld says to keep the saved key and check
 * Your gifts. The claim key goes into no request, error or step except key-pending and link-ready
 * (C12). Throws SendGiftError only.
 */
export async function* sendGiftBatch(deps: BatchDeps, input: SendGiftInput): AsyncGenerator<BatchStep, BatchOutcome, void> {
  const state: BatchState = { held: "Nothing was spent.", giftId: null, claimKey: null, asked: false };
  try {
    return yield* sendBatch(deps, input, state);
  } catch (err) {
    const typed = typedError(err, state);
    if (state.asked && typed.code === "unexpected") {
      throw new SendGiftError("batch_unproven", "Something unexpected went wrong after your wallet was asked, so Moi made no link.", state.held, state.giftId);
    }
    throw typed;
  }
}

async function* sendBatch(deps: BatchDeps, input: SendGiftInput, state: BatchState): AsyncGenerator<BatchStep, BatchOutcome, void> {
  const stop: Stop = (code, message) => new SendGiftError(code, message, state.held, state.giftId);
  const client: PublicClient = deps.publicClient;
  let vault: Address;
  let wallet: Address;
  let stock: Address;
  try {
    canonicalOrigin(deps.origin);
    vault = usableAddress(deps.vault);
    wallet = usableAddress(deps.signer?.address);
    stock = usableAddress(input?.stock);
  } catch {
    throw stop("bad_input", "This page is missing its Moi settings or a connected wallet, so nothing was sent.");
  }
  if (typeof input.note !== "string" || new TextEncoder().encode(input.note).length > MAX_NOTE_PLAINTEXT_BYTES) {
    throw stop("bad_input", `The note is too long. Keep it under ${MAX_NOTE_PLAINTEXT_BYTES} bytes.`);
  }
  const days = input.expiryDays;
  if (days !== undefined && (!Number.isSafeInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS)) {
    throw stop("bad_input", `A gift must last a whole number of days from 1 to ${MAX_EXPIRY_DAYS}.`);
  }

  let usdtDecimals: number;
  let symbol: string;
  let stockDecimals: number;
  let usdtAmount: bigint;
  try {
    await assertChain(client);
    const [listed, usdt, info] = await Promise.all([readListedTokens(client, vault), readTokenInfo(USDT, client), readTokenInfo(stock, client)]);
    if (!listed.includes(stock)) throw stop("not_listed", "That stock is not one Moi can gift.");
    usdtDecimals = usdt.decimals;
    symbol = shown(info.symbol);
    stockDecimals = info.decimals;
    try {
      usdtAmount = parseAmount(input.usdAmount, usdtDecimals);
    } catch {
      throw stop("bad_input", "The amount must be a plain number of US dollars, such as 5 or 12.50.");
    }
    if (usdtAmount > parseAmount(MAX_GIFT_USD, usdtDecimals)) throw stop("bad_input", `A gift can be at most ${MAX_GIFT_USD} US dollars.`);
    const usdtHeld = await balanceAt(client, getAddress(USDT), wallet);
    if (usdtHeld < usdtAmount) {
      throw stop("bad_input", `Your wallet holds ${formatUnits(usdtHeld, usdtDecimals)} USDT, less than the ${input.usdAmount} USDT for this gift.`);
    }
  } catch (err) {
    if (err instanceof SendGiftError) throw err;
    throw stop("chain_unavailable", "Moi could not read the blockchain just now. Try again in a minute.");
  }

  const port = deps.wallet;
  if (typeof port?.capabilities !== "function" || typeof port.sendCalls !== "function" || typeof port.callsStatus !== "function") return { kind: "plain", reason: "no_batch" };
  let able = false;
  try {
    const reply = await within(port.capabilities(), CAPABILITIES_TIMEOUT_MS);
    able = reply !== TIMED_OUT && batchAllowed(reply);
  } catch {
    able = false;
  }
  if (!able) return { kind: "plain", reason: "no_batch" };

  const usd = `${input.usdAmount} USDT`;
  yield { kind: "quote" };
  const quote = await requestBatchQuote(deps, { stock, usdAmount: input.usdAmount, wallet, batch: true }, stop);
  if (quote.step === "approve") return { kind: "plain", reason: "simulation_unavailable" };

  if (quote.step === "batch" && !checkApproveTx(quote.approveTx, { token: USDT, spender: EXPECTED_ROUTER, amount: usdtAmount }).ok) {
    throw stop("quote_refused", "Moi's USDT approval did not match this gift exactly, so nothing was signed.");
  }
  const expectedOut = BigInt(quote.expectedOut);
  // C55: the one parse of the minimum. G is the gift: the vault approval, createGift and the
  // read-back all use this value, and up to 1 percent more stays with the sender.
  const G = BigInt(quote.minOut);
  const fairSwap =
    getAddress(quote.stock) === stock &&
    quote.usdAmount === input.usdAmount &&
    getAddress(quote.swapTx.to) === EXPECTED_ROUTER &&
    expectedOut > 0n &&
    G > 0n &&
    G === (expectedOut * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  if (!fairSwap) throw stop("quote_refused", "Moi's trade did not match this gift's stock, amount and price protection, so nothing was bought.");

  let routerAllowance: bigint;
  let stockHeld: bigint;
  try {
    [routerAllowance, stockHeld] = await Promise.all([
      client.readContract({ address: getAddress(USDT), abi: erc20Abi, functionName: "allowance", args: [wallet, EXPECTED_ROUTER] }),
      balanceAt(client, stock, wallet),
    ]);
  } catch {
    throw stop("chain_unavailable", "Moi could not read your wallet's balances just now. Try again in a minute.");
  }
  const approveUsdt = routerAllowance < usdtAmount;
  if (approveUsdt !== (quote.step === "batch")) {
    throw stop("quote_refused", "Moi's quote and your wallet's USDT approval do not agree just now, so nothing was signed. Try again in a minute.");
  }
  // C54 (ii): createGift pulls exactly G from the sender, which proves the swap delivered G only
  // when the sender held none of the stock before. The router's own minimum is not decoded: its
  // swap selector has no published signature and the router is a proxy whose code can change.
  if (stockHeld > 0n) return { kind: "plain", reason: "holds_stock" };

  const key = newClaimKey();
  state.claimKey = key.privateKey;
  const keyProof = await signKeyProof(key.privateKey, vault, CHAIN_ID, wallet);
  const sealedNote = await sealNote(key.privateKey, input.note);
  let nowSeconds: bigint;
  try {
    nowSeconds = (await client.getBlock({ blockTag: "latest" })).timestamp;
  } catch {
    throw stop("chain_unavailable", "Moi could not read the time from the chain, so nothing was signed.");
  }
  const expiry = days === undefined ? defaultExpiry(nowSeconds) : nowSeconds + BigInt(days) * DAY_SECONDS;
  const createTx = buildCreateGiftTx({ vault, token: stock, amount: G, claimKeyAddress: key.address, expiry, sealedNote, keyProof, nowSeconds });
  const pending: PendingGift = { senderAddress: wallet, claimKey: key.privateKey, sealedNote, createdAt: Number(nowSeconds), landsBefore: Number(expiry) - VAULT_MIN_LIFETIME_S };
  yield { kind: "key-pending", pending };

  const usdtApproval = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [EXPECTED_ROUTER, usdtAmount] });
  const vaultApproval = buildApproveVaultTx({ token: stock, amount: G, vault });
  const calls: readonly BatchCall[] = Object.freeze(
    [
      ...(approveUsdt ? [{ to: getAddress(USDT), data: usdtApproval, value: 0n } as const] : []),
      { to: EXPECTED_ROUTER, data: quote.swapTx.data, value: 0n } as const,
      { to: vaultApproval.to, data: vaultApproval.data, value: 0n } as const,
      { to: createTx.to, data: createTx.data, value: 0n } as const,
    ].map((call) => Object.freeze(call)),
  );
  if (!checkBatchCalls(calls, { wallet, vault, stock, usdtAmount, approveUsdt, gift: G, claimKeyAddress: key.address })) {
    throw stop("quote_refused", "The calls for this gift did not match what Moi expects, so your wallet was not asked for anything.");
  }

  const reads = batchReads({ wallet, stock, vault });
  const sim = await simulateBatch(client, wallet, [...reads, ...calls.map(({ to, data }) => ({ to, data })), ...reads]);
  if (sim === null) return { kind: "plain", reason: "simulation_unavailable" };
  if (!proveBatch(sim, { wallet, usdtAmount, stock, gift: G, vault, claimKeyAddress: key.address })) return { kind: "plain", reason: "simulation_failed" };

  const allow: readonly AllowAmount[] = Object.freeze([
    ...(approveUsdt ? [{ amount: formatUnits(usdtAmount, usdtDecimals), symbol: "USDT" }] : []),
    { amount: formatUnits(G, stockDecimals), symbol },
  ]);
  yield { kind: "batch", calls, allow };

  // WHY: from here the wallet may have sent the batch, so every stop says to keep the key (C58).
  state.asked = true;
  const unsent = `Your ${usd} is still in your wallet. The saved gift key stays until the chain shows it made no gift.`;
  state.held = `Your wallet was asked to buy ${symbol} with ${usd} and lock it as a gift in one step. ${KEEP_KEY}`;
  let sent: unknown;
  try {
    sent = await port.sendCalls(calls);
  } catch (err) {
    if (isUserRejection(err)) throw new SendGiftError("declined", "You declined in your wallet, so Moi stopped here.", unsent, null);
    const code = firstCode(err);
    if (code !== null && NOTHING_SENT_CODES.has(code)) return { kind: "plain", reason: "nothing_sent" };
    throw stop("batch_unproven", "Your wallet did not say whether it sent the gift, so Moi made no link.");
  }
  const id = batchIdOf(sent);
  if (id === null) throw stop("batch_unproven", "Your wallet did not return a batch id Moi can follow, so Moi made no link.");
  yield { kind: "batch-sent", id };

  const sleep = deps.sleep ?? defaultSleep;
  const deadline = deps.now() + STATUS_WAIT_MS;
  let hash: Hex;
  for (;;) {
    let reply: unknown = null;
    try {
      const answer = await within(port.callsStatus(id), STATUS_CALL_TIMEOUT_MS);
      reply = answer === TIMED_OUT ? null : answer;
    } catch {
      reply = null;
    }
    const read = readCallsStatus(reply);
    if (read.kind === "confirmed") {
      hash = read.hash;
      break;
    }
    if (read.kind === "unproven") throw stop("batch_unproven", `${read.why} Moi made no link.`);
    if (deps.now() + STATUS_POLL_MS > deadline) throw stop("batch_unproven", "Your wallet has not confirmed the gift after 2 minutes, so Moi made no link yet.");
    await sleep(STATUS_POLL_MS);
  }

  let receipt: TransactionReceipt;
  try {
    receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_WAIT_MS });
  } catch {
    throw stop("batch_unproven", `Moi's node cannot find transaction ${hash} on BNB Smart Chain, so Moi made no link.`);
  }
  let found: Found | null = null;
  try {
    found = receipt.status === "success" ? giftInReceipt(receipt, vault, wallet, key.address) : null;
  } catch {
    found = null;
  }
  if (found === null || found.token !== stock || found.amount !== G) {
    throw stop("batch_unproven", `Transaction ${hash} does not show the vault making this gift, so Moi made no link.`);
  }
  const giftId = found.giftId;
  state.giftId = giftId;
  const amountText = `${formatUnits(G, stockDecimals)} ${symbol}`;
  const until = new Date(Number(expiry) * 1000).toISOString().slice(0, 10);
  state.held = `Gift ${giftId} holds your ${amountText} in the Moi vault. As its sender you can take it back after it expires on ${until}. ${KEEP_KEY}`;

  let stored: Awaited<ReturnType<typeof readGift>>;
  try {
    stored = await readGift(client, vault, giftId);
  } catch {
    throw stop("batch_unproven", `Gift ${giftId} was made, but Moi could not read it back from the vault, so it made no link.`);
  }
  const asAsked = stored.state === "Open" && stored.claimKey === key.address && stored.token === stock && stored.sender === wallet && stored.amount === G;
  if (!asAsked) throw stop("batch_unproven", `Gift ${giftId} was made, but the vault's record of it is not the gift Moi asked for, so Moi made no link.`);

  const link = buildLink(canonicalOrigin(deps.origin), giftId, key.privateKey);
  yield { kind: "link-ready", giftId, link };
  yield { kind: "done", giftId, link };
  return { kind: "made", giftId, link };
}
