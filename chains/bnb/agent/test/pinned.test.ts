// Not covered here: whether the deploy record names the right vault on chain (the record's own tests and Ram's
// check cover that). This file only proves the parsing rules.
import { loadBnbEscrowRecord } from "@moi/escrow/records";
import { describe, expect, it } from "vitest";
import * as pinned from "../src/pinned.ts";
import { loadEscrowPinned, PinnedConfigError } from "../src/pinned.ts";

it("no longer has the first vault's settings reader, so nothing in the agent can read MOI_VAULT_ADDRESS", () => {
  expect(Object.keys(pinned).sort()).toEqual(["PinnedConfigError", "loadEscrowPinned"]);
});

const ESCROW_ENV = { MOI_SERVER_ORIGIN: "https://moi.example", MOI_PUBLIC_ORIGIN: "https://moigift.example" };

function escrowFailing(env: Record<string, string | undefined>): string[] {
  try {
    loadEscrowPinned(env);
  } catch (err) {
    expect(err).toBeInstanceOf(PinnedConfigError);
    expect((err as Error).message).not.toContain("moi.example");
    return (err as PinnedConfigError).variables;
  }
  throw new Error("loadEscrowPinned accepted a bad setting");
}

describe("loadEscrowPinned", () => {
  it("takes the vault from the version 3 BNB deploy record and never reads MOI_VAULT_ADDRESS", () => {
    const record = loadBnbEscrowRecord();
    expect(record.address).toBe("0x550B6Daa1559D044440dCb64403047698B7fDB37");
    const expected = { chainId: 56, vault: record.address, serverOrigin: "https://moi.example", linkOrigin: "https://moigift.example" };
    expect(loadEscrowPinned(ESCROW_ENV)).toEqual(expected);
    expect(loadEscrowPinned({ ...ESCROW_ENV, MOI_VAULT_ADDRESS: "0x1111111111111111111111111111111111111111" })).toEqual(expected);
    expect(loadEscrowPinned({ ...ESCROW_ENV, MOI_VAULT_ADDRESS: "not-an-address" })).toEqual(expected);
  });

  it.each([
    ["https", "https://moi.example"],
    ["http on localhost", "http://localhost:3000"],
    ["http on 127.0.0.1", "http://127.0.0.1:3000"],
  ])("takes %s for both origins, written back as a bare origin", (_label, value) => {
    expect(loadEscrowPinned({ MOI_SERVER_ORIGIN: value, MOI_PUBLIC_ORIGIN: `${value}/` })).toMatchObject({ serverOrigin: value, linkOrigin: value });
  });

  it.each([
    ["plain http off the machine", "http://moi.example"],
    ["a host that only starts with localhost", "http://localhost.example"],
    ["another loopback number", "http://127.0.0.2"],
    ["a path", "https://moi.example/evil"],
    ["a query", "https://moi.example/?x=1"],
    ["a user name", "https://user@moi.example"],
    ["another scheme", "ftp://moi.example"],
  ])("refuses %s in either origin, naming only that variable", (_label, value) => {
    expect(escrowFailing({ ...ESCROW_ENV, MOI_SERVER_ORIGIN: value })).toEqual(["MOI_SERVER_ORIGIN"]);
    expect(escrowFailing({ ...ESCROW_ENV, MOI_PUBLIC_ORIGIN: value })).toEqual(["MOI_PUBLIC_ORIGIN"]);
  });

  it("names both origins when they are missing or blank", () => {
    expect(escrowFailing({ MOI_SERVER_ORIGIN: "", MOI_VAULT_ADDRESS: "0x1111111111111111111111111111111111111111" }).sort()).toEqual(["MOI_PUBLIC_ORIGIN", "MOI_SERVER_ORIGIN"]);
  });
});
