import { formatUnits, getAddress, type Address } from "viem";
import { z } from "zod";
import { BawError, type BawRunner } from "./baw.ts";

export type PreflightResult = {
  /** The wallet's BNB Smart Chain address, or null when it could not be read. */
  address: Address | null;
  /** True only when `problems` is empty. */
  ready: boolean;
  /** One plain-English line per thing the sender must fix, most of them in the Binance App. */
  problems: string[];
};

const SETTINGS_PATH = "Binance App, Agentic Wallet, Settings";

const statusSchema = z.object({ status: z.string().max(32) }).loose();
const addressSchema = z
  .object({
    addresses: z
      .array(z.object({ binanceChainId: z.union([z.string().max(16), z.number()]), address: z.string().max(128) }).loose())
      .max(64),
  })
  .loose();
const settingsSchema = z
  .object({
    dailyLimit: z.unknown(),
    tradeAllTokens: z.unknown(),
    developerModeQuotaUsed: z.unknown(),
    devMode: z.unknown(),
  })
  .loose();
type Settings = z.infer<typeof settingsSchema>;
const devModeSchema = z
  .object({ enabled: z.boolean(), expiresAt: z.union([z.number(), z.string().max(64)]).nullable().optional(), dailyLimit: z.unknown() })
  .loose();

const USD_TEXT = /^\d{1,20}(\.\d{1,18})?$/;

/**
 * A US dollar figure as integer units of 10^-18, so limits and amounts are compared without
 * floating-point arithmetic (C22). The wallet reports limits as JSON numbers; they are turned into
 * their decimal text first. Returns null for anything that is not a plain non-negative decimal,
 * including exponent forms such as 1e-7, so an unreadable limit counts as a problem.
 */
function usdUnits(value: unknown): bigint | null {
  const text = typeof value === "number" && Number.isFinite(value) && value >= 0 ? String(value) : typeof value === "string" ? value : null;
  if (text === null || !USD_TEXT.test(text)) return null;
  const [whole = "0", fraction = ""] = text.split(".");
  return BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, "0"));
}

const usd = (units: bigint) => formatUnits(units, 18);

/**
 * When Developer Mode expires, in milliseconds. The docs give Unix seconds, but baw 1.10.0 itself
 * prints a local date such as "2026-10-08T14:00:00+05:30", so both are read. Null when neither.
 */
function expiryMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value * 1000;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/**
 * What is left today of the Developer Mode daily limit: devMode.dailyLimit minus developerModeQuotaUsed, both from
 * `wallet settings`. Null when either cannot be read.
 */
function devModeLeft(settings: Settings, limit: unknown): bigint | null {
  // baw prints null for Developer Mode use when none is recorded today, so null counts as none used.
  const used = settings.developerModeQuotaUsed === null ? 0n : usdUnits(settings.developerModeQuotaUsed);
  const most = usdUnits(limit);
  if (used === null || most === null) return null;
  return most > used ? most - used : 0n;
}

function failureLine(what: string, err: unknown): string {
  if (err instanceof BawError && err.code === "NOT_INSTALLED") {
    return "The Binance agent wallet tool (baw) is not installed. Install it with: npm install -g @binance/agentic-wallet@1.10.0";
  }
  const code = err instanceof BawError ? ` (code ${err.code})` : "";
  return `Moi could not read your Binance agent wallet ${what}${code}. Try again in a minute.`;
}

/**
 * Reads `wallet status`, `wallet address` and `wallet settings` and lists, in plain English,
 * everything the sender must change or wait for before a gift can go through:
 * - the wallet is not signed in (or still being created);
 * - Developer Mode is off or expired: Binance's agent wallet signs a typed message (sign-message)
 *   and sends a contract call (contract-call) only in Developer Mode, and a gift needs both;
 * - when `need.giftUsd` is given, what is left today of the Developer Mode daily limit is below
 *   the gift, or cannot be read;
 * - the token scope is Limited (tradeAllTokens false), which may refuse the gift's USDT or stock.
 * Not checked: the daily trading limit (`wallet left-quota`, which baw describes as "daily trading
 * limit usage" and counts Binance's own swaps) and the x402 payment limit, because a gift makes
 * neither a Binance swap nor an x402 payment. A field that is missing or unreadable is a problem
 * (fail closed). It never changes a setting; the CLI cannot. Never throws for a wallet error: each
 * becomes a line.
 */
export async function preflight(baw: BawRunner, need: { giftUsd?: string } = {}): Promise<PreflightResult> {
  const problems: string[] = [];
  const done = (address: Address | null): PreflightResult => ({ address, ready: problems.length === 0, problems });

  let status: string;
  try {
    const parsed = statusSchema.safeParse(await baw(["wallet", "status"]));
    if (!parsed.success) throw new BawError("wallet status", "BAD_OUTPUT");
    status = parsed.data.status;
  } catch (err) {
    problems.push(failureLine("status", err));
    return done(null);
  }
  if (status === "CREATING") {
    problems.push("Your Binance agent wallet is still being set up. Wait a minute, then run `npm run moi -- status` again.");
    return done(null);
  }
  if (status !== "CONNECTED") {
    problems.push("Your Binance agent wallet is not signed in. Run `npm run moi -- signin` and approve the code in the Binance App.");
    return done(null);
  }

  let address: Address | null = null;
  try {
    const parsed = addressSchema.safeParse(await baw(["wallet", "address"]));
    if (!parsed.success) throw new BawError("wallet address", "BAD_OUTPUT");
    const bsc = parsed.data.addresses.filter((a) => String(a.binanceChainId) === "56");
    if (bsc.length === 1 && bsc[0] !== undefined) address = getAddress(bsc[0].address);
  } catch (err) {
    problems.push(failureLine("address", err));
  }
  if (address === null && problems.length === 0) {
    problems.push("Your Binance agent wallet did not report exactly one BNB Smart Chain address.");
  }

  let settings: z.infer<typeof settingsSchema>;
  try {
    const parsed = settingsSchema.safeParse(await baw(["wallet", "settings"]));
    if (!parsed.success) throw new BawError("wallet settings", "BAD_OUTPUT");
    settings = parsed.data;
  } catch (err) {
    problems.push(failureLine("settings", err));
    return done(address);
  }

  const devMode = devModeSchema.safeParse(settings.devMode);
  let devModeOn = false;
  if (!devMode.success) {
    problems.push("Moi could not read whether Developer Mode is on. Check it in the Binance App and try again.");
  } else if (!devMode.data.enabled) {
    problems.push(`Developer Mode is off. Moi needs it to sign for the gift. Turn it on in the ${SETTINGS_PATH}, Developer Mode.`);
  } else {
    // Enabled with no readable expiry is treated as lapsed rather than guessed to be fine.
    const expires = expiryMs(devMode.data.expiresAt);
    if (expires === null || expires <= Date.now()) {
      problems.push(`Developer Mode has expired. Turn it on again in the ${SETTINGS_PATH}, Developer Mode.`);
    } else {
      devModeOn = true;
    }
  }

  if (need.giftUsd !== undefined && devModeOn) {
    const gift = usdUnits(need.giftUsd);
    const left = devModeLeft(settings, devMode.data?.dailyLimit);
    if (left === null || gift === null) {
      problems.push(
        `Moi could not read how much Developer Mode allowance you have left today, so it cannot promise this gift fits. Check it in the ${SETTINGS_PATH}, Developer Mode, and try again.`,
      );
    } else if (left < gift) {
      problems.push(
        `Today you have ${usd(left)} USD of Developer Mode allowance left, less than this ${need.giftUsd} USD gift, and the agent wallet signs and approves for the gift in Developer Mode. Raise the Developer Mode daily limit in the ${SETTINGS_PATH}, or wait for it to refill.`,
      );
    }
  }

  if (settings.tradeAllTokens !== true) {
    problems.push(
      `Your token scope is Limited, so the Binance App may refuse the gift's USDT or stock. In the ${SETTINGS_PATH}, allow all tokens or add USDT and the stock to the allowed list.`,
    );
  }

  return done(address);
}
