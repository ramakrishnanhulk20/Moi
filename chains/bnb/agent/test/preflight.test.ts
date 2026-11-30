// Not covered here: the real Binance App settings screen, and whether a signed-in baw 1.10.0
// prints these fields (the dated expiresAt shape was read from the 1.10.0 bundle, not seen live).
// The daily trading limit is no longer read: the agent makes no Binance swap, and `baw wallet
// left-quota` reports that trading limit only.
import { describe, expect, it } from "vitest";
import { BawError } from "../src/baw.ts";
import { preflight } from "../src/preflight.ts";
import { ADDRESSES, bawDate, fakeBaw, leftQuota, settings, STATUS_CONNECTED, WALLET } from "./fakes.ts";

function wallet(settingsReply: unknown, quotaReply: unknown = leftQuota()) {
  return fakeBaw({
    "wallet status": STATUS_CONNECTED,
    "wallet address": ADDRESSES,
    "wallet settings": settingsReply,
    "wallet left-quota": quotaReply,
  });
}

describe("preflight", () => {
  it("is ready for a connected wallet with room for the gift, and only reads status, address and settings", async () => {
    const { runner, calls } = wallet(settings());
    expect(await preflight(runner, { giftUsd: "5" })).toEqual({ address: WALLET, ready: true, problems: [] });
    expect(calls).toEqual([
      ["wallet", "status"],
      ["wallet", "address"],
      ["wallet", "settings"],
    ]);
  });

  it("lists each problem for Developer Mode off and a Limited token scope", async () => {
    const { runner } = wallet(settings({ devMode: { enabled: false, expiresAt: null, dailyLimit: 0 }, tradeAllTokens: false }));
    const result = await preflight(runner);
    expect(result.ready).toBe(false);
    expect(result.problems).toEqual([expect.stringMatching(/Developer Mode is off/), expect.stringMatching(/token scope is Limited/)]);
  });

  it("is ready with no x402 allowance at all, because a gift makes no x402 payment", async () => {
    const { runner } = wallet(settings({ x402DailyLimit: 0, x402QuotaLeft: 0 }));
    expect(await preflight(runner, { giftUsd: "5" })).toEqual({ address: WALLET, ready: true, problems: [] });
  });

  it("is ready with no daily trading limit left, because the agent makes no Binance swap", async () => {
    const { runner } = wallet(settings({ dailyLimit: 0, quotaLeft: 0 }), leftQuota(0));
    expect(await preflight(runner, { giftUsd: "5" })).toEqual({ address: WALLET, ready: true, problems: [] });
  });

  it("names a shortfall in the Developer Mode allowance left today, which signing and approving draw on", async () => {
    const { runner } = wallet(settings({ developerModeQuotaUsed: 8, devMode: { enabled: true, expiresAt: bawDate(Date.now() + 3_600_000), dailyLimit: 10 } }));
    const { ready, problems } = await preflight(runner, { giftUsd: "5" });
    expect(ready).toBe(false);
    expect(problems).toEqual([expect.stringMatching(/Today you have 2 USD of Developer Mode allowance left, less than this 5 USD gift/)]);
  });

  it("fails closed when the Developer Mode allowance or its use today cannot be read", async () => {
    for (const devFields of [{ developerModeQuotaUsed: "lots" }, { devMode: { enabled: true, expiresAt: bawDate(Date.now() + 3_600_000), dailyLimit: 1e-7 } }]) {
      const { ready, problems } = await preflight(wallet(settings(devFields)).runner, { giftUsd: "5" });
      expect(ready).toBe(false);
      expect(problems).toEqual([expect.stringMatching(/could not read how much Developer Mode allowance you have left today/)]);
    }
  });

  it("reads Developer Mode expiry both as baw 1.10.0 prints it and as the docs show it", async () => {
    const past = { enabled: true, expiresAt: bawDate(Date.now() - 60_000), dailyLimit: 10000 };
    const docsFuture = { enabled: true, expiresAt: Math.floor(Date.now() / 1000) + 3_600, dailyLimit: 10000 };
    expect((await preflight(wallet(settings({ devMode: past })).runner)).problems).toEqual([expect.stringMatching(/Developer Mode has expired/)]);
    expect((await preflight(wallet(settings({ devMode: docsFuture })).runner)).ready).toBe(true);
  });

  it("stops at a signed-out wallet without asking for its address or settings", async () => {
    const { runner, calls } = fakeBaw({ "wallet status": { status: "UNCONNECTED" } });
    const result = await preflight(runner);
    expect(result).toEqual({ address: null, ready: false, problems: [expect.stringMatching(/not signed in/)] });
    expect(calls).toHaveLength(1);
  });

  it("fails closed on a Developer Mode setting it cannot read", async () => {
    const { runner } = wallet(settings({ devMode: "on" }));
    const { ready, problems } = await preflight(runner, { giftUsd: "5" });
    expect(ready).toBe(false);
    expect(problems).toEqual([expect.stringMatching(/could not read whether Developer Mode is on/)]);
  });

  it("explains a missing baw install in plain English", async () => {
    const { runner } = fakeBaw({
      "wallet status": () => {
        throw new BawError("wallet status", "NOT_INSTALLED");
      },
    });
    const result = await preflight(runner);
    expect(result.problems).toEqual([expect.stringMatching(/baw\) is not installed/)]);
  });
});
