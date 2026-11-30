// Stands in for the real `baw` in baw.test.ts and sign.test.ts. The first argument picks a behaviour, so each
// baw.test.ts case can drive one reply shape without the real CLI or a Binance session. Any other command answers
// the way baw 1.10.0 does with --json: the wallet reads preflight makes, and sign-message preview, execute and result
// in the reply shapes of Binance's external-sign reference and the live run of 30 November 2026.
//
// Settings come from the environment, which sign.test.ts sets for each case:
//   FAKE_BAW_STATE  a JSON file holding the wallet's key and every preview and order across calls, because each
//                   baw command is its own process. A test may write the key first; otherwise one is made.
//   FAKE_BAW_LOG    one JSON line per call, so a test can check what it asked Binance to do.
//   FAKE_BAW_MODES  comma-separated switches: refuse-permit2, flag-permit2, flag-address, flag-behaviour,
//                   flag-precheck, pending, full-sig, high-s, wrong-signer, signed-out.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

// Above the switch: a command runs at the top-level await below, before later constants would be set.
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const args = process.argv.slice(2);
const mode = args[0];
const out = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));

switch (mode) {
  case "echo":
    out({ success: true, data: { argv: args } });
    break;
  case "fail":
    out({
      success: false,
      error: { code: 351803, name: "AGENT_DEV_MODE_RISK_BLOCKED", message: "server text that must not be shown" },
    });
    process.exitCode = 1;
    break;
  case "fail-odd-code":
    out({ success: false, error: { code: "bad code; rm -rf /", name: "lower case name", message: "x" } });
    process.exitCode = 1;
    break;
  case "garbage":
    out("Update available! 1.10.1\n{\"success\":true,\"data\":{}}");
    break;
  case "no-data":
    out({ success: true });
    break;
  case "success-but-exit-1":
    out({ success: true, data: { ok: true } });
    process.exitCode = 1;
    break;
  case "slow":
    setTimeout(() => out({ success: true, data: {} }), 10_000);
    break;
  default:
    await command(args);
}

function fail(code, name, message = "refused by the fake") {
  out({ success: false, error: { code, name, message } });
  process.exitCode = 1;
}

async function command(argv) {
  const words = argv.filter((a) => a !== "--json");
  const name = `${words[0] ?? ""} ${words[1] ?? ""}`;
  const flags = {};
  for (let i = 2; i < words.length; i += 2) flags[words[i]] = words[i + 1];
  const modes = new Set((process.env.FAKE_BAW_MODES ?? "").split(",").filter(Boolean));
  const statePath = process.env.FAKE_BAW_STATE;
  if (statePath === undefined) return fail("UNKNOWN_MODE", "UNKNOWN_MODE");
  // Loaded here, not at the top: viem makes each start several times slower, and baw.test.ts starts this file for
  // its plain modes under a 5-second limit, which a busy machine can otherwise pass.
  const { hashTypedData, numberToHex } = await import("viem");
  const { generatePrivateKey, privateKeyToAccount, sign } = await import("viem/accounts");
  const viem = { hashTypedData, numberToHex, sign };
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { key: generatePrivateKey() };
  state.previews ??= {};
  state.orders ??= {};
  const wallet = privateKeyToAccount(state.key).address;
  const entry = { cmd: name.trim() };
  const save = () => writeFileSync(statePath, JSON.stringify(state));
  const log = () => {
    if (process.env.FAKE_BAW_LOG !== undefined) appendFileSync(process.env.FAKE_BAW_LOG, `${JSON.stringify(entry)}\n`);
  };

  switch (name) {
    case "wallet status":
      out({ success: true, data: { status: modes.has("signed-out") ? "UNCONNECTED" : "CONNECTED" } });
      break;
    case "wallet address":
      // Lowercase, so a caller has to send Binance's own spelling rather than a re-checksummed one.
      out({ success: true, data: { addresses: [{ binanceChainId: "56", address: wallet.toLowerCase() }, { binanceChainId: "CT_501", address: "So11111111111111111111111111111111111111112" }] } });
      break;
    case "wallet settings": {
      const week = Math.floor(Date.now() / 1000) + 7 * 86_400;
      out({ success: true, data: { dailyLimit: 1000, tradeAllTokens: true, developerModeQuotaUsed: null, devMode: { enabled: true, expiresAt: week, dailyLimit: 500 } } });
      break;
    }
    case "wallet left-quota":
      out({ success: true, data: { quotaUsed: 0, quotaLeft: 1000, dailyLimit: 1000, date: "2026-11-30" } });
      break;
    case "sign-message preview": {
      const typed = readMessage(flags, wallet);
      if (typeof typed === "string") {
        entry.refused = typed;
        fail(1001002, "INVALID_PARAMS", typed);
        break;
      }
      entry.primaryType = typed.primaryType;
      const permit2 = typed.primaryType === "PermitWitnessTransferFrom";
      if (permit2 && modes.has("refuse-permit2")) {
        entry.refused = "AGENT_DEV_MODE_RISK_BLOCKED";
        out({ success: false, error: { code: 351803, name: "AGENT_DEV_MODE_RISK_BLOCKED", message: "High risk transaction", data: { blockLevel: "Block", blockReason: "High risk transaction", risks: {} } } });
        process.exitCode = 1;
        break;
      }
      const requestId = randomBytes(16).toString("hex");
      entry.requestId = requestId;
      state.previews[requestId] = { typed, executed: false };
      const caution = (code, title) => ({ code, title, description: "Flagged by the fake.", riskType: "CAUTION", order: 1 });
      const riskDetails = permit2 && modes.has("flag-permit2") ? [caution("RISK_PERMIT", "Token approval signature")] : [];
      const addresses = modes.has("flag-address") ? { [typed.domain.verifyingContract]: { riskDetails: [caution("RISK_ADDRESS", "Address linked to phishing")] } } : {};
      const riskBehaviors = modes.has("flag-behaviour") ? [{ code: "UNLIMITED_APPROVAL", level: "HIGH" }] : [];
      out({
        success: true,
        data: {
          requestId,
          parsedMessage: { messageType: "SignTypedData", preCheckCode: modes.has("flag-precheck") ? "MSG_DOMAIN_MISMATCH" : "", version: "V4", message: JSON.stringify(typed.message) },
          risks: { riskDetails, addresses, riskBehaviors },
          requireConfirmation: modes.has("pending"),
          expiresAt: Date.now() + 300_000,
        },
      });
      break;
    }
    case "sign-message execute": {
      const requestId = flags["--requestId"];
      entry.requestId = requestId;
      const preview = state.previews[requestId];
      if (preview === undefined || preview.executed) {
        fail(351806, "PREVIEW_NOT_FOUND");
        break;
      }
      entry.primaryType = preview.typed.primaryType;
      preview.executed = true;
      const orderId = randomBytes(16).toString("hex");
      entry.orderId = orderId;
      const signed = await signTyped(viem, preview.typed, modes.has("wrong-signer") ? generatePrivateKey() : state.key, modes);
      state.orders[orderId] = { signed, polls: 0 };
      const held = modes.has("pending");
      out({
        success: true,
        data: held
          ? { orderId, status: "PENDING_CONFIRMATION", signature: null, signatureRecovery: null, message: "Please confirm in the Binance App" }
          : { orderId, status: "COMPLETED", ...signed, message: null },
      });
      break;
    }
    case "sign-message result": {
      const orderId = flags["--order-id"];
      entry.orderId = orderId;
      const order = state.orders[orderId];
      if (order === undefined) {
        fail(30004001, "ORDER_NOT_FOUND");
        break;
      }
      order.polls += 1;
      // Held for one poll, as if the sender took a moment to approve in the Binance App.
      const done = order.polls > 1;
      out({
        success: true,
        data: done
          ? { orderId, status: "COMPLETED", ...order.signed, message: null }
          : { orderId, status: "PENDING_CONFIRMATION", signature: null, signatureRecovery: null, message: "Please confirm in the Binance App" },
      });
      break;
    }
    default:
      fail("UNKNOWN_MODE", "UNKNOWN_MODE");
  }
  log();
  save();
}

// The checks a careful backend makes on --message, per the external-sign reference: an eth_signTypedData_v4
// request from this wallet, typed data as a JSON string, an EIP712Domain type present (without it a v4 signer hashes
// an empty domain and the signature is over the wrong digest), and chain 56.
function readMessage(flags, wallet) {
  if (flags["--binanceChainId"] !== "56" || flags["--signType"] !== "EIP712") return "chain or sign type";
  let request;
  try {
    request = JSON.parse(flags["--message"]);
  } catch {
    return "message is not JSON";
  }
  if (request?.method !== "eth_signTypedData_v4" || !Array.isArray(request.params) || request.params.length !== 2) return "not an eth_signTypedData_v4 request";
  const [signer, text] = request.params;
  if (typeof signer !== "string" || signer.toLowerCase() !== wallet.toLowerCase()) return "params[0] is not this wallet";
  if (typeof text !== "string") return "params[1] is not a JSON string";
  let typed;
  try {
    typed = JSON.parse(text);
  } catch {
    return "params[1] is not JSON";
  }
  if (!Array.isArray(typed?.types?.EIP712Domain)) return "no EIP712Domain type";
  if (String(typed.domain?.chainId) !== "56") return "domain chain is not 56";
  return typed;
}

// The live run answered the signature and its recovery byte as separate fields, so that is the default shape: 64
// bytes of r and s without 0x, and the recovery id as "00" or "01". full-sig answers the 65-byte 0x form instead;
// high-s answers the same signature's high-s twin, which plain ECDSA still recovers but Moi refuses; wrong-signer
// signs with another key.
async function signTyped({ hashTypedData, numberToHex, sign }, typed, key, modes) {
  const { r, s, yParity } = await sign({ hash: hashTypedData(typed), privateKey: key });
  const high = modes.has("high-s");
  const sValue = high ? CURVE_ORDER - BigInt(s) : BigInt(s);
  const parity = high ? 1 - yParity : yParity;
  const rs = `${r.slice(2)}${numberToHex(sValue, { size: 32 }).slice(2)}`;
  const recovery = parity === 0 ? "00" : "01";
  if (modes.has("full-sig")) return { signature: `0x${rs}${(27 + parity).toString(16)}`, signatureRecovery: recovery };
  return { signature: rs, signatureRecovery: recovery };
}
