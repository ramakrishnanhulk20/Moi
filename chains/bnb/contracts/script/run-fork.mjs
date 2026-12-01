// Gets real trading call data, then forks the latest BNB Chain block and runs the v3 fork suite (test/fork/v3), in
// one go: a quote lives about 30 seconds and the public node keeps state for about a minute.
// Call data first comes the way Moi's own server hands it out: POST /api/quote on a local Moi site, for a throwaway
// wallet, for three stocks at $1 and $10. The server only hands a wallet the swap once that wallet has approved the
// trading contract, so a throwaway wallet gets the approval step alone. When no answer carries a swap, or no local
// site is running, the fallback is gift 15's real router call (NVDAB, 1 USDT) with its deadline moved forward and its
// minimum lowered, and every other stock and amount stays unproven; the record written next to the forge output says
// which.
// Sends nothing to any chain. Reads no keys. Writes only inside chains/bnb/contracts/out/fork-run, or inside the
// folder MOI_FORK_OUT names, so one round's records do not overwrite another's.
// Usage: node chains/bnb/contracts/script/run-fork.mjs [dataseed|publicnode] [extra forge flags]
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, getAddress } from "viem";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
// foundryup installs forge here, and that folder is not always on the PATH a node process sees.
const foundryForge = path.join(os.homedir(), ".foundry", "bin", process.platform === "win32" ? "forge.exe" : "forge");
const forge = fs.existsSync(foundryForge) ? foundryForge : "forge";
const RPCS = { dataseed: "https://bsc-dataseed.bnbchain.org", publicnode: "https://bsc-rpc.publicnode.com" };
const rpc = RPCS[process.argv[2] ?? "dataseed"];
if (rpc === undefined) throw new Error("the only nodes allowed are dataseed and publicnode");
const outDir = process.env.MOI_FORK_OUT
  ? path.resolve(process.env.MOI_FORK_OUT)
  : path.join(contracts, "out", "fork-run");
fs.mkdirSync(outDir, { recursive: true });
const QUOTE_URL = "http://localhost:3010/api/quote";
const ONE_USDT = 10n ** 18n;

const STOCKS = [
  ["NVDAB", "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436"],
  ["TSLAB", "0x5b1910eAaD6450E50f816082Aa078C41F10C292f"],
  ["AAPLB", "0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A"],
];
const AMOUNTS = ["1", "10"];

// Gift 15's router call, copied from BNB Chain transaction
// 0x87392d1748ab6843a1608a1fd9630a0928633117f2601a2b160b37bfcc98a447 so a fresh clone has it: the selector, then
// 56 words. Its inner deadline is the first 4 bytes of word 23, and GIFT15_MIN_OUT is word 7, the route's own
// minimum.
const GIFT15_CALL =
  "0xad43f73d" +
  [
    "0000000000000000000000000000000000000000000000004ab87e9793000809",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000003d90f66b534dd8482b181e24655a9e8265316be9",
    "00000000000000000000000055d398326f99059ff775485246999027b3197955",
    "0000000000000000000000000000000000000000000000000de0b6b3a7640000",
    "00000000000000000000000002fca66c1d1afb4e2a7884261eb00f63598a7436",
    "0000000000000000000000000000000000000000000000000016bbeb615fb048",
    "000000000000000000000000d2a27f8fdbaaec431d59046a8bce4e5db665a271",
    "0000000000000000000000000000000000000000000000000016f6b4de7a8385",
    "0000000000000000000000000000000000000000000000000000000000000140",
    "0000000000000000000000000000000000000000000000000000000000000584",
    "47ee97ff000000000000000000000000000000000000000000000000710db9b3",
    "ed88cad700000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "000000000000000000000000000000000000000000000000000000000016f6b4",
    "de7a838500000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000055d398326f99059ff775485246999027",
    "b319795500000000000000000000000002fca66c1d1afb4e2a7884261eb00f63",
    "598a74360000000000000000000000000000000000000000000000000de0b6b3",
    "a76400000000000000000000000000000000000000000000000000000016bbeb",
    "615fb04900000000000000000000000000000000000000000000000000000000",
    "6b0904cb00000000000000000000000000000000000000000000000000000000",
    "000001c000000000000000000000000000000000000000000000000000000000",
    "0000020000000000000000000000000000000000000000000000000000000000",
    "0000052000000000000000000000000000000000000000000000000000000000",
    "000000010000000000000000000000000000000000000000000000000de0b6b3",
    "a764000000000000000000000000000000000000000000000000000000000000",
    "0000000100000000000000000000000000000000000000000000000000000000",
    "0000002000000000000000000000000000000000000000000000000000000000",
    "0000000100000000000000000000000000000000000000000000000000000000",
    "0000002000000000000000000000000000000000000000000000000000000000",
    "000000a000000000000000000000000000000000000000000000000000000000",
    "000000e000000000000000000000000000000000000000000000000000000000",
    "0000012000000000000000000000000000000000000000000000000000000000",
    "0000016000000000000000000000000055d398326f99059ff775485246999027",
    "b319795500000000000000000000000000000000000000000000000000000000",
    "0000000100000000000000000000000013643189a39e3d6b2c6cab20bb705a11",
    "ccb76af900000000000000000000000000000000000000000000000000000000",
    "0000000100000000000000000000000013643189a39e3d6b2c6cab20bb705a11",
    "ccb76af900000000000000000000000000000000000000000000000000000000",
    "00000001800000000000000000002710dd9d5164ccbc57be377a964fc064135b",
    "03d0617700000000000000000000000000000000000000000000000000000000",
    "0000000100000000000000000000000000000000000000000000000000000000",
    "0000002000000000000000000000000000000000000000000000000000000000",
    "000000e000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000004000000000000000000000000000000000000000000000000000000000",
    "0000008000000000000000000000000055d398326f99059ff775485246999027",
    "b319795500000000000000000000000002fca66c1d1afb4e2a7884261eb00f63",
    "598a743600000000000000000000000000000000000000000000000000000000",
    "000001f400000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000000",
  ].join("");
const GIFT15_DEADLINE_HEX = "6b0904cb";
const GIFT15_MIN_OUT = 6399069113004104n;
// The minimum sits twice in the call data: as the trading contract's own argument, and plus one inside its router
// call.
const GIFT15_MIN_HEX = ["16bbeb615fb048", "16bbeb615fb049"];
// The minimum is 27 November's price. Once NVDAB costs more, the real router refuses the replay with "Min return not
// reached", so the replay asks for half of it. The suite proves the trade path and the vault's own minimum, which
// it tests against what actually arrived, not that day's price.
const REPLAY_MIN_OUT = GIFT15_MIN_OUT / 2n;
// Long enough for the suite's warps past a gift's expiry, which all come after its purchases.
const FALLBACK_DEADLINE_SECONDS = 7 * 86400;

function build() {
  const out = spawnSync(forge, ["build"], { cwd: contracts, encoding: "utf8" });
  if (out.status !== 0) throw new Error(`forge build failed:\n${out.stdout}\n${out.stderr}`);
}

async function askServer(wallet) {
  const answers = [];
  const routes = [];
  for (const [symbol, stock] of STOCKS) {
    for (const usdAmount of AMOUNTS) {
      for (const batch of [false, true]) {
        let status = 0;
        let body = null;
        try {
          const res = await fetch(QUOTE_URL, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ stock, usdAmount, wallet, batch }),
            signal: AbortSignal.timeout(60_000),
          });
          status = res.status;
          body = await res.json();
        } catch (err) {
          body = { error: `request failed: ${err.name}` };
        }
        const swapTx = body?.swapTx;
        const usable = body?.ok === true && (body.step === "swap" || body.step === "batch") && typeof swapTx?.data === "string";
        answers.push({ symbol, usdAmount, batch, status, step: body?.step ?? null, error: body?.error ?? null, swapCallData: usable });
        if (usable && !routes.some((r) => r.symbol === symbol && r.amountIn === BigInt(usdAmount) * ONE_USDT)) {
          routes.push({
            source: "moi-server",
            symbol,
            stock: getAddress(stock),
            amountIn: BigInt(usdAmount) * ONE_USDT,
            minOut: BigInt(body.minOut),
            data: swapTx.data,
          });
        }
      }
    }
  }
  return { answers, routes };
}

function gift15Route() {
  if (GIFT15_CALL.split(GIFT15_DEADLINE_HEX).length !== 2) throw new Error("gift 15 deadline word not found exactly once");
  const deadline = Math.floor(Date.now() / 1000) + FALLBACK_DEADLINE_SECONDS;
  let data = GIFT15_CALL.replace(GIFT15_DEADLINE_HEX, deadline.toString(16).padStart(8, "0"));
  GIFT15_MIN_HEX.forEach((hex, i) => {
    if (data.split(hex).length !== 2) throw new Error("gift 15 minimum word not found exactly once");
    data = data.replace(hex, (REPLAY_MIN_OUT + BigInt(i)).toString(16).padStart(hex.length, "0"));
  });
  fs.writeFileSync(path.join(outDir, "route-nvdab-1usdt-gift15.hex"), data + "\n");
  return {
    source: "gift-15 replay",
    symbol: "NVDAB",
    stock: getAddress(STOCKS[0][1]),
    amountIn: ONE_USDT,
    minOut: REPLAY_MIN_OUT,
    data,
    deadline: new Date(deadline * 1000).toISOString(),
  };
}

function encodeRoutes(routes) {
  return encodeAbiParameters(
    [
      {
        type: "tuple[]",
        components: [
          { name: "source", type: "string" },
          { name: "symbol", type: "string" },
          { name: "stock", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "minOut", type: "uint256" },
          { name: "data", type: "bytes" },
        ],
      },
    ],
    [routes.map(({ source, symbol, stock, amountIn, minOut, data }) => ({ source, symbol, stock, amountIn, minOut, data }))],
  );
}

build();
const wallet = getAddress(`0x${randomBytes(20).toString("hex")}`);
const startedAt = new Date().toISOString();
const server = await askServer(wallet);
let routes = server.routes;
let fallback = null;
if (routes.length === 0) {
  fallback = gift15Route();
  routes = [fallback];
}

const extra = process.argv.slice(3);
const forkArgs = ["test", "--match-path", "test/fork/v3/*", "--fork-url", rpc, ...(extra.length > 0 ? extra : ["-vv"])];
const run = spawnSync(forge, forkArgs, {
  cwd: contracts,
  encoding: "utf8",
  env: { ...process.env, MOI_V3_ROUTES: encodeRoutes(routes) },
  maxBuffer: 64 * 1024 * 1024,
});
const output = `${run.stdout}\n${run.stderr}`;
fs.writeFileSync(path.join(outDir, extra.length > 0 ? "debug-run.txt" : "1-fork-run.txt"), output);

const record = {
  startedAt,
  rpc,
  throwawayWallet: wallet,
  serverAnswers: server.answers,
  routesUsed: routes.map(({ source, symbol, amountIn, minOut, deadline }) => ({
    source,
    symbol,
    amountIn: amountIn.toString(),
    minOut: minOut.toString(),
    routeDeadline: deadline ?? null,
  })),
  unproven: fallback === null ? [] : ["every stock but NVDAB", "NVDAB at $10"],
  command: `forge ${forkArgs.join(" ")}`,
  exitCode: run.status,
};
fs.writeFileSync(path.join(outDir, "0-routes.json"), JSON.stringify(record, null, 2) + "\n");
console.log(JSON.stringify({ ...record, serverAnswers: `${server.answers.length} answers, ${server.routes.length} with swap call data` }, null, 2));
console.log(output.split("\n").slice(-40).join("\n"));
process.exit(run.status ?? 1);
