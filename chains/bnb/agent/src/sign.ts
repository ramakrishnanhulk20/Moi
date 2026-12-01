import { recoverStrict } from "@moi/escrow/typedData";
import {
  getAddress,
  getTypesForEIP712Domain,
  hashTypedData,
  hexToBigInt,
  numberToHex,
  serializeTypedData,
  slice,
  validateTypedData,
  type Address,
  type Hex,
  type TypedDataDomain,
} from "viem";
import { z } from "zod";
import { BawError, type BawRunner } from "./baw.ts";
import { shown, sleep } from "./checks.ts";
import { GiftError } from "./errors.ts";

// Binance's agent wallet signs a typed message in three steps: a preview that names the risks Binance sees, an
// execute for that preview, and a result to ask for when the Binance App holds the signature for the sender's
// approval. Binance's word on the outcome is never taken: the signature is used only once it recovers, in the one
// form the vault accepts, to the agent wallet over this process's own hash of the message. The live check of 30
// November 2026 (a live run outside the tests) answered 64 bytes plus a recovery byte of 00, with no App approval.

const CHAIN = "56";
const CHAIN_ID = 56;
const POLL_MS = 3_000;
const RESULT_WAIT_MS = 180_000;
const ID_TEXT = /^[A-Za-z0-9_-]{1,128}$/;
// A code or name Binance gives as a plain constant. Anything else is not repeated, since it can carry server text.
const CONSTANT = /^[A-Za-z0-9_.:-]{1,64}$/;
// Binance's reference names REJECTED and EXPIRED as the ends with no signature; FAILED is read the same way.
const NO_SIGNATURE: ReadonlySet<string> = new Set(["REJECTED", "EXPIRED", "FAILED"]);
const HELD_IN_APP = "PENDING_CONFIRMATION";
// typedData.ts keeps the curve order to itself; it is needed here only to tell a high s from a malformed one.
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** A typed message as Moi's builders make it: the payer proof, or the Permit2 payment. */
export type SignableTypedData = Readonly<{
  domain: TypedDataDomain;
  types: Readonly<Record<string, readonly Readonly<{ name: string; type: string }>[]>>;
  primaryType: string;
  message: Readonly<Record<string, unknown>>;
}>;

/**
 * `label` names the message in every refusal, such as "the payer proof". `approvalExpected` is true only when the
 * caller has told the sender to approve in the Binance App; otherwise a preview that needs it is refused.
 */
export type SignOptions = Readonly<{ label: string; approvalExpected?: boolean }>;

/**
 * Why nothing came back. 'bad_request': the wallet or the message was not well formed, or not for chain 56, so
 * Binance was not asked. 'preview_refused' and 'execute_refused': Binance answered an error. 'unreadable': an
 * answer in a shape Moi does not recognise. 'flagged': the preview named a risk item, a flagged address, a risk
 * behaviour or a pre-check code. 'needs_approval': Binance wants App approval nobody expected. 'not_signed': Binance
 * ended it with no signature. 'timeout': no signature within 3 minutes. 'bad_signature', 'high_s' and
 * 'wrong_signer': the signature is not in the vault's form, has a high s, or recovers to another address.
 */
export type SignRefusal =
  | "bad_request"
  | "preview_refused"
  | "execute_refused"
  | "unreadable"
  | "flagged"
  | "needs_approval"
  | "not_signed"
  | "timeout"
  | "bad_signature"
  | "high_s"
  | "wrong_signer";

/** A signature Moi will not use. Its message never holds a signature, a key, or Binance's free text. */
export class SignRefused extends GiftError {
  readonly refusal: SignRefusal;
  /** What Binance said, by code, error name, status or risk name only, such as "code 351803 AGENT_DEV_MODE_RISK_BLOCKED". */
  readonly binance: string;

  constructor(refusal: SignRefusal, binance: string, message: string) {
    super(`${message} (Binance: ${binance})`);
    this.name = "SignRefused";
    this.refusal = refusal;
    this.binance = binance;
  }
}

const constant = (value: unknown): string => (typeof value === "string" && CONSTANT.test(value) ? value : "unnamed");

const codeOf = (err: unknown): string =>
  err instanceof BawError ? `code ${err.code}${err.reason === null ? "" : ` ${err.reason}`}` : `no code (${err instanceof Error ? constant(err.name) : "unexpected failure"})`;

const riskItem = z
  .object({
    code: z.string().max(64).nullable().optional(),
    title: z.string().max(500).nullable().optional(),
    riskType: z.string().max(32).nullable().optional(),
  })
  .loose();
// The most flagged addresses a preview may name, as each of its lists may hold at most 50 items. The count is taken
// before any entry is read, so an answer naming more is refused as unreadable without building a line for each.
const MAX_FLAGGED_ADDRESSES = 50;
const flaggedAddresses = z
  .custom<Record<string, unknown>>((value) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length <= MAX_FLAGGED_ADDRESSES)
  .pipe(z.record(z.string().max(128), z.object({ riskDetails: z.array(riskItem).max(50).nullable().optional() }).loose()));

/** Binance's risks block, in the same shape in a sign-message preview and a contract-call preview. */
export const previewRisksSchema = z
  .object({
    riskDetails: z.array(riskItem).max(50).nullable().optional(),
    addresses: flaggedAddresses.nullable().optional(),
    riskBehaviors: z.array(z.unknown()).max(50).nullable().optional(),
  })
  .loose()
  .nullable()
  .optional();
export type PreviewRisks = z.infer<typeof previewRisksSchema>;
const previewSchema = z
  .object({
    requestId: z.string().regex(ID_TEXT),
    parsedMessage: z.object({ preCheckCode: z.string().max(64).nullable().optional() }).loose().nullable().optional(),
    risks: previewRisksSchema,
    requireConfirmation: z.boolean().optional(),
  })
  .loose();
const signedSchema = z
  .object({
    orderId: z.union([z.string().regex(ID_TEXT), z.number().int().nonnegative()]).nullable().optional(),
    status: z.string().max(32),
    signature: z.string().max(300).nullable().optional(),
    signatureRecovery: z.union([z.string().max(8), z.number().int()]).nullable().optional(),
  })
  .loose();
type Signed = z.infer<typeof signedSchema>;

const riskLine = (r: z.infer<typeof riskItem>) => `${constant(r.code)}${r.riskType ? ` (${constant(r.riskType)})` : ""} "${shown(r.title ?? "untitled", 80)}"`;

function behaviourName(b: unknown): string {
  const named = typeof b === "object" && b !== null ? ((b as { code?: unknown; name?: unknown }).code ?? (b as { name?: unknown }).name) : b;
  return constant(named);
}

/**
 * Everything in a Binance preview that is not a plain yes, one line each: every risk item, every flagged address's
 * risk items, every risk behaviour, and a pre-check code that is not empty. Message signing and contract calls both
 * judge a preview by this one rule. A line carries codes and a capped title; with `described`, a risk item's line
 * also carries its capped description, for a person to read, never for a refusal.
 */
export function previewFlags(risks: PreviewRisks, preCheckCode: unknown, described = false): string[] {
  const line = (r: z.infer<typeof riskItem>) => {
    const description: unknown = (r as { description?: unknown }).description;
    return described && typeof description === "string" && description !== "" ? `${riskLine(r)}: ${shown(description, 300)}` : riskLine(r);
  };
  const flags = (risks?.riskDetails ?? []).map((r) => `risk ${line(r)}`);
  for (const [addr, entry] of Object.entries(risks?.addresses ?? {})) {
    for (const r of entry.riskDetails ?? []) flags.push(`address ${shown(addr, 42)} risk ${line(r)}`);
  }
  for (const b of risks?.riskBehaviors ?? []) flags.push(`risk behaviour ${behaviourName(b)}`);
  if (typeof preCheckCode === "string" && preCheckCode !== "") flags.push(`pre-check code ${constant(preCheckCode)}`);
  return flags;
}

/** The v a recovery id names: 0 or 1 (as "00", "01", "0x01" or a number) is 27 or 28; 27 and 28 stand as they are. */
function recoveryV(value: unknown): 27 | 28 | null {
  if (typeof value === "number") return value === 0 || value === 27 ? 27 : value === 1 || value === 28 ? 28 : null;
  if (typeof value !== "string") return null;
  const named: Readonly<Record<string, 27 | 28>> = { "0": 27, "00": 27, "1": 28, "01": 28, "1b": 27, "1c": 28, "27": 27, "28": 28 };
  return named[value.toLowerCase().replace(/^0x/, "")] ?? null;
}

/**
 * The 65-byte r, s, v signature in Binance's answer, or why not. 64 bytes take v from signatureRecovery; 65 bytes take
 * it from their last byte (0 or 1 read as 27 or 28), which must agree with signatureRecovery when that is given.
 */
function assemble(signature: string, recovery: unknown): Hex | Readonly<{ why: string }> {
  const body = /^(?:0x)?([0-9a-fA-F]+)$/.exec(signature)?.[1];
  if (body === undefined || body.length % 2 !== 0) return { why: "it is not whole bytes of hex" };
  const bytes = body.length / 2;
  const named = recoveryV(recovery);
  if (bytes === 64) {
    if (named === null) return { why: "it is 64 bytes with no recovery id Moi can read" };
    return `0x${body}${named.toString(16)}`.toLowerCase() as Hex;
  }
  if (bytes === 65) {
    const last = Number.parseInt(body.slice(128), 16);
    const v = last === 0 || last === 1 ? last + 27 : last;
    if (v !== 27 && v !== 28) return { why: "its last byte is not a recovery id" };
    if (named !== null && named !== v) return { why: "its last byte and its recovery id disagree" };
    return `0x${body.slice(0, 128)}${v.toString(16)}`.toLowerCase() as Hex;
  }
  return { why: `it is ${bytes} bytes, not 64 or 65` };
}

/** Why recoverStrict refused a 65-byte signature, and for a high s whether its low-s twin is the wallet's. */
async function strictProblem(signature: Hex, digest: Hex, wallet: Address): Promise<Readonly<{ refusal: "high_s" | "bad_signature"; why: string }>> {
  const s = hexToBigInt(slice(signature, 32, 64));
  if (s > CURVE_ORDER / 2n && s < CURVE_ORDER) {
    const twinV = signature.endsWith("1b") ? "1c" : "1b";
    const twin = `${slice(signature, 0, 32)}${numberToHex(CURVE_ORDER - s, { size: 32 }).slice(2)}${twinV}` as Hex;
    const twinSigner = await recoverStrict(digest, twin);
    const fixable = twinSigner !== null && getAddress(twinSigner) === wallet;
    return { refusal: "high_s", why: `has a high s, which Moi's server and vault refuse${fixable ? "; its low-s twin is the agent wallet's" : ""}` };
  }
  return { refusal: "bad_signature", why: "is not in the strict form Moi's server accepts (r or s out of range)" };
}

// The last result query can start just before the 3 minutes are up; it gets only what is left, so the whole wait
// stays inside them. A late answer is dropped.
const LATE = Symbol("late");
async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const hasSignature = (r: Signed) => r.status === "COMPLETED" && typeof r.signature === "string" && r.signature.length > 0;

/**
 * Signs `typedData` with the Binance agent wallet `wallet` and returns the signature, 65 bytes (r, s, v) in the one
 * form the vault accepts, only once recoverStrict recovers it to `wallet` over hashTypedData(typedData). In order:
 * the message goes to `baw sign-message preview` for chain 56 as an eth_signTypedData_v4 request from `wallet`, with
 * EIP712Domain added to its types; any risk item, flagged address, risk behaviour or pre-check code refuses, and so
 * does a preview that needs approval in the Binance App unless `approvalExpected`; then `sign-message execute` for
 * that preview, and when its answer has no signature, `sign-message result` every 3 seconds for at most 3 minutes.
 * A 64-byte answer is joined with its recovery byte. Throws SignRefused for every refusal, naming Binance's code and
 * error name, status or risk names; nothing after a refusal is sent to Binance. `wallet` may be in Binance's own
 * spelling: it is sent as given and compared after getAddress.
 */
export async function signTypedData(baw: BawRunner, wallet: Address, typedData: SignableTypedData, options: SignOptions): Promise<Hex> {
  const label = shown(options.label, 60);
  let expected: Address;
  let message: string;
  let digest: Hex;
  try {
    expected = getAddress(wallet);
    if (typedData.domain.chainId !== undefined && Number(typedData.domain.chainId) !== CHAIN_ID) throw new RangeError("Not chain 56.");
    // Built the way viem's wallet signTypedData builds it for the site's wallets: EIP712Domain added to the types,
    // values checked against their types, then bigints written as decimal text.
    const definition = { ...typedData, types: { EIP712Domain: getTypesForEIP712Domain({ domain: typedData.domain }), ...typedData.types } };
    validateTypedData(definition as unknown as Parameters<typeof validateTypedData>[0]);
    const text = serializeTypedData(definition as unknown as Parameters<typeof serializeTypedData>[0]);
    digest = hashTypedData(definition as unknown as Parameters<typeof hashTypedData>[0]);
    message = JSON.stringify({ method: "eth_signTypedData_v4", params: [wallet, text] });
  } catch {
    throw new SignRefused("bad_request", "not asked", `Moi did not ask Binance to sign ${label}: the wallet or the message is not well formed for chain 56`);
  }

  let previewed: unknown;
  try {
    previewed = await baw(["sign-message", "preview", "--binanceChainId", CHAIN, "--message", message, "--signType", "EIP712"]);
  } catch (err) {
    throw new SignRefused("preview_refused", codeOf(err), `Binance refused to preview ${label}, so nothing was signed`);
  }
  const preview = previewSchema.safeParse(previewed);
  if (!preview.success) throw new SignRefused("unreadable", "preview", `Binance's preview of ${label} came back in a shape Moi does not recognise, so nothing was signed`);
  const flags = previewFlags(preview.data.risks, preview.data.parsedMessage?.preCheckCode);
  if (flags.length > 0) throw new SignRefused("flagged", flags.join("; "), `Binance flagged ${label}, so Moi did not sign it`);
  const approvalExpected = options.approvalExpected === true;
  if (preview.data.requireConfirmation === true && !approvalExpected) {
    throw new SignRefused("needs_approval", "requireConfirmation true", `Binance wants ${label} approved in the Binance App, which Moi did not expect, so nothing was signed`);
  }

  let executed: unknown;
  try {
    executed = await baw(["sign-message", "execute", "--requestId", preview.data.requestId]);
  } catch (err) {
    throw new SignRefused("execute_refused", codeOf(err), `Binance refused to sign ${label}`);
  }
  const first = signedSchema.safeParse(executed);
  if (!first.success) throw new SignRefused("unreadable", "execute", `Binance's answer to signing ${label} came back in a shape Moi does not recognise, so Moi did not use it`);
  const orderId = first.data.orderId === null || first.data.orderId === undefined ? null : String(first.data.orderId);
  const said = (status: string) => `status ${constant(status)}${orderId === null ? "" : `, order ${orderId}`}`;

  let signed: Signed = first.data;
  if (!hasSignature(signed)) {
    if (NO_SIGNATURE.has(signed.status)) throw new SignRefused("not_signed", said(signed.status), `Binance did not sign ${label}`);
    if (signed.status === HELD_IN_APP && !approvalExpected) {
      throw new SignRefused("needs_approval", said(signed.status), `Binance is holding ${label} for approval in the Binance App, which Moi did not expect, so Moi did not wait for it`);
    }
    if (orderId === null) throw new SignRefused("unreadable", said(signed.status), `Binance gave no signature for ${label} and no order to ask about`);
    signed = await awaitResult(baw, orderId, label, said, approvalExpected);
  }

  const joined = assemble(signed.signature as string, signed.signatureRecovery);
  if (typeof joined !== "string") throw new SignRefused("bad_signature", said(signed.status), `The signature Binance returned for ${label} is not one Moi can use: ${joined.why}`);
  const signer = await recoverStrict(digest, joined);
  if (signer === null) {
    const problem = await strictProblem(joined, digest, expected);
    throw new SignRefused(problem.refusal, said(signed.status), `The signature Binance returned for ${label} ${problem.why}`);
  }
  if (getAddress(signer) !== expected) {
    throw new SignRefused("wrong_signer", said(signed.status), `The signature Binance returned for ${label} recovers to ${getAddress(signer)}, not the agent wallet ${expected}`);
  }
  return joined;
}

/**
 * Asks for `orderId`'s result every 3 seconds until it has a signature, ends with none, or 3 minutes pass. Unless
 * `approvalExpected`, the first answer that shows the Binance App holding the signature refuses with needs_approval.
 */
async function awaitResult(baw: BawRunner, orderId: string, label: string, said: (status: string) => string, approvalExpected: boolean): Promise<Signed> {
  const until = Date.now() + RESULT_WAIT_MS;
  let last = said(HELD_IN_APP);
  for (;;) {
    const left = until - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(POLL_MS, left));
    const remaining = until - Date.now();
    if (remaining <= 0) break;
    let answer: unknown;
    try {
      answer = await within(baw(["sign-message", "result", "--order-id", orderId]), remaining);
    } catch (err) {
      // One failed query is not the end: the sender may still approve, so the next poll asks again.
      last = codeOf(err);
      continue;
    }
    if (answer === LATE) break;
    const reply = signedSchema.safeParse(answer);
    if (!reply.success) {
      last = "an answer Moi does not recognise";
      continue;
    }
    if (hasSignature(reply.data)) return reply.data;
    if (NO_SIGNATURE.has(reply.data.status)) throw new SignRefused("not_signed", said(reply.data.status), `Binance did not sign ${label}`);
    // A hold first seen here is the same surprise as one seen at execute: a sender who was never told to approve in
    // the App may approve without knowing what, so it is refused, not waited on.
    if (reply.data.status === HELD_IN_APP && !approvalExpected) {
      throw new SignRefused("needs_approval", said(reply.data.status), `Binance is holding ${label} for approval in the Binance App, which Moi did not expect, so Moi did not wait for it`);
    }
    last = said(reply.data.status);
  }
  throw new SignRefused("timeout", last, `Binance gave no signature for ${label} within 3 minutes, so Moi stopped waiting`);
}
