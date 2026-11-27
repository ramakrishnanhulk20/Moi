// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Edge tests for BStockGiftVault: a trading contract that turns hostile in each way listed in the work order, token
// rules that answer badly or refuse (V3-C35 to V3-C37), a caller that leaves too little gas for a rule read, the
// addresses a purchase may call (V3-C79), trailing call data (V3-C33) and the gas of a purchase with a full token list.
// Not covered here: the real trading contract, real Permit2 and real bStocks, whose behaviour the stand-ins only
// model (fork suite); a token that lies about its own balance; and solvency over random call sequences (the
// invariant suites).

import {VmSafe} from "forge-std/Vm.sol";
import {console} from "forge-std/console.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {BStockGiftVault} from "../../src/BStockGiftVault.sol";
import {BStockCompliance, BStockPause, BStockStandIn, HostileTrader} from "./StandIns.sol";
import {BStockVaultSetup} from "./BStockVaultSetup.sol";

contract BStockGiftVaultEdgesTest is BStockVaultSetup {
    function _hostile(HostileTrader.Mode mode) internal returns (Purchase memory p, uint256 payerBefore) {
        trader.setMode(mode);
        trader.setOther(address(otherStock));
        p = _purchase(1, STOCK_OUT);
        payerBefore = usdt.balanceOf(payer);
    }

    function _assertPayerKeptEverything(uint256 payerBefore) internal view {
        assertEq(usdt.balanceOf(payer), payerBefore, "the payer keeps all their USDT when the buy fails");
        assertEq(stock.balanceOf(address(vault)), HELD, "the vault holds only what it held before");
        _assertOthersSafe();
    }

    // A hostile trading contract (V3-C18 to V3-C21)

    function test_trader_thatRevertsRevertsTheBuy() public {
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.Revert);
        vm.expectRevert(BStockGiftVault.TradeFailed.selector);
        _send(p, payer);
        _assertPayerKeptEverything(payerBefore);
    }

    function test_trader_thatTakesTheMoneyAndDeliversNothing() public {
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.TakeAll);
        vm.expectRevert(BStockGiftVault.StockShort.selector);
        _send(p, payer);
        _assertPayerKeptEverything(payerBefore);
    }

    function test_trader_thatUnderDelivers() public {
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.UnderDeliver);
        vm.expectRevert(BStockGiftVault.StockShort.selector);
        _send(p, payer);
        _assertPayerKeptEverything(payerBefore);
    }

    function test_trader_thatDeliversTheWrongToken() public {
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.WrongToken);
        vm.expectRevert(BStockGiftVault.StockShort.selector);
        _send(p, payer);
        _assertPayerKeptEverything(payerBefore);
    }

    /// @dev V3-C19: a partial fill that still meets the minimum goes through, and the unspent USDT goes back to the
    ///      payer in the same call. The stray USDT the vault held before is never paid out, and GiftBought logs only
    ///      what was spent.
    function test_trader_thatLeavesUsdtInTheVault_unspentGoesBackToThePayer() public {
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.LeaveUsdt);
        uint256 expectedId = vault.nextGiftId();
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftBought(expectedId, payer, AMOUNT_IN / 2, STOCK_OUT, 0);
        uint256 giftId = _send(p, payer);
        assertEq(usdt.balanceOf(payer), payerBefore - AMOUNT_IN / 2, "the payer paid only what was spent");
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT);
        _assertOthersSafe();
    }

    function test_trader_thatPullsMoreThanTheAllowanceGetsNoMore() public {
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.PullMore);
        _send(p, payer);
        assertFalse(trader.overPullWorked(), "the pull above the exact allowance failed inside USDT");
        assertEq(trader.allowanceSeen(), AMOUNT_IN);
        assertEq(usdt.balanceOf(payer), payerBefore - AMOUNT_IN);
        _assertOthersSafe();
    }

    function test_trader_thatPullsAnotherListedTokenGetsNothing() public {
        (Purchase memory p,) = _hostile(HostileTrader.Mode.PullOther);
        _send(p, payer);
        assertFalse(trader.otherPullWorked(), "the vault never approved any token but USDT");
        _assertOthersSafe();
    }

    /// @dev Only an issuer-level power could move another listed token; even that cannot pass as a purchase.
    function test_trader_thatSeizesAnotherListedTokenRevertsTheBuy() public {
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.SeizeOther);
        vm.expectRevert(abi.encodeWithSelector(BStockGiftVault.OtherTokenMoved.selector, address(otherStock)));
        _send(p, payer);
        _assertPayerKeptEverything(payerBefore);
    }

    /// @dev V3-C21: a delisted token that an open gift still holds is watched just the same.
    function test_trader_thatSeizesADelistedButOwedTokenRevertsTheBuy() public {
        vm.prank(owner);
        vault.delistToken(address(otherStock));
        assertGt(vault.liabilities(address(otherStock)), 0, "an open gift is still owed the delisted token");
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.SeizeOther);
        vm.expectRevert(abi.encodeWithSelector(BStockGiftVault.OtherTokenMoved.selector, address(otherStock)));
        _send(p, payer);
        _assertPayerKeptEverything(payerBefore);
    }

    /// @dev V3-C19: more USDT coming back than the payer paid in is no honest trade, and cannot be logged as a
    ///      negative spend.
    function test_trader_thatSendsBackMoreUsdtThanItTookRevertsTheBuy() public {
        usdt.mint(TRADER, 1);
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.ReturnExtra);
        vm.expectRevert(BStockGiftVault.UsdtNotRestored.selector);
        _send(p, payer);
        _assertPayerKeptEverything(payerBefore);
    }

    /// @dev V3-C34: a trading contract that pushes native coin to its caller after the trade, and fails if the caller
    ///      refuses it, cannot stop a purchase. The coin is owed to no gift, and rescueSurplus sends it out.
    function test_trader_thatPushesNativeCoinToTheVault_buyStillLands() public {
        vm.deal(TRADER, 1 ether);
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.PushNative);
        uint256 giftId = _send(p, payer);
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT);
        assertEq(usdt.balanceOf(payer), payerBefore - AMOUNT_IN);
        assertEq(address(vault).balance, 1 ether, "the pushed coin sits in the vault");
        _assertOthersSafe();

        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.SurplusRescued(address(0), owner, 1 ether);
        vm.prank(owner);
        vault.rescueSurplus(address(0), owner);
        assertEq(owner.balance, 1 ether);
        assertEq(address(vault).balance, 0);
        _assertOthersSafe();
    }

    function test_trader_thatSeizesTheGiftsOwnStockRevertsTheBuy() public {
        (Purchase memory p, uint256 payerBefore) = _hostile(HostileTrader.Mode.SeizeStock);
        vm.expectRevert(BStockGiftVault.StockShort.selector);
        _send(p, payer);
        _assertPayerKeptEverything(payerBefore);
    }

    /// @dev V3-C4: a valid claim, a valid refund and a second purchase, tried from inside the trade, all meet the
    ///      shared guard. Run afterwards from outside, the claim and refund go through, so they were real.
    function test_trader_thatReentersBuyClaimAndRefund_findsEveryDoorShut() public {
        uint256 expiringKey = _nextKey();
        stock.mint(holder, 1e18);
        vm.prank(holder);
        stock.approve(address(vault), 1e18);
        GiftEscrow.GiftTerms memory t = _termsFor(address(stock), 1, expiringKey);
        t.expiry = uint64(block.timestamp) + 1 hours;
        bytes memory proof = _sign(expiringKey, vault.keyProofDigest(holder));
        vm.prank(holder);
        uint256 expiring = vault.createGift(t, "", proof, 1e18);
        vm.warp(t.expiry);

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(heldGift, heldGiftKey, stranger);
        bytes memory claimCall = abi.encodeCall(vault.claim, (heldGift, stranger, keySig, approval, deadline));
        bytes memory refundCall = abi.encodeCall(vault.refund, (expiring));
        (Purchase memory p,) = _hostile(HostileTrader.Mode.Reenter);
        trader.arm(_buyCall(p), claimCall, refundCall);

        uint256 giftId = _send(p, payer);

        bytes4 shut = ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector;
        assertEq(trader.buyAnswer(), shut);
        assertEq(trader.claimAnswer(), shut);
        assertEq(trader.refundAnswer(), shut);
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT);

        (bool claimed,) = address(vault).call(claimCall);
        (bool refunded,) = address(vault).call(refundCall);
        assertTrue(claimed && refunded, "both calls were valid outside the purchase");
        assertEq(stock.balanceOf(stranger), HELD);
        assertEq(stock.balanceOf(holder), 1e18);
    }

    function test_trader_thatReturns400KbCostsTheVaultNothing() public {
        (Purchase memory p,) = _hostile(HostileTrader.Mode.ReturnBomb);
        vm.prank(payer);
        uint256 gasBefore = gasleft();
        uint256 giftId = vault.buyAndGift{gas: 2_000_000}(p.t, p.note, p.keyProof, p.b, p.route, p.payment, p.serverOk);
        uint256 used = gasBefore - gasleft();
        console.log("gas for a purchase whose trading contract returns 400 KB", used);
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT);
        _assertOthersSafe();
    }

    /// @dev V3-C19: if the pull ever arrived short, the trade could only be paid from USDT the vault already held,
    ///      and the balance check refuses that. The real BSC-USD takes no fee; the switch exists for this test.
    function test_usdtArrivingShortCannotBeToppedUpFromStrayUsdt() public {
        usdt.setFeeOn(true);
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 payerBefore = usdt.balanceOf(payer);
        vm.expectRevert(BStockGiftVault.UsdtNotRestored.selector);
        _send(p, payer);
        assertEq(usdt.balanceOf(payer), payerBefore);
        assertEq(usdt.balanceOf(address(vault)), STRAY_USDT);
    }

    // Token rules (V3-C35 to V3-C37)

    function _fourGifts() internal returns (uint256 declined, uint256 declineKey, uint256 taken, uint256 drop, uint256 later) {
        Purchase memory p = _purchase(1, STOCK_OUT);
        declined = _send(p, payer);
        declineKey = p.keyPk;
        taken = _send(_purchase(1, STOCK_OUT), payer);
        drop = _send(_purchase(3, 3 * STOCK_OUT), payer);
        later = _send(_purchase(1, STOCK_OUT), payer);
    }

    /// @dev V3-C35 and V3-C7. A blocked sender stops the claim at the vault. The four exits carry no check of their
    ///      own: while the block lasts the token's own receiver check refuses the payout (non-goal N1), and once the
    ///      issuer lifts it each exit pays.
    function test_C35_blockedSenderStopsTheClaim_exitsAddNoRefusalOfTheirOwn() public {
        (uint256 declined, uint256 declineKey, uint256 taken, uint256 drop, uint256 later) = _fourGifts();
        compliance.setBlocked(address(stock), payer, true);

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(declined, declineKey, friend);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        vault.claim(declined, friend, keySig, approval, deadline);

        bytes memory declineSig = _sign(declineKey, vault.declineDigest(declined));
        vm.expectRevert(BStockCompliance.UserBlocked.selector);
        vault.decline(declined, declineSig);
        vm.startPrank(payer);
        vm.expectRevert(BStockCompliance.UserBlocked.selector);
        vault.takeBack(taken);
        vm.expectRevert(BStockCompliance.UserBlocked.selector);
        vault.close(drop);
        vm.stopPrank();

        compliance.setBlocked(address(stock), payer, false);
        vault.decline(declined, declineSig);
        vm.startPrank(payer);
        vault.takeBack(taken);
        vault.close(drop);
        vm.stopPrank();

        compliance.setBlocked(address(stock), payer, true);
        vm.warp(vault.getGift(later).expiry);
        vm.expectRevert(BStockCompliance.UserBlocked.selector);
        vault.refund(later);
        compliance.setBlocked(address(stock), payer, false);
        vault.refund(later);
        assertEq(stock.balanceOf(payer), 6 * STOCK_OUT, "every exit paid the payer once the issuer allowed it");
        assertEq(vault.liabilities(address(stock)), HELD);
    }

    /// @dev V3-C35, fail closed: when the vault cannot read the sender's standing (here the check now costs more
    ///      than RULE_READ_GAS), the claim is refused, while every exit, which never reads it, still pays.
    function test_C35_unreadableSenderStandingStopsTheClaim_exitsStillPay() public {
        (uint256 declined, uint256 declineKey, uint256 taken, uint256 drop, uint256 later) = _fourGifts();
        compliance.setExtraWork(payer, 150_000);

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(declined, declineKey, friend);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        vault.claim(declined, friend, keySig, approval, deadline);

        vault.decline(declined, _sign(declineKey, vault.declineDigest(declined)));
        vm.startPrank(payer);
        vault.takeBack(taken);
        vault.close(drop);
        vm.stopPrank();
        vm.warp(vault.getGift(later).expiry);
        vault.refund(later);
        assertEq(stock.balanceOf(payer), 6 * STOCK_OUT);
        assertEq(vault.liabilities(address(stock)), HELD);
    }

    /// @dev V3-C35: any answer from the token's compliance getter other than a clean address with code, and a
    ///      compliance check that reverts with a large payload, refuse the claim. The honest answer then pays.
    function test_C35_everyBadComplianceAnswerRefusesTheClaim() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 giftId = _send(p, payer);
        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, friend);

        for (uint8 a = uint8(BStockStandIn.Answer.Revert); a <= uint8(BStockStandIn.Answer.BurnGas); ++a) {
            stock.setComplianceAnswer(BStockStandIn.Answer(a));
            vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
            vault.claim(giftId, friend, keySig, approval, deadline);
        }
        stock.setComplianceAnswer(BStockStandIn.Answer.Honest);
        compliance.setRevertBomb(payer, true);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        vault.claim(giftId, friend, keySig, approval, deadline);

        compliance.setRevertBomb(payer, false);
        vault.claim(giftId, friend, keySig, approval, deadline);
        assertEq(stock.balanceOf(friend), STOCK_OUT);
    }

    function _createArgs() internal returns (GiftEscrow.GiftTerms memory t, bytes memory proof) {
        uint256 keyPk = _nextKey();
        t = _termsFor(address(stock), 1, keyPk);
        proof = _sign(keyPk, vault.keyProofDigest(holder));
        stock.mint(holder, 1e18);
        vm.prank(holder);
        stock.approve(address(vault), 1e18);
    }

    /// @dev V3-C35 and V3-C36 through GiftEscrow's creation check: a buyer the token already refuses never holds
    ///      the stock, so only the vault can stop them making a gift that no claim or exit could ever pay.
    function test_C35_blockedPayerCannotBuy_blockedHolderCannotGift() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 payerBefore = usdt.balanceOf(payer);
        compliance.setBlocked(address(stock), payer, true);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        _send(p, payer);
        assertEq(usdt.balanceOf(payer), payerBefore);

        p.payment = abi.encode(uint256(3), new bytes(65));
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        _send(p, relayer);

        (GiftEscrow.GiftTerms memory t, bytes memory proof) = _createArgs();
        compliance.setBlocked(address(stock), holder, true);
        vm.prank(holder);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        vault.createGift(t, "", proof, 1e18);

        compliance.setBlocked(address(stock), payer, false);
        p.payment = "";
        _send(p, payer);
    }

    /// @dev V3-C36 on both creation paths: the vault blocked by the token's rules, or the token paused.
    function test_C36_vaultBlockedOrTokenPausedRefusesBothCreationPaths() public {
        (GiftEscrow.GiftTerms memory t, bytes memory proof) = _createArgs();
        Purchase memory p = _purchase(1, STOCK_OUT);

        compliance.setBlocked(address(stock), address(vault), true);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        _send(p, payer);
        vm.prank(holder);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        vault.createGift(t, "", proof, 1e18);

        compliance.setBlocked(address(stock), address(vault), false);
        pause.setPaused(address(stock), true);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        _send(p, payer);
        vm.prank(holder);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        vault.createGift(t, "", proof, 1e18);

        pause.setPaused(address(stock), false);
        _send(p, payer);
        vm.prank(holder);
        vault.createGift(t, "", proof, 1e18);
    }

    /// @dev V3-C36, fail closed: a pause getter or pause contract that answers badly counts as paused.
    function test_C36_everyBadPauseAnswerRefusesCreation() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        for (uint8 a = uint8(BStockStandIn.Answer.Revert); a <= uint8(BStockStandIn.Answer.BurnGas); ++a) {
            stock.setPauseAnswer(BStockStandIn.Answer(a));
            vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
            _send(p, payer);
        }
        stock.setPauseAnswer(BStockStandIn.Answer.Honest);
        for (uint8 a = uint8(BStockPause.Answer.Revert); a <= uint8(BStockPause.Answer.Short); ++a) {
            pause.setAnswer(BStockPause.Answer(a));
            vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
            _send(p, payer);
        }
        pause.setAnswer(BStockPause.Answer.Honest);
        _send(p, payer);
    }

    /// @dev V3-C37: a listed token whose compliance getter stops answering is no longer a stock the vault
    ///      understands, so creation fails closed.
    function test_C37_listedTokenWhoseRulesCannotBeReadRefusesCreation() public {
        stock.setComplianceAnswer(BStockStandIn.Answer.Wallet);
        Purchase memory p = _purchase(1, STOCK_OUT);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        _send(p, payer);
    }

    /// @dev Calls `data` from `caller` at every gas limit from 30,000 up, 1,000 at a time, until it goes through.
    ///      No attempt may fail with any of `refusals`. Returns how many attempts were refused RuleGasTooLow.
    function _sweepGas(address caller, bytes memory data, bytes4[] memory refusals) internal returns (uint256 starved) {
        for (uint256 gasGiven = 30_000; gasGiven <= 2_000_000; gasGiven += 1_000) {
            vm.prank(caller);
            (bool ok, bytes memory answer) = address(vault).call{gas: gasGiven}(data);
            if (ok) return starved;
            bytes4 code = answer.length >= 4 ? bytes4(answer) : bytes4(0);
            if (code == BStockGiftVault.RuleGasTooLow.selector) ++starved;
            for (uint256 i = 0; i < refusals.length; ++i) {
                assertTrue(code != refusals[i], "a starved rule read passed itself off as a refusal");
            }
        }
        revert("the call never went through");
    }

    /// @dev Every compliance judgement here burns 60,000 gas: inside the 100,000 cap it passes, but a read handed
    ///      less would fail and look like a refusal. At every gas limit below what each call needs, a purchase (which
    ///      reads the compliance getter, the compliance check and the pause check) and a claim are refused with
    ///      RuleGasTooLow or run out, never with a rule refusal. With enough gas both go through.
    function test_ruleReads_starvedCallerGetsRuleGasTooLow_neverARefusal() public {
        compliance.setExtraWork(payer, 60_000);
        compliance.setExtraWork(address(vault), 60_000);
        Purchase memory p = _purchase(1, STOCK_OUT);
        bytes4[] memory refusals = new bytes4[](3);
        refusals[0] = GiftEscrow.NotStockToken.selector;
        refusals[1] = GiftEscrow.VaultCannotHoldAndSend.selector;
        refusals[2] = GiftEscrow.SenderNotAllowed.selector;

        uint256 giftId = vault.nextGiftId();
        assertGt(_sweepGas(payer, _buyCall(p), refusals), 0, "some purchase attempts were starved");
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT, "the purchase went through with enough gas");

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, friend);
        bytes memory claimCall = abi.encodeCall(vault.claim, (giftId, friend, keySig, approval, deadline));
        assertGt(_sweepGas(stranger, claimCall, refusals), 0, "some claim attempts were starved");
        assertEq(stock.balanceOf(friend), STOCK_OUT, "the claim paid with enough gas");
        _assertOthersSafe();
    }

    // What a purchase may call, trailing bytes, gas

    function _allowedTarget(address target) internal view returns (bool) {
        return target == USDT || target == TRADER || target == PERMIT2 || target == address(stock)
            || target == address(otherStock) || target == address(compliance) || target == address(pause)
            || target == address(vault) || target == address(1);
    }

    /// @dev V3-C79: every call the vault makes during a relayed purchase with a remainder goes to USDT, the trading
    ///      contract, Permit2, a listed token, the rules those tokens name, itself or the signature precompile;
    ///      only the first four are ever called with power to change state, and the trading contract gets exactly
    ///      the bytes serverOk bound.
    function test_C79_aPurchaseCallsOnlyFixedAddressesAndListedTokens() public {
        Purchase memory p = _purchase(3, 10);
        p.payment = abi.encode(uint256(5), new bytes(65));
        vm.startStateDiffRecording();
        _send(p, relayer);
        VmSafe.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();

        uint256 tradeCalls;
        for (uint256 i = 0; i < accesses.length; ++i) {
            VmSafe.AccountAccess memory a = accesses[i];
            if (a.accessor != address(vault)) continue;
            VmSafe.AccountAccessKind kind = a.kind;
            assertTrue(
                kind != VmSafe.AccountAccessKind.DelegateCall && kind != VmSafe.AccountAccessKind.CallCode
                    && kind != VmSafe.AccountAccessKind.Create && kind != VmSafe.AccountAccessKind.SelfDestruct,
                "no delegate call, creation or self-destruct"
            );
            if (kind == VmSafe.AccountAccessKind.StaticCall) {
                assertTrue(_allowedTarget(a.account), "read from an address outside the allowed set");
            } else if (kind == VmSafe.AccountAccessKind.Call) {
                assertTrue(
                    a.account == USDT || a.account == TRADER || a.account == PERMIT2 || a.account == address(stock),
                    "state-changing call outside the allowed set"
                );
                if (a.account == TRADER) {
                    tradeCalls += 1;
                    assertEq(a.data, p.route);
                }
            }
        }
        assertEq(tradeCalls, 1);
    }

    /// @dev V3-C33: suffix bytes after the arguments change nothing, on both purchase paths and on claim.
    function test_C33_trailingBytesChangeNothing() public {
        bytes memory suffix = hex"62635f6d6f69000b0080218021802180218021802180218021";
        Purchase memory p = _purchase(1, STOCK_OUT);
        vm.prank(payer);
        (bool ok, bytes memory answer) = address(vault).call(abi.encodePacked(_buyCall(p), suffix));
        assertTrue(ok);
        uint256 giftId = abi.decode(answer, (uint256));
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT);

        Purchase memory relayed = _purchase(1, STOCK_OUT);
        relayed.payment = abi.encode(uint256(9), new bytes(65));
        vm.prank(relayer);
        (ok, answer) = address(vault).call(abi.encodePacked(_buyCall(relayed), suffix));
        assertTrue(ok);
        assertEq(vault.getGift(abi.decode(answer, (uint256))).sender, payer);
        assertEq(permit2.nonce(), 9);

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, friend);
        (ok,) = address(vault).call(
            abi.encodePacked(abi.encodeCall(vault.claim, (giftId, friend, keySig, approval, deadline)), suffix)
        );
        assertTrue(ok);
        assertEq(stock.balanceOf(friend), STOCK_OUT);
    }

    /// @dev V3-C8 and the 6d loop rule: with all 32 tokens listed and an open gift in each, a purchase still reads
    ///      every owed balance twice and stays far below a block. The stand-ins are plain tokens; a real bStock read
    ///      goes through a beacon proxy and costs more, which the fork suite measures.
    function test_buyWithEveryTokenOwed_staysFarBelowABlock() public {
        uint256 listed = vault.listedTokens().length;
        uint256 max = vault.MAX_TOKENS();
        for (uint256 i = listed; i < max; ++i) {
            BStockStandIn filler = new BStockStandIn("Filler", "FIL", address(compliance), address(pause));
            vm.prank(owner);
            vault.listToken(address(filler));
            filler.mint(holder, 1e18);
            vm.prank(holder);
            filler.approve(address(vault), 1e18);
            _createFrom(holder, address(filler), 1, 1e18, _nextKey());
        }
        BStockStandIn extra = new BStockStandIn("Extra", "EXT", address(compliance), address(pause));
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.TooManyTokens.selector);
        vault.listToken(address(extra));

        Purchase memory p = _purchase(1, STOCK_OUT);
        vm.prank(payer);
        uint256 gasBefore = gasleft();
        vault.buyAndGift(p.t, p.note, p.keyProof, p.b, p.route, p.payment, p.serverOk);
        uint256 used = gasBefore - gasleft();
        console.log("gas for a purchase with 32 owed tokens", used);
        assertLt(used, 1_500_000);
    }
}
