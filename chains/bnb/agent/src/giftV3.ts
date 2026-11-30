import { MAX_SEALED_TEXT_BYTES, sealNote, type NoteResult } from "@moi/base/note";
import { bStockGiftVaultAbi } from "@moi/bnb/escrow/abi";
import { giftLink, parseGiftLink } from "@moi/escrow/link";
import { parseAddress, vaultByAddress } from "@moi/escrow/registry";
import { keyProofDigest, keyProofTypedData, moiDomain, normaliseSignature, recoverStrict } from "@moi/escrow/typedData";
import { decodeEventLog, encodeEventTopics, isAddressEqual, zeroAddress, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GiftError } from "./errors.ts";

// The pieces of a gift in BNB Chain's version 3 vault, each made by the same shared code the send page and Moi's
// server use, so the vault, the server and the gift page accept what the agent makes. Whatever fails here is replaced
// by a plain-English GiftError, because an error from a library may quote the claim key it was handed (C12).

const CHAIN_ID = 56;
// Moi's relay answers only once the purchase is mined; the wait covers a node of ours that is a few blocks behind.
const RECEIPT_WAIT_MS = 120_000;
const CREATED_TOPIC = encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: "GiftCreated" })[0].toLowerCase();
const BOUGHT_TOPIC = encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: "GiftBought" })[0].toLowerCase();

// Through the registry's one address parser, so a lowercase and a checksummed address find the same vault.
function escrowVault(vault: unknown): Address | null {
  const record = vaultByAddress(CHAIN_ID, vault);
  return record !== null && record.generation === "v3" ? record.address : null;
}

function mustBeEscrow(vault: unknown): Address {
  const found = escrowVault(vault);
  if (found === null) throw new GiftError("That is not Moi's gift vault on BNB Chain, so Moi made nothing for it.");
  return found;
}

/**
 * A fresh claim key, made as the send page makes one: viem's generatePrivateKey, which draws from the platform's
 * cryptographic random source and always gives a valid key. Whoever holds it can open the gift.
 */
export function newClaimKey(): { key: Hex } {
  return { key: generatePrivateKey() };
}

/**
 * The claim key's KeyProof letting `sender` create a gift with it in `vault`: keyProofTypedData over the vault's
 * version 3 domain on chain 56, signed here by the claim key's own account, never by baw. Answered in the one form the
 * vault accepts, and only after the server's own rule (recoverStrict over keyProofDigest) recovers the key from it.
 * Throws GiftError for a vault that is not Moi's version 3 BNB vault, a sender that is not a wallet address, or a key
 * that is not a valid private key.
 */
export async function keyProofFor(key: Hex, vault: Address, sender: Address): Promise<Hex> {
  const domain = moiDomain(CHAIN_ID, mustBeEscrow(vault));
  const payer = parseAddress(sender);
  if (payer === null || payer === zeroAddress) throw new GiftError("The sender is not a wallet address, so Moi signed nothing.");
  try {
    const account = privateKeyToAccount(key);
    const proof = normaliseSignature(await account.signTypedData(keyProofTypedData(domain, payer)));
    const signer = proof === null ? null : await recoverStrict(keyProofDigest(domain, payer), proof);
    if (proof !== null && signer !== null && isAddressEqual(signer, account.address)) return proof;
  } catch {
    // Replaced below with a message that cannot carry the key.
  }
  throw new GiftError("Moi could not sign the gift key's proof, so nothing was sent.");
}

/**
 * The gift's note sealed exactly as the send page seals a one-person gift's note: @moi/base/note sealNote bound to
 * chain 56, `vault` and the claim key, so the gift page's openNote opens it with the key in the link. Answers 0x for
 * blank text, which is no note. Throws GiftError for text over MAX_SEALED_TEXT_BYTES bytes of UTF-8 (the page's own
 * limit), for characters the page will not carry, and for a vault or key that is not right.
 */
export async function sealNoteFor(text: string, key: Hex, vault: Address): Promise<Hex> {
  const context = { chainId: CHAIN_ID, vault: mustBeEscrow(vault) };
  let sealed: NoteResult;
  try {
    sealed = await sealNote(text, key, context);
  } catch {
    throw new GiftError("Moi could not seal the note with the gift key, so nothing was sent.");
  }
  if (sealed.ok) return sealed.note;
  if (sealed.reason === "too_long") throw new GiftError(`The note is too long. Keep it to ${MAX_SEALED_TEXT_BYTES} bytes or fewer.`);
  throw new GiftError("The note has control or text-direction characters Moi will not carry. Remove them and try again.");
}

/**
 * The gift link giftLink(origin, 56, vault, giftId, key) writes: `<origin>/g/bnb/<vault>/<giftId>#<key>`, the key as
 * 43 base64url characters. It is read back with parseGiftLink and answered only when that names this same version 3
 * vault, gift and key. Throws GiftError, never naming the key, for an origin that is not https (or http on localhost
 * or 127.0.0.1) with no path, a vault that is not Moi's version 3 BNB vault, a gift id outside 1 to uint256, or a key
 * that is not a valid private key.
 */
export function linkFor(origin: string, vault: Address, giftId: bigint, key: Hex): string {
  const escrow = mustBeEscrow(vault);
  let link: string;
  try {
    link = giftLink(origin, CHAIN_ID, escrow, giftId, key);
  } catch {
    throw new GiftError("Moi could not write a gift link from these parts.");
  }
  const back = parseGiftLink(link);
  const same =
    back !== null &&
    back.vault.chainId === CHAIN_ID &&
    back.vault.generation === "v3" &&
    back.vault.address === escrow &&
    back.giftId === giftId &&
    back.claimKey === key.toLowerCase();
  if (!same) throw new GiftError("The gift link did not read back as this gift, so Moi did not use it.");
  return link;
}

/** A gift a purchase made, as its receipt and the vault's record agree on it. `stockOut` is GiftBought's received. */
export type BoughtGift = Readonly<{ giftId: bigint; token: Address; slots: number; stockOut: bigint }>;

/**
 * Why readBoughtGift found no gift, in the order its rules run. 'not_moi_vault': `vault` is not Moi's version 3 BNB
 * vault. 'receipt_unseen': no receipt within the wait, or the node did not answer. 'reverted': mined and undone.
 * 'unreadable_event': a vault log carries the GiftCreated or GiftBought topic but does not decode. 'not_one_created'
 * and 'not_one_bought': the vault emitted none or more than one of that event. 'other_gift': the GiftBought names
 * another gift. 'wrong_key': the event, or the vault's record, names another claim key. 'gift_unread': getGift did
 * not answer. 'record_mismatch': the vault's record holds another stock or slot count than the event.
 */
export type BoughtGiftRefusal =
  | "not_moi_vault"
  | "receipt_unseen"
  | "reverted"
  | "unreadable_event"
  | "not_one_created"
  | "not_one_bought"
  | "other_gift"
  | "wrong_key"
  | "gift_unread"
  | "record_mismatch";

/**
 * The gift purchase `txHash` made in `vault` for the claim key at `claimKeyAddress`. Waits up to two minutes for the
 * receipt, then decodes only the logs `vault` emitted, with the version 3 BNB vault's ABI. Answers the gift only when
 * the vault emitted exactly one GiftCreated and exactly one GiftBought, both for the same gift, the event and the
 * vault's own getGift both name this claim key, and the record holds the event's stock and slots. Otherwise answers a
 * BoughtGiftRefusal. Never throws.
 */
export async function readBoughtGift(
  client: Pick<PublicClient, "waitForTransactionReceipt" | "readContract">,
  vault: Address,
  txHash: Hex,
  claimKeyAddress: Address,
): Promise<BoughtGift | BoughtGiftRefusal> {
  const escrow = escrowVault(vault);
  if (escrow === null) return "not_moi_vault";
  const key = parseAddress(claimKeyAddress);
  if (key === null) return "wrong_key";
  let receipt: TransactionReceipt;
  try {
    receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: RECEIPT_WAIT_MS });
  } catch {
    return "receipt_unseen";
  }
  if (receipt.status !== "success") return "reverted";

  const fromVault = receipt.logs.filter((log) => parseAddress(log.address) === escrow);
  const topicOf = (log: (typeof fromVault)[number]) => log.topics[0]?.toLowerCase();
  let created;
  let bought;
  try {
    // Every log with an event's topic is decoded, and one that does not decode stops the read rather than being skipped.
    created = fromVault
      .filter((log) => topicOf(log) === CREATED_TOPIC)
      .map((log) => decodeEventLog({ abi: bStockGiftVaultAbi, eventName: "GiftCreated", topics: log.topics, data: log.data, strict: true }).args);
    bought = fromVault
      .filter((log) => topicOf(log) === BOUGHT_TOPIC)
      .map((log) => decodeEventLog({ abi: bStockGiftVaultAbi, eventName: "GiftBought", topics: log.topics, data: log.data, strict: true }).args);
  } catch {
    return "unreadable_event";
  }
  const [made] = created;
  if (created.length !== 1 || made === undefined) return "not_one_created";
  const [paid] = bought;
  if (bought.length !== 1 || paid === undefined) return "not_one_bought";
  if (paid.giftId !== made.giftId) return "other_gift";
  if (parseAddress(made.claimKey) !== key) return "wrong_key";

  let stored;
  try {
    stored = await client.readContract({ address: escrow, abi: bStockGiftVaultAbi, functionName: "getGift", args: [made.giftId] });
  } catch {
    return "gift_unread";
  }
  if (parseAddress(stored.claimKey) !== key) return "wrong_key";
  const token = parseAddress(made.token);
  if (token === null || parseAddress(stored.token) !== token || stored.slots !== made.slots) return "record_mismatch";
  return { giftId: made.giftId, token, slots: made.slots, stockOut: paid.received };
}
