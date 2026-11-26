// Runs only with MOI_FORK_TESTS=1 (npm run test:fork). It forks BSC mainnet with anvil, deploys
// GiftVault from chains/bnb/contracts/out, funds a sender with real NVDAB, and claims through the
// real handleClaim, relayer and gift crypto, for a gift no wrapping fee was paid on (C24 retired).
// Not covered here: the Upstash store (an in-process store stands in), a live mempool or a busy
// relayer queue (anvil mines each transaction at once), real geolocation, and the claim page.
// The sender share (C51) is proven in relayer.test.ts and claim.test.ts. The fork is a copy of
// mainnet at start-up, so it proves behaviour against real token code, not that the deployed
// mainnet vault behaves the same.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  getAddress,
  http,
  parseAbi,
  parseEventLogs,
  parseUnits,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { bsc } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { balanceOf } from "../src/chain.ts";
import { handleClaim } from "../src/claim.ts";
import { giftVaultAbi } from "../src/generated/giftVaultAbi.ts";
import { newClaimKey, openNote, sealNote, signClaim, signKeyProof } from "../src/gift.ts";
import { confirmClaim, createRelayer } from "../src/relayer.ts";
import { createMemoryStore } from "../src/store.ts";
import { readGift } from "../src/vault.ts";

const ENABLED = process.env.MOI_FORK_TESTS === "1";
if (!ENABLED) {
  console.log("claim.fork.test.ts skipped: run MOI_FORK_TESTS=1 npm run test:fork (needs anvil and network access).");
}

const ANVIL = join(homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil");
const FORK_URL = "https://bsc-dataseed.bnbchain.org";
const PORT = 8546;
const RPC = `http://127.0.0.1:${PORT}`;
const ARTIFACT = new URL("../../contracts/out/GiftVault.sol/GiftVault.json", import.meta.url);
const NVDAB = getAddress("0x02fca66c1d1afb4e2a7884261eb00f63598a7436");
// Holds NVDAB on mainnet; impersonated on the fork only, to give the test sender a little.
const NVDAB_HOLDER = getAddress("0xEb8Ca841cBe1BC4832A10b15c7dAB1081eDaD371");
// Anvil's own published development words. They control nothing outside a local anvil.
const ANVIL_WORDS = "test test test test test test test test test test test junk";
const erc20Abi = parseAbi([
  "function decimals() view returns (uint8)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

let anvil: ChildProcess | null = null;
let anvilOutput = "";

async function waitForAnvil(deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (anvil?.exitCode !== null) throw new Error(`anvil exited early: ${anvilOutput.slice(-500)}`);
    try {
      const res = await fetch(RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`anvil did not answer within ${deadlineMs} ms: ${anvilOutput.slice(-500)}`);
}

async function stopAnvil(): Promise<void> {
  const proc = anvil;
  anvil = null;
  if (proc === null || proc.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  proc.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
}

describe.skipIf(!ENABLED)("claim on a BSC mainnet fork", () => {
  beforeAll(async () => {
    anvil = spawn(ANVIL, ["--fork-url", FORK_URL, "--port", String(PORT)], { stdio: ["ignore", "pipe", "pipe"] });
    const keep = (chunk: Buffer) => {
      anvilOutput = (anvilOutput + chunk.toString("utf8")).slice(-4_000);
    };
    anvil.stdout?.on("data", keep);
    anvil.stderr?.on("data", keep);
    process.once("exit", () => anvil?.kill());
    await waitForAnvil(90_000);
  }, 120_000);

  afterAll(async () => {
    await stopAnvil();
  }, 15_000);

  it("claims a real NVDAB gift once through handleClaim and the relayer", async () => {
    const transport = http(RPC, { timeout: 60_000 });
    const client = createPublicClient({ chain: bsc, transport }) as PublicClient;
    const testClient = createTestClient({ chain: bsc, mode: "anvil", transport });
    expect(await client.getChainId()).toBe(56);

    const owner = mnemonicToAccount(ANVIL_WORDS, { addressIndex: 0 });
    const relayerAccount = mnemonicToAccount(ANVIL_WORDS, { addressIndex: 1 });
    const sender = mnemonicToAccount(ANVIL_WORDS, { addressIndex: 2 });
    const mined = async (hash: Hex) => {
      const receipt = await client.waitForTransactionReceipt({ hash });
      expect(receipt.status).toBe("success");
      return receipt;
    };

    const artifact = JSON.parse(readFileSync(ARTIFACT, "utf8")) as { bytecode: { object: Hex } };
    const ownerWallet = createWalletClient({ account: owner, chain: bsc, transport });
    const deployed = await mined(
      await ownerWallet.deployContract({ abi: giftVaultAbi, bytecode: artifact.bytecode.object, args: [owner.address, relayerAccount.address, [NVDAB]] }),
    );
    const vault = getAddress(deployed.contractAddress ?? "");

    const decimals = await client.readContract({ address: NVDAB, abi: erc20Abi, functionName: "decimals" });
    const amount = parseUnits("0.001", decimals);
    await testClient.impersonateAccount({ address: NVDAB_HOLDER });
    await testClient.setBalance({ address: NVDAB_HOLDER, value: 10n ** 18n });
    const holderWallet = createWalletClient({ account: NVDAB_HOLDER, chain: bsc, transport });
    await mined(await holderWallet.writeContract({ address: NVDAB, abi: erc20Abi, functionName: "transfer", args: [sender.address, amount] }));
    await testClient.stopImpersonatingAccount({ address: NVDAB_HOLDER });

    const senderWallet = createWalletClient({ account: sender, chain: bsc, transport });
    await mined(await senderWallet.writeContract({ address: NVDAB, abi: erc20Abi, functionName: "approve", args: [vault, amount] }));
    const claimKey = newClaimKey();
    const sealedNote = await sealNote(claimKey.privateKey, "Happy Diwali");
    const keyProof = await signKeyProof(claimKey.privateKey, vault, 56, sender.address);
    const expiry = (await client.getBlock()).timestamp + 7n * 86_400n;
    const created = await mined(
      await senderWallet.writeContract({ address: vault, abi: giftVaultAbi, functionName: "createGift", args: [NVDAB, amount, claimKey.address, expiry, sealedNote, keyProof] }),
    );
    const giftId = parseEventLogs({ abi: giftVaultAbi, logs: created.logs, eventName: "GiftCreated" })[0]?.args.giftId;
    if (giftId === undefined) throw new Error("createGift emitted no GiftCreated event");
    const gift = await readGift(client, vault, giftId);
    expect(gift.state).toBe("Open");
    console.log(`fork: vault ${vault}, gift ${giftId} holds ${gift.amount} raw NVDAB, createGift gas used ${created.gasUsed}`);

    const store = createMemoryStore();
    const relayer = createRelayer({
      account: relayerAccount,
      client,
      walletClient: createWalletClient({ account: relayerAccount, chain: bsc, transport }),
      vault,
      store,
      maxGasPriceWei: 3_000_000_000n,
      dailyCapWei: 10n ** 16n,
      allowMemoryStore: true,
    });
    const deps = { client, vault, relayer };
    const recipient = privateKeyToAccount(generatePrivateKey()).address;
    const nonceBefore = await client.getTransactionCount({ address: relayerAccount.address });

    // A real node's revert must reach the same refusal the unit tests prove: wrong key, nothing sent.
    const wrongKey = newClaimKey();
    const forged = await signClaim(wrongKey.privateKey, vault, 56, giftId, recipient);
    const refused = await handleClaim(deps, { giftId: giftId.toString(), recipient, signature: forged, declaration: true }, { country: "IN" });
    expect(refused).toEqual({ status: 400, body: { ok: false, error: "bad_signature" } });
    expect(await client.getTransactionCount({ address: relayerAccount.address })).toBe(nonceBefore);

    const signature = await signClaim(claimKey.privateKey, vault, 56, giftId, recipient);
    const body = { giftId: giftId.toString(), recipient, signature, declaration: true };
    const first = await handleClaim(deps, body, { country: "IN" });
    expect(first.status).toBe(200);
    if (!first.body.ok) throw new Error(`claim refused: ${first.body.error}`);
    expect(first.body.reused).toBe(false);
    const txHash = first.body.txHash;
    const claimed = await mined(txHash);
    console.log(`fork: claim ${txHash} gas used ${claimed.gasUsed} at ${claimed.effectiveGasPrice} wei per gas`);

    expect(await confirmClaim(client, vault, txHash, giftId, recipient)).toBe(true);
    expect(await balanceOf(NVDAB, recipient, client)).toBe(gift.amount);
    expect(await client.readContract({ address: vault, abi: giftVaultAbi, functionName: "liabilities", args: [NVDAB] })).toBe(0n);
    const after = await readGift(client, vault, giftId);
    expect(after.state).toBe("Claimed");
    expect(await openNote(claimKey.privateKey, after.sealedNote)).toBe("Happy Diwali");

    const blockAfterClaim = await client.getBlockNumber({ cacheTime: 0 });
    const second = await handleClaim(deps, body, { country: "IN" });
    expect(second).toEqual({ status: 200, body: { ok: true, txHash, reused: true } });
    expect(await client.getTransactionCount({ address: relayerAccount.address })).toBe(nonceBefore + 1);
    expect(await client.getBlockNumber({ cacheTime: 0 })).toBe(blockAfterClaim);
  }, 300_000);
});
