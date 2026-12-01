// Not covered here: the live vault and node, and file modes on Windows (which has no 0600). The old vault's
// pending-<address>.txt files are gone with their code: none existed on this machine when it was removed. The chain
// is a stand-in that records each read; the decision rule is the website's recoverBuy, ported, and
// apps/web/test/buyRecovery.test.ts covers its every branch in depth.
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseGiftLink } from "@moi/escrow/link";
import { loadBnbEscrowRecord, loadBnbGiftVaultRecord } from "@moi/escrow/records";
import { getAddress, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GiftError } from "../src/errors.ts";
import { KEY_DROP_MARGIN_SECONDS, listPendingRecords, RECOVERY_WALK_MOST, savePendingRecord, settle, settlePendingRecords, type PendingRecord } from "../src/pending.ts";
import { escrowGift, WALLET, type EscrowGift } from "./fakes.ts";

const VAULT = loadBnbEscrowRecord().address as Address;
const OLD_VAULT = loadBnbGiftVaultRecord().vault as Address;
const SENDER = getAddress(WALLET);
const STRANGER: Address = "0x7a3B6D2f5C1e8A4D9B0C6e2f1A5D8c3b7E9f4a21";
const KEY: Hex = `0x${"c1".repeat(32)}`;
const KEY_ADDRESS = privateKeyToAddress(KEY);
const OTHER_KEY_ADDRESS = privateKeyToAddress(`0x${"d2".repeat(32)}`);
const LANDS_BEFORE = 1_795_000_900;
const BLOCK = 40_000_123n;
// giftV3.ts's wait between reads of a gift record (bnbBuyChain.ts POLL_MS).
const POLL_MS = 1_500;

const RECORD: PendingRecord = { key: KEY, vault: VAULT, sender: SENDER, landsBefore: LANDS_BEFORE, firstId: "10", createdAt: 1_795_000_000 };

const freshDir = () => mkdtempSync(path.join(tmpdir(), "moi-pending-"));
const fileFor = (dir: string, key: Hex) => path.join(dir, `pending-${privateKeyToAddress(key).toLowerCase()}.json`);

type NodeOptions = {
  time: number;
  number?: bigint;
  used?: boolean;
  next?: bigint;
  gifts?: ReadonlyMap<bigint, Partial<EscrowGift>>;
  fails?: "getBlock" | "keyUsed" | "nextGiftId" | "getGift";
  /** What each gift id's first reads answer, in turn, before its real record: a node still catching up. */
  lags?: ("fails" | "empty")[];
};

/**
 * A BNB Chain node whose latest block is `time` at `number`, recording every read it is asked. Every id below
 * nextGiftId holds a gift, as on the vault, which never deletes one: `gifts`, or else a stranger's.
 */
function node(options: NodeOptions) {
  const seen = { blocks: 0, keyUsedAt: [] as unknown[], giftsRead: [] as bigint[], vaults: new Set<string>() };
  const client = {
    getBlock: async ({ blockTag }: { blockTag?: string }) => {
      seen.blocks += 1;
      if (options.fails === "getBlock" || blockTag !== "latest") throw new Error("The node did not answer.");
      return { number: options.number ?? BLOCK, timestamp: BigInt(options.time) };
    },
    readContract: async ({ address, functionName, args, blockNumber }: { address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
      seen.vaults.add(address);
      if (options.fails === functionName && functionName !== "getGift") throw new Error("The node did not answer.");
      if (functionName === "keyUsed") {
        seen.keyUsedAt.push(blockNumber);
        return args?.[0] === KEY_ADDRESS && options.used === true;
      }
      if (functionName === "nextGiftId") return options.next ?? 15n;
      if (functionName === "getGift") {
        const id = args?.[0] as bigint;
        seen.giftsRead.push(id);
        const lag = options.lags?.[seen.giftsRead.filter((read) => read === id).length - 1];
        if (options.fails === "getGift" || lag === "fails") throw new Error("The node did not answer.");
        if (lag === "empty") return escrowGift();
        const fields = options.gifts?.get(id) ?? (id < (options.next ?? 15n) ? { sender: STRANGER, claimKey: OTHER_KEY_ADDRESS } : undefined);
        return fields === undefined ? escrowGift() : escrowGift(fields);
      }
      throw new Error(`unexpected read ${functionName}`);
    },
  } as unknown as PublicClient;
  return { client, seen };
}

describe("savePendingRecord and listPendingRecords", () => {
  it("writes the record under its key's address and reads it back whole", async () => {
    const dir = freshDir();
    const file = await savePendingRecord(dir, RECORD);
    expect(file).toBe(fileFor(dir, KEY));
    expect(await listPendingRecords(dir)).toEqual([{ file, record: RECORD }]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("saving the same key again replaces its record, so landsBefore can move to the order's deadline, and leaves no side file", async () => {
    const dir = freshDir();
    await savePendingRecord(dir, RECORD);
    const file = await savePendingRecord(dir, { ...RECORD, landsBefore: LANDS_BEFORE + 600 });
    expect(readdirSync(dir)).toEqual([path.basename(file)]);
    expect(await listPendingRecords(dir)).toEqual([{ file, record: { ...RECORD, landsBefore: LANDS_BEFORE + 600 } }]);
  });

  it("refuses a record that is not whole, writes nothing, and never shows the key", async () => {
    const dir = freshDir();
    const bad: Record<string, unknown>[] = [
      { key: `0x${"00".repeat(32)}` },
      { key: "0x1234" },
      { vault: OLD_VAULT },
      { vault: STRANGER },
      { sender: zeroAddress },
      { firstId: "0" },
      { firstId: "1e3" },
      { landsBefore: 1.5 },
      { createdAt: -1 },
      { claimKey: KEY },
    ];
    for (const fields of bad) {
      const err = await savePendingRecord(dir, { ...RECORD, ...fields } as PendingRecord).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GiftError);
      expect((err as Error).message.toLowerCase()).not.toContain(KEY.slice(2));
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("marks a damaged record as null and does not read the old vault's key files or anything else", async () => {
    const dir = freshDir();
    const named = (address: Address) => path.join(dir, `pending-${address.toLowerCase()}.json`);
    writeFileSync(named(OTHER_KEY_ADDRESS), JSON.stringify(RECORD));
    writeFileSync(named(privateKeyToAddress(`0x${"e3".repeat(32)}`)), "{ not json");
    writeFileSync(named(privateKeyToAddress(`0x${"e4".repeat(32)}`)), JSON.stringify({ ...RECORD, key: `0x${"e4".repeat(32)}`, vault: OLD_VAULT }));
    writeFileSync(named(privateKeyToAddress(`0x${"e5".repeat(32)}`)), JSON.stringify({ ...RECORD, key: `0x${"e5".repeat(32)}`, extra: 1 }));
    writeFileSync(named(privateKeyToAddress(`0x${"e6".repeat(32)}`)), JSON.stringify({ ...RECORD, key: `0x${"e6".repeat(32)}` }).padEnd(5_000, " "));
    writeFileSync(path.join(dir, `pending-${KEY_ADDRESS.toLowerCase()}.txt`), `# old\n${KEY}\n`);
    writeFileSync(path.join(dir, "gift-7.txt"), "https://moi.example/g/bnb/7#x\n");
    const listed = await listPendingRecords(dir);
    expect(listed).toHaveLength(5);
    expect(listed.every((entry) => entry.record === null && entry.file.endsWith(".json"))).toBe(true);
    expect(await listPendingRecords(path.join(dir, "missing"))).toEqual([]);
  });

  it("lists at most 20 records, oldest name first", async () => {
    const dir = freshDir();
    for (let n = 1; n <= 22; n += 1) await savePendingRecord(dir, { ...RECORD, key: `0x${n.toString(16).padStart(64, "0")}` });
    const listed = await listPendingRecords(dir);
    expect(listed).toHaveLength(20);
    const names = listed.map((entry) => path.basename(entry.file));
    expect(names).toEqual([...readdirSync(dir)].sort().slice(0, 20));
    expect(listed.every((entry) => entry.record !== null)).toBe(true);
  });
});

describe("settle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps an unused key at landsBefore plus 300 seconds and drops it at plus 301", async () => {
    expect(KEY_DROP_MARGIN_SECONDS).toBe(300n);
    expect(await settle(RECORD, node({ time: LANDS_BEFORE + 300 }).client)).toEqual({ kind: "waiting" });
    expect(await settle(RECORD, node({ time: LANDS_BEFORE + 301 }).client)).toEqual({ kind: "drop" });
  });

  it("reads the latest block once, and the key's use at that very block's number, on the record's vault", async () => {
    const unused = node({ time: LANDS_BEFORE + 301, number: 40_000_777n });
    expect(await settle(RECORD, unused.client)).toEqual({ kind: "drop" });
    expect(unused.seen.blocks).toBe(1);
    expect(unused.seen.keyUsedAt).toEqual([40_000_777n]);
    const used = node({ time: LANDS_BEFORE + 1, number: 40_000_778n, used: true, gifts: new Map([[12n, { sender: SENDER, claimKey: KEY_ADDRESS }]]) });
    expect(await settle(RECORD, used.client)).toEqual({ kind: "found", giftId: 12n });
    expect(used.seen.blocks).toBe(1);
    expect(used.seen.keyUsedAt).toEqual([40_000_778n]);
    expect([...unused.seen.vaults, ...used.seen.vaults]).toEqual([VAULT, VAULT]);
  });

  it("finds a used key's gift from nextGiftId - 1 down to firstId, by key and sender together", async () => {
    const gifts = new Map<bigint, Partial<EscrowGift>>([
      [14n, { sender: STRANGER, claimKey: KEY_ADDRESS }],
      [13n, { sender: SENDER, claimKey: OTHER_KEY_ADDRESS }],
      [12n, { sender: SENDER, claimKey: KEY_ADDRESS }],
    ]);
    const found = node({ time: LANDS_BEFORE + 1, used: true, next: 15n, gifts });
    expect(await settle(RECORD, found.client)).toEqual({ kind: "found", giftId: 12n });
    const below = node({ time: LANDS_BEFORE + 1, used: true, next: 15n, gifts: new Map([[9n, { sender: SENDER, claimKey: KEY_ADDRESS }]]) });
    expect(await settle(RECORD, below.client)).toEqual({ kind: "unknown" });
    expect(below.seen.giftsRead).toEqual([14n, 13n, 12n, 11n, 10n]);
  });

  it("waits out a lagging node: a gift read that fails, then finds no gift, is tried again POLL_MS later, and the third finds it", async () => {
    vi.useFakeTimers();
    const lagging = node({ time: LANDS_BEFORE + 1, used: true, next: 15n, gifts: new Map([[12n, { sender: SENDER, claimKey: KEY_ADDRESS }]]), lags: ["fails", "empty"] });
    let outcome: unknown;
    void settle(RECORD, lagging.client).then((settled) => (outcome = settled));
    await vi.advanceTimersByTimeAsync(2 * POLL_MS - 1);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ kind: "found", giftId: 12n });
    for (const id of [14n, 13n, 12n, 11n, 10n]) expect(lagging.seen.giftsRead.filter((read) => read === id)).toHaveLength(3);
  });

  it("keeps the key on any failed read, a gift read included after 8 tries, and stops looking after RECOVERY_WALK_MOST gifts", async () => {
    vi.useFakeTimers();
    for (const fails of ["getBlock", "keyUsed", "nextGiftId", "getGift"] as const) {
      const gifts = new Map([[12n, { sender: SENDER, claimKey: KEY_ADDRESS }]]);
      const chain = node({ time: LANDS_BEFORE + 10_000, used: fails !== "keyUsed", gifts, fails });
      const settling = settle(RECORD, chain.client);
      await vi.advanceTimersByTimeAsync(8 * POLL_MS);
      expect(await settling).toEqual({ kind: "unknown" });
      if (fails === "getGift") expect(chain.seen.giftsRead.filter((read) => read === 12n)).toHaveLength(8);
    }
    const elsewhere = node({ time: LANDS_BEFORE + 10_000 });
    expect(await settle({ ...RECORD, vault: OLD_VAULT }, elsewhere.client)).toEqual({ kind: "unknown" });
    expect(elsewhere.seen.vaults.size).toBe(0);
    const busy = node({ time: LANDS_BEFORE + 1, used: true, next: 10_000n });
    expect(await settle({ ...RECORD, firstId: "1" }, busy.client)).toEqual({ kind: "unknown" });
    expect(BigInt(busy.seen.giftsRead.length)).toBe(RECOVERY_WALK_MOST);
  });
});

describe("settlePendingRecords, what npm run moi -- status does with saved keys", () => {
  const LINK_ORIGIN = "https://moigift.example";
  const DROP_KEY: Hex = `0x${"e7".repeat(32)}`;
  const WAIT_KEY: Hex = `0x${"e8".repeat(32)}`;

  it("saves the link of a gift that landed and removes its record, drops one whose time is up, keeps one that may land", async () => {
    const dir = freshDir();
    const landed = await savePendingRecord(dir, RECORD);
    const lapsed = await savePendingRecord(dir, { ...RECORD, key: DROP_KEY });
    const waiting = await savePendingRecord(dir, { ...RECORD, key: WAIT_KEY, landsBefore: LANDS_BEFORE + 10_000 });
    const damaged = path.join(dir, `pending-${privateKeyToAddress(`0x${"e9".repeat(32)}`).toLowerCase()}.json`);
    writeFileSync(damaged, "{ not json");
    const lines: string[] = [];
    const chain = node({ time: LANDS_BEFORE + 301, used: true, gifts: new Map([[12n, { sender: SENDER, claimKey: KEY_ADDRESS }]]) });
    await settlePendingRecords({ client: chain.client, linkDir: dir, linkOrigin: LINK_ORIGIN, log: (line) => lines.push(line) });

    const linkFile = path.join(dir, "gift-12.txt");
    const back = parseGiftLink(readFileSync(linkFile, "utf8").trim());
    expect(back?.vault.address).toBe(VAULT);
    expect(back?.giftId).toBe(12n);
    expect(back?.claimKey).toBe(KEY);
    expect([landed, lapsed, waiting, damaged].map((file) => existsSync(file))).toEqual([false, false, true, true]);
    expect(lines).toHaveLength(4);
    expect(lines).toContain(`Gift 12 was made. Its link is saved in ${linkFile}. Send it to your friend.`);
    expect(lines).toContain(`${damaged} is damaged, so Moi left it alone.`);
    expect(lines.find((line) => line.includes(lapsed))).toMatch(/never landed/);
    expect(lines.find((line) => line.includes(waiting))).toMatch(/may still land/);
    const said = lines.join("\n").toLowerCase();
    for (const key of [KEY, DROP_KEY, WAIT_KEY]) expect(said).not.toContain(key.slice(2));
  });

  it("keeps every record when the chain does not answer, and says so", async () => {
    const dir = freshDir();
    const file = await savePendingRecord(dir, RECORD);
    const lines: string[] = [];
    await settlePendingRecords({ client: node({ time: LANDS_BEFORE + 10_000, fails: "getBlock" }).client, linkDir: dir, linkOrigin: LINK_ORIGIN, log: (line) => lines.push(line) });
    expect(existsSync(file)).toBe(true);
    expect(lines).toEqual([expect.stringMatching(/could not tell yet/)]);
  });

  it("says nothing and reads nothing when no key is saved", async () => {
    const lines: string[] = [];
    const chain = node({ time: LANDS_BEFORE });
    await settlePendingRecords({ client: chain.client, linkDir: path.join(freshDir(), "missing"), linkOrigin: LINK_ORIGIN, log: (line) => lines.push(line) });
    expect(lines).toEqual([]);
    expect(chain.seen.blocks).toBe(0);
  });
});
