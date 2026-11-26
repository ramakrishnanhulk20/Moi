// The attack on C51, each sender's share of the relayer's day, through route(). One sender claims
// gift after gift until its share is used, tries once more, and then a second sender claims.
import { createWalletClient, encodeFunctionData, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bsc } from "viem/chains";
import { gasLimitFor } from "../../src/gas.ts";
import { giftVaultAbi } from "../../src/generated/giftVaultAbi.ts";
import { signClaim } from "../../src/gift.ts";
import { createRelayer, DEFAULT_CLAIM_GAS_CAP, SENDER_SHARE_DIVISOR } from "../../src/relayer.ts";
import { keys } from "../../src/store.ts";
import { readGift } from "../../src/vault.ts";
import type { Fork, Gift } from "./fork.ts";
import type { Server } from "./server.ts";
import { freshAddress, verdict, type Attack } from "./verdict.ts";

/** Up to four gifts from one sender, enough to use its share and try once more, and one from another. */
export type ShareGifts = { filler: Gift[]; other: Gift };

// WHY another UTC day: the earlier attacks spend on today, and a cap sized to a few claims would
// already be used up by them. On this day only this attack spends, so both counters it reads are
// its own. Three days ahead, so no run straddling midnight can share it.
const SHARE_DAY = new Date(Date.now() + 3 * 86_400_000);
// A share of two and a half claims: two land and the third is the first refused, with room for
// the gas price to move a little between them.
const CLAIMS_PER_SHARE_TIMES_TWO = 5n;

async function claimBody(fork: Fork, gift: Gift): Promise<string> {
  const recipient = freshAddress();
  const signature = await signClaim(gift.key, fork.vault, 56, gift.giftId, recipient);
  return JSON.stringify({ giftId: gift.giftId.toString(), recipient, signature, declaration: true });
}

const counter = (value: string | null) => (value === null ? 0n : BigInt(value));

export function shareAttacks(fork: Fork, server: Server, gifts: ShareGifts): Attack[] {
  return [
    {
      id: "C51",
      attack: "one sender's gifts claimed until its tenth of the relayer's day is used, then one more from it and one from another sender",
      run: async () => {
        // What one claim reserves, measured the way the relayer measures it: the padded estimate
        // from the relayer's address at the latest block, times the node's gas price.
        const first = gifts.filler[0];
        if (first === undefined) throw new Error("the attack needs at least one filler gift");
        const probe = JSON.parse(await claimBody(fork, first)) as { recipient: `0x${string}`; signature: `0x${string}` };
        const data = encodeFunctionData({ abi: giftVaultAbi, functionName: "claim", args: [first.giftId, probe.recipient, probe.signature] });
        const cost = (await gasLimitFor(fork.client, fork.relayer.address, { to: fork.vault, data }, DEFAULT_CLAIM_GAS_CAP)) * (await fork.client.getGasPrice());
        const dailyCapWei = (cost * CLAIMS_PER_SHARE_TIMES_TWO * SENDER_SHARE_DIVISOR) / 2n;
        const share = dailyCapWei / SENDER_SHARE_DIVISOR;

        // The server's own relayer key and store, so the nonce counter, the locks and the claim
        // records are the ones every other attack uses; only the cap and the day differ.
        const relayer = createRelayer({
          account: fork.relayer,
          client: fork.client,
          walletClient: createWalletClient({ account: privateKeyToAccount(fork.relayerKey), chain: bsc, transport: http(fork.rpc, { retryCount: 0 }) }),
          vault: fork.vault,
          store: server.deps.store,
          maxGasPriceWei: 5_000_000_000n,
          dailyCapWei,
          now: () => SHARE_DAY,
          allowMemoryStore: true,
        });
        const deps = { ...server.deps, relayer };
        const day = SHARE_DAY.toISOString().slice(0, 10);
        const spentBy = async (sender: `0x${string}`) => counter(await server.deps.store.get(keys.relayerSenderSpent(fork.relayer.address, sender, day)));
        const claim = async (gift: Gift, ip: string) => server.send({ method: "POST", path: "/api/claim", ip, body: await claimBody(fork, gift) }, deps);

        let accepted = 0;
        let refusal: { status: number; error: unknown; gift: Gift; nonceBefore: number; nonceAfter: number } | null = null;
        for (const [i, gift] of gifts.filler.entries()) {
          const nonceBefore = await fork.client.getTransactionCount({ address: fork.relayer.address });
          const res = await claim(gift, `203.0.113.${51 + i}`);
          if (res.status === 200 && typeof res.json.txHash === "string") {
            await fork.mined(res.json.txHash as `0x${string}`);
            accepted += 1;
            continue;
          }
          const nonceAfter = await fork.client.getTransactionCount({ address: fork.relayer.address });
          refusal = { status: res.status, error: res.json.error, gift, nonceBefore, nonceAfter };
          break;
        }
        const senderSpent = await spentBy(fork.secondSender.address);
        const refusedState = refusal === null ? null : (await readGift(fork.client, fork.vault, refusal.gift.giftId)).state;

        const other = await claim(gifts.other, "203.0.113.59");
        if (other.status === 200 && typeof other.json.txHash === "string") await fork.mined(other.json.txHash as `0x${string}`);
        const otherSpent = await spentBy(fork.sponsor.address);
        const daySpent = counter(await server.deps.store.get(keys.relayerSpent(fork.relayer.address, day)));

        return verdict(
          `429 sender_daily_cap after ${accepted} claims (${senderSpent} of a ${share} wei share), nothing sent for it; the other sender's gift claimed the same day`,
          [
            [accepted >= 1, "no claim from the sender got through, so its refusal proves nothing"],
            [refusal !== null, `all ${gifts.filler.length} of the sender's claims got through`],
            [refusal?.status === 429 && refusal.error === "sender_daily_cap", `the sender's next claim answered ${refusal?.status} ${String(refusal?.error)}`],
            [refusal !== null && refusal.nonceAfter === refusal.nonceBefore, "the relayer sent a transaction for the refused claim"],
            [refusedState === "Open", `the refused gift is ${String(refusedState)}, not Open`],
            [senderSpent > 0n && senderSpent <= share, `the sender holds ${senderSpent} wei against a share of ${share}`],
            [other.status === 200, `the other sender's gift answered ${other.status} ${String(other.json.error)}`],
            [otherSpent > 0n && daySpent === senderSpent + otherSpent, `the day holds ${daySpent} wei but the two senders hold ${senderSpent} and ${otherSpent}`],
          ],
        );
      },
    },
  ];
}
