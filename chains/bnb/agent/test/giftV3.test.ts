// Not covered here: the live vault, Moi's routes and the Binance signer. The purchase receipt and getGift are
// stand-ins built with the version 3 vault's own ABI. The key proof is judged by the server's own rule from
// @moi/escrow, the note by the gift page's own openNote, and the link by the site's own parseGiftLink; whether the
// live vault agrees with those shared modules is their own packages' tests, not these.
import { MAX_SEALED_TEXT_BYTES, openNote } from "@moi/base/note";
import { bStockGiftVaultAbi } from "@moi/bnb/escrow/abi";
import { parseGiftLink } from "@moi/escrow/link";
import { loadBaseEscrowRecord, loadBnbEscrowRecord, loadBnbGiftVaultRecord } from "@moi/escrow/records";
import { keyProofDigest, moiDomain, normaliseSignature, recoverStrict } from "@moi/escrow/typedData";
import { encodeAbiParameters, encodeEventTopics, erc20Abi, getAddress, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GiftError } from "../src/errors.ts";
import { keyProofFor, linkFor, newClaimKey, readBoughtGift, sealNoteFor } from "../src/giftV3.ts";
import { escrowGift, WALLET, type EscrowGift } from "./fakes.ts";

const RECORD = loadBnbEscrowRecord();
const VAULT = RECORD.address as Address;
const OLD_VAULT = loadBnbGiftVaultRecord().vault as Address;
const BASE_VAULT = loadBaseEscrowRecord().address as Address;
const STRANGER: Address = "0x7a3B6D2f5C1e8A4D9B0C6e2f1A5D8c3b7E9f4a21";
const SENDER = getAddress(WALLET);
const TOKEN = RECORD.tokens[1] as Address;
const ORIGIN = "https://moi.example";
const KEY: Hex = `0x${"c1".repeat(32)}`;
const KEY_ADDRESS = privateKeyToAddress(KEY);
const OTHER_KEY: Hex = `0x${"d2".repeat(32)}`;

const GIFT = 41n;
const TX: Hex = `0x${"b7".repeat(32)}`;
const AMOUNT_IN = 5_000_000_000_000_000_000n;
const STOCK_OUT = 26_900_000_000_000_000n;
const FLOOR = (STOCK_OUT * 99n + 99n) / 100n;
const EXPIRY = 1_800_000_000n;
const RECEIPT_BLOCK = 40_000_010n;
// What the agent asked the purchase to make.
const ASKED = { claimKey: KEY_ADDRESS, sender: SENDER, amountIn: AMOUNT_IN, minStockOut: FLOOR };
// giftV3.ts's wait between reads of a just-made gift (bnbBuyChain.ts POLL_MS).
const POLL_MS = 1_500;

/** Fails the test if `run` throws anything but a GiftError, or a GiftError that shows the key in any form. */
async function refusedWithoutKey(run: () => unknown, key: Hex = KEY): Promise<GiftError> {
  let thrown: unknown;
  try {
    await run();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(GiftError);
  const text = `${(thrown as Error).message}\n${(thrown as Error).stack ?? ""}`.toLowerCase();
  expect(text).not.toContain(key.slice(2).toLowerCase());
  return thrown as GiftError;
}

describe("newClaimKey", () => {
  it("makes a fresh valid 32-byte key from the platform's random source each time, and nothing else", () => {
    const random = vi.spyOn(globalThis.crypto, "getRandomValues");
    const first = newClaimKey();
    const second = newClaimKey();
    expect(random).toHaveBeenCalled();
    random.mockRestore();
    expect(Object.keys(first)).toEqual(["key"]);
    expect(first.key).toMatch(/^0x[0-9a-f]{64}$/);
    expect(first.key).not.toBe(second.key);
    expect(() => privateKeyToAddress(first.key)).not.toThrow();
  });
});

describe("keyProofFor", () => {
  it("is accepted by the server's own key proof check for this vault and sender, in the one form the vault takes", async () => {
    const proof = await keyProofFor(KEY, VAULT, SENDER);
    expect(normaliseSignature(proof)).toBe(proof);
    expect(await recoverStrict(keyProofDigest(moiDomain(56, VAULT), SENDER), proof)).toBe(KEY_ADDRESS);
  });

  it("counts for nothing with another sender or another vault", async () => {
    const proof = await keyProofFor(KEY, VAULT, SENDER);
    expect(await recoverStrict(keyProofDigest(moiDomain(56, VAULT), STRANGER), proof)).not.toBe(KEY_ADDRESS);
    expect(await recoverStrict(keyProofDigest(moiDomain(56, BASE_VAULT), SENDER), proof)).not.toBe(KEY_ADDRESS);
  });

  it("refuses a vault that is not Moi's version 3 BNB vault, a sender that is not a wallet, and a key that is not a key", async () => {
    await refusedWithoutKey(() => keyProofFor(KEY, OLD_VAULT, SENDER));
    await refusedWithoutKey(() => keyProofFor(KEY, BASE_VAULT, SENDER));
    await refusedWithoutKey(() => keyProofFor(KEY, VAULT, zeroAddress));
    await refusedWithoutKey(() => keyProofFor(KEY, VAULT, "0xnot-an-address" as Address));
    const zero: Hex = `0x${"00".repeat(32)}`;
    await refusedWithoutKey(() => keyProofFor(zero, VAULT, SENDER), zero);
  });
});

describe("sealNoteFor", () => {
  it("seals a note the gift page's openNote opens with the same key, for this vault only", async () => {
    const text = "Happy birthday, Asha. Hold it for ten years.\nLove, Ram";
    const note = await sealNoteFor(text, KEY, VAULT);
    expect(await openNote(note, { chainId: 56, vault: VAULT }, KEY)).toEqual({ kind: "text", text, sealed: true });
    expect(await openNote(note, { chainId: 56, vault: VAULT }, OTHER_KEY)).toEqual({ kind: "unreadable", reason: "wrong_key_or_changed" });
    expect(await openNote(note, { chainId: 56, vault: OLD_VAULT }, KEY)).toEqual({ kind: "unreadable", reason: "wrong_key_or_changed" });
  });

  it("takes exactly MAX_SEALED_TEXT_BYTES bytes, counting UTF-8, and refuses one more by that limit", async () => {
    const most = "é".repeat(Math.floor(MAX_SEALED_TEXT_BYTES / 2)) + "a".repeat(MAX_SEALED_TEXT_BYTES % 2);
    expect(new TextEncoder().encode(most)).toHaveLength(MAX_SEALED_TEXT_BYTES);
    const note = await sealNoteFor(most, KEY, VAULT);
    expect(await openNote(note, { chainId: 56, vault: VAULT }, KEY)).toEqual({ kind: "text", text: most, sealed: true });
    const refused = await refusedWithoutKey(() => sealNoteFor(`${most}a`, KEY, VAULT));
    expect(refused.message).toContain(String(MAX_SEALED_TEXT_BYTES));
  });

  it("answers 0x for blank text, and refuses characters the page will not carry, another vault, and a bad key", async () => {
    expect(await sealNoteFor("", KEY, VAULT)).toBe("0x");
    expect(await sealNoteFor("  \n ", KEY, VAULT)).toBe("0x");
    await refusedWithoutKey(() => sealNoteFor("pay ‮you", KEY, VAULT));
    await refusedWithoutKey(() => sealNoteFor("hello", KEY, OLD_VAULT));
    const short = "0x1234" as Hex;
    await refusedWithoutKey(() => sealNoteFor("hello", short, VAULT), short);
  });
});

describe("linkFor", () => {
  it("writes a link that parseGiftLink reads back as the same vault, gift and key, the key as 43 base64url characters", () => {
    const link = linkFor(ORIGIN, VAULT, GIFT, KEY);
    const back = parseGiftLink(link);
    expect(back?.vault.address).toBe(VAULT);
    expect(back?.vault.generation).toBe("v3");
    expect(back?.giftId).toBe(GIFT);
    expect(back?.claimKey).toBe(KEY);
    const [place, fragment] = link.split("#");
    expect(place).toBe(`${ORIGIN}/g/bnb/${VAULT}/${GIFT}`);
    expect(fragment).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.toLowerCase()).not.toContain(KEY.slice(2));
  });

  it("takes https and a developer's own http on localhost or 127.0.0.1, and refuses anything else", async () => {
    expect(linkFor("http://localhost:3000", VAULT, 1n, KEY).startsWith("http://localhost:3000/g/bnb/")).toBe(true);
    expect(linkFor("http://127.0.0.1:3000", VAULT, 1n, KEY).startsWith("http://127.0.0.1:3000/g/bnb/")).toBe(true);
    for (const origin of ["http://moi.example", "https://moi.example/", "https://moi.example/g", "http://localhost.example"]) {
      await refusedWithoutKey(() => linkFor(origin, VAULT, 1n, KEY));
    }
  });

  it("refuses the old BNB vault, a vault Moi does not have, gift 0 and a bad key, without showing the key", async () => {
    await refusedWithoutKey(() => linkFor(ORIGIN, OLD_VAULT, GIFT, KEY));
    await refusedWithoutKey(() => linkFor(ORIGIN, STRANGER, GIFT, KEY));
    await refusedWithoutKey(() => linkFor(ORIGIN, VAULT, 0n, KEY));
    const zero: Hex = `0x${"00".repeat(32)}`;
    await refusedWithoutKey(() => linkFor(ORIGIN, VAULT, GIFT, zero), zero);
  });
});

type LogFields = { address?: Address; giftId?: bigint; claimKey?: Address; token?: Address; slots?: number; sender?: Address; payer?: Address; amountPerSlot?: bigint };

function createdLog(fields: LogFields = {}) {
  return {
    address: (fields.address ?? VAULT).toLowerCase(),
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: "GiftCreated", args: { giftId: fields.giftId ?? GIFT, token: fields.token ?? TOKEN, sender: fields.sender ?? SENDER } }),
    data: encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "uint32" }, { type: "uint64" }, { type: "uint64" }, { type: "address" }, { type: "uint256" }],
      [fields.claimKey ?? KEY_ADDRESS, fields.amountPerSlot ?? STOCK_OUT, fields.slots ?? 1, 0n, EXPIRY, zeroAddress, 0n],
    ),
  };
}

function boughtLog(fields: LogFields = {}) {
  return {
    address: (fields.address ?? VAULT).toLowerCase(),
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: "GiftBought", args: { giftId: fields.giftId ?? GIFT, payer: fields.payer ?? SENDER } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [AMOUNT_IN, STOCK_OUT, 0n]),
  };
}

// The stock arriving at the vault, as a real purchase's receipt carries it beside the vault's own events.
const transferLog = {
  address: TOKEN.toLowerCase(),
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: STRANGER, to: VAULT } }),
  data: encodeAbiParameters([{ type: "uint256" }], [STOCK_OUT]),
};

type NodeOptions = {
  status?: "success" | "reverted";
  stored?: Partial<EscrowGift>;
  receiptFails?: boolean;
  giftFails?: boolean;
  /** The first getGift reads answer these, in turn, before the vault's real record: a node still catching up. */
  lagging?: ("fails" | "empty")[];
  /** A getGift read not pinned to the receipt's block answers the empty gift, as a node behind that block does. */
  latestEmpty?: boolean;
};

function node(logs: unknown[], options: NodeOptions = {}) {
  const asked = { receipts: [] as Hex[], gifts: [] as { id: unknown; blockNumber: unknown }[] };
  const lagging = [...(options.lagging ?? [])];
  const client = {
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      asked.receipts.push(hash);
      if (options.receiptFails === true) throw new Error("Timed out while waiting for the transaction.");
      return { status: options.status ?? "success", transactionHash: hash, blockNumber: RECEIPT_BLOCK, logs };
    },
    readContract: async ({ address, functionName, args, blockNumber }: { address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
      if (functionName !== "getGift" || address !== VAULT) throw new Error(`unexpected read ${functionName} on ${address}`);
      asked.gifts.push({ id: args?.[0], blockNumber });
      const lag = lagging.shift();
      if (options.giftFails === true || lag === "fails") throw new Error("The node did not answer.");
      if (lag === "empty" || (options.latestEmpty === true && blockNumber !== RECEIPT_BLOCK)) return escrowGift();
      return escrowGift({ sender: SENDER, token: TOKEN, claimKey: KEY_ADDRESS, amountPerSlot: STOCK_OUT, expiry: EXPIRY, ...options.stored });
    },
  } as unknown as PublicClient;
  return { client, asked };
}

describe("readBoughtGift", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers the gift id, stock, slots and stock bought when the vault's events and its record agree on this key", async () => {
    const { client, asked } = node([transferLog, createdLog(), boughtLog()]);
    expect(await readBoughtGift(client, VAULT, TX, ASKED)).toEqual({ giftId: GIFT, token: TOKEN, slots: 1, stockOut: STOCK_OUT });
    expect(asked.receipts).toEqual([TX]);
    expect(asked.gifts).toEqual([{ id: GIFT, blockNumber: RECEIPT_BLOCK }]);
  });

  it("reads the vault's record at the receipt's own block, so a node whose latest block has no gift yet still finds it", async () => {
    const { client, asked } = node([createdLog(), boughtLog()], { latestEmpty: true });
    expect(await readBoughtGift(client, VAULT, TX, ASKED)).toEqual({ giftId: GIFT, token: TOKEN, slots: 1, stockOut: STOCK_OUT });
    expect(asked.gifts).toEqual([{ id: GIFT, blockNumber: RECEIPT_BLOCK }]);
  });

  it("waits out a lagging node: a failed read and an empty gift count as not yet, POLL_MS apart, and the third read finds it", async () => {
    vi.useFakeTimers();
    const { client, asked } = node([createdLog(), boughtLog()], { lagging: ["fails", "empty"] });
    const reading = readBoughtGift(client, VAULT, TX, ASKED);
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(asked.gifts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(asked.gifts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await reading).toEqual({ giftId: GIFT, token: TOKEN, slots: 1, stockOut: STOCK_OUT });
    expect(asked.gifts).toEqual(Array.from({ length: 3 }, () => ({ id: GIFT, blockNumber: RECEIPT_BLOCK })));
  });

  it("gives up as gift_unread after 8 reads that fail or find no gift", async () => {
    vi.useFakeTimers();
    for (const options of [{ giftFails: true }, { lagging: Array.from({ length: 8 }, () => "empty" as const) }]) {
      const { client, asked } = node([createdLog(), boughtLog()], options);
      const reading = readBoughtGift(client, VAULT, TX, ASKED);
      await vi.advanceTimersByTimeAsync(7 * POLL_MS);
      expect(await reading).toBe("gift_unread");
      expect(asked.gifts).toHaveLength(8);
    }
  });

  it("refuses a record that is not Open or not sent by the agent wallet, and a purchase that took more USDT or brought less stock than asked", async () => {
    expect(await readBoughtGift(node([createdLog(), boughtLog()], { stored: { state: 2 } }).client, VAULT, TX, ASKED)).toBe("not_open");
    expect(await readBoughtGift(node([createdLog(), boughtLog()], { stored: { sender: STRANGER } }).client, VAULT, TX, ASKED)).toBe("wrong_sender");
    expect(await readBoughtGift(node([createdLog(), boughtLog()]).client, VAULT, TX, { ...ASKED, sender: STRANGER })).toBe("wrong_sender");
    const overpaid = node([createdLog(), boughtLog()]);
    expect(await readBoughtGift(overpaid.client, VAULT, TX, { ...ASKED, amountIn: AMOUNT_IN - 1n })).toBe("paid_more");
    expect(overpaid.asked.gifts).toEqual([]);
    const short = node([createdLog(), boughtLog()]);
    expect(await readBoughtGift(short.client, VAULT, TX, { ...ASKED, minStockOut: STOCK_OUT + 1n })).toBe("under_floor");
    expect(short.asked.gifts).toEqual([]);
    expect(await readBoughtGift(node([createdLog(), boughtLog()]).client, VAULT, TX, { ...ASKED, minStockOut: STOCK_OUT })).toEqual({ giftId: GIFT, token: TOKEN, slots: 1, stockOut: STOCK_OUT });
  });

  it("decodes only logs the vault emitted: the right events from another address are no gift, and do not add to one", async () => {
    expect(await readBoughtGift(node([createdLog({ address: STRANGER }), boughtLog({ address: STRANGER })]).client, VAULT, TX, ASKED)).toBe("not_one_created");
    const beside = [createdLog({ address: STRANGER, giftId: 7n }), boughtLog({ address: STRANGER, giftId: 7n }), createdLog(), boughtLog()];
    expect(await readBoughtGift(node(beside).client, VAULT, TX, ASKED)).toEqual({ giftId: GIFT, token: TOKEN, slots: 1, stockOut: STOCK_OUT });
  });

  it("refuses two GiftCreated, a missing or doubled GiftBought, and a GiftBought for another gift", async () => {
    expect(await readBoughtGift(node([createdLog(), createdLog({ giftId: GIFT + 1n }), boughtLog()]).client, VAULT, TX, ASKED)).toBe("not_one_created");
    expect(await readBoughtGift(node([createdLog()]).client, VAULT, TX, ASKED)).toBe("not_one_bought");
    expect(await readBoughtGift(node([createdLog(), boughtLog(), boughtLog()]).client, VAULT, TX, ASKED)).toBe("not_one_bought");
    expect(await readBoughtGift(node([createdLog(), boughtLog({ giftId: GIFT + 1n })]).client, VAULT, TX, ASKED)).toBe("other_gift");
  });

  it("refuses when the vault's record of the gift, or its event, names another claim key", async () => {
    const stored = node([createdLog(), boughtLog()], { stored: { claimKey: privateKeyToAddress(OTHER_KEY) } });
    expect(await readBoughtGift(stored.client, VAULT, TX, ASKED)).toBe("wrong_key");
    expect(stored.asked.gifts).toEqual([{ id: GIFT, blockNumber: RECEIPT_BLOCK }]);
    expect(await readBoughtGift(node([createdLog(), boughtLog()]).client, VAULT, TX, { ...ASKED, claimKey: privateKeyToAddress(OTHER_KEY) })).toBe("wrong_key");
    expect(await readBoughtGift(node([createdLog({ claimKey: STRANGER }), boughtLog()]).client, VAULT, TX, ASKED)).toBe("wrong_key");
  });

  it("refuses a vault record whose stock, slots or amount per slot differ from the event's", async () => {
    expect(await readBoughtGift(node([createdLog(), boughtLog()], { stored: { token: RECORD.tokens[2] as Address } }).client, VAULT, TX, ASKED)).toBe("record_mismatch");
    expect(await readBoughtGift(node([createdLog(), boughtLog()], { stored: { slots: 2 } }).client, VAULT, TX, ASKED)).toBe("record_mismatch");
    expect(await readBoughtGift(node([createdLog(), boughtLog()], { stored: { amountPerSlot: STOCK_OUT - 1n } }).client, VAULT, TX, ASKED)).toBe("record_mismatch");
  });

  it("refuses a GiftCreated from another sender and a GiftBought from another payer, before reading the record", async () => {
    const created = node([createdLog({ sender: STRANGER }), boughtLog()]);
    expect(await readBoughtGift(created.client, VAULT, TX, ASKED)).toBe("wrong_sender");
    expect(created.asked.gifts).toEqual([]);
    const bought = node([createdLog(), boughtLog({ payer: STRANGER })]);
    expect(await readBoughtGift(bought.client, VAULT, TX, ASKED)).toBe("wrong_payer");
    expect(bought.asked.gifts).toEqual([]);
  });

  it("refuses a gift that shares out more stock than the purchase received, and takes one that shares out exactly that", async () => {
    const over = node([createdLog({ amountPerSlot: STOCK_OUT + 1n }), boughtLog()], { stored: { amountPerSlot: STOCK_OUT + 1n } });
    expect(await readBoughtGift(over.client, VAULT, TX, ASKED)).toBe("more_than_bought");
    expect(over.asked.gifts).toEqual([]);
    const half = STOCK_OUT / 2n;
    const twoOver = node([createdLog({ amountPerSlot: half + 1n, slots: 2 }), boughtLog()], { stored: { amountPerSlot: half + 1n, slots: 2 } });
    expect(await readBoughtGift(twoOver.client, VAULT, TX, ASKED)).toBe("more_than_bought");
    const exact = node([createdLog({ amountPerSlot: half, slots: 2 }), boughtLog()], { stored: { amountPerSlot: half, slots: 2 } });
    expect(await readBoughtGift(exact.client, VAULT, TX, ASKED)).toEqual({ giftId: GIFT, token: TOKEN, slots: 2, stockOut: STOCK_OUT });
  });

  it("names each other way it can fail: a reverted or unseen receipt, a vault log it cannot read, another vault", async () => {
    expect(await readBoughtGift(node([createdLog(), boughtLog()], { status: "reverted" }).client, VAULT, TX, ASKED)).toBe("reverted");
    expect(await readBoughtGift(node([], { receiptFails: true }).client, VAULT, TX, ASKED)).toBe("receipt_unseen");
    const cut = { ...createdLog(), data: "0x1234" as Hex };
    expect(await readBoughtGift(node([cut, boughtLog()]).client, VAULT, TX, ASKED)).toBe("unreadable_event");
    expect(await readBoughtGift(node([createdLog(), boughtLog()]).client, OLD_VAULT, TX, ASKED)).toBe("not_moi_vault");
  });
});
