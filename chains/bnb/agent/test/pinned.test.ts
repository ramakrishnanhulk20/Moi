// Not covered here: whether the configured vault is the right one on chain (the deploy record and
// Ram's own check cover that). This file only proves the parsing rules.
import { describe, expect, it } from "vitest";
import { loadPinned, PinnedConfigError } from "../src/pinned.ts";

const GOOD = {
  MOI_VAULT_ADDRESS: "0x1111111111111111111111111111111111111111",
  MOI_SERVER_ORIGIN: "https://moi.example",
  MOI_PUBLIC_ORIGIN: "http://localhost:3000",
};

function failing(env: Record<string, string | undefined>): string[] {
  try {
    loadPinned(env);
  } catch (err) {
    expect(err).toBeInstanceOf(PinnedConfigError);
    return (err as PinnedConfigError).variables;
  }
  throw new Error("loadPinned accepted a bad setting");
}

describe("loadPinned", () => {
  it("returns the checksummed vault, the USDT constant and bare origins", () => {
    expect(loadPinned(GOOD)).toEqual({
      chainId: 56,
      vault: "0x1111111111111111111111111111111111111111",
      usdt: "0x55d398326f99059fF775485246999027B3197955",
      serverOrigin: "https://moi.example",
      linkOrigin: "http://localhost:3000",
    });
  });

  it("names every missing or malformed variable, never echoes a value, and no longer reads a payout wallet", () => {
    const names = failing({ MOI_VAULT_ADDRESS: "0x0000000000000000000000000000000000000000", MOI_PAYOUT_ADDRESS: "not-an-address" });
    expect(names.sort()).toEqual(["MOI_PUBLIC_ORIGIN", "MOI_SERVER_ORIGIN", "MOI_VAULT_ADDRESS"]);
    expect(loadPinned({ ...GOOD, MOI_PAYOUT_ADDRESS: "not-an-address" })).not.toHaveProperty("payTo");
  });

  it.each([
    ["plain http off localhost", "http://moi.example"],
    ["a path", "https://moi.example/evil"],
    ["a query", "https://moi.example/?x=1"],
    ["a user name", "https://user@moi.example"],
    ["another scheme", "ftp://moi.example"],
  ])("refuses a server origin with %s", (_label, value) => {
    expect(failing({ ...GOOD, MOI_SERVER_ORIGIN: value })).toEqual(["MOI_SERVER_ORIGIN"]);
  });
});
