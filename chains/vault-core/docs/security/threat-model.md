# Threat model: Moi gift vaults, version 3

Written on 28 November 2026 from the contracts and tests in this folder and the two chain projects that build on it. Where this text and the code disagree, the code is right and this text is a bug.

Read this first:
- These contracts are not deployed on any public network yet. Every proof below comes from local tests, forks of Base and BNB Chain mainnet state, and simulations of the compiled contracts against live state that sent nothing.
- The contracts are self-audited. Moi's own team wrote them, attacked them and reviewed them, including one independent second pass over the whole diff. No outside audit firm has reviewed them.
- The server, relayer and website that will run version 3 are not in this repository yet. Section 3b lists what they must do. It is a list of requirements. None of it is built or tested here, and this document does not claim otherwise.

Paths used below, all inside the repository:

| Short name | Path |
|---|---|
| `GiftEscrow.sol` | `chains/vault-core/src/GiftEscrow.sol` |
| `B20GiftVault.sol` | `chains/base/contracts/src/B20GiftVault.sol` |
| `BStockGiftVault.sol` | `chains/bnb/contracts/src/BStockGiftVault.sol` |
| core tests | `chains/vault-core/test/` |
| Base tests | `chains/base/contracts/test/unit/v3/` (unit, edge, invariant, vectors) and `chains/base/contracts/test/fork/v3/` (fork) |
| BNB tests | `chains/bnb/contracts/test/v3/` (unit, edge, invariant, vectors) and `chains/bnb/contracts/test/fork/v3/` (fork) |

## 1. What the vaults are

1. A vault holds tokenized stocks that one person gives another by link. A personal gift has one slot. A drop has up to 500 equal slots, one per recipient. The gift sits in the vault until it is claimed, taken back or refunded.
2. There is one vault per chain: `B20GiftVault` on Base (Coinbase's B20 stock tokens) and `BStockGiftVault` on BNB Chain (Binance's bStocks). Both inherit one shared contract, `GiftEscrow`, which holds the gift record, the state machine and every exit.
3. A sender funds a gift in one of two ways. `createGift` takes stock the sender already holds. `buyAndGift` takes the sender's USDC (Base) or BSC-USD (BNB) and buys the stock inside the same call. A purchase also needs an OK signature from Moi's approver key (`serverOk`), so Moi's server decides what may be bought.
4. A claim needs two signatures. The gift's claim key, which lives in the link, names the one recipient. Moi's approver key approves that recipient for at most 10 minutes. Anyone may submit the transaction, so Moi's relayer can pay the gas.
5. The sender can always get an unclaimed gift back: `takeBack` for a personal gift, `close` for a drop, and `refund`, which anyone can call once the gift has expired. The link holder can send a personal gift back with `decline`. There is no fee and no upgrade path. The owner can list stocks, pause new gifts, rotate or stop the approver, and rescue tokens above what gifts are owed. The owner cannot move stock that gifts are owed.

## 2. Risk profile and boundaries (sections A and B)

### 2.1 Risk profile

In security terms the contracts are four things at once:
1. A pooled custody contract. Every open gift in one token shares one balance.
2. A contract that runs calls a user can shape. On Base the caller sets the amount and minimum of the swap the vault makes. On BNB the caller hands the vault call data that it forwards to Binance's trading contract, whose source is not published and whose code one wallet can replace.
3. A consumer of signatures from Moi's server. The approver key gives the second half of every payout and the permission for every purchase.
4. A bearer-token system. For a personal gift, the claim key in the link is the gift. For a drop, the same key goes to everyone.

| Category | Where it bites in the shipped code |
|---|---|
| Pooled custody accounting | Five exits pay from one balance per token (claim, decline, takeBack, close, refund), and so does rescueSurplus. A gift paid twice, a slot rounded the wrong way, or a deposit counted larger than what arrived would be paid out of another sender's gift. `liabilities` is the only figure that separates owed stock from surplus. |
| Balance measured around outside code | A purchase credits "stock balance after, minus before" across a swap that runs code the vault does not control (Aero's pool and hook on Base, Binance's trading contract on BNB). A call back into the vault, or a lying return value, would change the measured amount. |
| Calls a caller shapes | BNB `buyAndGift` runs caller-supplied bytes on the trading contract. `claim` calls the gate token the sender picked. Base passes the caller's amount and minimum to the Aero router. |
| Signature confusion and replay | Five message types are signed by Moi's keys (KeyProof, Claim, Decline, Approval, ServerOk) plus one payment signature. Approval has no nonce and Claim and Decline have no deadline, so replay protection rests on the gift's own state and on per-recipient records, not on signature bytes. |
| Signing-oracle abuse | The approver turns a web request into a payout approval or a purchase permit. A check that runs on a different value than the one signed becomes a valid payout. |
| Sybil abuse | A drop is a public link to up to 500 slots. On chain, "has claimed" is per address and addresses are free. Only Moi's server limits one person to one slot. |
| Price manipulation and slippage | The vault enforces a minimum, but it does not know prices. The minimum comes from Moi's server through `serverOk`. |
| Front-running and races | A pending claim reveals both signatures. A pending purchase reveals the payment authorization. `takeBack` and `claim` on one gift can land in the same block. |
| Cost exhaustion | Moi's relayer pays for relayed claims and purchases and Moi's keeper pays for refunds. Anyone can create tiny or short gifts directly on chain. |
| Compliance bypass | The region check lives in Moi's server. Anyone can call the vault directly, so every purchase needs `serverOk` and the server refuses to sign it for a blocked region. |
| Token issuers' powers | Coinbase (Base stocks) and the bStock issuer (BNB) can pause, block or seize, and on BNB replace token code. Either can stop a payout after a gift is made. |
| Admin power | The owner lists tokens, schedules or stops the approver, pauses new gifts and rescues surplus. A bug in any of these that reaches owed stock lets the owner take funds. |
| Time and units | Amounts are raw token units (6 decimals for USDC, 18 for BSC-USD). Times are block timestamps in seconds. Block times differ by chain, so nothing counts blocks. |
| Wallet variety | Senders are plain keys, EIP-7702 delegated keys and smart contract wallets. Any rule built on `tx.origin` or "this address has no code" would treat them wrongly. |

Does not apply, and why:
- SQL and shell injection, file upload, path traversal: the contracts have none of these.
- Upgrade and proxy bugs in Moi's own code: there is no upgrade path. Upgradeable code in the things the vault depends on does apply (see token issuers' powers).
- On-chain randomness: none is used. Slots are equal.
- Governance and flash-loan voting: there is no governance. A holder gate proves holdings at one moment only, which a flash loan can fake (non-goal N5).

### 2.2 Trust boundaries

On chain:
1. Any address to the vault: every public function, every argument, the call order, the block a call lands in, and any bytes after the arguments.
2. The vault to outside contracts: USDC or BSC-USD, Permit2, Aero's router and pools, Binance's trading contract, the stock tokens and the contracts that judge their transfers (the Policy Registry on Base, the compliance and pause contracts on BNB), and gate tokens. Their return values, the gas they burn, the native coin they send and any call back into the vault are untrusted.
3. Moi's server and relayer to the vault. The vault trusts exactly one thing from Moi: a valid signature from the current approver key. It does not trust the relayer, because anyone can submit.
4. The owner wallet to the vault.
5. The token issuers, the stablecoin issuers and the owner of Binance's trading contract to every contract the vault depends on.

Off chain (section 3b): the sender's browser to Moi's server, the friend's browser to Moi's server, the hosting platform's country and address headers, the sign-in provider, the upstream price and routing APIs and RPC nodes, Moi's shared store, Moi's server to the sender's wallet, the link to the page, and the chain's data to the page.

### 2.3 What an attacker controls

- On chain, directly: every field of `createGift` and `buyAndGift` (the terms, the note, the key proof, the amounts, the minimum, the deadline, the payment bytes, `serverOk`, and on BNB the router call data); every field of `claim`, `decline`, `takeBack`, `close` and `refund`; who the caller is (a plain key, a delegated key or a contract); native coin or tokens sent to the vault by hand; bytes appended to the call data; the order and block of calls.
- Indirectly: the code and state of Aero's pool and hook, Binance's trading contract and its call data, a stock token's behaviour after an issuer change, the answers of the rule contracts, the gate token's code, and the state of the chain at the moment a transaction lands.

### 2.4 What is worth taking

- The stock in the vault: every open gift's stock, mixed per token.
- A sender's stablecoin and the vault's allowance to the swap contract, for the length of one purchase.
- The approver key. It gives the second signature on every claim and the permission for every purchase. For a public drop link it is the only real gate.
- The owner key: listing, approver changes, the stop, pause and surplus rescue.
- The relayer key and its gas float, and the keeper's gas (off chain).

### 2.5 What an attacker wants

1. Take stock that belongs to other gifts: a call back during a purchase that inflates the measured balance, a second exit after a gift has ended, rounding in the per-slot split, a claim to the vault that turns owed stock into surplus, a rescue that reaches owed stock, or an id that was never created.
2. Take a gift meant for someone else: a leaked link, many addresses against one drop, an approval used twice or for the wrong recipient, a signature that recovers to the zero address, a front-run with copied signatures.
3. Make a sender's purchase pay the attacker: a minimum of 1, a payment authorization reused with different arguments, tampered router bytes, unspent stablecoin left in the vault.
4. Spend Moi's money or block service: relayed claims that revert, dust gifts, a gate token that burns gas.
5. Make Moi break its own rules: a user in a blocked region buying through the vault directly, a link naming a fake vault.

## 3. The rules (section C)

Each rule below is an outcome. A rule counts as met only when the code that upholds it is named and a test that tries to break it fails. The numbers are the ones used in the comments of the source files. Rules V3-C1 to V3-C34 are the first set, V3-C35 to V3-C79 were added from the earlier vault models, and V3-C80 to V3-C86 came from attacking the whole set.

### 3a. Enforced by the contracts

Test names are exact. "Also" names a second test where the two chains differ or the rule has two clauses.

| Rule | Outcome | Where the code upholds it | Test that tries to break it |
|---|---|---|---|
| V3-C1 Solvency | For every token the vault holds at least what open gifts are owed. | `GiftEscrow.sol`: `_record` adds to `liabilities` only for stock that arrived; `claim`, `decline`, `takeBack`, `close`, `refund` subtract exactly what they pay; `rescueSurplus` re-checks. `BStockGiftVault.sol`: `_requireOthersKept`. | `GiftEscrowInvariant.t.sol`: `invariant_solvencyForEveryToken`. Also `B20GiftVaultInvariant.t.sol`: `invariant_everyOwedTokenIsHeldAtLeastToItsLiabilities`; `BStockGiftVaultInvariant.t.sol`: `invariant_everyOwedTokenCoversItsLiabilities`. |
| V3-C2 Conservation | A gift pays out exactly slots times amountPerSlot over its life, each recipient at most once, and never a unit that belongs to another gift. | `GiftEscrow.sol`: `claim`, `_checkClaim`, `close`, `refund`. | `GiftEscrowEdges.t.sol`: `testFuzz_aDropPaysOutExactlyItsTotal`. Also `GiftEscrow.t.sol`: `test_claim_revertsOnASecondSlotForTheSameRecipient`. |
| V3-C3 Credit only what arrived | A gift is recorded only from the vault's own measured gain in that token, and a number returned by a router, pool or call data is never used. | `GiftEscrow.sol`: `createGift`, `_record`. `B20GiftVault.sol`: `_buy`, `_recordBuy`. `BStockGiftVault.sol`: `_payAndTrade`, `_recordPurchase`. | `GiftEscrowEdges.t.sol`: `test_feeOnTransferToken_createGiftReverts`. Also `BStockGiftVault.t.sol`: `test_buy_creditsWhatArrivedNotTheMinimum`. |
| V3-C4 One door at a time | No state-changing function can start while another is running, so nothing called in the middle of a purchase or payout can call back in. The native-coin `receive` is the one unguarded entry, and it writes nothing. | `GiftEscrow.sol`: `nonReentrant` on every state-changing function. `B20GiftVault.sol`: `buyAndGift`, `listToken`, `delistToken`, `receive`. `BStockGiftVault.sol`: `buyAndGift`, `listToken`, `delistToken`, `receive`. | `B20GiftVault.t.sol`: `test_buyAndGift_reentryFromTheRouterIsRefusedAtEveryDoor` (17 entry points tried from inside the swap). Also `BStockGiftVaultEdges.t.sol`: `test_trader_thatReentersBuyClaimAndRefund_findsEveryDoorShut`. |
| V3-C5 One ending per gift | A gift moves from Open to exactly one of Claimed, Declined, TakenBack, Closed or Refunded, written before any token leaves, and an id that was never created is never Open. When a claim and an exit race, the one mined first wins and the other reverts with no payout. | `GiftEscrow.sol`: `claim`, `decline`, `takeBack`, `close`, `refund` (each refuses with `GiftNotOpen` unless the state is Open). | `GiftEscrowInvariant.t.sol`: `invariant_noGiftLeavesAnEndedState`. Also `GiftEscrowEdges.t.sol`: `test_takeBackRacingClaim_claimMinedFirst`. |
| V3-C6 All or nothing | If any token transfer in a call fails, the whole call reverts and the gift and its liabilities stay as they were. | `B20GiftVault.sol`: `_pay` (reverts `TransferFailed` when the memo transfer answers false). `BStockGiftVault.sol`: `_pay`. `GiftEscrow.sol`: each exit calls `_pay` last. | `GiftEscrow.t.sol`: `test_claim_aFailedPayoutUndoesTheWholeClaim`. Also `B20GiftVaultEdges.t.sol`: `test_memoTransferThatAnswersFalseRevertsTheWholeCall`. |
| V3-C7 Exit without Moi | `decline`, `takeBack`, `close` and `refund` never check pause, the approver, the gate or the token list, so a sender gets an unclaimed gift back with no Moi server, approver, relayer or owner involved. Only the token issuer's own controls can stop a payout. | `GiftEscrow.sol`: `decline`, `takeBack`, `close`, `refund`, and `claim` (which also ignores pause and delisting). | `GiftEscrowEdges.t.sol`: `test_pauseAndDelistingNeverBlockAnExit`. Also `test_gateIsNeverCalledByAnyExit`. |
| V3-C8 (a) Owner cannot move owed stock | `rescueSurplus` pays at most a token's balance minus its liabilities, and may not lower the balance of any other token that gifts are owed. | `GiftEscrow.sol`: `rescueSurplus`, `_otherOwedBalances`, `_requireOthersNotLowered`. | `GiftEscrowEdges.t.sol`: `testFuzz_rescueSurplusNeverReachesOwedTokens`. |
| V3-C8 (b) No drain through a second address | A token reachable under two addresses cannot be drained through its alias, because the rescue re-checks the rescued token's own liabilities after paying. | `GiftEscrow.sol`: `rescueSurplus` (reverts `Insolvent`). | `GiftEscrow.t.sol`: `test_rescueSurplus_cannotDrainAnOwedTokenThroughItsSecondAddress`. |
| V3-C8 (c) List limits | The list holds at most 32 tokens and can never hold the pay-in coin. | `GiftEscrow.sol`: `_list`, `_delist`. `B20GiftVault.sol`: `_isStockToken`. `BStockGiftVault.sol`: `_isStockToken`. | `GiftEscrow.t.sol`: `test_listToken_capsTheListAt32`. Also `B20GiftVault.t.sol`: `test_listToken_refusesNoPoolBadSpacingUsdcAndAnythingButACreatedAssetB20`; `BStockGiftVault.t.sol`: `test_listToken_refusesUsdtEvenIfItAnswersLikeAStock`. |
| V3-C8 (d) Ownership | Ownership moves in two steps and can never be renounced. | `GiftEscrow.sol`: `transferOwnership`, `acceptOwnership`, `renounceOwnership`. | `GiftEscrow.t.sol`: `test_renounceOwnership_alwaysReverts`. Also `test_ownership_movesInTwoSteps`. |
| V3-C9 One clock, no overlap | Times are block timestamps in seconds. A claim works only from `opensAt` and before expiry, a refund only from expiry, so at any second exactly one of the two works. Creation refuses an expiry under one hour away, over 90 days away or after `serviceEnd`, and an `opensAt` at or after expiry. | `GiftEscrow.sol`: `_checkTerms`, `_checkClaim`, `refund`, `takeBack`. | `GiftEscrowEdges.t.sol`: `testFuzz_atAnySecondExactlyOneOfClaimAndRefundWorks`. Also `GiftEscrow.t.sol`: `test_createGift_timeRules`. |
| V3-C10 Bounded terms | Creation refuses an unlisted token, a zero amount, slots outside 1 to 500, a total that overflows, a zero or reused claim key, a note over 512 bytes, a half-set gate, and any creation while paused. | `GiftEscrow.sol`: `_checkTerms`, `_record`, `createGift`. `B20GiftVault.sol`: `buyAndGift`. `BStockGiftVault.sol`: `buyAndGift`. | `GiftEscrow.t.sol`: `test_createGift_revertsOnBadSlotCount`. Also `test_createGift_revertsOnAClaimKeyUsedBefore_evenAfterThatGiftEnded`, `test_createGift_revertsOnALongNote`, `test_createGift_revertsWhenTheTotalWouldOverflow`, `test_createGift_revertsWhilePaused`. |
| V3-C11 The link proves the link | `claim` pays only the recipient named in the claim key's signature, `decline` needs the claim key's signature, and only plain ECDSA counts: high-s, wrong-length and zero-address recoveries never match, and no contract signature check or ERC-6492 wrapper is consulted. | `GiftEscrow.sol`: `_signedBy`, `claim`, `decline`, `_checkTerms`. | `GiftEscrow.t.sol`: `test_claim_revertsOnABadKeySignature`. Also `GiftEscrowEdges.t.sol`: `test_signatures_theCompact64ByteFormIsRefused`. |
| V3-C12 A signature counts for one thing | KeyProof, Claim, Decline, Approval and ServerOk each have their own EIP-712 type under one domain: name "Moi", version "3", the chain id read at call time, and this vault's address. A signature valid for one type, vault or chain is invalid for every other. | `GiftEscrow.sol`: the constructor (`EIP712("Moi", "3")`), `KEY_PROOF_TYPEHASH`, `CLAIM_TYPEHASH`, `DECLINE_TYPEHASH`, `APPROVAL_TYPEHASH`, `SERVER_OK_TYPEHASH`, `keyProofDigest`, `claimDigest`, `declineDigest`, `approvalDigest`, `serverOkDigest`, `termsHash`. | `GiftEscrowEdges.t.sol`: `test_signatures_doNotCrossVaults`. Also `test_signatures_doNotCrossChains`; `GiftEscrow.t.sol`: `test_writesTheSharedTypedDataVectors`. |
| V3-C13 Approvals are short-lived and current | `claim` pays only with the current approver's signature over exactly (giftId, recipient, deadline), with the deadline no more than 10 minutes ahead. A new approver takes effect 48 hours after it is scheduled, can be cancelled before then, and kills every approval the old one signed. | `GiftEscrow.sol`: `_checkClaim`, `scheduleApprover`, `cancelApproverChange`, `_settleApprover`, `approver`. | `GiftEscrow.t.sol`: `test_claim_approvalDeadlineWindow`. Also `GiftEscrowEdges.t.sol`: `test_anApprovalSignedBeforeARotationDiesWithIt`; `GiftEscrow.t.sol`: `test_scheduleApprover_takesEffectOnlyAfterTheDelay`. |
| V3-C14 and V3-C78 One sender, pull only from the payer | The stored sender is the caller, the address the key proof binds and the account whose tokens paid. Nothing pulls from anyone else. Every return (the remainder, `decline`, `takeBack`, `close`, `refund`) pays only that sender. | `B20GiftVault.sol`: `_pull` (reverts `PayerNotCaller`), `_checkBuy`. `BStockGiftVault.sol`: `_pull`, `_checkPurchase`. `GiftEscrow.sol`: `_checkTerms`, `takeBack`, `close`, `decline`, `refund`. | `B20GiftVault.t.sol`: `test_buyAndGift_payerOtherThanTheCallerWithNoPaymentIsRefused`. Also `BStockGiftVault.t.sol`: `test_buy_payerMustBeTheCallerWithoutAPaymentSignature`; `GiftEscrowInvariant.t.sol`: `invariant_eachGiftPaysOutAtMostItsTotal_andExactlyItOnceEnded`. |
| V3-C15 A claim key cannot be stolen or burned in transit | A claim key is accepted only with a key proof signed by that key over the creating address, and only once ever in this vault, so watching a pending creation gives nobody a way to register the key first. | `GiftEscrow.sol`: `_checkTerms`, `keyProofDigest`, `keyUsed`. | `GiftEscrow.t.sol`: `test_createGift_aProofCopiedFromAPendingCreationIsUselessToAnyoneElse`. |
| V3-C16 A payment pays for one call | A sender's payment authorization can fund only the exact `buyAndGift` it was signed for. On Base the vault builds the USDC nonce itself from the terms, amount, minimum and deadline and uses only `receiveWithAuthorization` with itself as payee. On BNB the Permit2 transfer names the vault as spender, moves exactly the amount in, and its witness covers the terms, the minimum, the router bytes and the deadline. | `B20GiftVault.sol`: `buyNonce`, `_pull`. `BStockGiftVault.sol`: `_checkPurchase`, `_pull`, `MOI_BUY_TYPEHASH`, `WITNESS_TYPE_STRING`. | `B20GiftVault.t.sol`: `test_buyAndGift_changedMinimumDeadlineAmountOrVaultBreaksThePayment`. Also `BStockGiftVault.t.sol`: `test_buy_permit2_passesExactlyWhatThePayerSigned`; `BStockGiftVaultFork.t.sol`: `test_b_relayedPath_changedBytesOrMinimumRefusedByRealPermit2` (real Permit2); `B20GiftVaultFork.t.sol`: `test_relayedPath_plainKeyPayerSignsAndTheRelayerSubmitsWithTheBuilderCode` (real USDC). |
| V3-C17 serverOk | `buyAndGift` reverts unless the current approver signed ServerOk over exactly the terms, payer, amount in, minimum, the hash of the router bytes (BNB) and a deadline at most 10 minutes ahead. The terms carry the single-use claim key, so a serverOk cannot be replayed. A stopped approver still counts here. | `GiftEscrow.sol`: `_checkServerOk`, `serverOkDigest`. `B20GiftVault.sol`: `_checkBuy`. `BStockGiftVault.sol`: `_checkPurchase`. | `GiftEscrow.t.sol`: `test_checkServerOk_needsTheCurrentApproverWithinTheBuyWindow`. Also `B20GiftVault.t.sol`: `test_buyAndGift_refusesAMissingForeignOrMismatchedServerOk`; `BStockGiftVault.t.sol`: `test_serverOk_bindsTheRouterBytes`. |
| V3-C18 Nothing stays approved | During a purchase the vault approves only the pay-in coin, only to the fixed router or trading contract, only for exactly the amount in, and sets the allowance back to zero before returning. | `B20GiftVault.sol`: `_swap`. `BStockGiftVault.sol`: `_payAndTrade`. | `B20GiftVaultInvariant.t.sol`: `invariant_theRouterAllowanceIsZero`. Also `BStockGiftVaultInvariant.t.sol`: `invariant_traderAllowanceIsZero`; `BStockGiftVaultEdges.t.sol`: `test_trader_thatPullsMoreThanTheAllowanceGetsNoMore`. |
| V3-C19 No pay-in coin left behind | When `buyAndGift` ends, the vault's pay-in balance equals what it was before. A partial fill sends the unspent amount back to the payer in the same call, and more coming back than was paid in reverts. | `B20GiftVault.sol`: `_settlePayIn` (reverts `PayInBalanceMoved`). `BStockGiftVault.sol`: `_settleUsdt` (reverts `UsdtNotRestored`). | `B20GiftVault.t.sol`: `test_buyAndGift_partialFillReturnsTheUnspentUsdcToThePayer`. Also `B20GiftVaultFork.t.sol`: `test_aPurchaseBeyondThePoolsDepthIsFilledInPartAndTheRestGoesBackToThePayer`; `BStockGiftVaultEdges.t.sol`: `test_trader_thatLeavesUsdtInTheVault_unspentGoesBackToThePayer`. |
| V3-C20 A real minimum, enforced by the vault | `buyAndGift` reverts unless the minimum is above zero and the vault's own measured gain in the gift's token is at least the minimum. | `B20GiftVault.sol`: `_checkBuy` (`ZeroMinStockOut`), `_buy` (`TooLittleReceived`). `BStockGiftVault.sol`: `_checkPurchase` (`ZeroMinimum`), `_payAndTrade` (`StockShort`). | `B20GiftVault.t.sol`: `test_buyAndGift_underDeliveryReverts`. Also `BStockGiftVaultEdges.t.sol`: `test_trader_thatUnderDelivers`; `BStockGiftVaultFork.t.sol`: `test_a_C20_vaultMinimumAboveWhatArrivesRefusesTheRealTrade`. |
| V3-C21 Fixed targets, untrusted results | Base swaps only through the fixed Aero router's `exactInputSingle`, in the pool the owner listed for that token. BNB calls only the fixed trading contract and only function 0xad43f73d, and reverts unless the vault's USDT ended where it began, at least the minimum of the gift's token arrived, and no other token that gifts are owed fell. | `B20GiftVault.sol`: `_swap`, `listToken`, `_listWithPool`. `BStockGiftVault.sol`: `_checkPurchase`, `_payAndTrade`, `_otherBalances`, `_requireOthersKept`, `TRADE_SELECTOR`. | `BStockGiftVaultEdges.t.sol`: `test_trader_thatSeizesAnotherListedTokenRevertsTheBuy`. Also `BStockGiftVault.t.sol`: `test_buy_refusesShortOrForeignCallData`; `BStockGiftVaultFork.t.sol`: `test_c_hostileModesThatMustFailTheBuy` (hostile code etched at the real trading contract's address). |
| V3-C23 A hostile gate token is inert | The holder gate is a read-only call with a fixed gas cap, made only after checking that much gas remains. Only an exact 32-byte answer counts. A revert, a wrong length or running out of gas all mean "does not hold". The exits never call the gate. | `GiftEscrow.sol`: `_holdsGate`, `_readWord`. | `GiftEscrowEdges.t.sol`: `test_hostileGate_canOnlyRefuseTheClaim`. Also `test_starvedGate_isRefusedWithItsOwnErrorNeverAsNotHolding`. |
| V3-C24 Payouts never feed the owner or vanish | `claim` refuses the zero address, the vault itself, the pay-in coin, the swap contract, and any stock token by the chain's own test, because stock sent there would be stranded or turned into surplus the owner could rescue. | `GiftEscrow.sol`: `_checkClaim`. `B20GiftVault.sol`: `_refusedRecipient`, `_isLiveB20`. `BStockGiftVault.sol`: `_refusedRecipient`. | `B20GiftVault.t.sol`: `test_claim_toZeroTheVaultUsdcTheRouterOrAnyLiveB20IsRefused`. Also `BStockGiftVault.t.sol`: `test_claim_refusesRecipientsThatWouldStrandTheStock`. |
| V3-C33 Builder Code changes nothing (on-chain half) | Every vault function behaves the same with or without Moi's trailing suffix bytes, and nothing reads the call data length or hashes raw call data. | Every function in all three contracts (no call data length or raw call data hash appears in any of them). | `GiftEscrowEdges.t.sol`: `test_suffix_claimBehavesTheSame`. Also `B20GiftVault.t.sol`: `test_buyAndGift_builderCodeSuffixChangesNothing`; `BStockGiftVaultEdges.t.sol`: `test_C33_trailingBytesChangeNothing`. |
| V3-C34 Native coin is never owed | Native coin the vault receives, from a router refund or a forced send, never counts toward any gift or balance check, and the owner can send it out. | `B20GiftVault.sol`: `receive`. `BStockGiftVault.sol`: `receive`. `GiftEscrow.sol`: `rescueSurplus`. | `B20GiftVault.t.sol`: `test_buyAndGift_forcedEthDoesNotBreakItAndIsNeverOwed`. Also `BStockGiftVaultEdges.t.sol`: `test_trader_thatPushesNativeCoinToTheVault_buyStillLands`; `B20GiftVaultFork.t.sol`: `test_aWeiForcedOntoTheRouterDoesNotBreakBuyAndGiftAndIsNeverOwed`. |
| V3-C35 A blocked sender cannot cash out through a friend | `claim` pays only if the original sender is still allowed by the token's live rules. A read that fails counts as not allowed. The exits do not read this rule. | `GiftEscrow.sol`: `_checkClaim`. `B20GiftVault.sol`: `_senderAllowed`, `_authorized`. `BStockGiftVault.sol`: `_senderAllowed`, `_compliant`. | `GiftEscrow.t.sol`: `test_claim_revertsWhenTheTokenNoLongerAllowsTheOriginalSender`. Also `B20GiftVaultForkExits.t.sol`: `test_aSenderList5BlocksAfterBuyingIsRefusedAtClaimAndAtPurchase`; `BStockGiftVaultFork.t.sol`: `test_e_C35_blockedSender_claimRefused_exitPaysOnceLifted`. |
| V3-C36 No gift is born frozen | Creation reverts unless the token's current rules allow the vault in every role it will play, transfers are not paused, and the sender can both send and receive the token, since every way back pays the sender. | `GiftEscrow.sol`: `_checkTerms`. `B20GiftVault.sol`: `_vaultCanHoldAndSend`, `_senderCanReceive`, `_transfersOpen`. `BStockGiftVault.sol`: `_vaultCanHoldAndSend`, `_paused`. | `B20GiftVault.t.sol`: `test_buyAndGift_refusesATokenThatBlocksTheVaultInAnyOneRole`. Also `test_buyAndGift_payerTheReceiverPolicyRefusesIsRefusedOnBothPaths`; `GiftEscrow.t.sol`: `test_createGift_revertsForASenderWhoCanSendButNotReceive`; `BStockGiftVaultEdges.t.sol`: `test_C36_vaultBlockedOrTokenPausedRefusesBothCreationPaths`. |
| V3-C37 Only tokens the vault understands | Only owner-listed tokens that the chain's own test recognises as stocks can be gifted: a created B20 ASSET token on Base, a token that names a compliance contract with code on BNB. A token whose rules cannot be read makes creation and claim fail closed. | `GiftEscrow.sol`: `_list`, `_checkTerms`. `B20GiftVault.sol`: `_isStockToken`, `_isAssetB20`. `BStockGiftVault.sol`: `_isStockToken`, `_ruleContract`. | `B20GiftVault.t.sol`: `test_listToken_refusesNoPoolBadSpacingUsdcAndAnythingButACreatedAssetB20`. Also `BStockGiftVaultEdges.t.sol`: `test_C37_listedTokenWhoseRulesCannotBeReadRefusesCreation`; `BStockGiftVaultFork.t.sol`: `test_C37_onlyRealBStocksList`. |
| V3-C38 Owed means raw units | Liabilities and the amount per slot are raw token units, so a multiplier change or split never changes what a gift is owed. On Base `giftSharesPerSlot` is a display read only. | `GiftEscrow.sol`: `liabilities`, `_record`. `B20GiftVault.sol`: `giftSharesPerSlot`. | `B20GiftVault.t.sol`: `test_giftSharesPerSlot_followsTheTokensMultiplierWhileRawAmountsStay`. |
| V3-C39 One token's trouble stays in that token (partly) | A gift's exits touch only that gift's own token. Two paths read every owed token's balance: `rescueSurplus` on both chains and `buyAndGift` on BNB, so one owed token whose balance read reverts stops those two. This is accepted, because purchases and rescues are not exits. | `GiftEscrow.sol`: `claim`, `decline`, `takeBack`, `close`, `refund`, `_otherOwedBalances`. `BStockGiftVault.sol`: `_otherBalances`. | `GiftEscrow.t.sol`: `test_rescueSurplus_aShortTokenBlocksOnlyItsOwnRescue`. No test makes an unrelated token's balance read revert (see 6.6). |
| V3-C40 Every change is on the record | Every state change emits an event naming the gift, the party and the amount, and on Base every payout carries the gift id as the token's memo. | `GiftEscrow.sol`: `GiftCreated`, `GiftBought`, `GiftClaimed`, `GiftDeclined`, `GiftTakenBack`, `DropClosed`, `GiftRefunded`, `TokenListed`, `TokenDelisted`, `ApproverScheduled`, `ApproverChangeCancelled`, `ApproverHalted`, `ApproverChanged`, `SurplusRescued`. `B20GiftVault.sol`: `PoolListed`, `_pay`. | `GiftEscrow.t.sol`: `test_createGift_personal_recordsPullsAndEmits`. Also `B20GiftVault.t.sol`: `test_claim_ofABoughtGiftPaysTheRecipientWithTheGiftIdMemo`. |
| V3-C41 No "is this a person" tests | Nothing decides on `tx.origin` or on whether a caller or recipient has code. A sender with an EIP-7702 delegation uses the same paths as any other. | No such check exists in `GiftEscrow.sol` or `B20GiftVault.sol`. `BStockGiftVault.sol` reads `code.length` only of a token or a rule contract (`_isStockToken`, `_ruleContract`), never of a person. | `GiftEscrowEdges.t.sol`: `test_codeAndTxOriginNeverMatter`. Also `B20GiftVaultFork.t.sol`: `test_relayedPath_payerDelegatedBy7702ToOkxSignsWithItsOwnKey`. |
| V3-C42 Nobody picks `msg.sender` for someone else | The vault has no trusted forwarder and no multicall. | None needed: neither exists in the three contracts, and none of them overrides `_msgSender`. | No test. Checked by searching the three sources for forwarder, multicall and `_msgSender` code. |
| V3-C43 Seconds, not blocks | No timer uses block numbers. | `GiftEscrow.sol`: `_checkTerms`, `_checkClaim`, `refund`, `takeBack`. | `GiftEscrowEdges.t.sol`: `test_blockNumbersNeverCount_onlySeconds`. |
| V3-C74 The service horizon covers every link | `serviceEnd` is set once at deployment and no gift may expire after it, so every link has expired before Moi's domain commitment ends. | `GiftEscrow.sol`: `serviceEnd`, `_checkTerms`, the constructor. | `GiftEscrow.t.sol`: `test_createGift_timeRules`. Also `DeployB20GiftVault.t.sol`: `test_serviceEndAsGiven_andOwnershipNotRenounceable`. |
| V3-C79 What the vault may call | A purchase calls only the fixed addresses, the tokens on the vault's own list and the read-only gate. BNB runs caller-supplied bytes by design, so it is safe only through V3-C18 to V3-C21. | `B20GiftVault.sol`: `buyAndGift`. `BStockGiftVault.sol`: `buyAndGift`. | `B20GiftVault.t.sol`: `test_buyAndGift_callsOnlyFixedAddressesAndTheGiftsToken`. Also `BStockGiftVaultEdges.t.sol`: `test_C79_aPurchaseCallsOnlyFixedAddressesAndListedTokens`; `BStockGiftVaultFork.t.sol`: `test_C79_aRealPurchaseCallsOnlyFixedAddressesAndListedTokens`. |
| V3-C80 The owner can stop the approver | `stopApprover` makes every claim revert, moves no token, and leaves the exits and purchases open. It also cancels any approver change that was waiting. A new approver, scheduled after the stop, ends it 48 hours after it was scheduled. | `GiftEscrow.sol`: `stopApprover`, `_checkClaim`, `_settleApprover`, `scheduleApprover`. | `GiftEscrowEdges.t.sol`: `test_stopApprover_blocksClaimAndNothingElse`. Also `test_aChangeScheduledBeforeTheStopCannotLiftIt`; `GiftEscrowInvariant.t.sol`: `invariant_aStopHoldsForTheFullDelay`. |
| V3-C85 Relayed purchases (on-chain half) | Anyone may submit a signed purchase, but it still needs a serverOk and a key proof that binds the payer, not the submitter. | `B20GiftVault.sol`: `_pull`, `_checkBuy`. `BStockGiftVault.sol`: `_pull`, `_checkPurchase`. | `BStockGiftVault.t.sol`: `test_buy_permit2_relayedNeedsServerOkAndAProofOverThePayer`. Also `B20GiftVault.t.sol`: `test_buyAndGift_keyProofMustBindThePayerNotTheSubmitter`. |

Notes on the table:
- Rules V3-C1 to V3-C10 and V3-C13 to V3-C15 are about state the shared contract owns. The Base and BNB projects run the same flows (claim, every exit, drops, gates) again on the real chain hooks, in their unit suites and in their fork suites (sections 6.1 and 6.2).
- Rule V3-C12 says the browser and the server share these type definitions, proven by test vectors. The vector files exist (`chains/vault-core/test/vectors/v3-typed-data.json`, `chains/base/contracts/test/vectors/v3-base.json`, `chains/bnb/contracts/test/vectors/v3-bnb.json`). No server or browser code reads them yet.
- The approver must be a plain key. `_signedBy` accepts only ECDSA signatures, so a multisig or smart-contract wallet cannot be the approver.
- On the shared core, `takeBack` is refused from expiry on (`GiftExpired`), because `refund` takes over from that second. `close` and `decline` still work after expiry.

### 3b. Enforced by Moi's server, not by the contract

None of these rules can be checked by a contract. The code for them has not been written for version 3, so they are written down here as the standard it must meet. The contracts limit the damage if the server gets one of them wrong: the exits never depend on the server, and a purchase can only be what the payer signed. They cannot replace these rules, though. For a public drop link the approver is the only gate on who takes a slot, and the approver is the server.

Approval and purchase signing (the server holds the approver key):
- V3-C22 Prices from a second source. The server computes the minimum itself. It refuses to quote or sign `serverOk` when its quote differs by more than a stated bound from a price that does not come from the pool or API that will run the trade, and it never passes on call data it has not decoded and simulated. V3-C84: that second source has a freshness rule and is never the provider that builds the call data. V3-C83: any change of code or settings at a swap venue stops quotes and `serverOk` for that path until the tests have been run on it again.
- V3-C25 Approvals only for the person asking. The server signs an Approval only for a verified sign-in, for that person's own wallet, for a vault that is one of Moi's own, for a gift that is open, past `opensAt` and not about to expire, and for the right claim key. For a drop, one person gets one slot and one live approval, reserved atomically before signing.
- V3-C26 and V3-C49 The region gate fails closed. The quote, `serverOk`, approval and relay routes refuse a request whose platform-set country is missing, malformed or blocked. Blocked: the United States and its territories (named by their own codes), the United Kingdom, Canada, Australia, Singapore and sanctioned places. The country comes only from the hosting platform's own field. `decline`, `takeBack`, `close` and `refund` stay open everywhere. No list stops a VPN (N4).
- V3-C45 Sign-in proof checked strictly: the server verifies the identity token itself (algorithm, issuer, app, expiry, age), refuses an account with more than one way to sign in, and counts a mailbox only when the sign-in proves it.
- V3-C46 One mailbox, one slot, across sign-in methods, with a cool-down after an approval lapses unused.
- V3-C47 Value rules. The approver signs only inside Moi's value bounds (for example a personal gift worth at most $105, a drop at most $1,050, a slot at least $0.50 on Base), measured at the creation block with integer arithmetic. A gift outside the bounds gets no approval and can still be declined, taken back or refunded.
- V3-C48 Token rules are read live before signing, at the latest block, for the vault, the recipient and the original sender. Policy ids are never cached.
- V3-C50 A country attestation can only deny.
- V3-C68 The server watches every listed token. A policy change, pause, seizure, multiplier change or code change stops quoting and approving in that token until a person records a review.
- V3-C82 Approvals stop unless the store can prove its history is intact, so a flushed or restored store cannot reset the one-slot-per-person memory.
- V3-C86 The server logs every serverOk it signs and raises an alarm on any `GiftBought` event whose serverOk it did not log. This is how a stolen approver key is noticed (section 4).

The relayer and the keeper (they pay gas with Moi's money):
- V3-C27 Moi pays only for its own calls, within caps. The relayer sends only to Moi's own vault addresses, only `claim`, `decline` and relayed purchases, after a simulation at the latest block, with daily caps per relayer and per gift sender, and sends nothing if the store cannot be reached. The keeper refunds only within a per-run bound.
- V3-C52 Each claim is sent once: one serialized nonce sequence, one path per approval, the key signature checked before any lock is taken, and no claim within 60 seconds of expiry.
- V3-C54 The keeper catches up daily and cannot refund one gift twice.
- V3-C70 If sponsored sends for passkey wallets continue, they pay only for Moi's exact calls to the version 3 vault, with a single Moi suffix and the daily caps.
- V3-C75 Gas settings are Moi's own, never an upstream's.

The website (the page that holds the link key):
- V3-C28 The link key stays in the tab. It is made by the platform's cryptographic random source and never appears in any request, log, store record, analytics event, referrer or redirect. Only signatures and the key's address leave the browser.
- V3-C29 Links resolve only to Moi's own vaults, old or new, compared after one address parser.
- V3-C30 Text from strangers (notes, token names, anything from the chain or an upstream) renders as plain text, capped in length, with links not clickable.
- V3-C32 What Moi hands a wallet is checked like input: chain id, targets from Moi's own constants, exact approvals, atomic batches, no raw hash signing, and a simulation of the whole bundle.
- V3-C44 Opening a page never claims. A claim is sent only after an explicit tap, and "claimed" shows only from the vault's claim event in a mined block.
- V3-C55 A link exists only after the chain shows the gift (open, from this sender, in this token, under this claim key, for the expected amount). V3-C56: the claim key is made, its proof signed and its record saved before any wallet prompt.
- V3-C57 Wallet replies are leads, not proof. V3-C59: Moi never builds an EIP-7702 authorization.
- V3-C63 The claim page is sealed: a script policy that allows only nonce-carrying scripts, no framing, no referrer, and the key leaves the address bar once read.
- V3-C64 A personal gift's note is sealed under a key derived from the claim key. A drop's note is public and the send page says so.
- V3-C65 Plain disclosures before anyone accepts: the vault holds the tokens, the sender can take them back until they are claimed, when the gift expires, and that the refund reaches the sender on its own.
- V3-C66 One integer path for every figure, with decimals read from the token. V3-C71: the recipient is a wallet the friend controls on that chain.
- V3-C61 and V3-C62 The proof page counts only the vault's own events and never counts the relayer as a user. The break page only simulates.

Server, keys and platform:
- V3-C31 Every upstream call has a timeout and a size cap, and its answer is schema-checked. Any failure means no quote, no signature and no relay.
- V3-C53 Rate limits key on the platform-set client address, never on a header a client can set, and every route has a body cap and a time limit.
- V3-C51 Records carry no raw identities, only keyed hashes.
- V3-C60 Upstream data is matched by address, never by symbol or name, and the server connects only to fixed hosts.
- V3-C67 The owner, approver and relayer keys are separate and the owner key never sits on the server. The server refuses to start if the chain is wrong, the vault's approver is not its key, the vault's owner is a key it holds, or the store does not answer.
- V3-C69 The sign-in app trusts only the production domain.
- V3-C72 Secrets stay on the server. V3-C73: the store holds only what the server made, under fixed key prefixes.
- V3-C81 Each vault has its own approver key. A rotation or stop on one vault does not touch another, so the runbook in section 4 is run on every vault that trusts the stolen key.
- V3-C76 Judge gifts and V3-C77 the sender agent, if either uses the version 3 vaults, keep the same limits and build their own call data from pinned values.

Not carried: V3-C58 (gifts made from a wallet's own swap) is not shipped, because both vaults buy inside the contract.

## 4. Incident runbook: a stolen approver key

The approver key gives the second signature on every claim and the OK for every purchase. For a public drop link it is the only real gate: whoever holds the key can approve any recipient for any open drop. Pause does not stop claims, by design: it only stops new gifts and purchases. So the owner has two tools, used together.

Run this on every vault that trusts the key. Each vault has its own owner calls and its own clock.

1. Call `stopApprover()` as the owner. Claims now revert with `ApproverStopped` and the event `ApproverHalted` is emitted. Check `approverStopped()` returns true.
2. Call `pause()` as the owner, in the same block if you can. New gifts and purchases now revert with `EnforcedPause`. Check `paused()` returns true.
3. Make a new approver key on a clean machine. Call `scheduleApprover(newApprover)` as the owner. Never schedule the stolen address: scheduling the current approver again is how a stop is lifted, and it would revive the stolen key.
4. Wait. The new key takes effect 48 hours after step 3. At that second the stop lifts by itself, and every approval the stolen key ever signed stops working, because claims check the signature against the current approver. `ApproverChanged(previous, current, stopLifted)` is emitted by the first call that settles the change. `approver()` and `approverStopped()` answer correctly from that second, whether or not anyone has settled yet, so monitors should read them and not only wait for the event.
5. During the wait, tell senders of open drops that they can call `close`, and senders of personal gifts that they can call `takeBack`. Expired gifts are refunded by anyone.
6. When the server runs on the new key and its approvals are being logged, call `unpause()`.

What each tool does and does not stop:

| | `stopApprover` | `pause` |
|---|---|---|
| Claims (`claim`) | Stopped. | Not stopped. |
| New gifts (`createGift`) | Not stopped. | Stopped. |
| Purchases (`buyAndGift`) | Not stopped. A stolen key can still sign `serverOk`, which only lets its holder buy with their own money, or complete a payment a payer already signed exactly as signed. It does bypass Moi's region and price checks. | Stopped. This is why the two are used together. |
| `decline`, `takeBack`, `close`, `refund` | Never stopped. | Never stopped. |
| An approval already signed | Useless while the stop lasts. Dead for good once the new approver takes effect. | Unaffected. |
| A claim mined before the stop | Not undone. A claim that lands in an earlier block than the stop pays. | Not undone. |
| Stock already paid out | Not recovered. Nothing in the contract can claw it back. | Not recovered. |

Two facts to plan around:
- A stop lasts at least 48 hours. It ends only when an approver scheduled after the stop takes effect, which is never sooner than 48 hours after that scheduling. If the owner never schedules one, claims stay stopped, and unclaimed gifts run to expiry and are refunded to their senders.
- A key change scheduled before a stop is cancelled by the stop (`ApproverChangeCancelled` is emitted next to `ApproverHalted`). Before the fix that added this, a waiting change would have taken effect and lifted the stop a second after it landed. Schedule the new key after the stop, not before.

If the owner key is the stolen one, this runbook does not help (N8).

## 5. Non-goals

What the vaults do not defend against, in plain words.

- N1 The stock issuers. Coinbase (Base stocks) and the bStock issuer (BNB) can pause a stock, block any address (the vault included), change transfer rules, seize tokens, rename a token or change its multiplier, and on BNB replace every token's code at once. Moi cannot override any of it. A gift can freeze as a result. A sender blocked after gifting freezes that gift for both sides: the vault refuses the claim (V3-C35) and the token refuses to pay the sender back, until the issuer lifts the block.
- N2 The stablecoin issuers. The admins of USDC and BSC-USD can pause, block or upgrade their coins. That can stop new purchases. It cannot touch gifts that already exist.
- N3 The trading venues. Aero's pools and hooks, and Binance's trading contract, set the price. Moi limits the result to "at least the minimum the approver signed, or the purchase reverts". It does not make a venue fair or honest, and it does not know prices itself.
- N4 Proving who the friend is. Moi does no identity check. A VPN and a false declaration pass the region gate, with or without `serverOk`.
- N5 One person with many accounts. Each separate mailbox can take one drop slot. A holder gate proves holdings at one moment only, so borrowed tokens pass it. Any contract that answers a gate query with 32 bytes passes as a token, so Moi's server treats a gate as real only when the token is on Moi's own list.
- N6 A link is cash in an envelope. Whoever claims first with an eligible account gets the gift. The sender keeps the link, and can take the gift back, decline it or claim it until the friend does.
- N7 Direct use of the contracts. Anyone can create a gift without Moi's website, using tokens they hold, and can even make one nobody can claim. Only that sender is affected, and the stock comes back at expiry.
- N8 The owner key and the approver key. The owner can pause new gifts, change the token list, cancel a waiting approver change, stop the approver, schedule a new approver (which waits 48 hours) and rescue surplus. It cannot move stock that gifts are owed. Two things remain. A stolen approver key can approve drop claims until it is stopped (section 4). A hostile or stolen owner key can schedule an approver it controls, and after 48 hours that key can approve any recipient for any open drop, because a drop's claim key is public. Senders of drops can `close` in that window, and the scheduling is a public event. Personal gifts cannot be reached this way, because only the link holder has the claim key. The owner can also keep the approver stopped, which freezes claims but never exits.
- N9 Compromise of Moi's hosting, build, dependencies, store or RPC provider, of the sign-in provider, or of a user's own device, wallet or email. A compromised build can read every link that loads it.
- N10 Lookalike phishing sites that copy Moi's links.
- N11 Privacy. Senders, recipients, amounts and times are public on chain. Only a personal gift's note is sealed, and only by the website.
- N12 Market risk. The stock can fall before a claim. Slippage within the minimum is the sender's. Prices shown while markets are closed may be old.
- N13 Moi's server being down. Claims and purchases wait until it is back. `decline`, `takeBack`, `close` and `refund` work from the chain alone.
- N14 The chains themselves halting or reorganising, and the wallet vendors' own code, including EIP-7702 delegates and the way wallets rewrite batches.
- N15 A copied relayed call. If someone copies a pending relayed `buyAndGift` or `claim` and submits it first, the payer or recipient gets the same result, because every field is bound by a signature. Moi's relayer then pays for its own reverted copy, and on Base the winning copy carries no Moi Builder Code. The copier pays gas and gains nothing. This is accepted and not bound further, to keep the signed types unchanged. Base documents that it has no public peer-to-peer mempool, but the node a transaction is sent to and the sequencer can see it, and some providers expose pending transactions, so nothing here relies on pending transactions being hidden.

Other limits found while writing this document:
- L1 The approver must be a single plain key (see the note under the table in 3a).
- L2 The vault does not know prices. A fork test records that Aero's NVDAc pool, asked to swap one billion USDC with a minimum of 1, filled it in full at a price hundreds of times market. The vault's own checks passed, as they should: the only price protection is the minimum in `serverOk`.
- L3 On BNB, if a bStock's `compliance()` getter stops answering, `_isStockToken` no longer sees it, so a claim to that token's own address would no longer be refused on chain. The server's own-wallet rule covers it.
- L4 On BNB the trading contract's source is not published and one key can replace its code. The vault treats it as hostile (V3-C21), which bounds the damage to a reverted or poorer purchase within the minimum. It does not make the contract honest. Binance's own SDK says some bStock routes settle later through signed orders, which a vault cannot use, so a BNB purchase may stop being available. It would fail closed, and `createGift` with stock the sender already holds keeps working.
- L5 `_giftedTokens`, the list that the owed-token loops read, grows by one for each new token ever gifted. The 32-token limit is on the live list, not on this one, so an owner who lists and delists many tokens over time lengthens it. Measured cost with nine real bStocks owed: 789,777 gas for a BNB purchase.
- L6 Only the BNB vault is tested against the real trading contract with one stock and one amount (section 6.6).

## 6. How it was tested

All numbers are from runs on 28 November 2026 on the code in this repository.

### 6.1 Tests, coverage and mutation checks

| Suite | Count | Result |
|---|---|---|
| Shared core: unit and edge tests (`GiftEscrow.t.sol` 88, `GiftEscrowEdges.t.sol` 38; 5 are fuzz tests of 10,000 cases) | 126 | all pass |
| Shared core: invariants (7), one campaign of 256 random sequences of 256 calls | 65,536 calls | all pass |
| Shared core: line coverage of `GiftEscrow.sol` | 289 of 289 lines, 375 of 375 statements, 79 of 79 branches, 46 of 46 functions | 100 percent |
| Base vault: unit, edge and vector tests (43 + 10 + 6; 1 is a fuzz test) | 59 | all pass |
| Base vault: invariants (5) with the purchase in the mix, 65,536 calls, over 2,500 purchases landed, stand-in router in six modes (Fill, PartialFill, UnderDeliver, PushEth, Reenter, Kickback) | 5 | all pass |
| Base vault: coverage of `B20GiftVault.sol` | 110 of 110 lines, 20 of 20 branches, 26 of 26 functions | 100 percent |
| Base vault: mutation checks | 29 planted bugs | 29 caught |
| BNB vault: unit, edge and vector tests (33 + 26 + 1; 1 is a fuzz test) | 60 | all pass |
| BNB vault: invariants (5) with the purchase in the mix, 65,536 calls, about 3,900 purchases landed, trading contract stand-in in 14 behaviours | 5 | all pass |
| BNB vault: coverage of `BStockGiftVault.sol` | 103 of 107 lines (96.26 percent), 157 of 161 statements, 20 of 20 branches, 22 of 22 functions | see note below |
| BNB vault: mutation checks | 34 planted bugs | 34 caught |
| Base fork suites, on a copy of Base mainnet at the latest block (9 purchase paths, 8 exits and real rule changes, 8 gas, 6 deploy rehearsal) | 31 | all pass |
| BNB fork suites, on a copy of BNB Chain mainnet at the latest block (26 purchase, exits and real rule changes, 6 deploy rehearsal) | 32 | all pass |

In total: 245 unit, edge and vector tests, 17 invariants and 63 fork tests.

A mutation check plants one bug in a contract (for example, never reset the router allowance, or stop reading the token's pause state), runs the suite, and requires at least one test to fail. The Base and BNB sweeps plant their bugs in the chain vault sources. No full sweep has been run on `GiftEscrow.sol`. Its tests were checked another way: with the old stop behaviour put back, two targeted tests and one invariant fail; with the old creation check put back, two tests fail; and two extra probe invariants confirmed that the fuzz handler really reaches a stop that lands while a change waits.

The BNB coverage tool needs the compiler's minimal-IR mode, because the seven-argument `buyAndGift` is too deep without it. In that mode it reports four lines as not hit: three calls to the gas-floor check (`_requireRuleGas`) and the compliance read's static call. Tests that reach those paths run and pass, so this is most likely the tool's source mapping, but that is not proven.

### 6.2 What the fork suites run on

- Base: the real USDC, Aero's real router, pools and factory, the real B20 factory and Policy Registry precompiles, and the real launch stocks NVDAc, TSLAc and AAPLc. The suites include a payer delegated by EIP-7702 to MetaMask's real delegate, one delegated to OKX's real delegate, and a real Coinbase Smart Wallet created in the fork and signing through ERC-1271. They also change the real block list by impersonating its real admin inside the fork, to show a blocked recipient, a sender blocked after buying, and the vault itself blocked. The deploy rehearsal runs the deploy script on the fork with all ten launch stocks and checks each listed pool against the real factory. Base's token rules (Denim) need the base-forge build version 1.5.1, because the standard Foundry build does not apply them.
- BNB: the real BSC-USD, Binance's real trading contract, real Permit2, the nine real bStocks and their real compliance and pause contracts. The suite etches hostile code at the real trading contract's address and runs 13 hostile behaviours (every mode of the stand-in except the honest one). The two seizure modes fail inside the real bStock, which has no forced transfer today, so the vault's own seizure checks are proven by the unit suite and not by the fork. The suite also shows MetaMask's and OKX's real delegates accepted by Permit2 through ERC-1271. It changes the real compliance blocklist and pause state by impersonating their real operator accounts inside the fork. The suite needs real trading call data, which a helper script outside this repository fetches and passes in. Without it every fork test fails on purpose rather than being skipped.

### 6.3 Live simulations

Two scripts run the compiled vault against live mainnet state with `eth_simulateV1`, which executes a whole sequence in a simulated block and sends nothing. On Base the script deploys the vault, buys NVDAc with USDC through the real Aero pool, claims it with a memo, and passes 40 checks. On BNB it deploys the vault, runs a relayed Permit2 purchase of 1 BSC-USD of NVDAB through the real trading contract, claims it, and passes 33 checks. Both also compare every typed-data digest against an independent implementation (viem): 37 checks on Base and 36 on BNB all match.

Both runs were done before the last review fixes landed (a no-op `receive` and the stock-token recipient test on BNB, the receiver-policy check at creation on Base). Those fixes are covered by the unit, invariant and fork suites above. The simulations have not yet been re-run on the final bytecode, and the scripts are not part of this repository.

### 6.4 Gas, measured on real state

Execution gas, from the vault call on. A real transaction adds 21,000 and its call data, and on Base a data fee.

| Action | Base | BNB Chain |
|---|---|---|
| `buyAndGift`, by allowance | 638,507 | 707,582 |
| `buyAndGift`, relayed (signature path) | 670,990 as the first swap in a block, 572,183 after another swap | 744,815 |
| `claim` | 110,304 | 173,123 |
| `close` (three-slot drop) | 52,190 | 99,577 |
| `decline` | 51,965 | 107,038 |
| `takeBack` | 51,752 | 99,063 |
| `refund` | 52,225 | 99,562 |
| `buyAndGift` with all nine stocks owed | not measured | 789,777 |

### 6.5 Static analysis

Slither 0.11.6 and solhint 6.2.5 were run on all three contracts. Every slither result was read. None was a bug. They are guarded re-entrancy reports (the one shared guard covers them), time-window checks (which are the design), bounded token loops, capped assembly reads, and internal functions that only one chain uses. Slither cannot analyse three functions inside OpenZeppelin's EIP712 helper (a tool limit, the same on every project that uses it). Solhint reports no errors, only style and gas hints. The Base vault's runtime size is 22,901 bytes, 1,675 under the 24,576-byte limit.

### 6.6 What the tests do not cover

- The server, relayer, keeper and website for version 3. They do not exist yet, so every rule in 3b is untested.
- Rule V3-C42 has no test. It was checked by reading the source.
- No test makes an unrelated owed token's balance read revert, so the carve-out in V3-C39 is untested.
- BNB purchases against the real trading contract are proven for one stock and one amount only: NVDAB at 1 BSC-USD, replaying the call data of an earlier real purchase. Every other stock and larger amounts are unproven against the real contract. Moi has no route builder for vault call data yet. The hostile behaviours were run on stand-ins and with hostile code etched at the real trading contract's address.
- Base purchases were run in NVDAc, TSLAc and AAPLc only. The other seven launch stocks are listed and pool-checked by the deploy rehearsal, but no purchase has been run in them.
- No real wallet app signed anything. The delegated-wallet tests sign with test keys delegated to each vendor's real delegate contract. A Coinbase Smart Wallet that is not yet deployed cannot sign for USDC (USDC refuses the ERC-6492 wrapper).
- Anything an issuer does after the fork block: a pause, a seizure, a policy change, a multiplier change or new trading contract code.
- Mainnet gas prices and, on Base, the layer 1 data fee.
- The live simulations ran before the last fixes (section 6.3).

### 6.7 The self-audit

The three contracts were written to the rules in section 3, and then attacked by their own test suites, by mutation checks, and by one independent second pass that read the full diff against these rules and tried to find what the rules miss. That pass found three important issues and eight gaps in the rules:
- A key change scheduled before a stop could lift the stop a second after it landed. Fixed: the stop now cancels any waiting change, with new tests.
- No invariant campaign included `buyAndGift` on either chain, and static analysis had not been logged for the two chain vaults. Fixed: both chains now run purchases in their campaigns, and both were analysed.
- No typed-data vector covered the payment signatures on either chain. Fixed: both vector files carry them.
- A payer whose token rules let them send but not receive could make a gift whose four exits all revert (Base). Fixed: creation reads the receiver rule too (`SenderCannotReceive`).
- BNB had no `receive`, so a trading contract that pushes native coin to its caller would have reverted every purchase. Fixed.
- A BNB claim could be sent to any stock token that was not on the list. Fixed: recipients are refused by the chain's own stock test.
- Permit2 and 7702 delegated payers on BNB had no fork test. Fixed: both MetaMask and OKX delegates are tested against real Permit2.
- One gap was kept on purpose: a BNB purchase reads every owed token's balance (V3-C39), because the purchase protection outranks it.
- One gap was closed as a non-goal with the evidence written down (N15).

Four weak spots in the tests were fixed as well: two fork tests whose names promised more than they proved were renamed and commented, the BNB fork suite now fails when its inputs are missing instead of skipping 15 tests, and a test for a stop that lands while a change is waiting was added.

No outside audit firm has reviewed these contracts. Nothing in this document is an audit report.
