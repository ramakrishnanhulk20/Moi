import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { bStockGiftVaultAbi } from "@moi/bnb/escrow/abi";
import { parseAddress, vaultByAddress } from "@moi/escrow/registry";
import { isAddressEqual, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { z } from "zod";
import { GiftError } from "./errors.ts";
import { linkFor, readGiftRecord } from "./giftV3.ts";
import { saveNewLink } from "./linkfile.ts";

const MAX_KEY_FILE_BYTES = 4_096;
// A person has at most a few gifts waiting at once, so one `moi status` reads at most this many saved keys.
const MAX_PENDING_FILES = 20;

/**
 * The saved key of a gift being bought into BNB Chain's version 3 vault, written before the sender's first
 * signature. WHY: a purchase can land after the agent stops (a lost reply, a closed terminal), and without this
 * record its key would be gone. `landsBefore` and `createdAt` are chain time in seconds: the last moment the purchase
 * can be mined, and when the key was saved. `firstId` is the vault's nextGiftId at that moment, in decimal: the gift,
 * if it exists, has this id or a later one.
 */
export type PendingRecord = Readonly<{
  key: Hex;
  vault: Address;
  sender: Address;
  landsBefore: number;
  firstId: string;
  createdAt: number;
}>;

const RECORD_NAME = /^pending-(0x[0-9a-f]{40})\.json$/;

// Through the registry's one address parser, so a lowercase and a checksummed address find the same vault.
function escrowVault(vault: unknown): Address | null {
  const record = vaultByAddress(56, vault);
  return record !== null && record.generation === "v3" ? record.address : null;
}

function keyAddress(key: Hex): Address | null {
  try {
    return privateKeyToAddress(key);
  } catch {
    return null;
  }
}

const recordSchema = z.strictObject({
  key: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .transform((key) => key.toLowerCase() as Hex)
    .refine((key) => keyAddress(key) !== null),
  vault: z
    .string()
    .refine((vault) => escrowVault(vault) !== null)
    .transform((vault) => escrowVault(vault) as Address),
  sender: z
    .string()
    .refine((sender) => {
      const parsed = parseAddress(sender);
      return parsed !== null && parsed !== zeroAddress;
    })
    .transform((sender) => parseAddress(sender) as Address),
  landsBefore: z.number().int().positive(),
  firstId: z.string().regex(/^[1-9][0-9]{0,77}$/),
  createdAt: z.number().int().positive(),
});

/**
 * Writes `record` to `${linkDir}/pending-<claim key address>.json` (mode 0600, folder 0700), replacing that key's
 * earlier record, so its landsBefore can move to the order's deadline. The text goes to a side file first and is
 * renamed over the old one, so a crash mid-write never leaves the key's only copy cut short. Answers the file.
 * Throws GiftError, never naming the key, for a record that is not whole: a key that is not a valid private key, a
 * vault that is not Moi's version 3 BNB vault, a zero sender, a firstId that is not a gift id, a time that is not a
 * positive whole number, or any other field.
 */
export async function savePendingRecord(linkDir: string, record: PendingRecord): Promise<string> {
  const parsed = recordSchema.safeParse(record);
  if (!parsed.success) throw new GiftError("The gift key's record is not complete, so Moi did not save it.");
  const whole = parsed.data;
  await mkdir(linkDir, { recursive: true, mode: 0o700 });
  const file = path.join(linkDir, `pending-${privateKeyToAddress(whole.key).toLowerCase()}.json`);
  const side = `${file}.tmp`;
  await writeFile(side, `${JSON.stringify(whole)}\n`, { mode: 0o600 });
  await rename(side, file);
  return file;
}

/** Deletes a saved key record. A file already gone is not an error. */
export async function removePendingRecord(file: string): Promise<void> {
  await rm(file, { force: true });
}

async function readRecord(file: string): Promise<PendingRecord | null> {
  try {
    if ((await stat(file)).size > MAX_KEY_FILE_BYTES) return null;
    const text = await readFile(file, "utf8");
    if (text.length > MAX_KEY_FILE_BYTES) return null;
    const parsed = recordSchema.safeParse(JSON.parse(text));
    const named = RECORD_NAME.exec(path.basename(file))?.[1];
    if (!parsed.success || named === undefined) return null;
    return privateKeyToAddress(parsed.data.key).toLowerCase() === named ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The saved key records in `linkDir`, at most 20, oldest name first. `record` is null for a damaged file: too large,
 * not the record's shape, naming a vault that is not Moi's version 3 BNB vault, or holding a key other than the one
 * its name says. A missing folder has no records.
 */
export async function listPendingRecords(linkDir: string): Promise<ReadonlyArray<Readonly<{ file: string; record: PendingRecord | null }>>> {
  let names: string[];
  try {
    names = await readdir(linkDir);
  } catch {
    return [];
  }
  const files = names
    .filter((n) => RECORD_NAME.test(n))
    .sort()
    .slice(0, MAX_PENDING_FILES)
    .map((n) => path.join(linkDir, n));
  return Promise.all(files.map(async (file) => ({ file, record: await readRecord(file) })));
}

// From here to settle, ported unchanged from the website's apps/web/src/lib/buyRecovery.ts, which no shared package
// carries, so the agent and the send page let a saved key go by one rule. Only the record type differs: MakingGift
// here holds just the five fields recoverBuy reads.

/** The most gift ids one recovery reads before it stops looking and answers 'unknown'. */
export const RECOVERY_WALK_MOST = 2_000n;
// Gifts are read this many at a time, so a busy vault is walked in a few round trips rather than one per gift.
const WALK_PAGE = 25n;

/**
 * How long past its landsBefore an unused key is kept, in seconds. A block mined just before the deadline can reach
 * a node minutes after it, so a key read as unused soon after the deadline is not yet proof that no gift came of it.
 */
export const KEY_DROP_MARGIN_SECONDS = 300n;

/** The latest block as one read answers it: its number, and its time in seconds. */
type ChainBlock = Readonly<{ number: bigint; timestamp: bigint }>;

/** A gift as recovery needs it: who sent it and which key opens it. */
type GiftSeen = Readonly<{ sender: Address; claimKey: Address }>;

/**
 * One chain's reads on a version 3 vault, each throwing when the chain does not answer. `keyUsed` takes the claim
 * key's address and answers as of block `blockNumber`. `giftAt` answers null when no gift has that id.
 */
type BuyRecoveryReads = Readonly<{
  keyUsed: (vault: Address, key: Address, blockNumber: bigint) => Promise<boolean>;
  giftAt: (vault: Address, id: bigint) => Promise<GiftSeen | null>;
  nextGiftId: (vault: Address) => Promise<bigint>;
}>;

/** The fields of the website's MakingGift that recoverBuy reads. */
type MakingGift = Readonly<{ vault?: Address; sender: Address; claimKey: Hex; firstId: string; landsBefore?: number }>;

/**
 * 'found': the gift this key and sender made, whose link can now be saved. 'drop': the key was never used and its
 * time to land, and the margin after it, have passed, so no gift can come of it. 'waiting': unused, and a purchase
 * could still land. 'unknown': the chain did not answer, the key was used and its gift was not found within
 * RECOVERY_WALK_MOST ids, or the record names no vault; nothing is changed.
 */
export type BuyRecovery =
  | Readonly<{ kind: "found"; giftId: bigint }>
  | Readonly<{ kind: "drop" }>
  | Readonly<{ kind: "waiting" }>
  | Readonly<{ kind: "unknown" }>;

const UNKNOWN: BuyRecovery = Object.freeze({ kind: "unknown" });

const ours = (gift: unknown, key: Address, sender: Address): boolean => {
  if (gift === null) return false;
  if (typeof gift !== "object") throw new TypeError("A gift read is not a gift.");
  const { sender: from, claimKey } = gift as { sender?: unknown; claimKey?: unknown };
  if (typeof from !== "string" || typeof claimKey !== "string") throw new TypeError("A gift read is not a gift.");
  return isAddressEqual(claimKey as Address, key) && isAddressEqual(from as Address, sender);
};

/**
 * Settles one saved key of a version 3 purchase. `block` is the chain's latest block, read before this is called,
 * and the key's use is read at that same block number, so the time an unused key is judged against is the time of
 * the very block it was read at, whichever node answers each read. A used key is looked for among the vault's
 * gifts newest first, from nextGiftId - 1 down to the record's firstId, at most RECOVERY_WALK_MOST of them. An
 * unused key is dropped only once the block's time is past the record's landsBefore plus KEY_DROP_MARGIN_SECONDS;
 * a record without one is never dropped. Any read that fails or answers something that is not what it should be,
 * the block included, gives 'unknown', and 'unknown' never drops a key.
 */
async function recoverBuy(making: MakingGift, reads: BuyRecoveryReads, block: ChainBlock): Promise<BuyRecovery> {
  const vault = making.vault;
  if (vault === undefined) return UNKNOWN;
  try {
    const { number, timestamp } = block;
    if (typeof number !== "bigint" || typeof timestamp !== "bigint") return UNKNOWN;
    const key = privateKeyToAddress(making.claimKey);
    const used: unknown = await reads.keyUsed(vault, key, number);
    if (typeof used !== "boolean") return UNKNOWN;
    if (!used) {
      if (making.landsBefore === undefined || timestamp <= BigInt(making.landsBefore) + KEY_DROP_MARGIN_SECONDS) return { kind: "waiting" };
      return { kind: "drop" };
    }

    // Read after the key showed as used, so the gift it made has an id below this.
    const next: unknown = await reads.nextGiftId(vault);
    if (typeof next !== "bigint") return UNKNOWN;
    const first = BigInt(making.firstId);
    const lowest = first < 1n ? 1n : first;
    const floor = next - RECOVERY_WALK_MOST > lowest ? next - RECOVERY_WALK_MOST : lowest;
    for (let top = next - 1n; top >= floor; top -= WALK_PAGE) {
      const ids: bigint[] = [];
      for (let id = top; id >= floor && id > top - WALK_PAGE; id -= 1n) ids.push(id);
      const gifts = await Promise.all(ids.map((id) => reads.giftAt(vault, id)));
      for (const [index, gift] of gifts.entries()) {
        const id = ids[index];
        if (id !== undefined && ours(gift, key, making.sender)) return { kind: "found", giftId: id };
      }
    }
    return UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

// The same reads the send page's bnbBuyChain hands recoverBuy, made on the agent's own node, except that each gift is
// read with readGiftRecord's patience. Every id below nextGiftId holds a gift, since the vault never deletes one, so
// an empty answer is a node behind the one that gave nextGiftId; after 8 tries it throws, and recoverBuy keeps the key.
function escrowReads(client: Pick<PublicClient, "readContract">): BuyRecoveryReads {
  return {
    keyUsed: (vault, key, blockNumber) => client.readContract({ address: vault, abi: bStockGiftVaultAbi, functionName: "keyUsed", args: [key], blockNumber }),
    nextGiftId: (vault) => client.readContract({ address: vault, abi: bStockGiftVaultAbi, functionName: "nextGiftId" }),
    giftAt: async (vault, id) => {
      const gift = await readGiftRecord(client, vault, id);
      if (gift === null) throw new Error("The vault's record of this gift could not be read.");
      return { sender: gift.sender, claimKey: gift.claimKey };
    },
  };
}

/**
 * Settles one saved key against its vault by the website's own rule (recoverBuy above): the latest block is read
 * once, and keyUsed is read at that block's number. 'found': the gift this key and sender made. 'drop': the key was
 * never used and that block's time is past landsBefore plus KEY_DROP_MARGIN_SECONDS, so the record can go. 'waiting':
 * a purchase could still land. 'unknown': a read failed, the used key's gift was not found from nextGiftId - 1 down to
 * firstId within RECOVERY_WALK_MOST ids, or the record names a vault that is not Moi's version 3 BNB vault; the key
 * stays. Never throws.
 */
export async function settle(record: PendingRecord, client: Pick<PublicClient, "getBlock" | "readContract">): Promise<BuyRecovery> {
  const vault = escrowVault(record.vault);
  if (vault === null) return UNKNOWN;
  let block: ChainBlock;
  try {
    const latest = await client.getBlock({ blockTag: "latest" });
    block = { number: latest.number, timestamp: latest.timestamp };
  } catch {
    return UNKNOWN;
  }
  const making: MakingGift = { vault, sender: record.sender, claimKey: record.key, firstId: record.firstId, landsBefore: record.landsBefore };
  return recoverBuy(making, escrowReads(client), block);
}

export type SettleDeps = Readonly<{
  client: Pick<PublicClient, "getBlock" | "readContract">;
  linkDir: string;
  /** The origin gift links are written for (MOI_PUBLIC_ORIGIN). */
  linkOrigin: string;
  log: (line: string) => void;
}>;

/**
 * What `npm run moi -- status` does with the saved keys in `linkDir`: settles each one by settle() and says what came
 * of it, one line each. 'found': the gift's link is written to gift-<id>.txt, and only then is the record deleted.
 * 'drop': the key was never used and its time is up, so the record is deleted. 'waiting' and 'unknown': it stays.
 * A damaged file is left alone. Reads nothing when no key is saved. No line ever holds a key or a link.
 */
export async function settlePendingRecords(deps: SettleDeps): Promise<void> {
  for (const { file, record } of await listPendingRecords(deps.linkDir)) {
    if (record === null) {
      deps.log(`${file} is damaged, so Moi left it alone.`);
      continue;
    }
    const outcome = await settle(record, deps.client);
    if (outcome.kind === "found") {
      try {
        const linkFile = await saveNewLink(deps.linkDir, outcome.giftId, `${linkFor(deps.linkOrigin, record.vault, outcome.giftId, record.key)}\n`);
        await removePendingRecord(file);
        deps.log(`Gift ${outcome.giftId} was made. Its link is saved in ${linkFile}. Send it to your friend.`);
      } catch {
        deps.log(`Gift ${outcome.giftId} was made, but Moi could not save its link, so it keeps the key in ${file}. Run status again.`);
      }
    } else if (outcome.kind === "drop") {
      await removePendingRecord(file);
      deps.log(`The purchase for the key in ${file} never landed and its time is up, so Moi removed that file. No gift was made with it.`);
    } else if (outcome.kind === "waiting") {
      deps.log(`A purchase may still land for the key in ${file}, so Moi keeps it. Run \`npm run moi -- status\` again in a few minutes.`);
    } else {
      deps.log(`Moi could not tell yet what happened to the purchase for the key in ${file}, so it keeps that file. Try again in a minute.`);
    }
  }
}
