// Not covered here: Binance's real wallet and the live vault. The wallet is the in-memory stand-in from fakes.ts and
// the chain answers getGift, the unsent call and the receipt from the test's own state; the vault's errors and events
// are built with its own ABI. These tests prove that the agent takes back only its own open gifts, runs the call
// unsent first and stops on the vault's refusal before Binance is asked, and counts a take-back done only on the
// vault's own event for this gift and sender.
import { bStockGiftVaultAbi } from "@moi/bnb/escrow/abi";
import { loadBnbEscrowRecord } from "@moi/escrow/records";
import { encodeAbiParameters, encodeErrorResult, encodeEventTopics, encodeFunctionData, type Address, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { GiftCancelled, GiftError, takeBackGift } from "../src/gift.ts";
import { agentWallet, escrowChain, escrowGift, type ChainState, type EscrowGift } from "./fakes.ts";

const VAULT = loadBnbEscrowRecord().address as Address;
const NVDAB: Address = "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436";
const STRANGER: Address = "0x7a3B6D2f5C1e8A4D9B0C6e2f1A5D8c3b7E9f4a21";
const GIFT_ID = 41n;
const AMOUNT = 26_900_000_000_000_000n;
const HASH: Hex = `0x${"c3".repeat(32)}`;

function takenBackLog(giftId: bigint, sender: Address) {
  return {
    address: VAULT.toLowerCase(),
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: "GiftTakenBack", args: { giftId, sender } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [AMOUNT]),
  };
}

function closedLog(giftId: bigint, sender: Address) {
  return {
    address: VAULT.toLowerCase(),
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: "DropClosed", args: { giftId, sender } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint32" }], [AMOUNT, 2]),
  };
}

type Setup = {
  gift?: (wallet: Address) => Partial<EscrowGift>;
  reverts?: Hex;
  logs?: (wallet: Address) => ReturnType<typeof takenBackLog>[];
  /** Replaces the empty risks in the take-back's contract-call preview. */
  callRisks?: Record<string, unknown>;
  /** The authorityChanges the take-back's contract-call preview carries; left out when not given. */
  callAuthorityChanges?: unknown[] | null;
  /** A run with --yes: nobody reads the question, and confirm always answers yes. */
  unattended?: boolean;
  confirm?: boolean;
};

function setup(options: Setup = {}) {
  const wallet = agentWallet(generatePrivateKey(), { hashes: [HASH], callRisks: options.callRisks, callAuthorityChanges: options.callAuthorityChanges });
  const state: ChainState = {
    now: 1_796_000_000n,
    listed: [NVDAB],
    symbols: {},
    multipliers: {},
    nextGiftId: 50n,
    gifts: new Map([[GIFT_ID, escrowGift({ sender: wallet.address, token: NVDAB, amountPerSlot: AMOUNT, expiry: 1_798_000_000n, ...options.gift?.(wallet.address) })]]),
    allowances: [0n],
    receipts: { [HASH]: { status: "success", from: wallet.address, to: VAULT, logs: options.logs?.(wallet.address) ?? [takenBackLog(GIFT_ID, wallet.address)] } },
    ...(options.reverts === undefined ? {} : { callReverts: options.reverts }),
  };
  const chain = escrowChain(state, wallet.sent);
  const lines: string[] = [];
  const questions: string[] = [];
  const deps = {
    baw: wallet.runner,
    client: chain.client,
    pinned: Object.freeze({ chainId: 56 as const, vault: VAULT, serverOrigin: "https://moi.example", linkOrigin: "https://moigift.example" }),
    unattended: options.unattended ?? false,
    confirm: async (question: string) => {
      questions.push(question);
      return options.confirm ?? true;
    },
    log: (line: string) => lines.push(line),
  };
  const contractCalls = () => wallet.calls.filter((c) => c.cmd.startsWith("contract-call"));
  return { deps, wallet, chain, lines, questions, contractCalls };
}

const flagOf = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe("takeBackGift", () => {
  it("takes back the agent's own open gift with takeBack, run unsent first, done on the vault's GiftTakenBack", async () => {
    const t = setup();
    const done = await takeBackGift(t.deps, GIFT_ID);
    expect(done).toEqual({ giftId: GIFT_ID, hash: HASH, event: "GiftTakenBack" });
    const data = encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: "takeBack", args: [GIFT_ID] });
    expect(t.chain.unsent).toEqual([{ account: t.wallet.address, to: VAULT, data }]);
    const [preview] = t.contractCalls();
    expect(preview?.cmd).toBe("contract-call preview");
    expect(flagOf(preview!.args, "--to")).toBe(VAULT.toLowerCase());
    expect(flagOf(preview!.args, "--inputData")).toBe(data.toLowerCase());
    expect(t.contractCalls().map((c) => c.cmd)).toEqual(["contract-call preview", "contract-call execute"]);
    expect(t.questions).toHaveLength(1);
    expect(t.lines.at(-1)).toMatch(/^Gift 41 is back in your Binance agent wallet/);
  });

  it("closes a drop with close, done on the vault's DropClosed", async () => {
    const t = setup({ gift: () => ({ slots: 3, claimed: 1 }), logs: (wallet) => [closedLog(GIFT_ID, wallet)] });
    expect(await takeBackGift(t.deps, GIFT_ID)).toEqual({ giftId: GIFT_ID, hash: HASH, event: "DropClosed" });
    expect(t.chain.unsent[0]?.data).toBe(encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: "close", args: [GIFT_ID] }));
  });

  it("refuses a gift someone else sent, before any call is run or Binance is asked", async () => {
    const t = setup({ gift: () => ({ sender: STRANGER }) });
    const err = await takeBackGift(t.deps, GIFT_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toMatch(/was not sent by your Binance agent wallet/);
    expect(t.chain.unsent).toEqual([]);
    expect(t.contractCalls()).toEqual([]);
  });

  it("refuses a gift that is not open, and an id the vault never used", async () => {
    for (const gift of [() => ({ state: 2 }), () => escrowGift()]) {
      const t = setup({ gift });
      const err = await takeBackGift(t.deps, GIFT_ID).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GiftError);
      expect((err as Error).message).toMatch(/not open/);
      expect(t.contractCalls()).toEqual([]);
    }
  });

  it("refuses with the vault's error by name when the unsent call would be undone, and never asks Binance", async () => {
    const t = setup({ reverts: encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: "GiftExpired" }) });
    const err = await takeBackGift(t.deps, GIFT_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toBe(
      "Moi's vault would turn this down (GiftExpired): This gift has run out, so it can't be taken back now. Any wallet can return it to the wallet that sent it with the vault's refund. Nothing was sent.",
    );
    expect(t.chain.unsent).toHaveLength(1);
    expect(t.contractCalls()).toEqual([]);
  });

  it("with --yes, refuses a take-back Binance flags, naming the flag, and never executes it", async () => {
    const t = setup({ callRisks: { riskBehaviors: [{ code: "SUSPICIOUS_CALL", level: "HIGH" }] }, unattended: true });
    const err = await takeBackGift(t.deps, GIFT_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toContain("risk behaviour SUSPICIOUS_CALL");
    expect((err as Error).message).toMatch(/Stopped before taking the gift back\. Nothing was sent\.$/);
    expect(t.contractCalls().map((c) => c.cmd)).toEqual(["contract-call preview"]);
  });

  it("without --yes, shows Binance's flags before asking, and takes the gift back only on the sender's yes", async () => {
    const callRisks = { riskDetails: [{ code: "RISK_CONTRACT", title: "Unverified contract", description: "This contract is new.", riskType: "CAUTION" }] };
    const yes = setup({ callRisks });
    expect((await takeBackGift(yes.deps, GIFT_ID)).event).toBe("GiftTakenBack");
    expect(yes.lines).toContain('Binance flags this transaction: risk RISK_CONTRACT (CAUTION) "Unverified contract": This contract is new.');
    expect(yes.questions).toHaveLength(1);
    expect(yes.questions[0]).toMatch(/^Binance flagged this transaction, as shown above\. Take back gift 41/);
    const no = setup({ callRisks, confirm: false });
    await expect(takeBackGift(no.deps, GIFT_ID)).rejects.toBeInstanceOf(GiftCancelled);
    expect(no.contractCalls().map((c) => c.cmd)).toEqual(["contract-call preview"]);
  });

  it("refuses a take-back whose preview names more than 50 flagged addresses, and never executes it", async () => {
    const addresses = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`0x${(i + 1).toString(16).padStart(40, "0")}`, { riskDetails: [] }]));
    const t = setup({ callRisks: { addresses } });
    const err = await takeBackGift(t.deps, GIFT_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toMatch(/^Binance's preview came back in a shape Moi does not recognise/);
    expect(t.contractCalls().map((c) => c.cmd)).toEqual(["contract-call preview"]);
  });

  it("refuses a preview listing more than 50 authority changes as unreadable, and goes ahead as before on an empty or null list", async () => {
    const many = setup({ callAuthorityChanges: Array.from({ length: 51 }, (_, i) => ({ authorityType: "OWNER", index: i })) });
    const err = await takeBackGift(many.deps, GIFT_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toBe("Binance's preview came back in a shape Moi does not recognise, so nothing was signed. Stopped before taking the gift back. Nothing was sent.");
    expect(many.contractCalls().map((c) => c.cmd)).toEqual(["contract-call preview"]);
    for (const callAuthorityChanges of [[], null]) {
      const t = setup({ callAuthorityChanges });
      expect(await takeBackGift(t.deps, GIFT_ID)).toEqual({ giftId: GIFT_ID, hash: HASH, event: "GiftTakenBack" });
      expect(t.contractCalls().map((c) => c.cmd)).toEqual(["contract-call preview", "contract-call execute"]);
      expect(t.questions).toHaveLength(1);
      expect(t.lines.some((line) => line.includes("who controls your wallet"))).toBe(false);
    }
  });

  it("refuses a take-back whose preview says it changes who controls the wallet, with or without --yes, showing the entry and never asking or executing", async () => {
    const entry = { authorityType: "OWNER", newAuthority: STRANGER };
    for (const unattended of [false, true]) {
      const t = setup({ callAuthorityChanges: [entry], unattended });
      const err = await takeBackGift(t.deps, GIFT_ID).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GiftError);
      expect((err as Error).message).toBe(
        "Binance says this transaction would change who controls your wallet, which no Moi transaction does, so Moi did not send it. Stopped before taking the gift back. Nothing was sent.",
      );
      expect(t.lines).toContain(`Binance says this transaction changes who controls your wallet: ${JSON.stringify(entry)}`);
      expect(t.questions).toEqual([]);
      expect(t.contractCalls().map((c) => c.cmd)).toEqual(["contract-call preview"]);
    }
  });

  it("does not count it done when the receipt holds no GiftTakenBack for this gift and sender", async () => {
    const t = setup({ logs: () => [takenBackLog(GIFT_ID, STRANGER), takenBackLog(GIFT_ID + 1n, STRANGER)] });
    const err = await takeBackGift(t.deps, GIFT_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect((err as Error).message).toMatch(/did not record taking gift 41 back/);
  });
});
