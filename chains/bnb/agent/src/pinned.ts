import { giftLink } from "@moi/escrow/link";
import { loadBnbEscrowRecord } from "@moi/escrow/records";
import type { Address, Hex } from "viem";
import { z } from "zod";

/** Names the environment variables that are missing or malformed, never their values. */
export class PinnedConfigError extends Error {
  readonly variables: string[];
  constructor(variables: string[]) {
    super(`Missing or malformed setting(s): ${variables.join(", ")}. Check the repo-root .env against .env.example.`);
    this.name = "PinnedConfigError";
    this.variables = variables;
  }
}

/**
 * What the sender agent trusts for a gift in BNB Chain's version 3 vault (C27). The vault is the one its deploy record
 * names, so no setting can point the agent at another; MOI_VAULT_ADDRESS is never read for it.
 */
export type EscrowPinned = Readonly<{
  chainId: 56;
  vault: Address;
  serverOrigin: string;
  linkOrigin: string;
}>;

// Loopback by name or number only. The standard URL parser reads the host, so "localhost.example" is not localhost.
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

const siteOrigin = z
  .string()
  .refine((u) => {
    try {
      const url = new URL(u);
      const schemeOk = url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
      return schemeOk && url.href === `${url.origin}/`;
    } catch {
      return false;
    }
  })
  .transform((u) => new URL(u).origin);

const escrowSchema = z.object({
  MOI_SERVER_ORIGIN: siteOrigin,
  MOI_PUBLIC_ORIGIN: siteOrigin,
});

// Any valid key does: giftLink only reads it, so the public origin is judged by the very function that writes links.
const PROBE_KEY: Hex = `0x${"00".repeat(31)}01`;

/**
 * Reads the agent's settings for a gift in BNB Chain's version 3 vault from `env`: MOI_SERVER_ORIGIN (Moi's routes)
 * and MOI_PUBLIC_ORIGIN (gift links). Each must be https, or plain http on localhost or 127.0.0.1, with no path,
 * query or user name, and is answered as the URL parser writes its origin. The public origin must also be one
 * giftLink writes links for. The vault comes from loadBnbEscrowRecord(). Throws PinnedConfigError naming the failing
 * variables only, and the record loader's own Error naming its file for a record that is not whole.
 */
export function loadEscrowPinned(env: Record<string, string | undefined>): EscrowPinned {
  const blankToUndefined = (v: string | undefined) => (v === "" ? undefined : v);
  const parsed = escrowSchema.safeParse({
    MOI_SERVER_ORIGIN: blankToUndefined(env.MOI_SERVER_ORIGIN),
    MOI_PUBLIC_ORIGIN: blankToUndefined(env.MOI_PUBLIC_ORIGIN),
  });
  if (!parsed.success) {
    throw new PinnedConfigError([...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? "unknown")))]);
  }
  const vault = loadBnbEscrowRecord().address;
  try {
    giftLink(parsed.data.MOI_PUBLIC_ORIGIN, 56, vault, 1n, PROBE_KEY);
  } catch {
    throw new PinnedConfigError(["MOI_PUBLIC_ORIGIN"]);
  }
  return Object.freeze({ chainId: 56, vault, serverOrigin: parsed.data.MOI_SERVER_ORIGIN, linkOrigin: parsed.data.MOI_PUBLIC_ORIGIN });
}
