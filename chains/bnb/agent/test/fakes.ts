// Shared stand-ins for the tests. Reply shapes are copied from the binance-agentic-wallet skill's
// reference files (wallet-view.md, wallet-setting.md, market-order.md, external-sign.md,
// x402-payment.md), which are the only record of what baw 1.10.0 prints. The version 3 vault's
// gift follows getGift in @moi/bnb/escrow/abi.
import { BaseError, hashTypedData, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAddress, sign } from "viem/accounts";
import { BawError, type BawRunner } from "../src/baw.ts";

export const WALLET = "0x2222222222222222222222222222222222222222";

/** A gift as the version 3 vault's getGift answers it. `state` is GiftEscrow.State's number: 0 None, 1 Open. */
export type EscrowGift = {
  sender: Address;
  token: Address;
  claimKey: Address;
  gateToken: Address;
  amountPerSlot: bigint;
  gateMin: bigint;
  opensAt: bigint;
  expiry: bigint;
  slots: number;
  claimed: number;
  state: number;
  note: Hex;
};

/** An open one-slot gift; with no fields given, what getGift answers for an id the vault never used. */
export function escrowGift(fields: Partial<EscrowGift> = {}): EscrowGift {
  const unused = Object.keys(fields).length === 0;
  return {
    sender: zeroAddress,
    token: zeroAddress,
    claimKey: zeroAddress,
    gateToken: zeroAddress,
    amountPerSlot: 0n,
    gateMin: 0n,
    opensAt: 0n,
    expiry: 0n,
    slots: unused ? 0 : 1,
    claimed: 0,
    state: unused ? 0 : 1,
    note: "0x",
    ...fields,
  };
}

type Reply = unknown | ((args: string[]) => unknown);

/** A BawRunner that records every argv array and answers from `replies`, keyed by the first two words. */
export function fakeBaw(replies: Record<string, Reply>): { runner: BawRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: BawRunner = async (args) => {
    calls.push(args);
    const key = `${args[0]} ${args[1]}`;
    const reply = replies[key];
    if (reply === undefined) throw new BawError(key, "NO_FAKE_REPLY");
    return typeof reply === "function" ? (reply as (a: string[]) => unknown)(args) : structuredClone(reply);
  };
  return { runner, calls };
}

export const STATUS_CONNECTED = { status: "CONNECTED" };

export const ADDRESSES = {
  addresses: [
    { binanceChainId: "CT_501", chainName: "Solana", address: "E1111111111111111111111111111111111111111S" },
    { binanceChainId: "1", chainName: "Ethereum", address: WALLET },
    { binanceChainId: "56", chainName: "BSC", address: WALLET },
  ],
};

/** A date the way baw 1.10.0 prints one: local time with its offset, such as 2026-10-08T14:00:00+05:30. */
export function bawDate(ms: number): string {
  const d = new Date(ms);
  const offset = -d.getTimezoneOffset();
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const zone = `${offset >= 0 ? "+" : "-"}${pad(offset / 60)}:${pad(offset % 60)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${zone}`;
}

/** `wallet left-quota --json` as the 1.10.0 bundle builds it. */
export function leftQuota(quotaLeft: unknown = 50000): Record<string, unknown> {
  return { quotaUsed: 0, quotaLeft, dailyLimit: 50000, date: "2026-10-07" };
}

/**
 * wallet-setting.md's sample, with Developer Mode valid for another day. devMode.expiresAt is in
 * the form the 1.10.0 bundle prints (a dated string), not the Unix seconds the docs show.
 */
export function settings(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    maxSigninDuration: "48h",
    inactiveSignoutDuration: "48h",
    dailyLimit: 50000,
    abnormalTxnHandling: "AutoReject",
    tradeAllTokens: true,
    predictionEnabled: true,
    predictionDailyLimit: 50000,
    defiDailyLimit: 5000,
    developerModeQuotaUsed: 0,
    devMode: { enabled: true, expiresAt: bawDate(Date.now() + 86_400_000), dailyLimit: 10000, balanceExceeded: false },
    x402DailyLimit: 20,
    x402QuotaUsed: 0,
    x402QuotaLeft: 20,
    quotaUsed: 0,
    quotaLeft: 50000,
    sessionExpireTime: "2026-10-09T06:32:05+08:00",
    ...overrides,
  };
}

/** One command the in-memory wallet was asked, with the primary type of the message for sign-message. */
export type WalletCall = { cmd: string; args: string[]; primaryType?: string };

export type AgentWalletOptions = {
  /** Answers that replace the wallet's own for a command, keyed by its first two words. */
  replies?: Record<string, Reply>;
  /** Primary types whose sign-message preview Binance flags with a risk item. */
  flag?: readonly string[];
  /** The hash each contract-call execute reports, in turn. */
  hashes?: readonly Hex[];
  /** Runs at each sign-message preview before it answers, so a test can see what is on disk at that moment. */
  onPreview?: (primaryType: string) => void;
  /** Fields that replace the empty ones in every contract-call preview's risks: riskDetails, addresses, riskBehaviors. */
  callRisks?: Record<string, unknown>;
  /** The pre-check code every contract-call preview's simulation result carries; empty when not given. */
  callPreCheck?: string;
  /** The authorityChanges every contract-call preview's simulation result carries; left out when not given. */
  callAuthorityChanges?: unknown[] | null;
};

/**
 * The Binance agent wallet in memory, signing as `key`, which the test makes and nothing else holds. It answers the
 * wallet reads preflight makes, sign-message preview and execute the way the live check of 30 November 2026 saw
 * (64 bytes of r and s, and the recovery byte as "00" or "01"), and contract-call preview and execute. Like
 * fixtures/fake-baw.mjs it refuses a message that is not an eth_signTypedData_v4 request from this wallet on chain 56.
 * `sent` holds the calldata each executed contract call carried, by the hash it reported, for the chain stand-in.
 */
export function agentWallet(key: Hex, options: AgentWalletOptions = {}) {
  const address = privateKeyToAddress(key);
  const calls: WalletCall[] = [];
  const sent: Record<string, { to: string; data: string }> = {};
  const messages = new Map<string, Record<string, unknown>>();
  const contractCalls = new Map<string, { to: string; data: string }>();
  const hashes = [...(options.hashes ?? [])];
  const flagOf = (args: string[], name: string) => args[args.indexOf(name) + 1] ?? "";

  const own: Record<string, (args: string[], call: WalletCall) => unknown> = {
    "wallet status": () => STATUS_CONNECTED,
    "wallet address": () => ({ addresses: [{ binanceChainId: "56", address: address.toLowerCase() }] }),
    "wallet settings": () => settings(),
    "sign-message preview": (args, call) => {
      const request = JSON.parse(flagOf(args, "--message")) as { method?: unknown; params?: unknown };
      const [signer, text] = Array.isArray(request.params) ? request.params : [];
      if (request.method !== "eth_signTypedData_v4" || typeof signer !== "string" || signer.toLowerCase() !== address.toLowerCase() || typeof text !== "string") {
        throw new BawError("sign-message preview", "1001002", "INVALID_PARAMS");
      }
      const typed = JSON.parse(text) as Record<string, unknown> & { primaryType: string; domain: { chainId?: unknown } };
      if (flagOf(args, "--binanceChainId") !== "56" || String(typed.domain.chainId) !== "56") throw new BawError("sign-message preview", "1001002", "INVALID_PARAMS");
      call.primaryType = typed.primaryType;
      options.onPreview?.(typed.primaryType);
      const requestId = `msg-${messages.size + 1}`;
      messages.set(requestId, typed);
      const flagged = options.flag?.includes(typed.primaryType) === true;
      return {
        requestId,
        parsedMessage: { messageType: "SignTypedData", preCheckCode: "", version: "V4" },
        risks: { riskDetails: flagged ? [{ code: "RISK_PERMIT", title: "Token approval signature", riskType: "CAUTION" }] : [], addresses: {}, riskBehaviors: [] },
        requireConfirmation: false,
      };
    },
    "sign-message execute": async (args, call) => {
      const typed = messages.get(flagOf(args, "--requestId"));
      if (typed === undefined) throw new BawError("sign-message execute", "351806", "PREVIEW_NOT_FOUND");
      call.primaryType = typed.primaryType as string;
      messages.delete(flagOf(args, "--requestId"));
      const { r, s, yParity } = await sign({ hash: hashTypedData(typed as Parameters<typeof hashTypedData>[0]), privateKey: key });
      return { orderId: `order-${calls.length}`, status: "COMPLETED", signature: `${r.slice(2)}${s.slice(2)}`, signatureRecovery: yParity === 0 ? "00" : "01" };
    },
    "contract-call preview": (args) => {
      const requestId = `call-${contractCalls.size + 1}`;
      contractCalls.set(requestId, { to: flagOf(args, "--to"), data: flagOf(args, "--inputData") });
      return {
        requestId,
        parsedTx: { transactionType: "ContractCall", contractAddress: flagOf(args, "--to") },
        simulationResult: {
          simulationCode: "000000000",
          simulationErrorDetail: null,
          preCheckCode: options.callPreCheck ?? "",
          ...(options.callAuthorityChanges === undefined ? {} : { authorityChanges: structuredClone(options.callAuthorityChanges) }),
        },
        risks: { riskDetails: [], addresses: {}, riskBehaviors: [], ...structuredClone(options.callRisks) },
        requireConfirmation: false,
      };
    },
    "contract-call execute": (args) => {
      const previewed = contractCalls.get(flagOf(args, "--requestId"));
      const hash = hashes.shift();
      if (previewed === undefined || hash === undefined) throw new BawError("contract-call execute", "351806", "PREVIEW_NOT_FOUND");
      sent[hash.toLowerCase()] = previewed;
      return { orderId: `order-${calls.length}`, status: "BROADCASTED", txHash: hash, message: null };
    },
  };

  const runner: BawRunner = async (args) => {
    const cmd = `${args[0]} ${args[1]}`;
    const call: WalletCall = { cmd, args };
    calls.push(call);
    const replaced = options.replies?.[cmd];
    if (replaced !== undefined) return typeof replaced === "function" ? (replaced as (a: string[]) => unknown)(args) : structuredClone(replaced);
    const answer = own[cmd];
    if (answer === undefined) throw new BawError(cmd, "NO_FAKE_REPLY");
    return answer(args, call);
  };
  return { runner, calls, sent, address };
}

/** A receipt as the chain stand-in serves it. */
export type FakeReceipt = { status: "success" | "reverted"; from: Address; to: Address; logs: { address: string; topics: Hex[]; data: Hex }[] };

export type ChainState = {
  /** Chain time, in seconds, of every block read. */
  now: bigint;
  /** What the vault lists. */
  listed: Address[];
  /** Each token's symbol, by checksummed address. */
  symbols: Record<string, string>;
  /** Each token's uiMultiplier, by checksummed address; a token missing here has none. */
  multipliers: Record<string, bigint>;
  nextGiftId: bigint;
  /** getGift's answer by id; an id missing here is one the vault never used. */
  gifts: Map<bigint, EscrowGift>;
  /** BSC-USD allowed to Permit2, one answer per read; the last answer repeats. */
  allowances: bigint[];
  receipts: Record<string, FakeReceipt>;
  /** What the node answers for an unsent call: nothing (it would go through), or the vault's revert data. */
  callReverts?: Hex;
};

/**
 * A BNB Chain node for the version 3 vault, answering from `state`, which a test may change as the run goes. `sent`
 * is the wallet stand-in's record of executed calls, so a mined transaction's calldata is what was previewed.
 * `asked` records every read by function name and every unsent call.
 */
export function escrowChain(state: ChainState, sent: Record<string, { to: string; data: string }> = {}) {
  const asked: string[] = [];
  const unsent: { account: unknown; to: unknown; data: unknown }[] = [];
  const allowances = state.allowances;
  const client = {
    chain: { id: 56 },
    getChainId: async () => 56,
    getBlock: async () => ({ number: 40_000_000n, timestamp: state.now }),
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      asked.push(functionName);
      const at = address.toLowerCase();
      const byAddress = (record: Record<string, unknown>) => Object.entries(record).find(([key]) => key.toLowerCase() === at)?.[1];
      switch (functionName) {
        case "listedTokens":
          return state.listed;
        case "symbol":
          return byAddress(state.symbols);
        case "decimals":
          return 18;
        case "uiMultiplier": {
          const multiplier = byAddress(state.multipliers);
          if (multiplier === undefined) throw new Error("not a scaled token");
          return multiplier;
        }
        case "nextGiftId":
          return state.nextGiftId;
        case "getGift":
          return state.gifts.get(args?.[0] as bigint) ?? escrowGift();
        case "allowance":
          return allowances.length > 1 ? allowances.shift() : allowances[0];
        default:
          throw new Error(`unexpected read ${functionName}`);
      }
    },
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const receipt = state.receipts[hash.toLowerCase()];
      if (receipt === undefined) throw new Error("unknown transaction");
      return { transactionHash: hash, blockNumber: 40_000_010n, ...receipt };
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      const mined = sent[hash.toLowerCase()];
      if (mined === undefined) throw new Error("unknown transaction");
      return { hash, input: mined.data, to: mined.to };
    },
    call: async (request: { account: unknown; to: unknown; data: unknown }) => {
      unsent.push(request);
      if (state.callReverts !== undefined) {
        throw new BaseError("The call was undone.", { cause: { data: state.callReverts } as never });
      }
      return { data: "0x" };
    },
  };
  return { client: client as unknown as PublicClient, asked, unsent };
}
