# Moi vaults, version 3: architecture

This describes the contracts in `chains/vault-core` (shared), `chains/base/contracts` (Base) and `chains/bnb/contracts` (BNB Chain), and where the rest of the system sits around them. It was written on 28 November 2026 from the code and brought up to date the same day after the third round of fixes, and again on 30 November 2026 after the deploy and the first real gifts. Where this text and the code disagree, the code is right.

Status, stated plainly:
- The three contracts are built, tested and deployed on both main networks (section 9).
- The Moi server (quote, `serverOk` and approval signing, relayer, keeper, purchase alarm) and the website for version 3 are in this repository (section 1 names the folders and commits). They made the first real gifts on 30 November 2026 from a local copy of the site. The hosted site, and with it the daily keeper and alarm jobs scheduled in `apps/web/vercel.json`, starts when the site goes on Vercel. What they must do is section 3b of the threat model.
- The contracts were reviewed by an internal AI reviewer, then by three independent AI auditors (Opus 5.5), one each for the core, Base and BNB, and then the internal reviewer read the auditors' fixes. Every finding was fixed or closed with a written reason. The internal reviewer then read the third round's fixes and came back clean, with no important issue; its one small note, that the BNB deploy script also accepted a local test chain, was fixed in commit 1b110ae before the deploy (threat model section 6.7). No outside audit firm has reviewed them. The threat model is in `docs/security/threat-model.md`, next to this file.

## 1. What runs where

| Piece | Where it lives | Status |
|---|---|---|
| `GiftEscrow`: the gift record, the state machine, claims, every exit, the approver, the stop, pause, rescue and ownership | `chains/vault-core/src/GiftEscrow.sol` | Built, tested |
| `B20GiftVault`: the Base vault. It adds `buyAndGift` through Aero and the Base token rules | `chains/base/contracts/src/B20GiftVault.sol` | Built, tested, deployed on Base on 28 November 2026 at `0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265` (block 63365868), exact match on Sourcify. Holds real gifts since 30 November 2026 |
| `BStockGiftVault`: the BNB Chain vault. It adds `buyAndGift` through Binance's trading contract and Permit2, and the bStock token rules | `chains/bnb/contracts/src/BStockGiftVault.sol` | Built, tested, deployed on BNB Chain on 28 November 2026 at `0x550B6Daa1559D044440dCb64403047698B7fDB37` (block 136219175), exact match on Sourcify. Holds real gifts since 30 November 2026 |
| Deploy scripts and their rehearsals on a fork | `chains/base/contracts/script/DeployB20GiftVault.s.sol`, `chains/bnb/contracts/script/DeployBStockGiftVault.s.sol`, and the `Deploy*.t.sol` files under each project's `test/fork/v3/` | Built, run on both main networks on 28 November 2026, `readBack` passed on both deployed vaults. Records: `chains/base/contracts/deployments/base-mainnet-vault-v3.json`, `chains/bnb/deployments/bnb-mainnet-vault-v3.json` |
| Moi server: quotes, `serverOk` and `Approval` signing with the approver key, relayer, keeper, purchase alarm | `chains/escrow/core` (shared: claim gate, approver with the epoch, ServerOk signer, payer proof, links, keeper core); `chains/base/core/src/escrow` and `chains/bnb/core/src/escrow` (each chain's adapter, purchase quote or route check, relayer, keeper); `apps/web/src/server/escrow` with the routes in `apps/web/src/app/api/base` and `apps/web/src/app/api/bnb` (boot checks, signature log, venue reviews, purchase alarm). Commits 173647c to 804b857, 28 to 30 November 2026 | Built and tested. Made the first real gifts on 30 November 2026 from a local copy of the site. Hosted when the site goes on Vercel |
| Moi website: send page, gift and claim page, Sent page, proof page | `apps/web/src/app/send`, `apps/web/src/app/g/[chain]/[id]/[gift]`, `apps/web/src/app/sent`, `apps/web/src/app/proof`, with the new-vault logic in `apps/web/src/lib` (for example `vaults.ts`, `vaultGiftRead.ts`, `vaultClaimRequest.ts`, `sendBuy.ts`). Commits f069f0b to 804b857 | Built and tested. The send page sends every new gift to these vaults since commit f9d6f5c (30 November 2026). Hosted when the site goes on Vercel |
| The earlier `GiftVault` contracts, and the server and site that serve them | `chains/base`, `chains/bnb`, `apps/web` | Live. They keep serving the gifts already made in them. See `chains/base/ARCHITECTURE.md` and `chains/bnb/ARCHITECTURE.md` |

The idea in one paragraph. A sender picks a stock and a friend. The browser makes a one-time claim key and puts its private half in the link. The sender's wallet signs one free payment authorization (Base) or one Permit2 signature (BNB), or sends the purchase itself. Moi's server checks the request, including that the session controls the paying wallet, and signs a purchase OK (`serverOk`). The vault takes the stablecoin, buys the stock inside the same call, measures what arrived, and records the gift. The friend opens the link, signs in, and Moi's server signs a short approval for that friend's wallet, for the current approval epoch. The vault checks the claim key's signature and the approval, pays, and checks that exactly that amount left. If nothing happens, the sender can take the gift back, and after expiry anyone can send it back.

### Diagram 1: system overview

Solid arrows move value or signatures. The Moi server, relayer, keeper and site are built and ran the first real gifts on 30 November 2026 (see above). A purchase reaches the vault one of two ways: Moi's relayer sends a payment the sender signed, or on Base the sender's wallet sends its own batch, an approval and then `buyAndGift` from the payer.

```mermaid
flowchart LR
    subgraph people["People"]
        sender["Sender wallet<br/>signs the payment"]
        friend["Friend's browser<br/>claim key in the link fragment"]
    end

    subgraph moi["Moi server and site"]
        site["Moi site"]
        server["Moi server<br/>approver key signs serverOk and Approval"]
        relayer["Relayer<br/>sends purchases and claims, pays gas"]
        keeper["Keeper<br/>refunds expired gifts"]
    end

    subgraph chain["Base or BNB Chain"]
        vault["Vault<br/>B20GiftVault or BStockGiftVault<br/>built on GiftEscrow"]
        coin["USDC on Base<br/>BSC-USD on BNB"]
        venue["Aero router and pools on Base<br/>Binance trading contract on BNB"]
        permit["Permit2<br/>BNB relayed path"]
        stock["Stock token and its rules<br/>B20 token and Policy Registry on Base<br/>bStock, compliance and pause contracts on BNB"]
    end

    sender -->|"quote request, claim key address"| site
    site -->|"checked request"| server
    server -->|"serverOk, Approval"| site
    sender -->|"signed payment or own call"| site
    site -->|"purchase or claim arguments"| relayer
    relayer -->|"buyAndGift, claim"| vault
    sender -->|"own batch on Base: approve, then buyAndGift"| vault
    friend -->|"link, sign-in, key signature"| site
    keeper -->|"refund"| vault
    server -.->|"reads gift and token rules"| vault
    vault -->|"pulls payment"| coin
    vault -->|"pulls payment (BNB relayed)"| permit
    vault -->|"swaps in one call"| venue
    venue -->|"stock arrives in the vault"| vault
    vault -->|"pays out with a gift-id memo on Base"| stock
```

## 2. One relayed purchase, then one claim, on Base

This is the Base path where the sender's wallet cannot batch or does not want to pay gas. The sender signs once, for free, and Moi's relayer submits the transaction. The vault never trusts the relayer: every field it acts on is bound by a signature.

### Diagram 2: sequence

```mermaid
sequenceDiagram
    autonumber
    participant S as Sender wallet
    participant W as Moi site
    participant M as Moi server
    participant R as Relayer
    participant V as B20GiftVault
    participant U as USDC
    participant A as Aero router and pool
    participant T as Stock token (B20)
    participant F as Friend

    Note over W: The browser makes a claim key. Its private half stays in the link fragment.
    W->>M: Quote request with stock, amount, slots, note, claim key address, proof that the session controls the payer wallet
    M-->>W: minStockOut, deadline and serverOk signed by the approver key, bound to the listed pool
    W->>W: Claim key signs KeyProof over the sender address
    W->>S: Ask the sender to sign the USDC payment
    S-->>W: ReceiveWithAuthorization, nonce built by the vault's buyNonce from the terms, amounts, pool route and deadline
    W->>R: buyAndGift arguments, payment, serverOk, Builder Code suffix
    R->>V: buyAndGift(terms, note, keyProof, buy, payment, serverOk)
    Note over V: _checkTerms reads the stock's rules. _checkServerOk checks the approver's signature.
    V->>U: receiveWithAuthorization(from sender, to vault, amountIn, nonce, signature)
    U-->>V: USDC moves from the sender to the vault
    V->>A: approve router for amountIn, then exactInputSingle with recipient = vault
    T-->>V: The pool's stock transfer arrives in the vault
    V->>A: approve router back to zero
    Note over V: Measure the stock gained, check it is at least minStockOut, return any unspent USDC to the sender, split into slots, pay the remainder to the sender (measured by _payExact), record the gift, emit GiftCreated and GiftBought.
    V-->>R: giftId
    W->>V: Read the gift back from the chain, then show the link

    F->>W: Open the link and sign in
    W->>M: Claim request with identity token, giftId, recipient wallet, key signature
    M->>V: Read the gift and the token rules at the latest block
    M-->>W: Approval signed by the approver key for the current approval epoch, deadline within 10 minutes
    W->>R: claim arguments
    R->>V: claim(giftId, recipient, keySignature, approverSignature, deadline)
    Note over V: _checkClaim: gift open, past opensAt, before expiry, approver not stopped, recipient allowed, key signature, approval for this epoch, gate, original sender still allowed.
    V->>T: transferWithMemo(recipient, amount, giftId)
    T-->>F: The stock arrives, with the gift id as the memo
    Note over V: _payExact then checks that the vault's balance fell by exactly the slot, or the whole claim reverts.
    V-->>W: GiftClaimed event, which the page waits to read before it says done
```

Notes on the sequence:
- On the allowance path the payer calls `buyAndGift` itself with an empty `payment` after approving the vault for USDC. Only the payer can use their own allowance (`PayerNotCaller`). This is the path for wallets that batch an approval and the call into one confirmation, and for payers whose EIP-7702 delegate needs ERC-7739 wrapping on its signatures, which the signed path is not proven for.
- On BNB the order is the same, with Permit2 in place of USDC's own authorization and Binance's trading contract in place of Aero. The vault approves the trading contract for exactly the amount in, calls it once with the router bytes Moi's server checked, sets the allowance back to zero, then verifies its USDT balance, the stock gained and the balance of every other owed token. One that reads at both points and fell fails the purchase. One that cannot be read before the trade or after it is skipped, because no gift in it can pay out while it stays that way: every payout reads the same balance under the same cap and reverts if it cannot.
- The vault pays every exit and every claim itself, and measures every payout. The relayer only submits.
- On Base the pool is part of what is signed. The `route` in `serverOk` and in the USDC payment nonce is the hash of the listed pool's tick spacing (`poolRoute`), so if the owner lists the token in another pool, every order signed before it fails instead of trading there.

## 3. Contract layout

### Diagram 3: the contracts and what each one calls

Solid arrows are calls that change state. Dotted arrows are read-only calls.

```mermaid
flowchart TB
    subgraph shared["chains/vault-core"]
        escrow["GiftEscrow (abstract)<br/>gift record, state machine, claim, decline, takeBack, close, refund,<br/>approver, approval epoch, stop, pause, rescue, measured payouts, ownership, EIP-712 digests"]
    end

    oz["OpenZeppelin 5.7.0<br/>Ownable2Step, Pausable, ReentrancyGuardTransient,<br/>EIP712, ECDSA, SafeERC20, SafeCast, Address"]

    subgraph basep["Base: chains/base/contracts"]
        b20["B20GiftVault<br/>buyAndGift, listToken, delistToken, buyNonce, poolRoute"]
        usdc["USDC<br/>receiveWithAuthorization, transferFrom, approve"]
        router["Aero SwapRouter<br/>exactInputSingle"]
        clf["Aero CLFactory<br/>getPool, read at listing"]
        b20f["B20 factory precompile<br/>isB20, isB20Initialized"]
        preg["Policy Registry precompile<br/>isAuthorized"]
        b20t["B20 stock tokens<br/>transferWithMemo, policyId, isPaused, toUIAmount"]
        gate1["Gate token chosen by the sender<br/>balanceOf, 50,000 gas cap"]
    end

    subgraph bnbp["BNB Chain: chains/bnb/contracts"]
        bstock["BStockGiftVault<br/>buyAndGift, listToken, delistToken"]
        usdt["BSC-USD<br/>transferFrom, approve, transfer"]
        permit2["Permit2<br/>permitWitnessTransferFrom"]
        trader["Binance trading contract<br/>one call, selector 0xad43f73d"]
        bstk["bStock tokens<br/>transfer, balanceOf, compliance, pauseManager"]
        comp["bStock compliance<br/>checkIsCompliant"]
        pausem["bStock pause manager<br/>isTokenPaused"]
        gate2["Gate token chosen by the sender<br/>balanceOf, 50,000 gas cap"]
    end

    b20 -->|"inherits"| escrow
    bstock -->|"inherits"| escrow
    escrow --> oz

    b20 --> usdc
    b20 --> router
    b20 --> b20t
    b20 -.-> clf
    b20 -.-> b20f
    b20 -.-> preg
    b20 -.-> gate1
    router --> b20t

    bstock --> usdt
    bstock --> permit2
    bstock --> trader
    bstock --> bstk
    bstock -.-> comp
    bstock -.-> pausem
    bstock -.-> gate2
    trader --> bstk
```

What the layout means:
- `GiftEscrow` owns every rule that does not depend on a chain. A chain vault fills in five hooks (`_pay`, `_senderAllowed`, `_vaultCanHoldAndSend`, `_refusedRecipient`, `_isStockToken`), may override one more (`_senderCanReceive`, which both chains override: Base reads the token's receiver policy, and BNB returns true because one compliance rule covers a user both sending and receiving), and adds `buyAndGift` on top of the shared `_checkTerms`, `_checkServerOk` and `_record`. It pays anything it sends out through the shared `_payExact`, and reads owed balances that must not block it through the shared `_readBalance`. It reads the token list through an internal view of the core, `_listedTokens`, so BNB's recipient check never calls back into its own vault. What every hook must guarantee is written in section 3c of the threat model.
- `_payExact` pays through `_pay` and then reverts `PayoutMismatch(token)` unless the vault's balance of that token fell by exactly the amount. Both balance reads go through `_readBalance`, the same capped read (100,000 gas) the owed-token checks use, and a read that fails on either side reverts `PayoutMismatch` too (`BalanceReadGasTooLow` when the caller left too little gas for it). Every exit and every purchase remainder goes through it, so a token that takes more than it sends cannot make one gift pay out of another's stock, and a token that the owed-token checks skip as unreadable is one whose gifts cannot pay out while it stays that way.
- Every payout read needs about 106,600 gas left when it starts, so a call needs a gas limit well above the gas it uses (section 8). Every limit must come from `eth_estimateGas` at the latest block.
- `_checkTerms` also refuses the vault itself as a gift's sender (`BadSender`), because every way back pays the sender and a payout from the vault to itself moves nothing.
- Every state-changing function in all three contracts holds one shared re-entrancy guard (`ReentrancyGuardTransient`). The only unguarded entry is the plain `receive()` on each chain vault, which writes nothing and calls nothing.
- There is no proxy, no upgrade path and no fee. Fixed outside addresses are constants or immutables (section 5).
- Solidity: the core is `^0.8.28`. Base builds with solc 0.8.30 for the Prague EVM. BNB builds with solc 0.8.28 for the Cancun EVM. The live BNB simulation ran the guard on a real BNB node, so the chain's EVM accepts transient storage.
- Libraries are pinned by `chains/vault-core/install-deps.sh`: OpenZeppelin v5.7.0 and forge-std v1.17.0. Base also uses `base-std` for the B20 interfaces.

## 4. Owner powers

There is one owner per vault, on its own chain. Ownership moves in two steps (`transferOwnership`, then `acceptOwnership` by the new owner) and `renounceOwnership` always reverts.

| Power | Function | Limit |
|---|---|---|
| List a stock | `listToken` on each chain vault | At most 32 listed at once. Never the pay-in coin. On Base the Aero factory must report a USDC pool at the tick spacing given. Only the chain's own stock test passes. On BNB that test needs the bStock proxy's code hash (`stockCodehash`, set at deployment) and a compliance contract with code. It proves Binance's code, not Binance's issuance, because the token's `initialize` function is public and anyone can deploy a proxy on Binance's beacon. So the deploy script lists only the nine pinned bStocks, and after deployment a token is listed only through a script that pins its address, never by hand. |
| Delist a stock | `delistToken` | Stops new gifts in that token. Gifts already made keep their claims and every exit. On Base, listing the token again at another tick spacing changes `poolRoute`, which cancels every purchase order signed before it. |
| Schedule a new approver | `scheduleApprover` | Never the zero address. Takes effect 48 hours later, and when it does `approvalEpoch()` goes up by one, so every approval signed before then is dead, including any the incoming key signed in an earlier term. Scheduling again restarts the clock. |
| Withdraw a waiting approver change | `cancelApproverChange` | Only before it takes effect. |
| Stop the approver | `stopApprover` | Makes every `claim` revert. Moves no token. Leaves the exits and purchases open. Cancels any waiting approver change. Adds one to `approvalEpoch()`, so every approval signed before the stop is dead for good, even if the same key is scheduled again. Lasts until an approver scheduled after the stop takes effect, so at least 48 hours, and that change adds one more, so an approval signed during the stop is dead too. A ServerOk carries no epoch and stays valid until its own deadline. |
| Pause new gifts | `pause`, `unpause` | Stops `createGift` and `buyAndGift` only. Claims and every exit keep working. |
| Rescue surplus | `rescueSurplus` | Pays at most the vault's balance of a token minus what open gifts are owed, may not lower any other owed token's balance, and can send native coin. Every other owed token is read before and after, under a gas cap. One that cannot be read at either read is skipped, and one that reads at both and is lower after reverts `Insolvent`. |
| Hand over ownership | `transferOwnership`, `acceptOwnership` | Two steps. |

What the owner cannot do:
- Move, redirect or freeze stock that gifts are owed, or change any stored field of a gift.
- Stop `decline`, `takeBack`, `close` or `refund`.
- Upgrade the contracts, charge a fee, change a fixed outside address, or renounce ownership.

What the owner can still reach, and the reason it is accepted, is in the threat model (non-goals N8 and N16 and the incident runbook). In short: the owner can freeze claims with `stopApprover`, and a hostile owner could schedule an approver it controls, which after 48 hours could approve claims on public drop links. Senders can `close` their drops in that window. On BNB the owner can also list a token that carries the bStock proxy's code but is not a real bStock. It can freeze its own gifts, its maker can mint into them, and its maker can name any contract as its compliance contract, which the vault then refuses as a claim recipient for every gift.

## 5. Fixed outside addresses

Fixed in the code of each vault. A different address needs a different contract.

### Base (chain id 8453)

| Name | Address | Used for |
|---|---|---|
| USDC (`USDC`) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | The only pay-in coin. `receiveWithAuthorization` pulls a signed payment. |
| Aero Slipstream SwapRouter (`ROUTER`) | `0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418` | The only swap contract. `exactInputSingle`. |
| Aero Slipstream CLFactory (`CL_FACTORY`) | `0x9CB220581b91b0C83223012FE69688b92aD07a76` | `getPool`, read when a token is listed. |
| B20 factory precompile | `0xB20f000000000000000000000000000000000000` | Tells the vault whether an address is a created B20 token (`isB20`, `isB20Initialized`). |
| Policy Registry precompile | `0x8453000000000000000000000000000000000002` | Answers whether the token's sender, receiver and executor rules allow an account (`isAuthorized`). |

Launch stocks (chosen at deploy, not fixed in the code). Each is a B20 ASSET token with an Aero USDC pool at tick spacing 10:

| Stock | Token | Aero USDC pool |
|---|---|---|
| AAPL | `0xb200000000000000000000C2e324d24d7eEcd1fb` | `0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6` |
| AMZN | `0xb200000000000000000000d9192b6B456483C2E8` | `0x532e0F46d1e528507FC9454d5847C231f23bDDf6` |
| GOOGL | `0xb2000000000000000000002D0BA3164cc74f58B7` | `0x16c70F04C3080a127486Cdf5a4C33c066bBF47C3` |
| META | `0xb2000000000000000000008bC8786B856E61707C` | `0xd072410fa13D242e1d53721Bcf7AF02e3455DC96` |
| MSFT | `0xB200000000000000000000Ab99cFa739E253872B` | `0x2740C0faAb738F6e346e545fDE02aEF9B1A01ee7` |
| MSTR | `0xb2000000000000000000004884b426556b92883d` | `0x66DCd42E6314B287110922AE36cB2a8bdEECc153` |
| NVDA | `0xb20000000000000000000078ee7ce2fE4908108C` | `0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC` |
| SNDK | `0xb200000000000000000000397293Cb8cda9a10c5` | `0x2836e062a3fe75943a7F4A552E2365b98E414E75` |
| SPCX | `0xb2000000000000000000007b9fcbd005511aCBd5` | `0x880dB7Dda4407D99508574E680d067D1164B3cFE` |
| TSLA | `0xb2000000000000000000001e800a7f5189430cD0` | `0x7A33000372f3F028f074182CCb9d16cBEEfBF920` |

### BNB Chain (chain id 56)

| Name | Address | Used for |
|---|---|---|
| BSC-USD (`USDT`) | `0x55d398326f99059fF775485246999027B3197955` | The only pay-in coin. It has no permit and no signed transfer, so a relayed purchase goes through Permit2. |
| Binance trading contract (`TRADER`) | `0xB44446b0c8E56988c34f7Ff73Ae904982b5FdDA5` | The only contract that receives caller-supplied bytes, and only function `0xad43f73d` (`TRADE_SELECTOR`). Its source is not published and one key can replace its code. |
| Permit2 (`PERMIT2`) | `0x000000000022D473030F116dDEE9F6B43aC78BA3` | `permitWitnessTransferFrom` pulls a signed payment for a relayed purchase. |

Fixed in the vault at deployment: the bStock proxy's runtime code hash, `0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9`, held in the immutable `stockCodehash`. The constructor takes it as an argument (and refuses zero), and the deploy script passes its own constant and checks the deployed vault against it. Every listing, in the constructor and later, needs a token with exactly that code hash, so a token with other code is refused before any of its getters is read.

Not fixed in the vault: each bStock names its own compliance and pause contracts, and the vault reads them at call time. At the time of writing every bStock names the compliance contract `0x53dBa7AaBDe774787A1F57236B235567dA8e14F4` and the pause contract `0x9fc74Be63f3589485B2423984a7a0557e0CF700a`, and all nine share one beacon proxy with that code hash. The deploy script pins the nine token addresses below, the code hash and these two contracts, and lists nothing else (section 9). The hash proves Binance's code, not Binance's issuance: the token's `initialize` function is public, so anyone can deploy a proxy on Binance's beacon that carries the same hash, with their own admin and rule contracts. After deployment a token is therefore listed only through a script that pins its address, never by hand. An upgrade of a bStock changes the code its beacon points at and never the proxy's hash, so a bStock of a new shape needs a new vault.

Launch stocks (chosen at deploy, and the only ones the deploy script accepts):

| Stock | Token |
|---|---|
| AAPLB | `0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A` |
| NVDAB | `0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436` |
| TSLAB | `0x5b1910eAaD6450E50f816082Aa078C41F10C292f` |
| MSFTB | `0x80106cb3EAD06659A5ad19DF39D9b4733863B9b0` |
| AMZNB | `0x1a4b499833A79A09ad7Cf1D42D7DacF71e92eb00` |
| GOOGLB | `0x3F53De71c126BdaBAe20f9cD64848d317f6C3238` |
| METAB | `0x7425889FE94F9d693E8daefE88BCCed6AcFEf4c0` |
| SPYB | `0x7138b48df7D98D7e3cc221BfE7192D0a178182D8` |
| QQQB | `0x205812CdBed920aFf76C6580abD681a46D11efc7` |

### Limits fixed in `GiftEscrow`

| Constant | Value | Meaning |
|---|---|---|
| `MAX_SLOTS` | 500 | Most slots in a drop. A personal gift has 1. |
| `MIN_CLAIM_WINDOW` | 1 hour | Shortest time from creation or `opensAt` to expiry. |
| `MAX_LIFETIME` | 90 days | Furthest expiry from creation. |
| `MAX_APPROVAL_WINDOW` | 10 minutes | Furthest an approval deadline may be past the current block. The chain cannot see when an approval was signed, so the server never signs a deadline further than this past its own clock. |
| `APPROVER_DELAY` | 48 hours | Time between scheduling a new approver and it taking effect. |
| `MAX_NOTE_BYTES` | 512 | Longest note. |
| `GATE_GAS` | 50,000 | Gas given to the holder gate's `balanceOf`. |
| `BALANCE_READ_GAS` | 100,000 | Gas given to each read of another owed token's balance, during a rescue and during a BNB purchase, and to each read of the vault's own balance before and after a payout. Each read needs about 106,600 gas left when it starts. |
| `MAX_TOKENS` | 32 | Most tokens listed at once. |
| `MAX_BUY_WINDOW` | 10 minutes | Furthest a `serverOk` deadline may be past the current block. |
| `serviceEnd` | set at deploy | No gift may expire after it. Moi's launch value is 30 June 2027 23:59:59 UTC (1814399999). |

Each chain vault also has `RULE_READ_GAS`, 100,000, the gas cap on every token and registry rule read. A caller who leaves less gas than a capped read needs gets the vault's own error (`GateGasTooLow`, `BalanceReadGasTooLow` or `RuleGasTooLow`), never a refusal.

## 6. The public functions

Parameter lists are copied from the source. Owner functions also carry `onlyOwner` and `nonReentrant`. All state-changing functions are `nonReentrant`.

### GiftEscrow (shared by both vaults)

| Function | Who can call | What it does |
|---|---|---|
| `constructor(address initialOwner, address initialApprover, uint64 serviceEnd_)` | Deployer, once | Sets the owner, the first approver (never zero) and the service end date, which must be in the future. |
| `createGift(GiftTerms calldata t, bytes calldata note, bytes calldata keyProof, uint256 amountPerSlot)` | Any holder of listed stock, while not paused | Funds a personal gift or drop from stock the caller holds. Pulls slots times `amountPerSlot` and reverts unless exactly that arrived. Refuses the vault itself as caller (`BadSender`). |
| `claim(uint256 giftId, address recipient, bytes calldata keySignature, bytes calldata approverSignature, uint64 deadline)` | Anyone | Pays one slot to `recipient` when the claim key and the current approver both signed for that recipient, the approver for the current approval epoch. Works while paused. Refuses while the approver is stopped. Reverts `PayoutMismatch` unless exactly one slot left the vault, or `BalanceReadGasTooLow` when the caller left too little gas for the two balance reads. |
| `decline(uint256 giftId, bytes calldata keySignature)` | Anyone holding the claim key's signature | Sends an open personal gift back to its sender. |
| `takeBack(uint256 giftId)` | The stored sender | Takes back an open personal gift before it expires. |
| `close(uint256 giftId)` | The stored sender | Ends a drop and returns every unclaimed slot. Works after expiry too. |
| `refund(uint256 giftId)` | Anyone, from expiry on | Returns everything unclaimed in an expired gift to its sender. |
| `scheduleApprover(address newApprover)` | Owner | Starts the 48 hour wait for a new approver. When it takes effect, the approval epoch goes up by one. |
| `cancelApproverChange()` | Owner | Withdraws a waiting approver change. |
| `stopApprover()` | Owner | Makes every claim revert until an approver scheduled after the stop takes effect, and adds one to `approvalEpoch()`. |
| `pause()` | Owner | Stops `createGift` and `buyAndGift`. |
| `unpause()` | Owner | Lets them start again. |
| `rescueSurplus(address token, address to)` | Owner | Sends out only what the vault holds above what gifts are owed. Token zero means native coin. Every other owed token must read the same or higher afterwards, and one that cannot be read before the rescue or after it is skipped. |
| `transferOwnership(address newOwner)` | Owner | Starts a two-step ownership transfer. |
| `acceptOwnership()` | The proposed owner | Completes it. |
| `renounceOwnership()` | Nobody | Always reverts. |
| `keyProofDigest(address sender)` | Anyone, read | The digest a claim key signs so `sender` may create a gift with it. |
| `claimDigest(uint256 giftId, address recipient)` | Anyone, read | The digest the claim key signs to name a recipient. |
| `declineDigest(uint256 giftId)` | Anyone, read | The digest the claim key signs to decline. |
| `approvalDigest(uint256 giftId, address recipient, uint64 deadline, uint64 epoch)` | Anyone, read | The digest the approver signs to approve a recipient, for one approval epoch. |
| `termsHash(GiftTerms calldata t, bytes calldata note)` | Anyone, read | The EIP-712 struct hash of a gift's terms, with the note's hash inside. |
| `serverOkDigest(address sender, bytes32 terms, uint256 amountIn, uint256 minStockOut, bytes32 route, uint64 deadline)` | Anyone, read | The digest the approver signs to let one purchase go ahead. |
| `getGift(uint256 giftId)` | Anyone, read | The stored gift, note included. An id that was never created reads as state None. |
| `slotsLeft(uint256 giftId)` | Anyone, read | How many slots can still be claimed. |
| `hasClaimed(uint256 giftId, address recipient)` | Anyone, read | Whether that recipient was already paid for that gift. |
| `listedTokens()` | Anyone, read | Every token new gifts may use. |
| `approver()` | Anyone, read | The approver in effect now. Never zero. |
| `pendingApprover()` | Anyone, read | The scheduled approver and when it takes effect. |
| `approvalEpoch()` | Anyone, read | The epoch every approval must be signed for at this block. Zero at deployment, plus one for every `stopApprover` and one for every scheduled approver that has taken effect, and nothing else changes it. It counts a change from the second it is due, before any call has settled it in storage, so it reads one ahead while a change is due. |
| `approverStopped()` | Anyone, read | Whether claims are stopped now. |

Public values read through getters: `serviceEnd`, `nextGiftId`, `liabilities(token)`, `keyUsed(address)`, `isListed(token)`, and the constants in section 5. Inherited reads: `owner`, `pendingOwner`, `paused`, `eip712Domain`.

Errors worth knowing besides the usual refusals: `PayoutMismatch(address token)` (a payout did not move exactly the amount), `BadSender` (the vault itself as a gift's sender), `BalanceReadGasTooLow` (too little gas left to read a token's balance in full, another owed token's or the vault's own around a payout), and on each chain vault `RuleGasTooLow` (too little gas left for a rule read in full). On BNB the constructor also reverts `ZeroCodehash`.

The gift record and its states:

```solidity
enum State { None, Open, Claimed, Declined, TakenBack, Closed, Refunded }

struct GiftTerms {
    address token; uint32 slots; uint64 opensAt; uint64 expiry;
    address gateToken; uint256 gateMin; address claimKey;
}
```

A personal gift has `slots` of 1. `opensAt` of 0 means open now. A gate is a token address and a minimum, or both zero. The note travels beside the terms as raw bytes, at most 512.

### B20GiftVault (Base), on top of GiftEscrow

| Function | Who can call | What it does |
|---|---|---|
| `constructor(address initialOwner, address initialApprover, uint64 serviceEnd_, address[] memory tokens, int24[] memory tickSpacings)` | Deployer, once | As the core constructor, then lists each token with its Aero pool's tick spacing. One bad token fails the deploy. |
| `receive() external payable` | Anyone | Accepts native coin and does nothing else, so a router refund or a forced wei cannot make a purchase revert. The coin is owed to no gift. |
| `buyAndGift(GiftTerms calldata t, bytes calldata note, bytes calldata keyProof, Buy calldata b, bytes calldata payment, bytes calldata serverOk)` | The payer (empty `payment`), or anyone (signed `payment`) | Buys the gift's stock with the payer's USDC on Aero and records the gift in one call. Needs the approver's `serverOk`, which binds the listed pool through `poolRoute`. While not paused. |
| `listToken(address token, int24 tickSpacing)` | Owner | Lists a stock whose Aero USDC pool exists at that tick spacing. |
| `delistToken(address token)` | Owner | Stops new gifts and purchases in that token, and forgets its tick spacing. |
| `tickSpacingOf(address token)` | Anyone, read | The tick spacing of a listed token's pool. |
| `poolRoute(address token)` | Anyone, read | The route a purchase of that token is signed for: `keccak256(abi.encode(tickSpacingOf(token)))`. Both `serverOk` and the USDC payment nonce carry it. |
| `buyNonce(bytes32 terms, uint256 amountIn, uint256 minStockOut, bytes32 route, uint64 deadline)` | Anyone, read | The USDC authorization nonce a payer signs for one purchase. `route` is `poolRoute` of the gift's token. |
| `giftSharesPerSlot(uint256 giftId)` | Anyone, read | The share count one slot stands for today, from the token's own multiplier. A display read only. |

```solidity
struct Buy { address payer; uint256 amountIn; uint256 minStockOut; uint64 deadline; }
```

The `payment` argument is empty when the payer is the caller and pays by allowance. Otherwise it is the payer's signature over USDC's `ReceiveWithAuthorization`, which anyone may submit.

### BStockGiftVault (BNB Chain), on top of GiftEscrow

| Function | Who can call | What it does |
|---|---|---|
| `constructor(address initialOwner, address initialApprover, uint64 serviceEnd_, bytes32 stockCodehash_, address[] memory tokens)` | Deployer, once | As the core constructor, then fixes `stockCodehash` (reverts `ZeroCodehash` if zero) and lists each bStock. A token with any other code hash is refused (`NotStockToken`). |
| `stockCodehash()` | Anyone, read | The bStock proxy's runtime code hash every listed token must have. Fixed for the vault's life. |
| `receive() external payable` | Anyone | Accepts native coin and does nothing else, in case the trading contract pushes coin back to its caller. |
| `buyAndGift(GiftTerms calldata t, bytes calldata note, bytes calldata keyProof, Buy calldata b, bytes calldata routerCallData, bytes calldata payment, bytes calldata serverOk)` | The payer (empty `payment`), or anyone (Permit2 `payment`) | Buys the stock with the payer's BSC-USD through the trading contract and records the gift in one call. Needs the approver's `serverOk`, which binds the hash of `routerCallData`. While not paused. |
| `listToken(address token)` | Owner | Lists a token whose code hash is `stockCodehash` and that names a compliance contract with code. That proves Binance's code, not Binance's issuance, because anyone can deploy a proxy on Binance's beacon. The deploy script pins the nine real bStocks (section 9), and later listings go through a script that pins the address. |
| `delistToken(address token)` | Owner | Stops new gifts in that token. |

`Buy` has the same four fields as on Base. The `payment` argument is empty for a purchase by allowance, or `abi.encode(uint256 nonce, bytes signature)` for a Permit2 transfer the payer signed.

Events (one for every state change): `GiftCreated`, `GiftBought`, `GiftClaimed`, `GiftDeclined`, `GiftTakenBack`, `DropClosed`, `GiftRefunded`, `TokenListed`, `TokenDelisted`, `ApproverScheduled`, `ApproverChangeCancelled`, `ApproverHalted`, `ApproverChanged`, `SurplusRescued`, and on Base `PoolListed`. Two details worth knowing: the event for a stop is `ApproverHalted` and the matching error is `ApproverStopped`; and `ApproverChanged(previous, current, stopLifted)` is emitted by the first call that settles a due approver change, which can be later than the moment the change took effect, so read `approver()` and `approverStopped()` for the state now.

## 7. Signed messages

One EIP-712 domain for every message the vault checks: name `"Moi"`, version `"3"`, the chain id read at call time, and the vault's own address. A signature made for one type, vault or chain fails on every other.

| Message | Signed by | Type string |
|---|---|---|
| KeyProof | The claim key | `KeyProof(address sender)` |
| Claim | The claim key | `Claim(uint256 giftId,address recipient)` |
| Decline | The claim key | `Decline(uint256 giftId)` |
| Approval | The approver | `Approval(uint256 giftId,address recipient,uint64 deadline,uint64 epoch)` |
| ServerOk | The approver | `ServerOk(address sender,bytes32 terms,uint256 amountIn,uint256 minStockOut,bytes32 route,uint64 deadline)` |

`epoch` in Approval is `approvalEpoch()` as the server read it just before signing. `claim` accepts the approval only if it equals `approvalEpoch()` at the claim block. A stop moves the epoch and so does every approver change that takes effect, so an approval is good only in the approver term it was signed in: one signed before a stop, during a stop, or by a key in an earlier term (A, then B, then A again) is dead for good. The server signs only for the epoch it has just read. The chain checks `deadline` against its own clock and cannot see when the approval was signed, so the server never signs a deadline more than 10 minutes past its own clock. ServerOk carries no epoch, so the server never signs a ServerOk deadline more than 10 minutes (`MAX_BUY_WINDOW`) past its own clock, because a stop and a same-key lift leave an earlier ServerOk alive until its own deadline.

`terms` in ServerOk is the struct hash of the gift's terms, which `termsHash` builds from this type, with the note's keccak256 hash in the `noteHash` slot:

`GiftTerms(address token,uint32 slots,uint64 opensAt,uint64 expiry,address gateToken,uint256 gateMin,bytes32 noteHash,address claimKey)`

`route` is the keccak256 of the router call data on BNB. On Base it is `poolRoute(token)`, the keccak256 of the listed pool's tick spacing: `keccak256(abi.encode(tickSpacing))` with the spacing as a 32-byte word.

The payment signature is separate:
- Base: USDC's own `ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)`, with `from` the payer, `to` the vault, `value` the amount in, `validAfter` 0 and `validBefore` the deadline. The vault builds the nonce itself: `keccak256(abi.encode(BUY_TAG, block.chainid, address(this), terms, amountIn, minStockOut, route, deadline))`, where `BUY_TAG` is `keccak256("Moi.buy.v3")` and `route` is `poolRoute(token)`. The nonce is never read from call data. Because the pool is inside the nonce, a payment signed for one pool cannot pay for a trade in another.
- BNB: Permit2's `permitWitnessTransferFrom` with the vault as spender, exactly the amount in, and a witness of type `MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)`. The witness type string Permit2 needs is `MoiBuy witness)MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)TokenPermissions(address token,uint256 amount)`. Permit2's digest does not name the owner. What ties the payment to one gift and one payer is the witness (terms, minimum, router bytes, deadline) together with the key proof, which binds the payer to the gift's single-use claim key.

Only plain ECDSA signatures count for the claim key, the approver and the key proof. They must be 65 bytes with `v` equal to 27 or 28 and `s` in the lower half. A signature with `v` of 0 or 1, a high-s signature, a wrong-length one and the compact 64-byte form are all refused, so the server and the browser normalise `v` to 27 or 28 before signing. A multisig or smart-contract wallet cannot be the approver.

Shared test vectors for every digest are in `chains/vault-core/test/vectors/v3-typed-data.json`, `chains/base/contracts/test/vectors/v3-base.json` and `chains/bnb/contracts/test/vectors/v3-bnb.json`. The contract tests write them, and an independent implementation (viem) matched every one in the live simulation runs after the third round (38 checks on Base, 37 on BNB). The BNB approval vector signs for epoch 5, because three stops and the two approver changes that lifted the first two each move the epoch. The server and browser code that builds the same digests and signatures is written, and these tests hold it to the vector files: `chains/escrow/core/test/typedData.test.ts`, `chains/base/core/test/escrowVault.test.ts` and `escrowBuyCalls.test.ts`, `chains/bnb/core/test/escrowBuyCalls.test.ts` and `escrowRelayer.test.ts`, and `apps/web/test/buyCommon.test.ts` and `vaultClaimRequest.test.ts`.

## 8. Gas, measured on real chain state

Execution gas from the vault call on, taken from the fork suites on 28 November 2026, after the second review's fixes. A real transaction adds 21,000 and its call data, and on Base a layer 1 data fee. The fork gas tests print these figures and do not assert them, and they move by a few gas from run to run.

| Action | Base | BNB Chain |
|---|---|---|
| `buyAndGift` by allowance | 637,024 | 705,112 |
| `buyAndGift` relayed | 669,925 (first swap in a block), 571,078 (later swap) | 751,006 |
| `claim`, to a plain wallet | 108,464 | 177,970 |
| `claim`, to a contract or EIP-7702 recipient | not measured separately | 317,349 |
| `close`, three-slot drop | 71,233 | 104,295 |
| `decline` | 71,008 | 111,728 |
| `takeBack` | 70,795 | 103,784 |
| `refund` | 71,246 | 104,346 |
| `buyAndGift` with all nine stocks owed | not measured | 791,361 |

These are the latest saved runs on the final code. They move from run to run: two runs on the same BNB code gave 742,333 and 751,006 for the relayed purchase.

Three things changed since the measurement taken before payouts were measured. Every payout now reads the vault's balance twice through the capped read, and the exits cost more for it: on Base about 19,000 gas more (about 71,000 against about 52,000), on BNB about 4,000 to 5,000 more, and a Base claim is within 2,000 gas of what it was. A BNB claim to a recipient that has code costs 139,379 gas more than one to a plain wallet, because `_refusedRecipient` reads the rule contracts of every listed and owed token to be sure the recipient is not one of them. An address without code costs one code-size read, so plain wallets never get there. Moi's relayer caps must count the larger figure for a recipient with code (threat model rule V3-C27). And a payout needs a gas limit well above the gas it uses.

The gas limit a call needs is not the gas it uses. Each payout read is refused unless about 106,600 gas is left when it starts, so a call given a limit near its use fails with `BalanceReadGasTooLow`. Measured on the shared core with a plain stand-in token:

| Call | Gas it uses | Gas limit it needs |
|---|---|---|
| `claim` (one slot of a drop) | 129,206 | about 210,000 (209,939) |
| `takeBack` | 61,561 | about 146,000 (145,740) |
| `close` | 62,094 | not measured |
| `decline` | 69,493 | not measured |
| `refund` | 62,035 | not measured |

The limit each call needs on the real chains was not measured, and it is higher wherever a call uses more gas there (the table above). Every gas limit therefore comes from `eth_estimateGas` at the latest block, never from the gas a call used before plus a margin (threat model rules V3-C27 and V3-C75).

Runtime sizes against the 24,576-byte limit: `B20GiftVault` 23,669 bytes (907 under) and `BStockGiftVault` 23,812 bytes (764 under). The core is abstract and has no size of its own. There is little room left in either vault.

## 9. Deploying

Each deploy script reads its settings by name from the environment and never sees a key. The owner, the approver and the service end go straight into the constructor, so the deploying key holds no power once it has sent the transaction. Every check runs, and the deployed vault is read back, while forge simulates. One failed check aborts the run with nothing sent.

| Chain | Script | Settings |
|---|---|---|
| Base | `chains/base/contracts/script/DeployB20GiftVault.s.sol` | `BASE_VAULT_OWNER`, `BASE_VAULT_APPROVER`, `BASE_VAULT_SERVICE_END`, `BASE_VAULT_TOKENS`, `BASE_VAULT_TICK_SPACINGS` |
| BNB Chain | `chains/bnb/contracts/script/DeployBStockGiftVault.s.sol` | `BNB_VAULT_OWNER`, `BNB_VAULT_APPROVER`, `BNB_VAULT_SERVICE_END`, `BNB_VAULT_TOKENS` |

What both scripts pin and refuse:
- The wrong chain. Base mainnet only on Base. BSC mainnet on BNB, and a local test chain.
- Any owner other than Moi's owner wallet, the one address pinned in the script (`PINNED_OWNER` on Base, `EXPECTED_OWNER` on BNB), a zero owner included. Ownership can never be recovered once it points anywhere else, and the vault refuses to renounce.
- A zero approver, and an approver equal to the owner (the approver key lives on Moi's server and must never hold the owner's powers).
- A service end less than 180 days after the deploy block (`MIN_SERVICE_HORIZON` on Base, `MIN_SERVICE_SPAN` on BNB), so gifts made in the first months keep their full 90-day lifetime, and a service end more than ten years away, which catches a time typed in milliseconds. With the service end both vaults were deployed with, 30 June 2027 23:59:59 UTC (1814399999), a deploy block after 1 January 2027 23:59:59 UTC would have been refused with `ServiceEndTooSoon`, and the service end would then have been chosen again.
- An empty token list.
- Base: any token that is not one of the ten launch stocks pinned in `chains/base/contracts/deployments/base-launch-stocks.json`, any tick spacing that is not the spacing of the pool pinned for that token, and any case where Aero's factory no longer names that pool at that spacing. A spacing typed wrong is a live pool in the wrong place: NVDAc has thin pools at 1 and 50 beside the pinned one at 10.
- BNB: any token that is not one of the nine pinned bStock addresses (`pinnedBStocks`), that does not carry the shared bStock proxy code hash (`BSTOCK_PROXY_CODEHASH`), or whose `compliance()` and `pauseManager()` do not name Binance's two rule contracts. The code hash handed to the vault's constructor is the script's own constant, never read from the environment, and `checkConfig` refuses any other (`StockCodehashNotPinned`). A lookalike token is refused here by address and hash, and by the deployed vault by its code hash.

How the deploy is checked:
1. `run()` checks the settings, deploys, and reads the vault forge simulated back against the settings, so one failed check aborts the run with nothing sent. That read-back sees the simulated vault only.
2. After the broadcast, `readBack(address)` reads the vault the chain really holds. It is run with the same environment and no `--broadcast`, ending in `--sig "readBack(address)" <VAULT_ADDRESS>`. It first holds the vault's owner to the pinned owner itself (`OwnerNotPinned` on Base, `OwnerNotExpected` on BNB), whatever the environment says. It then reverts unless every field matches the settings, including the EIP-712 domain (name "Moi", version "3", the chain's id and the vault's own address) and, on BNB, `stockCodehash`, and, on Base, the pinned pools. It prints one `cast call` per field with the value it must show, so the vault can be checked again with a second tool.
3. `readBack` expects the state a fresh deploy leaves: no pending owner, no waiting approver change, no stop, `approvalEpoch()` zero (so no approver change has taken effect either) and not paused, and on Base `nextGiftId()` still 1. Run it right after the deploy, before the first gift. After a stop or a first gift it fails on purpose.

Each has a fork test that runs the script's own code, `readBack` included, against mainnet state (`DeployB20GiftVault.t.sol`, `DeployBStockGiftVault.t.sol`). The Base fork tests need the base-forge build version 1.5.1, because the standard Foundry build does not apply Base's token rules. The deploy command with the real flags is printed by the rehearsal test.

Both scripts ran on mainnet on 28 November 2026, and `readBack` passed on both deployed vaults:

| Chain | Vault | Block | Deploy transaction | Gas |
|---|---|---|---|---|
| Base (8453) | `B20GiftVault` at `0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265` | 63365868 | `0x4a33746a2b6b45f54073ccf3a79f4c2865b673115a73a53c95fa4cdefb39d511` | 6,110,697 |
| BNB Chain (56) | `BStockGiftVault` at `0x550B6Daa1559D044440dCb64403047698B7fDB37` | 136219175 | `0x3abb7fe62dad26f25b136e384520d2fff54086e6a4cf9b54f2d31d68ca177f4b` | 5,836,153 |

Both vaults name the owner `0x96E854aBDdc5C618ca843956d1303017b586aB75` and the service end 30 June 2027 23:59:59 UTC (1814399999), and each has its own approver: `0x00C6131dFbC2329164A8253953C785f491E411B9` on Base and `0x0e07D888f6D2F7fF69c68282b3202EAfC707A39a` on BNB Chain (threat model rule V3-C81). The Base vault lists the ten launch stocks at tick spacing 10. The BNB vault lists the nine bStocks and pins `stockCodehash` `0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9`. Both are an exact match on Sourcify, creation and runtime code (`repo.sourcify.dev/8453/0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265`, `repo.sourcify.dev/56/0x550B6Daa1559D044440dCb64403047698B7fDB37`). The records are `chains/base/contracts/deployments/base-mainnet-vault-v3.json` and `chains/bnb/deployments/bnb-mainnet-vault-v3.json` (commit 210baa4).
