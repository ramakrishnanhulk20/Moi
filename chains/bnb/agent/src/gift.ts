import { MAX_SEALED_TEXT_BYTES } from "@moi/base/note";
import { bStockGiftVaultAbi } from "@moi/bnb/escrow/abi";
import { checkBnbOrder } from "@moi/bnb/escrow/orderCheck";
import { offeredForPurchase } from "@moi/bnb/escrow/value";
import { escrowVault } from "@moi/bnb/escrow/vault";
import { parseAmount } from "@moi/bnb/src/amounts.ts";
import { rawToShares, readTokenInfo } from "@moi/bnb/src/chain.ts";
import { decimalBig, hexBytes } from "@moi/escrow/orderCommon";
import { PAYER_PROOF_LIFETIME_SECONDS, payerProofTypedData, payerProofTypes, type PayerProofTypedData } from "@moi/escrow/payerProof";
import { parseAddress } from "@moi/escrow/registry";
import { BNB_USDT, PERMIT2, moiDomain, type GiftTerms } from "@moi/escrow/typedData";
import {
  decodeErrorResult,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  isHex,
  maxUint256,
  maxUint64,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { z } from "zod";
import type { BawRunner } from "./baw.ts";
import { makeBuyClient, type BuyClient } from "./buyClient.ts";
import { sameAddress, shown } from "./checks.ts";
import { GiftCancelled, GiftError, moiRefusalWords } from "./errors.ts";
import { keyProofFor, linkFor, newClaimKey, readBoughtGift, sealNoteFor } from "./giftV3.ts";
import { saveNewLink } from "./linkfile.ts";
import { removePendingRecord, savePendingRecord, type PendingRecord } from "./pending.ts";
import type { EscrowPinned } from "./pinned.ts";
import { preflight } from "./preflight.ts";
import { previewFlags, previewRisksSchema, signTypedData } from "./sign.ts";

export { GiftCancelled, GiftError } from "./errors.ts";

export type GiftDeps = {
  baw: BawRunner;
  client: PublicClient;
  pinned: EscrowPinned;
  /** Stands in for the global fetch on Moi's routes. */
  fetchImpl: typeof fetch;
  /** The vault approver every ServerOk must recover to: BNB_APPROVER, from the deploy record, unless a test names its own. */
  approver: Address;
  linkDir: string;
  /**
   * True when the command runs with --yes: nobody reads the questions and `confirm` answers yes to every one, so a
   * transaction Binance flags is refused instead of asked about.
   */
  unattended: boolean;
  confirm: (summary: string) => Promise<boolean>;
  log: (line: string) => void;
};

/** `usd` is the dollars of USDT the gift buys, such as "5" or "12.50". `days` is how long it waits to be opened. */
export type GiftInput = { ticker: string; usd: string; note: string; days?: number };

export type GiftResult = { giftId: bigint; linkFile: string; txs: Hex[] };

/** The website's own words for a stock Moi does not sell on BNB Chain, SPYB and QQQB among them. */
export const NOT_SOLD_WORDS = "Moi does not sell this stock on BNB Chain. Pick another stock.";

const CHAIN_ID = 56;
// Room for Moi's clock to run ahead of the chain time the agent reads (buyCommon.ts PAYER_PROOF_SKEW_SECONDS).
const PAYER_PROOF_SKEW_SECONDS = 60n;
const MAX_DAYS = 90;
const DEFAULT_DAYS = 30;
const DAY_SECONDS = 86_400n;
// How long a saved key waits before the quote names a deadline (buyCommon.ts LANDS_BEFORE_START_SECONDS): longer
// than any order window, so a purchase sent in that time can still land before its key is let go.
const LANDS_BEFORE_START_SECONDS = 900n;
// The send page's bounds for a gift to one person; Moi's server holds the same ones when it signs.
const MIN_GIFT_USD = 1n;
const MAX_GIFT_USD = 100n;
// The send page keeps dollars in millionths; BSC-USD counts in 18 places.
const DOLLAR_PLACES = 6;
const BSC_USD_DECIMALS = 18;
// The send page shows 98 percent of the quote as "at least": the purchase's own floor is 99 percent at signing, so
// the figure holds through a price move of about 1 percent (sendBuy.ts DISPLAY_FLOOR_PERCENT).
const DISPLAY_FLOOR_PERCENT = 98n;
const SHARE_PLACES = 4;
const SHARE_FINEST = 12;
// The vault's list is owner-curated and short; a far longer one means something is wrong, and reading each symbol
// is one RPC call.
const MAX_LISTED_TOKENS = 100;
const TICKER_TEXT = /^[A-Za-z][A-Za-z0-9.]{0,11}$/;
const UNREACHABLE_WORDS = "Moi's server did not answer, so the agent stopped. Nothing was spent. Try again in a minute.";
// The send page's PRICE_MOVED stop, in the agent's words: the page prices the gift again, the agent asks for a new run.
const PRICE_MOVED_WORDS = "The price moved since you confirmed. Nothing was spent. Run the gift command again for a fresh price.";
const BSC_USD = getAddress(BNB_USDT);
const PERMIT2_ADDRESS = getAddress(PERMIT2);
const RECEIPT_TIMEOUT_MS = 120_000;
// The least time left on the order for Moi to send it (bnbBuyRun.ts RELAY_LEAST_SECONDS): its relayer may wait 15 s
// for its send lock, and a purchase sent later reverts on the vault.
const RELAY_LEAST_SECONDS = 15n;
const SIMULATION_OK = "000000000";
const ID_TEXT = /^[A-Za-z0-9_-]{1,128}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

const lower = (a: Address) => a.toLowerCase();

const previewSchema = z
  .object({
    requestId: z.string().regex(ID_TEXT),
    simulationResult: z
      .object({
        simulationCode: z.string().max(32).nullable().optional(),
        preCheckCode: z.string().max(64).nullable().optional(),
        authorityChanges: z.array(z.unknown()).max(50).nullable().optional(),
      })
      .loose()
      .nullable()
      .optional(),
    risks: previewRisksSchema,
    requireConfirmation: z.boolean().optional(),
  })
  .loose();
const executeSchema = z.object({ status: z.string().max(32), txHash: z.string().regex(TX_HASH).nullable() }).loose();

type Stock = { address: Address; symbol: string; decimals: number; uiMultiplier: bigint | null };

/**
 * C22: the stock comes only from the version 3 vault's on-chain list, matched on each token's own symbol() read
 * from chain. "NVDA" matches the symbol NVDA or NVDAB. No match, or more than one, refuses.
 */
async function resolveStock(client: PublicClient, vault: Address, ticker: string): Promise<Stock> {
  const wanted = ticker.toUpperCase();
  const listed = await escrowVault(client, vault).listedTokens();
  if (listed.length > MAX_LISTED_TOKENS) throw new GiftError("The vault lists more tokens than Moi will read, so Moi stopped.");
  const tokens = await Promise.all(listed.map(async (address) => ({ address, ...(await readTokenInfo(address, client)) })));
  const matches = tokens.filter((t) => {
    const symbol = t.symbol.toUpperCase();
    return symbol === wanted || symbol === `${wanted}B`;
  });
  if (matches.length === 0) throw new GiftError(`${wanted} is not a stock Moi can gift. Only stocks listed in Moi's BNB Chain vault can be gifted.`);
  if (matches.length > 1) throw new GiftError(`${wanted} matches more than one stock in Moi's BNB Chain vault, so Moi will not guess. Use the full symbol.`);
  const [stock] = matches as [(typeof matches)[number]];
  return { address: getAddress(stock.address), symbol: shown(stock.symbol, 16), decimals: stock.decimals, uiMultiplier: stock.uiMultiplier };
}

/**
 * The gift's USDT in BSC-USD's 18 decimals, from dollars written as the send page keeps them: at most six decimal
 * places (millionths of a dollar), from MIN_GIFT_USD to MAX_GIFT_USD. `usdText` is the same amount written back.
 */
function giftAmount(usd: string): { amountIn: bigint; usdText: string } {
  let micro: bigint;
  try {
    micro = parseAmount(usd, DOLLAR_PLACES);
  } catch {
    throw new GiftError("The amount must be a plain number of US dollars, such as 5 or 12.50.");
  }
  if (micro < MIN_GIFT_USD * 10n ** BigInt(DOLLAR_PLACES) || micro > MAX_GIFT_USD * 10n ** BigInt(DOLLAR_PLACES)) {
    throw new GiftError(`A gift must be from ${MIN_GIFT_USD} to ${MAX_GIFT_USD} US dollars.`);
  }
  return { amountIn: micro * 10n ** BigInt(BSC_USD_DECIMALS - DOLLAR_PLACES), usdText: formatUnits(micro, DOLLAR_PLACES) };
}

/**
 * A token amount as a share count, as the send page writes one (giftView.ts sharesText): up to four decimal places,
 * cut and never rounded up; an amount too small for four keeps its first two digits that are not zero.
 */
function sharesText(units: bigint, decimals: number): string {
  const digits = units.toString().padStart(decimals + 1, "0");
  const whole = BigInt(digits.slice(0, digits.length - decimals));
  const fraction = digits.slice(digits.length - decimals).padEnd(SHARE_FINEST, "0").slice(0, SHARE_FINEST);
  let keep = SHARE_PLACES;
  if (whole === 0n && fraction.startsWith("0".repeat(SHARE_PLACES))) {
    const first = fraction.search(/[1-9]/);
    if (first === -1) return "0";
    keep = Math.min(SHARE_FINEST, first + 2);
  }
  const cut = fraction.slice(0, keep).replace(/0+$/, "");
  const wholeText = whole.toLocaleString("en-US");
  return cut === "" ? wholeText : `${wholeText}.${cut}`;
}

/** Moi's words for a refusal from its routes, with its code after them; before payment, saying nothing was spent. */
function refusedWords(code: string, relay: boolean): string {
  const words = moiRefusalWords(code, relay);
  const spent = relay || words.includes("Nothing was spent") ? words : `${words} Nothing was spent.`;
  return `${spent} (Moi: ${shown(code, 64)})`;
}

/** The agent wallet's address once preflight finds nothing to fix; otherwise every problem, one line each. */
async function readyWallet(deps: Pick<GiftDeps, "baw" | "log">, need: { giftUsd?: string } = {}): Promise<Address> {
  deps.log("Checking your Binance agent wallet.");
  const check = await preflight(deps.baw, need);
  if (!check.ready || check.address === null) {
    throw new GiftError(["Your Binance agent wallet is not ready:", ...check.problems.map((p) => `- ${p}`)].join("\n"));
  }
  return check.address;
}

/**
 * Buys `input.usd` dollars of a listed stock through Moi's BNB routes, exactly as the send page does, into the version
 * 3 vault as a gift for one person, and saves its link. In order: the input is whole; the agent wallet is ready
 * (preflight); the stock is on the vault's on-chain list and offered for purchase (never SPYB or QQQB); Moi's price,
 * shown as "at least N shares", and the sender's yes; a fresh claim key, its key proof and the sealed note, and the
 * key's record saved with landsBefore at chain time plus 900 seconds, before any signature; the payer proof (the
 * challenge checked, then signed by Binance); the quote, judged by the shared checkBnbOrder against what the agent
 * asked for, refused when its floor is under the "at least" figure the sender agreed to, and the record moved to the
 * order's deadline; an approval of exactly the gift's USDT to Permit2 only when the chain says the allowance is
 * short, then the allowance read again on chain; at least 15 seconds left on the order, then the checked order's own
 * Permit2 message signed by Binance; Moi's relay; the gift read back from the receipt and the vault; the link written to
 * `${linkDir}/gift-<id>.txt`, and only then the record deleted. A stop before the Permit2 signature deletes the record,
 * a stop from it on keeps it and says where (C12: the key and the link never reach `log` or a thrown message).
 * Throws GiftError with a plain-English reason; GiftCancelled when `confirm` answers no.
 */
export async function sendGift(deps: GiftDeps, input: GiftInput): Promise<GiftResult> {
  if (typeof input.ticker !== "string" || !TICKER_TEXT.test(input.ticker)) {
    throw new GiftError("That is not a stock ticker. Use letters such as NVDA.");
  }
  if (typeof input.note !== "string" || new TextEncoder().encode(input.note).length > MAX_SEALED_TEXT_BYTES) {
    throw new GiftError(`The note is too long. Keep it to ${MAX_SEALED_TEXT_BYTES} bytes or fewer.`);
  }
  if (input.days !== undefined && (!Number.isSafeInteger(input.days) || input.days < 1 || input.days > MAX_DAYS)) {
    throw new GiftError(`The gift must last a whole number of days from 1 to ${MAX_DAYS}.`);
  }
  const { client, pinned } = deps;
  const vault = pinned.vault;

  const { amountIn, usdText } = giftAmount(input.usd);
  const days = input.days ?? DEFAULT_DAYS;

  const wallet = await readyWallet(deps, { giftUsd: usdText });
  const stock = await resolveStock(client, vault, input.ticker);
  if (!offeredForPurchase(stock.address)) throw new GiftError(NOT_SOLD_WORDS);

  const buy = makeBuyClient({ origin: pinned.serverOrigin, fetch: deps.fetchImpl });
  const price = await buy.price({ vault, token: stock.address, slots: 1, amountIn });
  if (price.kind !== "price") throw new GiftError(price.kind === "refused" ? refusedWords(price.code, false) : UNREACHABLE_WORDS);
  const shownAtLeast = (price.stockOut * DISPLAY_FLOOR_PERCENT) / 100n;
  const shares = sharesText(rawToShares(shownAtLeast, stock.uiMultiplier), stock.decimals);
  deps.log(`For ${usdText} USDT, your friend gets at least ${shares} shares of ${stock.symbol}.`);
  const question = `Buy at least ${shares} shares of ${stock.symbol} with ${usdText} USDT from your Binance agent wallet ${wallet}, as a gift that waits up to ${days} days to be opened?`;
  if (!(await deps.confirm(question))) throw new GiftCancelled("Stopped before buying. Nothing was spent.");

  const { key } = newClaimKey();
  try {
    const claimKey = privateKeyToAddress(key);
    const keyProof = await keyProofFor(key, vault, wallet);
    const note = await sealNoteFor(input.note, key, vault);
    const [now, firstId] = await Promise.all([chainTime(client), escrowNextGiftId(client, vault)]);
    const terms: GiftTerms = { token: stock.address, slots: 1, opensAt: 0n, expiry: now + BigInt(days) * DAY_SECONDS, gateToken: zeroAddress, gateMin: 0n, claimKey };
    const record: PendingRecord = { key, vault, sender: wallet, landsBefore: Number(now + LANDS_BEFORE_START_SECONDS), firstId: firstId.toString(), createdAt: Number(now) };
    const recordFile = await savePendingRecord(deps.linkDir, record);
    return await pay(deps, { buy, wallet, stock, amountIn, usdText, shownAtLeast, key, keyProof, note, terms, record, recordFile });
  } catch (err) {
    throw withoutKey(err, key);
  }
}

type Buying = {
  buy: BuyClient;
  wallet: Address;
  stock: Stock;
  amountIn: bigint;
  usdText: string;
  /** The stock, in token units, behind the "at least N shares" the sender said yes to. */
  shownAtLeast: bigint;
  key: Hex;
  keyProof: Hex;
  note: Hex;
  terms: GiftTerms;
  record: PendingRecord;
  recordFile: string;
};

/**
 * Everything after the key's record is saved. Until the Permit2 signature is asked for, a stop deletes the record:
 * nothing can be paid without that signature. From then on every stop keeps it, because money may move, and says
 * where it is. Anything that throws on the way keeps it too, as the send page keeps a saved key on the unexpected.
 */
async function pay(deps: GiftDeps, p: Buying): Promise<GiftResult> {
  const paying = { now: false };
  const stops = new WeakSet<object>();
  const kept = () => `The gift's key is kept in ${p.recordFile}. Run \`npm run moi -- status\` in a few minutes: if the purchase landed, it saves the gift's link then.`;
  const fail = async (err: GiftError): Promise<never> => {
    const stop = paying.now ? new GiftError(`${err.message} ${kept()}`) : err;
    if (!paying.now) await removePendingRecord(p.recordFile);
    stops.add(stop);
    throw stop;
  };
  const { buy, wallet } = p;
  const { client, pinned } = deps;
  const vault = pinned.vault;
  try {
    deps.log("Proving to Moi that this wallet is yours: a free signature that moves nothing.");
    const challenge = await buy.challenge(vault, wallet);
    if (challenge.kind !== "challenge") return await fail(new GiftError(challenge.kind === "refused" ? refusedWords(challenge.code, false) : UNREACHABLE_WORDS));
    const proof = payerProofFrom(challenge.typedData, vault, wallet, await chainTime(client));
    if (typeof proof === "string") {
      return await fail(new GiftError(`Moi's ownership check did not match this wallet (${proof}), so your wallet was not asked to sign it. Nothing was spent.`));
    }
    let proofSignature: Hex;
    try {
      proofSignature = await signTypedData(deps.baw, wallet, proof, { label: "Moi payer proof" });
    } catch (err) {
      if (err instanceof GiftError) return await fail(err);
      throw err;
    }

    deps.log("Asking Moi for the purchase order.");
    const ask = { vault, payer: wallet, terms: p.terms, note: p.note, amountIn: p.amountIn, keyProof: p.keyProof, path: "permit2" as const };
    const order = await buy.quote({ ...ask, payerProof: { nonce: proof.message.nonce, signature: proofSignature } });
    if (order.kind !== "order") return await fail(new GiftError(order.kind === "refused" ? refusedWords(order.code, false) : UNREACHABLE_WORDS));
    // The order is judged by the same shared check the send page runs, against what the agent itself asked for and
    // chain time read after the reply; only the checked order's own Permit2 copy ever reaches the wallet.
    const checked = await checkBnbOrder(order, { ...ask, nowSeconds: await chainTime(client) }, deps.approver);
    if (typeof checked === "string") {
      return await fail(new GiftError(`Moi's answer did not match the gift the agent asked for (${checked}), so your wallet was not asked to pay. Nothing was spent.`));
    }
    // A signed, honest order can still carry a floor under the figure the sender agreed to, when the price fell after
    // the price step; paying it could bring fewer shares than the sender was told (sendBuy.ts guardBnbQuote).
    if (checked.minStockOut < p.shownAtLeast) return await fail(new GiftError(PRICE_MOVED_WORDS));
    await savePendingRecord(deps.linkDir, { ...p.record, landsBefore: Number(checked.deadline) });

    const txs: Hex[] = [];
    // The order's own allowance figure is the server's word, bound to nothing it signed; the chain decides.
    const before = await permit2Allowance(client, wallet);
    if (before === null) {
      return await fail(
        new GiftError("Moi could not read what your wallet lets Permit2 spend, so it stopped before asking for any approval or payment signature. Nothing was spent. Run the gift command again."),
      );
    }
    if (before < p.amountIn) {
      deps.log(`Your wallet lets Permit2 spend less than this gift, so it first approves exactly ${p.usdText} USDT to Permit2. This one costs a small BNB fee.`);
      const approve: Call = { to: BSC_USD, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2_ADDRESS, p.amountIn] }) };
      try {
        const approved = await contractCall(deps, wallet, approve, {
          question: `Let Permit2, the payment contract Moi's vault takes USDT through, spend exactly ${p.usdText} USDT from your wallet ${wallet}?`,
          stopped: "Stopped before the approval. Nothing was spent.",
          waiting: () => "The approval is waiting for your OK in the Binance App, so Moi stopped here and signed no payment. Once you approve it there, run the gift command again.",
        });
        txs.push(approved.hash);
      } catch (err) {
        if (err instanceof GiftError) return await fail(err);
        throw err;
      }
      const allowed = await permit2Allowance(client, wallet);
      if (allowed === null || allowed < p.amountIn) {
        return await fail(
          new GiftError(
            allowed === null
              ? "Moi could not read what your wallet lets Permit2 spend after the approval, so it stopped before the payment signature. No USDT was spent. Run the gift command again."
              : "The approval went through, but your wallet still lets Permit2 spend less than this gift, so Moi stopped before the payment signature. No USDT was spent.",
          ),
        );
      }
    }

    // The approval and its question can take minutes, so the time left is judged again before the payment signature:
    // a signature over an order that can no longer be sent only leaves a key to settle later.
    if (checked.deadline - (await chainTime(client)) < RELAY_LEAST_SECONDS) {
      return await fail(
        new GiftError("Moi's price ran out of time before the payment was signed, so the agent did not ask for that signature. No USDT was spent. Run the gift command again for a fresh price."),
      );
    }

    // From the payment signature on, a stop keeps the key: Binance may have signed even when its answer is lost.
    paying.now = true;
    deps.log(`Signing the payment: a free signature that lets Moi's vault take exactly ${p.usdText} USDT for this gift.`);
    let permitSignature: Hex;
    try {
      permitSignature = await signTypedData(deps.baw, wallet, checked.typedData, { label: "Moi purchase" });
    } catch (err) {
      if (err instanceof GiftError) return await fail(err);
      throw err;
    }
    if (checked.deadline - (await chainTime(client)) < RELAY_LEAST_SECONDS) {
      return await fail(new GiftError("Moi's price ran out of time before the purchase was sent, so the agent did not send it. Nothing was spent. Run the gift command again for a fresh price."));
    }

    deps.log("Moi is sending the purchase privately and paying its network fee.");
    const relayed = await buy.relay({
      vault,
      terms: p.terms,
      note: p.note,
      keyProof: p.keyProof,
      buy: { payer: wallet, amountIn: p.amountIn, minStockOut: checked.minStockOut, deadline: checked.deadline },
      routeHash: checked.routeHash,
      permitNonce: checked.nonce,
      permitSignature,
      serverOk: checked.serverOk,
    });
    if (relayed.kind !== "sent") {
      return await fail(
        new GiftError(relayed.kind === "refused" ? refusedWords(relayed.code, true) : "Moi did not answer after the purchase was handed to it, so the agent cannot tell whether it was sent."),
      );
    }
    txs.push(relayed.hash);
    const found = await readBoughtGift(client, vault, relayed.hash, { claimKey: p.terms.claimKey, sender: wallet, amountIn: p.amountIn, minStockOut: checked.minStockOut });
    if (typeof found === "string") {
      return await fail(new GiftError(`Moi sent the purchase in transaction ${relayed.hash}, but the agent could not read the gift back from BNB Chain (${found}).`));
    }
    if (found.token !== p.stock.address || found.slots !== 1) {
      return await fail(new GiftError(`Gift ${found.giftId} in transaction ${relayed.hash} is not the gift the agent asked for, so it saved no link.`));
    }

    const link = linkFor(pinned.linkOrigin, vault, found.giftId, p.key);
    const linkFile = await saveNewLink(deps.linkDir, found.giftId, `${link}\n`);
    await removePendingRecord(p.recordFile);
    deps.log(`Gift ${found.giftId} is ready. The link is saved in ${linkFile}. Send it to your friend.`);
    return { giftId: found.giftId, linkFile, txs };
  } catch (err) {
    if (typeof err === "object" && err !== null && stops.has(err)) throw err;
    const reason = withoutKey(err, p.key);
    const said = reason instanceof GiftError ? reason.message : `Something unexpected went wrong (${shown(reason instanceof Error ? reason.message : "no detail", 200)}), so Moi stopped here.`;
    throw new GiftError(`${said} ${kept()}`);
  }
}

/** How a take-back ended: the vault's own event for this gift and the agent wallet, in transaction `hash`. */
export type TakenBack = { giftId: bigint; hash: Hex; event: "GiftTakenBack" | "DropClosed" };

export type TakeBackDeps = Pick<GiftDeps, "baw" | "client" | "pinned" | "unattended" | "confirm" | "log">;

// Why a version 3 vault undoes a take-back, by its own error's name (the send page's sentWords.ts VAULT_BACK_WORDS).
const BACK_WORDS: Readonly<Record<string, string>> = {
  NotSender: "Only the wallet that sent this gift can take it back.",
  GiftExpired: "This gift has run out, so it can't be taken back now. Any wallet can return it to the wallet that sent it with the vault's refund.",
  PayoutMismatch: "The stock token moved a different amount than asked, so nothing changed. Try again in a minute.",
  BalanceReadGasTooLow: "The wallet set too little gas for this. Try again and let the wallet set the fee.",
  GiftNotOpen: "This gift is no longer open, so there is nothing left to take back.",
  GiftNotExpired: "This gift has not run out of time yet.",
  NotADrop: "This gift is for one person, so it is taken back, not closed.",
  NotPersonalGift: "This is a drop, so the wallet that sent it closes it.",
};

/**
 * The revert data in an eth_call failure, from any error in its cause chain, or null when there is none (the node
 * did not answer, say). Read by shape, not by class: the agent's node client is built in @moi/bnb, whose viem copy
 * is not this package's, so an instanceof test on viem's BaseError would miss every real revert.
 */
function revertDataOf(error: unknown): Hex | null {
  let node: unknown = error;
  for (let depth = 0; depth < 10 && typeof node === "object" && node !== null; depth += 1) {
    const data: unknown = (node as { data?: unknown }).data;
    const found: unknown = typeof data === "object" && data !== null ? (data as { data?: unknown }).data : data;
    if (typeof found === "string" && isHex(found, { strict: true })) return found;
    node = (node as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Takes one of the agent wallet's own gifts back from the version 3 vault: takeBack(giftId) for a gift to one person,
 * close(giftId) for a drop. In order: the wallet must be ready (preflight); getGift must show the gift Open and sent
 * by the agent wallet; the call is run unsent from that wallet (eth_call), and a revert stops it with the vault's
 * error by name, before Binance is asked anything. A failed read of that kind lets Binance's own preview judge the
 * call, as the send page lets the wallet judge it, so Moi's node being down never blocks a sender's way back. Then
 * the contractCall path, and the take-back counts as done only when its receipt holds the vault's own GiftTakenBack
 * (or DropClosed) for this gift and this sender. Throws GiftError with a plain-English reason.
 */
export async function takeBackGift(deps: TakeBackDeps, giftId: bigint): Promise<TakenBack> {
  if (typeof giftId !== "bigint" || giftId < 1n || giftId > maxUint256) throw new GiftError("A gift number is a whole number such as 41.");
  const wallet = await readyWallet(deps);
  const vault = escrowVault(deps.client, deps.pinned.vault);
  const gift = await vault.getGift(giftId);
  if (gift.state !== "Open") throw new GiftError(`Gift ${giftId} is not open in Moi's BNB Chain vault, so there is nothing to take back.`);
  if (!sameAddress(gift.sender, wallet)) throw new GiftError(`Gift ${giftId} was not sent by your Binance agent wallet ${wallet}, so the agent cannot take it back.`);

  const drop = gift.slots > 1;
  const call: Call = { to: vault.address, data: encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: drop ? "close" : "takeBack", args: [giftId] }) };
  let undone: Hex | null = null;
  try {
    await deps.client.call({ account: wallet, to: call.to, data: call.data });
  } catch (err) {
    undone = revertDataOf(err);
  }
  if (undone !== null) {
    let name: string | undefined;
    try {
      name = decodeErrorResult({ abi: bStockGiftVaultAbi, data: undone }).errorName;
    } catch {
      name = undefined;
    }
    const words = name !== undefined && Object.hasOwn(BACK_WORDS, name) ? (BACK_WORDS[name] as string) : "The chain turned that down.";
    throw new GiftError(`Moi's vault would turn this down (${name ?? "an error it did not name"}): ${words} Nothing was sent.`);
  }

  const { hash, receipt } = await contractCall(deps, wallet, call, {
    question: `${drop ? "Close" : "Take back"} gift ${giftId} and return its unopened stock from Moi's vault to your Binance agent wallet ${wallet}?`,
    stopped: "Stopped before taking the gift back. Nothing was sent.",
    waiting: () => "Taking the gift back is waiting for your OK in the Binance App, so Moi stopped here. Once you approve it there, the stock comes back to your wallet.",
  });
  const event = drop ? "DropClosed" : "GiftTakenBack";
  let recorded = false;
  try {
    recorded = receipt.logs.some((log) => {
      const decoded = vault.decodeEvent(log);
      if (decoded === null || (decoded.eventName !== "GiftTakenBack" && decoded.eventName !== "DropClosed")) return false;
      return decoded.eventName === event && decoded.args.giftId === giftId && sameAddress(decoded.args.sender, wallet);
    });
  } catch {
    recorded = false;
  }
  if (!recorded) {
    throw new GiftError(`Transaction ${hash} went through, but Moi's vault did not record taking gift ${giftId} back to your wallet. Look the gift up before trying again.`);
  }
  deps.log(`Gift ${giftId} is back in your Binance agent wallet ${wallet}. Transaction ${hash}.`);
  return { giftId, hash, event };
}

// C12: whatever went wrong, an error that carries the claim key in any form is replaced.
function withoutKey(err: unknown, claimKey: Hex): unknown {
  const bare = claimKey.slice(2).toLowerCase();
  let node: unknown = err;
  for (let depth = 0; depth < 8 && node !== null && node !== undefined; depth += 1) {
    const text = node instanceof Error ? `${node.message}\n${node.stack ?? ""}` : String(node);
    if (text.toLowerCase().includes(bare)) {
      return new GiftError("Something failed after the gift key was made. The key was not shown anywhere.");
    }
    node = node instanceof Error ? node.cause : undefined;
  }
  return err;
}

/** A call to one contract with no coin, built in this process from pinned addresses only. */
type Call = Readonly<{ to: Address; data: Hex }>;

/** The transaction was mined and reverted, so it changed nothing. */
class TxFailed extends GiftError {}

/** Binance's contract-call answered PENDING_CONFIRMATION: the Binance App holds the transaction. */
class HeldInApp extends GiftError {}

type CallTexts = {
  question: string;
  /** Said when the sender answers no, or anything fails, before the transaction is sent. */
  stopped: string;
  /** Said when the Binance App holds the transaction for the sender's approval. */
  waiting: () => string;
};

/**
 * Previews `tx` through Binance's contract-call, shows the result, asks, executes and waits for a
 * successful receipt from the sender's wallet to `tx.to` whose mined calldata is exactly `tx.data`
 * (C48). The calldata is always built in this process from pinned addresses; nothing from a server
 * reaches here (C27). A preview whose simulation lists any authority change (a change to who
 * controls the wallet) is refused outright, with or without `deps.unattended`, after each entry is
 * logged and before any question, because no Moi call changes one. Anything the preview flags (a
 * risk item, a flagged address, a risk behaviour or a pre-check code, by sign.ts previewFlags) is
 * shown, and the question then says so; with `deps.unattended` it refuses before execute, naming
 * the flags. Throws HeldInApp with `texts.waiting()` when the Binance App holds the transaction,
 * and sends nothing after that.
 */
async function contractCall(
  deps: Pick<GiftDeps, "baw" | "client" | "unattended" | "confirm" | "log">,
  wallet: Address,
  tx: Call,
  texts: CallTexts,
): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  const { question, stopped } = texts;
  const reply = previewSchema.safeParse(
    await deps.baw(["contract-call", "preview", "--binanceChainId", String(CHAIN_ID), "--from", lower(wallet), "--to", lower(tx.to), "--inputData", tx.data.toLowerCase()]),
  );
  if (!reply.success) throw new GiftError(`Binance's preview came back in a shape Moi does not recognise, so nothing was signed. ${stopped}`);
  const preview = reply.data;
  const code = preview.simulationResult?.simulationCode;
  if (code !== undefined && code !== null && code !== "" && code !== SIMULATION_OK) {
    throw new GiftError(`Binance's simulation says this transaction would fail (code ${shown(code, 16)}), so nothing was signed. ${stopped}`);
  }
  const authority = preview.simulationResult?.authorityChanges;
  if (authority !== undefined && authority !== null && authority.length > 0) {
    for (const entry of authority) {
      let text: string | undefined;
      try {
        text = JSON.stringify(entry);
      } catch {
        text = undefined;
      }
      deps.log(`Binance says this transaction changes who controls your wallet: ${typeof text === "string" ? shown(text, 300) : "an entry Moi cannot read"}`);
    }
    throw new GiftError(`Binance says this transaction would change who controls your wallet, which no Moi transaction does, so Moi did not send it. ${stopped}`);
  }
  deps.log(`Binance previewed it: the simulation passed${preview.requireConfirmation === true ? ", and the Binance App will ask you to approve it" : ""}.`);
  const preCheck = preview.simulationResult?.preCheckCode;
  const flags = previewFlags(preview.risks, preCheck);
  for (const flag of previewFlags(preview.risks, preCheck, true)) deps.log(`Binance flags this transaction: ${flag}`);
  // With --yes every question is answered yes unread, so a flag would be waved through by nobody.
  if (flags.length > 0 && deps.unattended) {
    throw new GiftError(
      `Binance flagged this transaction (${shown(flags.join("; "), 1_000)}), and with --yes nobody is here to judge that, so Moi did not send it. Run the command again without --yes to read the flags and decide. ${stopped}`,
    );
  }
  if (!(await deps.confirm(flags.length > 0 ? `Binance flagged this transaction, as shown above. ${question}` : question))) throw new GiftCancelled(stopped);

  const executed = executeSchema.safeParse(await deps.baw(["contract-call", "execute", "--requestId", preview.requestId]));
  if (!executed.success) throw new GiftError(`Binance's reply to sending the transaction was unreadable. Check your wallet in the Binance App. ${stopped}`);
  if (executed.data.status === "PENDING_CONFIRMATION") throw new HeldInApp(texts.waiting());
  if (executed.data.status !== "BROADCASTED" || executed.data.txHash === null) {
    throw new GiftError(`Binance reported the transaction as ${shown(executed.data.status, 32)}, not sent, so Moi stopped here. ${stopped}`);
  }
  const hash = executed.data.txHash.toLowerCase() as Hex;
  const receipt = await deps.client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
  if (receipt.status !== "success") throw new TxFailed(`Transaction ${hash} failed on chain. ${stopped}`);
  // WHY (C48): the wallet is Binance's, not this process's, so the only proof that it signed what
  // was previewed is the chain's own copy of the transaction: same sender, same target, and the
  // very bytes built here. A receipt alone says nothing about the calldata.
  const mined = await deps.client.getTransaction({ hash });
  const sameCall = typeof mined.input === "string" && mined.input.toLowerCase() === tx.data.toLowerCase();
  if (!sameCall || !sameAddress(receipt.from, wallet) || receipt.to === null || !sameAddress(receipt.to, getAddress(tx.to))) {
    throw new GiftError(`Transaction ${hash} is not the one Moi asked Binance to send, so Moi stopped. ${stopped}`);
  }
  return { hash, receipt };
}

type ProofFault = "bad_shape" | "wrong_domain" | "wrong_types" | "wrong_payer" | "expired" | "too_far";

// Exactly these keys and no others, so nothing the agent did not check can ride along to the wallet.
function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function proofTypesMatch(types: unknown): boolean {
  if (!hasKeys(types, ["PayerProof"])) return false;
  const fields = types.PayerProof;
  const want = payerProofTypes.PayerProof;
  return (
    Array.isArray(fields) &&
    fields.length === want.length &&
    want.every((field, index) => {
      const given: unknown = fields[index];
      return hasKeys(given, ["name", "type"]) && given.name === field.name && given.type === field.type;
    })
  );
}

/**
 * The send page's check on a buy challenge (buyCommon.ts payerProofLooksRight), so a server that is not Moi's cannot
 * get the wallet's signature over anything else, a Permit2 payment above all. The domain must be "Moi" version 3 on
 * chain 56 for `vault`; the types exactly PayerProof(address payer, bytes32 nonce, uint64 expires); the payer this
 * wallet; the nonce 32 bytes; `expires`, decimal text, after `nowSeconds` (chain time read after the reply) and at
 * most the server's 300-second lifetime plus 60 seconds of clock room after it. Addresses on both sides go through
 * the registry's one parser. Answers the agent's own copy, built by @moi/escrow's payerProofTypedData from the
 * checked nonce and expiry, or the first rule broken.
 */
function payerProofFrom(typedData: unknown, vault: Address, payer: Address, nowSeconds: bigint): PayerProofTypedData | ProofFault {
  if (!hasKeys(typedData, ["domain", "types", "primaryType", "message"])) return "bad_shape";
  const { domain, types, primaryType, message } = typedData;
  if (!hasKeys(domain, ["name", "version", "chainId", "verifyingContract"]) || !hasKeys(message, ["payer", "nonce", "expires"])) return "bad_shape";
  const ownVault = parseAddress(vault);
  if (domain.name !== "Moi" || domain.version !== "3" || domain.chainId !== CHAIN_ID || ownVault === null || parseAddress(domain.verifyingContract) !== ownVault) {
    return "wrong_domain";
  }
  if (primaryType !== "PayerProof" || !proofTypesMatch(types)) return "wrong_types";
  const ownPayer = parseAddress(payer);
  if (ownPayer === null || parseAddress(message.payer) !== ownPayer) return "wrong_payer";
  let nonce: Hex;
  let expires: bigint;
  try {
    nonce = hexBytes(message.nonce, 32);
    expires = decimalBig(message.expires, maxUint64);
  } catch {
    return "bad_shape";
  }
  if (expires <= nowSeconds) return "expired";
  if (expires - nowSeconds > PAYER_PROOF_LIFETIME_SECONDS + PAYER_PROOF_SKEW_SECONDS) return "too_far";
  return payerProofTypedData(moiDomain(CHAIN_ID, ownVault), ownPayer, nonce, expires);
}

const chainTime = async (client: PublicClient): Promise<bigint> => (await client.getBlock({ blockTag: "latest" })).timestamp;

/** The BSC-USD `wallet` lets Permit2 move, read from the chain; null when the node gives no number. */
async function permit2Allowance(client: PublicClient, wallet: Address): Promise<bigint | null> {
  try {
    const allowed: unknown = await client.readContract({ address: BSC_USD, abi: erc20Abi, functionName: "allowance", args: [wallet, PERMIT2_ADDRESS] });
    return typeof allowed === "bigint" ? allowed : null;
  } catch {
    return null;
  }
}

const escrowNextGiftId = (client: PublicClient, vault: Address): Promise<bigint> =>
  client.readContract({ address: vault, abi: bStockGiftVaultAbi, functionName: "nextGiftId" });
