// Not covered here: Binance's real signing service (the live sign check of 30 November 2026 proved it signs both of
// Moi's messages with no App approval and answers 64 bytes plus a recovery byte), and which messages the gift flow
// asks for (B2). These tests prove what signTypedData does with each answer Binance can give: it signs and returns
// only a signature that recovers to the agent wallet in the form the vault takes, refuses a flagged preview or an
// unexpected App approval before anything is executed, and refuses a wrong signer, a high s, or no signature within
// 3 minutes, naming what Binance said each time.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { payerProofDigest, payerProofTypedData } from "@moi/escrow/payerProof";
import { moiDomain, permit2BuyTypedData, recoverStrict } from "@moi/escrow/typedData";
import { hashTypedData, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAddress, sign } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBawRunner } from "../src/baw.ts";
import { SignRefused, signTypedData } from "../src/sign.ts";
import { fakeBaw } from "./fakes.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-baw.mjs", import.meta.url));
const baw = createBawRunner({ bin: FAKE, timeoutMs: 20_000 });

const VAULT: Address = "0x550B6Daa1559D044440dCb64403047698B7fDB37";
const NONCE: Hex = `0x${"2d".repeat(32)}`;
const HASH: Hex = `0x${"ab".repeat(32)}`;
const now = () => BigInt(Math.floor(Date.now() / 1000));

const payerProof = (wallet: Address) => payerProofTypedData(moiDomain(56, VAULT), wallet, NONCE, now() + 300n);
const permit2 = (wallet: Address) =>
  permit2BuyTypedData(VAULT, { payer: wallet, terms: HASH, amountIn: 10n ** 18n, minStockOut: 1n, route: HASH, deadline: now() + 600n }, 77n);

type Call = { cmd: string; primaryType?: string };
let dirs: string[] = [];

/** Points the fake at a fresh wallet with `modes` on, and answers its address and a reader for its call log. */
function fakeWallet(modes: string): { wallet: Address; calls: () => Call[] } {
  const dir = mkdtempSync(path.join(tmpdir(), "moi-sign-"));
  dirs.push(dir);
  const key = generatePrivateKey();
  writeFileSync(path.join(dir, "state.json"), JSON.stringify({ key }));
  const log = path.join(dir, "calls.jsonl");
  process.env.FAKE_BAW_STATE = path.join(dir, "state.json");
  process.env.FAKE_BAW_LOG = log;
  process.env.FAKE_BAW_MODES = modes;
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Call);
  return { wallet: privateKeyToAddress(key), calls };
}

async function refused(promise: Promise<unknown>): Promise<SignRefused> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(SignRefused);
  return err as SignRefused;
}

afterEach(() => {
  delete process.env.FAKE_BAW_STATE;
  delete process.env.FAKE_BAW_LOG;
  delete process.env.FAKE_BAW_MODES;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  vi.useRealTimers();
});

// Each case starts the fake as one or two Node processes that load viem. On a busy machine that alone passed vitest's
// 5-second default (two runs at once under load failed 3 of 6 times), so the limit here is the runner's own 20 seconds
// a command, twice over: a case fails only when the fake truly hangs.
describe("signTypedData through the fake baw", { timeout: 45_000 }, () => {
  it.each(["", "full-sig"])("signs a clean preview and returns a signature that recovers to the wallet (%s)", async (modes) => {
    const { wallet, calls } = fakeWallet(modes);
    const typed = payerProof(wallet);
    const signature = await signTypedData(baw, wallet, typed, { label: "the payer proof" });
    expect(signature).toMatch(/^0x[0-9a-f]{128}(1b|1c)$/);
    expect(await recoverStrict(payerProofDigest(typed.domain, wallet, NONCE, typed.message.expires), signature)).toBe(wallet);
    expect(calls().map((c) => c.cmd)).toEqual(["sign-message preview", "sign-message execute"]);
  });

  it.each([
    ["flag-permit2", "RISK_PERMIT"],
    ["flag-address", "RISK_ADDRESS"],
    ["flag-behaviour", "UNLIMITED_APPROVAL"],
    ["flag-precheck", "MSG_DOMAIN_MISMATCH"],
  ])("refuses a flagged preview and never executes it (%s)", async (modes, code) => {
    const { wallet, calls } = fakeWallet(modes);
    const err = await refused(signTypedData(baw, wallet, permit2(wallet), { label: "the payment" }));
    expect(err.refusal).toBe("flagged");
    expect(err.binance).toContain(code);
    expect(err.message).toContain(code);
    expect(calls().map((c) => c.cmd)).toEqual(["sign-message preview"]);
  });

  it("refuses a preview that needs approval in the Binance App when none was expected, and never executes it", async () => {
    const { wallet, calls } = fakeWallet("pending");
    const err = await refused(signTypedData(baw, wallet, payerProof(wallet), { label: "the payer proof" }));
    expect(err.refusal).toBe("needs_approval");
    expect(calls().map((c) => c.cmd)).toEqual(["sign-message preview"]);
  });

  it("names Binance's code and error name when Binance refuses the preview", async () => {
    const { wallet } = fakeWallet("refuse-permit2");
    const err = await refused(signTypedData(baw, wallet, permit2(wallet), { label: "the payment" }));
    expect(err.refusal).toBe("preview_refused");
    expect(err.binance).toBe("code 351803 AGENT_DEV_MODE_RISK_BLOCKED");
    expect(err.message).toContain("code 351803 AGENT_DEV_MODE_RISK_BLOCKED");
    expect(err.message).not.toContain("High risk transaction");
  });

  it("refuses a signature that recovers to another address", async () => {
    const { wallet } = fakeWallet("wrong-signer");
    const err = await refused(signTypedData(baw, wallet, payerProof(wallet), { label: "the payer proof" }));
    expect(err.refusal).toBe("wrong_signer");
    expect(err.binance).toMatch(/^status COMPLETED, order [0-9a-f]{32}$/);
  });

  it("refuses a high-s signature, which Moi's server and vault refuse", async () => {
    const { wallet } = fakeWallet("high-s");
    const err = await refused(signTypedData(baw, wallet, payerProof(wallet), { label: "the payer proof" }));
    expect(err.refusal).toBe("high_s");
    expect(err.message).toContain("high s");
  });
});

describe("signTypedData and the size of Binance's preview", () => {
  const flaggedAddresses = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`0x${(i + 1).toString(16).padStart(40, "0")}`, { riskDetails: [] }]));
  const preview = (count: number) => ({ requestId: "b92e388154b64f06a258d2db1c34336f", parsedMessage: { preCheckCode: "" }, risks: { riskDetails: [], addresses: flaggedAddresses(count), riskBehaviors: [] }, requireConfirmation: false });

  it("refuses a preview naming more than 50 flagged addresses as unreadable and never executes it, and signs at 50 with no risk in them", async () => {
    const key = generatePrivateKey();
    const wallet = privateKeyToAddress(key);
    const typed = payerProof(wallet);
    const { r, s, yParity } = await sign({ hash: hashTypedData(typed), privateKey: key });
    const done = { orderId: "4ccb9131c9e04a7e891c71631741f72c", status: "COMPLETED", signature: `${r.slice(2)}${s.slice(2)}`, signatureRecovery: yParity === 0 ? "00" : "01" };
    const many = fakeBaw({ "sign-message preview": preview(51), "sign-message execute": done });
    const err = await refused(signTypedData(many.runner, wallet, typed, { label: "the payer proof" }));
    expect(err.refusal).toBe("unreadable");
    expect(many.calls.map((args) => `${args[0]} ${args[1]}`)).toEqual(["sign-message preview"]);
    const most = fakeBaw({ "sign-message preview": preview(50), "sign-message execute": done });
    expect(await recoverStrict(hashTypedData(typed), await signTypedData(most.runner, wallet, typed, { label: "the payer proof" }))).toBe(wallet);
  });
});

describe("signTypedData waiting on the Binance App", () => {
  const preview = { requestId: "b92e388154b64f06a258d2db1c34336f", parsedMessage: { preCheckCode: "" }, risks: { riskDetails: [], addresses: {}, riskBehaviors: [] }, requireConfirmation: true };
  const held = { orderId: "4ccb9131c9e04a7e891c71631741f72c", status: "PENDING_CONFIRMATION", signature: null, signatureRecovery: null };

  it("with approval expected, asks for the result every 3 seconds and signs once the App has approved", async () => {
    vi.useFakeTimers();
    const key = generatePrivateKey();
    const wallet = privateKeyToAddress(key);
    const typed = payerProof(wallet);
    const { r, s, yParity } = await sign({ hash: hashTypedData(typed), privateKey: key });
    const done = { ...held, status: "COMPLETED", signature: `${r.slice(2)}${s.slice(2)}`, signatureRecovery: yParity === 0 ? "00" : "01" };
    let polls = 0;
    const { runner } = fakeBaw({ "sign-message preview": preview, "sign-message execute": held, "sign-message result": () => (++polls < 2 ? held : done) });
    const signing = signTypedData(runner, wallet, typed, { label: "the payer proof", approvalExpected: true });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await recoverStrict(hashTypedData(typed), await signing)).toBe(wallet);
    expect(polls).toBe(2);
  });

  it("refuses at once when a result poll finds an App hold nobody expected, and never takes the signature that follows", async () => {
    vi.useFakeTimers();
    const key = generatePrivateKey();
    const wallet = privateKeyToAddress(key);
    const typed = payerProof(wallet);
    const { r, s, yParity } = await sign({ hash: hashTypedData(typed), privateKey: key });
    const done = { ...held, status: "COMPLETED", signature: `${r.slice(2)}${s.slice(2)}`, signatureRecovery: yParity === 0 ? "00" : "01" };
    let polls = 0;
    const { runner } = fakeBaw({
      "sign-message preview": { ...preview, requireConfirmation: false },
      "sign-message execute": { ...held, status: "PROCESSING" },
      "sign-message result": () => (++polls < 2 ? held : done),
    });
    const signing = signTypedData(runner, wallet, typed, { label: "the payer proof" });
    void signing.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(6_000);
    const err = await refused(signing);
    expect(err.refusal).toBe("needs_approval");
    expect(err.binance).toContain("status PENDING_CONFIRMATION");
    expect(polls).toBe(1);
  });

  it("refuses when no signature comes within 3 minutes, and not a moment later", async () => {
    vi.useFakeTimers();
    const wallet = privateKeyToAddress(generatePrivateKey());
    let polls = 0;
    const { runner } = fakeBaw({ "sign-message preview": preview, "sign-message execute": held, "sign-message result": () => (polls++, held) });
    let settled = false;
    const signing = signTypedData(runner, wallet, payerProof(wallet), { label: "the payer proof", approvalExpected: true });
    void signing.catch(() => undefined).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(179_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const err = await refused(signing);
    expect(err.refusal).toBe("timeout");
    expect(err.binance).toContain("status PENDING_CONFIRMATION");
    expect(polls).toBeGreaterThan(50);
    expect(polls).toBeLessThanOrEqual(60);
  });
});
