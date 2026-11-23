// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// GiftVault invariants. GiftVaultHandler runs random sequences of gifts, drops, claims, declines, closes, refunds,
// approver changes, pauses, stray deposits and rescues from three senders on two stand-in ASSET tokens; after every
// call each invariant below is checked against the vault's storage, the real token balances and the handler's own
// ledger. Rules: docs/security/threat-model.md section C, C1 to C6, C9, C11 and C17. Runs on base-std's Solidity
// reference mocks: FOUNDRY_PROFILE=unit.
// Does NOT cover: holder gates and hostile gate tokens, including reentry from one (C12, unit suite); issuer
// actions while gifts are open, such as a token pause, a block list entry, a seizure or a multiplier change (unit
// and fork suites; because nothing is seized here, the vault's balance must equal what it owes plus stray tokens
// exactly); delisting, the token list cap and ownership transfer; malformed or wrong-type signatures and replays
// across vaults or chains (unit suite); Denim token rules and Coinbase's real tokens (fork suites); gas; anywhere
// the Rust precompiles differ from these mocks.

import {BaseTest} from "base-std-test/lib/BaseTest.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftVault} from "../../src/GiftVault.sol";
import {GiftVaultHandler} from "./GiftVaultHandler.sol";

contract GiftVaultInvariantTest is BaseTest {
    /// @dev 15 Nov 2026, as in the unit suite.
    uint256 internal constant START = 1_794_700_000;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end (C7).
    uint64 internal constant SERVICE_END = 1_814_399_999;

    GiftVault internal vault;
    GiftVaultHandler internal handler;
    address internal issuer = makeAddr("issuer");
    address internal owner = makeAddr("owner");
    address[2] internal tokens;
    uint64 internal blockList;
    uint64 internal seizeList;

    function setUp() public override {
        super.setUp();
        assertFalse(livePrecompiles, "run with FOUNDRY_PROFILE=unit so base-std etches its mocks");
        vm.warp(START);

        vm.startPrank(issuer);
        blockList = StdPrecompiles.POLICY_REGISTRY.createPolicy(issuer, IPolicyRegistry.PolicyType.BLOCKLIST);
        seizeList = StdPrecompiles.POLICY_REGISTRY.createPolicy(issuer, IPolicyRegistry.PolicyType.BLOCKLIST);
        vm.stopPrank();
        tokens[0] = _createStock("moi-invariant-stock-a");
        tokens[1] = _createStock("moi-invariant-stock-b");

        uint256[4] memory approverPks = [uint256(0xA770), 0xA771, 0xA772, 0xA773];
        address[] memory listed = new address[](2);
        listed[0] = tokens[0];
        listed[1] = tokens[1];
        vault = new GiftVault(owner, vm.addr(approverPks[0]), SERVICE_END, listed);
        handler = new GiftVaultHandler(vault, tokens, issuer, owner, approverPks);

        bytes4[] memory selectors = new bytes4[](15);
        selectors[0] = GiftVaultHandler.createPersonalGift.selector;
        selectors[1] = GiftVaultHandler.createDrop.selector;
        selectors[2] = GiftVaultHandler.claim.selector;
        selectors[3] = GiftVaultHandler.claimSignedByWaitingOrReplacedApprover.selector;
        selectors[4] = GiftVaultHandler.decline.selector;
        selectors[5] = GiftVaultHandler.close.selector;
        selectors[6] = GiftVaultHandler.refund.selector;
        selectors[7] = GiftVaultHandler.scheduleApprover.selector;
        selectors[8] = GiftVaultHandler.cancelApproverChange.selector;
        selectors[9] = GiftVaultHandler.warpAroundApproverChange.selector;
        selectors[10] = GiftVaultHandler.warp.selector;
        selectors[11] = GiftVaultHandler.pause.selector;
        selectors[12] = GiftVaultHandler.unpause.selector;
        selectors[13] = GiftVaultHandler.sendStrayTokens.selector;
        selectors[14] = GiftVaultHandler.rescueSurplus.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// @dev Same shape as the unit suite's stand-in: one block list on every transfer scope, a separate
    ///      seize-exempt list, 8 decimals.
    function _createStock(bytes32 salt) internal returns (address token) {
        bytes[] memory initCalls = new bytes[](10);
        initCalls[0] = B20FactoryLib.encodeGrantRole(B20Constants.MINT_ROLE, issuer);
        initCalls[1] = B20FactoryLib.encodeGrantRole(B20Constants.PAUSE_ROLE, issuer);
        initCalls[2] = B20FactoryLib.encodeGrantRole(B20Constants.UNPAUSE_ROLE, issuer);
        initCalls[3] = B20FactoryLib.encodeGrantRole(B20Constants.OPERATOR_ROLE, issuer);
        initCalls[4] = B20FactoryLib.encodeGrantRole(B20Constants.SEIZE_ROLE, issuer);
        initCalls[5] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_SENDER_POLICY, blockList);
        initCalls[6] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_RECEIVER_POLICY, blockList);
        initCalls[7] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_EXECUTOR_POLICY, blockList);
        initCalls[8] = B20FactoryLib.encodeUpdatePolicy(B20Constants.MINT_RECEIVER_POLICY, blockList);
        initCalls[9] = B20FactoryLib.encodeUpdatePolicy(B20Constants.SEIZE_EXEMPT_POLICY, seizeList);
        bytes memory params = B20FactoryLib.encodeAssetCreateParams("Stand-in Stock", "TSTc", issuer, 8);
        vm.prank(issuer);
        token = StdPrecompiles.B20_FACTORY.createB20(IB20Factory.B20Variant.ASSET, salt, params, initCalls);
    }

    /// @notice (a) C1. Per token, the vault always holds at least what open gifts owe.
    function invariant_vaultHoldsAtLeastWhatItOwes() public view {
        for (uint256 t = 0; t < tokens.length; ++t) {
            assertGe(IB20(tokens[t]).balanceOf(address(vault)), vault.liabilities(tokens[t]), "vault holds less than it owes");
        }
    }

    /// @notice (b) C1. Per token, liabilities equal the unclaimed slots of open gifts, priced at each gift's raw
    ///         amount, both as the vault stores the gifts and as the handler's ledger has them.
    function invariant_liabilitiesEqualTheUnclaimedSlotsOfOpenGifts() public view {
        uint256 count = handler.giftCount();
        assertEq(vault.nextGiftId(), count + 1, "a gift exists that no handler call created");
        uint256[2] memory fromVault;
        uint256[2] memory fromLedger;
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            GiftVault.Gift memory gift = vault.getGift(giftId);
            GiftVaultHandler.Ghost memory g = handler.ghost(giftId);
            uint256 t = _tokenIndex(gift.token);
            if (gift.state == GiftVault.State.Open) {
                fromVault[t] += uint256(gift.slots - gift.claimed) * gift.amountPerSlot;
            }
            if (g.state == GiftVault.State.Open) {
                fromLedger[t] += uint256(g.slots - g.claimed) * g.amountPerSlot;
            }
        }
        for (uint256 t = 0; t < tokens.length; ++t) {
            assertEq(vault.liabilities(tokens[t]), fromVault[t], "liabilities differ from the open gifts in storage");
            assertEq(vault.liabilities(tokens[t]), fromLedger[t], "liabilities differ from the handler's ledger");
        }
    }

    /// @notice (c) C1, C4. Each gift took in exactly amountPerSlot * slots from its sender, has paid out at most
    ///         that, paid recipients exactly one slot each, and once ended has paid out exactly that.
    function invariant_noGiftPaysOutMoreThanItTookIn() public view {
        uint256 count = handler.giftCount();
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            GiftVault.Gift memory gift = vault.getGift(giftId);
            GiftVaultHandler.Ghost memory g = handler.ghost(giftId);
            assertEq(gift.token, g.token, "stored token differs");
            assertEq(gift.sender, g.sender, "stored sender differs");
            assertEq(gift.amountPerSlot, g.amountPerSlot, "stored amount differs");
            assertEq(gift.slots, g.slots, "stored slot count differs");

            uint256 total = g.amountPerSlot * g.slots;
            uint256 out = g.paidToRecipients + g.returnedToSender;
            assertEq(g.tokensIn, total, "gift was funded with something other than its total");
            assertLe(out, total, "gift paid out more than it took in");
            assertEq(g.paidToRecipients, uint256(gift.claimed) * gift.amountPerSlot, "recipients were not paid one slot each");
            if (gift.state != GiftVault.State.Open) {
                assertEq(out, total, "an ended gift left tokens in the vault");
            }
        }
    }

    /// @notice (d) C2, C9. No (gift, recipient) is ever paid twice, the vault's record matches every payment,
    ///         and no slot ever went to zero, the vault or a live B20 token.
    function invariant_noRecipientIsPaidTwiceForOneGift() public view {
        uint256 payouts = handler.payoutCount();
        for (uint256 i = 0; i < payouts; ++i) {
            GiftVaultHandler.Payout memory p = handler.payoutAt(i);
            assertEq(handler.timesPaid(p.giftId, p.recipient), 1, "a recipient was paid twice for one gift");
            assertTrue(vault.hasClaimed(p.giftId, p.recipient), "a paid recipient is not recorded as claimed");
        }

        address[4] memory refused = [address(0), address(vault), tokens[0], tokens[1]];
        uint256 count = handler.giftCount();
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            GiftVault.Gift memory gift = vault.getGift(giftId);
            assertEq(handler.payoutsOf(giftId), gift.claimed, "claimed count differs from payments made");
            assertLe(gift.claimed, gift.slots, "more slots claimed than exist");
            for (uint256 r = 0; r < handler.FIXED_RECIPIENTS(); ++r) {
                address recipient = handler.fixedRecipientAt(r);
                assertEq(
                    vault.hasClaimed(giftId, recipient),
                    handler.timesPaid(giftId, recipient) == 1,
                    "claim record differs from payments"
                );
            }
            for (uint256 r = 0; r < refused.length; ++r) {
                assertFalse(vault.hasClaimed(giftId, refused[r]), "a refused address holds a claim record");
                assertEq(handler.timesPaid(giftId, refused[r]), 0, "a refused address was paid");
            }
        }
    }

    /// @notice (e) C3. Every gift is Open or in exactly the final state its ending gave it; the vault never moves
    ///         a gift back to Open, never to a second final state, and never pays from an ended gift.
    function invariant_aGiftLeavesOpenOnceAndNeverReturns() public view {
        assertEq(handler.paymentsAfterEnd(), 0, "a gift paid out after it ended");
        uint256 count = handler.giftCount();
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            GiftVault.Gift memory gift = vault.getGift(giftId);
            GiftVaultHandler.Ghost memory g = handler.ghost(giftId);
            assertTrue(g.state != GiftVault.State.None, "ledger lost a gift");
            assertEq(uint8(gift.state), uint8(g.state), "vault state differs from the one its ending gave it");
            if (gift.state == GiftVault.State.Open) {
                assertLt(gift.claimed, gift.slots, "an open gift has no slot left");
                assertEq(vault.slotsLeft(giftId), gift.slots - gift.claimed, "slotsLeft differs on an open gift");
            } else {
                assertEq(vault.slotsLeft(giftId), 0, "an ended gift still shows slots");
            }
            if (gift.state == GiftVault.State.Claimed) assertEq(gift.claimed, gift.slots, "claimed out early");
            if (gift.state == GiftVault.State.Declined) assertEq(gift.slots, 1, "a drop was declined");
            if (gift.state == GiftVault.State.Closed) assertGe(gift.slots, 2, "a personal gift was closed");
        }
    }

    /// @notice (f) C1, C5. rescueSurplus only ever took stray tokens: never more than was sent in by mistake, and
    ///         the vault's balance is exactly what gifts owe plus the stray tokens not yet rescued.
    function invariant_rescueNeverTookTokensAGiftOwed() public view {
        assertEq(handler.rescueFaults(), 0, handler.firstRescueFault());
        for (uint256 t = 0; t < tokens.length; ++t) {
            uint256 stray = handler.strayIn(tokens[t]);
            uint256 rescued = handler.rescuedOut(tokens[t]);
            assertLe(rescued, stray, "rescue took more than the stray tokens");
            assertEq(
                IB20(tokens[t]).balanceOf(address(vault)),
                vault.liabilities(tokens[t]) + stray - rescued,
                "balance is not liabilities plus unrescued stray tokens"
            );
        }
    }

    /// @notice (g) C6, C11, C17. approver() is never zero, it and pendingApprover() always match the schedule the
    ///         owner set (so a new approver never takes effect before its 48 hours), and no claim approved by a
    ///         waiting or replaced approver ever paid.
    function invariant_approverIsNeverZeroAndNeverChangesEarly() public view {
        assertTrue(vault.approver() != address(0), "approver is zero");
        assertEq(handler.approverMismatches(), 0, handler.firstApproverMismatch());
        assertEq(handler.earlyOrReplacedApprovalsPaid(), 0, "a waiting or replaced approver's approval paid");
    }

    /// @notice C3, C5, C11. Every call got the answer the rules predict: success, or the exact refusal the vault
    ///         checks first, and every token movement matched on both sides.
    function invariant_everyCallGetsTheAnswerTheRulesPredict() public view {
        assertEq(handler.unexpectedOutcomes(), 0, handler.firstUnexpected());
        assertEq(handler.measurementFaults(), 0, handler.firstMeasurementFault());
    }

    function _tokenIndex(address token) internal view returns (uint256) {
        if (token == tokens[0]) return 0;
        assertEq(token, tokens[1], "gift holds a token that was never listed");
        return 1;
    }
}
