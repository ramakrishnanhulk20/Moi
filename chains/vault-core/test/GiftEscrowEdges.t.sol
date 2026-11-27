// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// GiftEscrow edge cases: exact time boundaries, races between a claim and every exit, the approver stop and its
// lifting (with a change waiting or scheduled after it), a blocked sender, a sender who can no longer receive,
// tokens that take a fee or over-deliver, hostile gate tokens, Moi's 29-byte Builder
// Code suffix, re-entry from a token, signature replay across vaults and chains, and fuzzed money math.
// Does NOT cover: either chain's real token rules or real tokens (the chain projects' fork suites); buyAndGift;
// a gate token that answers with a large but false balance, which passes by design (V3-C23: the server shows a
// drop as holders-only only for gate tokens on Moi's own list); gas on a real chain; anything off chain.

import {Vm} from "forge-std/Vm.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {GiftEscrow} from "../src/GiftEscrow.sol";
import {EscrowSetup} from "./support/EscrowSetup.sol";
import {TestEscrow} from "./support/TestEscrow.sol";
import {BonusToken, FeeToken, HostileGate, ReentrantToken} from "./support/Tokens.sol";

contract GiftEscrowEdgesTest is EscrowSetup {
    /// @dev Moi's Builder Code suffix, appended to every Base transaction Moi sends or hands out (V3-C33).
    bytes internal constant SUFFIX = hex"62635f703231616d6d317a0b0080218021802180218021802180218021";

    // ---------------------------------------------------------------- one clock (V3-C9)

    function test_claim_oneSecondBeforeExpiryPasses_atExpiryFails() public {
        (uint256 giftId, uint256 keyPk) = _drop(2);
        uint64 expiry = escrow.getGift(giftId).expiry;
        vm.warp(expiry - 1);
        _claim(giftId, keyPk, friend);
        vm.warp(expiry);
        vm.expectRevert(GiftEscrow.GiftExpired.selector);
        this.claimFor(giftId, keyPk, stranger);
    }

    function test_refund_atExpiryPasses_oneSecondBeforeFails() public {
        (uint256 giftId,) = _personal();
        uint64 expiry = escrow.getGift(giftId).expiry;
        vm.warp(expiry - 1);
        vm.expectRevert(GiftEscrow.GiftNotExpired.selector);
        escrow.refund(giftId);
        vm.warp(expiry);
        escrow.refund(giftId);
        assertEq(stock.balanceOf(sender), FUNDING);
    }

    function test_opensAt_oneSecondBeforeFails_atOpensAtPasses() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.opensAt = uint64(block.timestamp) + 3 days;
        t.expiry = t.opensAt + 1 days;
        uint256 giftId = _create(sender, t, "", keyPk, AMOUNT);
        vm.warp(t.opensAt - 1);
        vm.expectRevert(GiftEscrow.NotOpenYet.selector);
        this.claimFor(giftId, keyPk, friend);
        vm.warp(t.opensAt);
        _claim(giftId, keyPk, friend);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    function testFuzz_atAnySecondExactlyOneOfClaimAndRefundWorks(uint256 offset) public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        uint64 expiry = escrow.getGift(giftId).expiry;
        uint256 when = bound(offset, block.timestamp, uint256(expiry) + 30 days);
        vm.warp(when);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);

        uint256 snap = vm.snapshotState();
        bool claimed;
        try escrow.claim(giftId, friend, keySig, approval, deadline) {
            claimed = true;
        } catch {}
        vm.revertToState(snap);
        bool refunded;
        try escrow.refund(giftId) {
            refunded = true;
        } catch {}
        assertTrue(claimed != refunded, "exactly one of claim and refund works at any second");
        assertEq(claimed, when < expiry);
    }

    function test_blockNumbersNeverCount_onlySeconds() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.opensAt = uint64(block.timestamp) + 1 hours;
        t.expiry = t.opensAt + 1 days;
        uint256 giftId = _create(sender, t, "", keyPk, AMOUNT);
        vm.roll(block.number + 1_000_000);
        vm.expectRevert(GiftEscrow.NotOpenYet.selector);
        this.claimFor(giftId, keyPk, friend);
        vm.expectRevert(GiftEscrow.GiftNotExpired.selector);
        escrow.refund(giftId);
        vm.warp(t.opensAt);
        _claim(giftId, keyPk, friend);
    }

    // ---------------------------------------------------------------- one ending per gift (V3-C5)

    function test_takeBackRacingClaim_claimMinedFirst() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        _claim(giftId, keyPk, friend);
        vm.prank(sender);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.takeBack(giftId);
        assertEq(stock.balanceOf(friend), AMOUNT);
        assertEq(stock.balanceOf(sender), FUNDING - AMOUNT);
    }

    function test_takeBackRacingClaim_takeBackMinedFirst() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        vm.prank(sender);
        escrow.takeBack(giftId);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        this.claimFor(giftId, keyPk, friend);
        assertEq(stock.balanceOf(friend), 0);
        assertEq(stock.balanceOf(sender), FUNDING);
    }

    function test_claimRacingDecline_eitherOrder() public {
        (uint256 a, uint256 keyA) = _personal();
        _claim(a, keyA, friend);
        bytes memory declineA = _declineSig(keyA, a);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.decline(a, declineA);

        (uint256 b, uint256 keyB) = _personal();
        escrow.decline(b, _declineSig(keyB, b));
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        this.claimFor(b, keyB, friend);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    function test_claimRacingClose_eitherOrder() public {
        (uint256 a, uint256 keyA) = _drop(2);
        _claim(a, keyA, friend);
        _claim(a, keyA, stranger);
        vm.prank(sender);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.close(a);

        (uint256 b, uint256 keyB) = _drop(2);
        vm.prank(sender);
        escrow.close(b);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        this.claimFor(b, keyB, friend);
    }

    function test_refundEndsAGiftForGood() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        vm.warp(escrow.getGift(giftId).expiry);
        escrow.refund(giftId);
        bytes memory declineSig = _declineSig(keyPk, giftId);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.decline(giftId, declineSig);
        vm.prank(sender);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.takeBack(giftId);
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.Refunded));
    }

    // ---------------------------------------------------------------- the approver stop (V3-C80, V3-C13)

    function test_stopApprover_blocksClaimAndNothingElse() public {
        (uint256 personalA, uint256 keyA) = _personal();
        (uint256 personalB,) = _personal();
        (uint256 drop, uint256 dropKey) = _drop(3);
        (uint256 expiring,) = _personal();
        _claim(drop, dropKey, friend);
        uint256 vaultBefore = stock.balanceOf(address(escrow));

        vm.prank(owner);
        escrow.stopApprover();
        assertEq(stock.balanceOf(address(escrow)), vaultBefore, "the stop moved a token");

        vm.expectRevert(GiftEscrow.ApproverStopped.selector);
        this.claimFor(drop, dropKey, stranger);

        escrow.decline(personalA, _declineSig(keyA, personalA));
        vm.startPrank(sender);
        escrow.takeBack(personalB);
        escrow.close(drop);
        vm.stopPrank();
        vm.warp(escrow.getGift(expiring).expiry);
        escrow.refund(expiring);
        assertEq(stock.balanceOf(sender), FUNDING - AMOUNT);
        assertEq(escrow.liabilities(address(stock)), 0);

        (uint256 fresh,) = _personal();
        assertEq(uint8(escrow.getGift(fresh).state), uint8(GiftEscrow.State.Open));

        bytes32 terms = keccak256("terms");
        uint64 deadline = _deadline();
        bytes memory ok = _sign(APPROVER_PK, escrow.serverOkDigest(sender, terms, 1, 1, bytes32(0), deadline));
        escrow.checkServerOk(sender, terms, 1, 1, bytes32(0), deadline, ok);
        assertTrue(escrow.approverStopped());
    }

    function test_newApproverAfter48Hours_liftsTheStopAndKillsTheOldApprovals() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        vm.startPrank(owner);
        escrow.stopApprover();
        escrow.scheduleApprover(nextApprover);
        vm.stopPrank();
        uint256 effectiveAt = block.timestamp + escrow.APPROVER_DELAY();

        vm.warp(effectiveAt - 1);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory byNew = _approval(NEXT_APPROVER_PK, drop, friend, deadline);
        vm.expectRevert(GiftEscrow.ApproverStopped.selector);
        escrow.claim(drop, friend, keySig, byNew, deadline);

        vm.warp(effectiveAt);
        deadline = _deadline();
        bytes memory byOld = _approval(APPROVER_PK, drop, friend, deadline);
        byNew = _approval(NEXT_APPROVER_PK, drop, friend, deadline);
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        escrow.claim(drop, friend, keySig, byOld, deadline);
        escrow.claim(drop, friend, keySig, byNew, deadline);
        assertFalse(escrow.approverStopped());
        assertEq(stock.balanceOf(friend), AMOUNT);

        bytes32 terms = keccak256("terms");
        bytes memory oldOk = _sign(APPROVER_PK, escrow.serverOkDigest(sender, terms, 1, 1, bytes32(0), deadline));
        bytes memory newOk = _sign(NEXT_APPROVER_PK, escrow.serverOkDigest(sender, terms, 1, 1, bytes32(0), deadline));
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        escrow.checkServerOk(sender, terms, 1, 1, bytes32(0), deadline, oldOk);
        escrow.checkServerOk(sender, terms, 1, 1, bytes32(0), deadline, newOk);
    }

    /// @dev The reviewer's repro: a change scheduled before the stop used to take effect a second after it and lift
    ///      it. The stop now withdraws that change, so it holds, and the withdrawn key never becomes the approver.
    function test_aChangeScheduledBeforeTheStopCannotLiftIt() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY() - 1);

        vm.expectEmit(true, false, false, false, address(escrow));
        emit GiftEscrow.ApproverHalted(approverAddr);
        vm.expectEmit(true, false, false, false, address(escrow));
        emit GiftEscrow.ApproverChangeCancelled(nextApprover);
        vm.prank(owner);
        escrow.stopApprover();
        (address next, uint64 effectiveAt) = escrow.pendingApprover();
        assertEq(next, address(0));
        assertEq(effectiveAt, 0);

        vm.warp(block.timestamp + 1);
        assertTrue(escrow.approverStopped());
        assertEq(escrow.approver(), approverAddr);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory byNew = _approval(NEXT_APPROVER_PK, drop, friend, deadline);
        vm.expectRevert(GiftEscrow.ApproverStopped.selector);
        escrow.claim(drop, friend, keySig, byNew, deadline);

        vm.warp(block.timestamp + escrow.APPROVER_DELAY());
        deadline = _deadline();
        byNew = _approval(NEXT_APPROVER_PK, drop, friend, deadline);
        vm.expectRevert(GiftEscrow.ApproverStopped.selector);
        escrow.claim(drop, friend, keySig, byNew, deadline);
        assertEq(escrow.approver(), approverAddr);
        assertEq(escrow.getGift(drop).claimed, 0);
    }

    /// @dev Whatever change was waiting when the stop landed, and however long the owner waits before scheduling a
    ///      fresh key, the stop holds until exactly APPROVER_DELAY after that scheduling.
    function testFuzz_onlyAChangeScheduledAfterTheStopLiftsIt_andOnlyAfterTheDelay(uint256 leadSeed, uint256 lagSeed)
        public
    {
        (uint256 drop, uint256 keyPk) = _drop(3);
        uint256 delay = escrow.APPROVER_DELAY();
        vm.prank(owner);
        escrow.scheduleApprover(makeAddr("scheduled before the stop"));
        vm.warp(block.timestamp + bound(leadSeed, 0, delay - 1));
        vm.prank(owner);
        escrow.stopApprover();
        vm.warp(block.timestamp + bound(lagSeed, 0, 2 days));
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        uint256 liftAt = block.timestamp + delay;

        vm.warp(liftAt - 1);
        assertTrue(escrow.approverStopped());
        assertEq(escrow.approver(), approverAddr);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory byNew = _approval(NEXT_APPROVER_PK, drop, friend, deadline);
        vm.expectRevert(GiftEscrow.ApproverStopped.selector);
        escrow.claim(drop, friend, keySig, byNew, deadline);

        vm.warp(liftAt);
        assertFalse(escrow.approverStopped());
        deadline = _deadline();
        escrow.claim(drop, friend, keySig, _approval(NEXT_APPROVER_PK, drop, friend, deadline), deadline);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    function test_anApprovalSignedBeforeARotationDiesWithIt() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY() - 2 minutes);
        uint64 deadline = uint64(block.timestamp) + 9 minutes;
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory byOld = _approval(APPROVER_PK, drop, friend, deadline);
        vm.warp(block.timestamp + 2 minutes);
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        escrow.claim(drop, friend, keySig, byOld, deadline);
    }

    // ---------------------------------------------------------------- the token's rules (V3-C35, V3-C36, V3-C7)

    function test_blockedSender_claimRevertsWhileEveryExitStillPays() public {
        (uint256 declined, uint256 declineKey) = _personal();
        (uint256 takenBack,) = _personal();
        (uint256 drop, uint256 dropKey) = _drop(3);
        (uint256 expiring,) = _personal();
        escrow.setSenderBlocked(address(stock), sender, true);

        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        this.claimFor(declined, declineKey, friend);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        this.claimFor(drop, dropKey, friend);

        escrow.decline(declined, _declineSig(declineKey, declined));
        vm.startPrank(sender);
        escrow.takeBack(takenBack);
        escrow.close(drop);
        vm.stopPrank();
        vm.warp(escrow.getGift(expiring).expiry);
        escrow.refund(expiring);
        assertEq(stock.balanceOf(sender), FUNDING);
        assertEq(stock.balanceOf(friend), 0);
    }

    /// @dev The receive rule is a creation check only. A sender who stops being able to receive after gifting
    ///      keeps every claim and every way back that GiftEscrow controls; whether the token itself then pays them
    ///      is the chain vault's _pay, tested in the chain projects.
    function test_senderWhoCanNoLongerReceive_oldGiftsKeepEveryExit_newGiftsAreRefused() public {
        (uint256 declined, uint256 declineKey) = _personal();
        (uint256 takenBack,) = _personal();
        (uint256 drop, uint256 dropKey) = _drop(3);
        (uint256 expiring,) = _personal();
        escrow.setSenderCannotReceive(address(stock), sender, true);

        _claim(drop, dropKey, friend);
        escrow.decline(declined, _declineSig(declineKey, declined));
        vm.startPrank(sender);
        escrow.takeBack(takenBack);
        escrow.close(drop);
        vm.stopPrank();
        vm.warp(escrow.getGift(expiring).expiry);
        escrow.refund(expiring);
        assertEq(stock.balanceOf(sender), FUNDING - AMOUNT);
        assertEq(stock.balanceOf(friend), AMOUNT);
        assertEq(escrow.liabilities(address(stock)), 0);

        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(sender));
        vm.expectRevert(GiftEscrow.SenderCannotReceive.selector);
        vm.prank(sender);
        escrow.createGift(t, "", proof, AMOUNT);
    }

    function test_pauseAndDelistingNeverBlockAnExit() public {
        (uint256 declined, uint256 declineKey) = _personal();
        (uint256 takenBack,) = _personal();
        (uint256 drop,) = _drop(3);
        (uint256 expiring,) = _personal();
        vm.startPrank(owner);
        escrow.pause();
        escrow.delistToken(address(stock));
        vm.stopPrank();
        escrow.setNotStock(address(stock), true);

        escrow.decline(declined, _declineSig(declineKey, declined));
        vm.startPrank(sender);
        escrow.takeBack(takenBack);
        escrow.close(drop);
        vm.stopPrank();
        vm.warp(escrow.getGift(expiring).expiry);
        escrow.refund(expiring);
        assertEq(stock.balanceOf(sender), FUNDING);
    }

    // ---------------------------------------------------------------- credit only what arrived (V3-C3)

    function test_feeOnTransferToken_createGiftReverts() public {
        FeeToken fee = new FeeToken();
        _assertCreateRefusedWithMismatch(address(fee));
    }

    function test_overDeliveringToken_createGiftReverts() public {
        BonusToken bonus = new BonusToken();
        _assertCreateRefusedWithMismatch(address(bonus));
    }

    function testFuzz_createGiftCreditsExactlyTheTotal(uint256 slotsSeed, uint256 amountSeed) public {
        uint32 slots = uint32(bound(slotsSeed, 1, escrow.MAX_SLOTS()));
        uint256 amount = bound(amountSeed, 1, FUNDING / slots);
        uint256 keyPk = _nextKey();
        uint256 giftId = _create(sender, _terms(slots, vm.addr(keyPk)), "", keyPk, amount);
        assertEq(escrow.liabilities(address(stock)), uint256(slots) * amount);
        assertEq(stock.balanceOf(address(escrow)), uint256(slots) * amount);
        assertEq(escrow.getGift(giftId).amountPerSlot, amount);
    }

    // ---------------------------------------------------------------- conservation (V3-C2)

    function testFuzz_aDropPaysOutExactlyItsTotal(
        uint256 slotsSeed,
        uint256 amountSeed,
        uint256 claimsSeed,
        bool viaRefund
    ) public {
        uint32 slots = uint32(bound(slotsSeed, 2, 12));
        uint256 amount = bound(amountSeed, 1, 1e30);
        uint256 claims = bound(claimsSeed, 0, slots - 1);
        stock.mint(sender, uint256(slots) * amount);
        uint256 senderBefore = stock.balanceOf(sender);
        uint256 keyPk = _nextKey();
        uint256 giftId = _create(sender, _terms(slots, vm.addr(keyPk)), "", keyPk, amount);

        for (uint256 i = 0; i < claims; ++i) {
            _claim(giftId, keyPk, address(uint160(0x10000 + i)));
        }
        if (viaRefund) {
            vm.warp(escrow.getGift(giftId).expiry);
            escrow.refund(giftId);
        } else {
            vm.prank(sender);
            escrow.close(giftId);
        }

        uint256 paidToRecipients;
        for (uint256 i = 0; i < claims; ++i) {
            paidToRecipients += stock.balanceOf(address(uint160(0x10000 + i)));
        }
        assertEq(paidToRecipients, claims * amount);
        assertEq(senderBefore - stock.balanceOf(sender), claims * amount);
        assertEq(stock.balanceOf(address(escrow)), 0);
        assertEq(escrow.liabilities(address(stock)), 0);
    }

    // ---------------------------------------------------------------- the holder gate (V3-C23)

    function test_hostileGate_canOnlyRefuseTheClaim() public {
        HostileGate gate = new HostileGate();
        (uint256 drop, uint256 keyPk) = _gatedDrop(address(gate));
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);
        // The payload a re-entering gate slips in is itself a valid claim for someone else.
        gate.arm(
            address(escrow),
            abi.encodeCall(
                escrow.claim,
                (
                    drop,
                    stranger,
                    _keySig(keyPk, drop, stranger),
                    _approval(APPROVER_PK, drop, stranger, deadline),
                    deadline
                )
            )
        );

        HostileGate.Mode[7] memory modes = [
            HostileGate.Mode.BurnGas,
            HostileGate.Mode.Revert,
            HostileGate.Mode.ShortAnswer,
            HostileGate.Mode.LongAnswer,
            HostileGate.Mode.HugeAnswer,
            HostileGate.Mode.TryWrite,
            HostileGate.Mode.Reenter
        ];
        for (uint256 i = 0; i < modes.length; ++i) {
            gate.setMode(modes[i]);
            // A fixed budget: a gate that could spend past GATE_GAS would run this claim out of gas instead.
            vm.expectRevert(GiftEscrow.GateNotMet.selector);
            escrow.claim{gas: 300_000}(drop, friend, keySig, approval, deadline);
        }
        assertEq(gate.writes(), 0);
        assertEq(escrow.getGift(drop).claimed, 0);
        assertEq(stock.balanceOf(stranger), 0);
        assertEq(escrow.liabilities(address(stock)), 3 * AMOUNT);

        gate.setMode(HostileGate.Mode.Honest);
        gate.setHeld(friend, 1);
        escrow.claim(drop, friend, keySig, approval, deadline);
        vm.prank(sender);
        escrow.close(drop);
        assertEq(stock.balanceOf(sender), FUNDING - AMOUNT);
    }

    function test_hostileGate_anyExact32ByteAnswerPasses_whichIsWhyTheServerKeepsItsOwnList() public {
        HostileGate gate = new HostileGate();
        gate.setMode(HostileGate.Mode.MaxAnswer);
        (uint256 drop, uint256 keyPk) = _gatedDrop(address(gate));
        _claim(drop, keyPk, friend);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    function test_starvedGate_isRefusedWithItsOwnErrorNeverAsNotHolding() public {
        HostileGate gate = new HostileGate();
        gate.setMode(HostileGate.Mode.Greedy);
        gate.setGreedyWork(40_000);
        (uint256 drop, uint256 keyPk) = _gatedDrop(address(gate));
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);

        bool sawGasTooLow;
        bool paid;
        for (uint256 gasLimit = 40_000; gasLimit <= 400_000; gasLimit += 250) {
            try escrow.claim{gas: gasLimit}(drop, friend, keySig, approval, deadline) {
                paid = true;
                break;
            } catch (bytes memory reason) {
                if (reason.length < 4) continue;
                bytes4 selector = bytes4(reason);
                assertTrue(selector != GiftEscrow.GateNotMet.selector, "a gas-starved gate read as does not hold");
                if (selector == GiftEscrow.GateGasTooLow.selector) sawGasTooLow = true;
            }
        }
        assertTrue(sawGasTooLow, "no starved claim was refused with GateGasTooLow");
        assertTrue(paid, "the claim never succeeded with enough gas");
    }

    function test_gateIsNeverCalledByAnyExit() public {
        HostileGate gate = new HostileGate();
        gate.setMode(HostileGate.Mode.Revert);
        uint256 declineKey = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(declineKey));
        t.gateToken = address(gate);
        t.gateMin = 1;
        uint256 declined = _create(sender, t, "", declineKey, AMOUNT);
        uint256 takeKey = _nextKey();
        t.claimKey = vm.addr(takeKey);
        uint256 takenBack = _create(sender, t, "", takeKey, AMOUNT);
        (uint256 closed,) = _gatedDrop(address(gate));
        (uint256 expiring,) = _gatedDrop(address(gate));

        vm.expectCall(address(gate), abi.encodeWithSelector(HostileGate.balanceOf.selector), 0);
        escrow.decline(declined, _declineSig(declineKey, declined));
        vm.startPrank(sender);
        escrow.takeBack(takenBack);
        escrow.close(closed);
        vm.stopPrank();
        vm.warp(escrow.getGift(expiring).expiry);
        escrow.refund(expiring);
        assertEq(stock.balanceOf(sender), FUNDING);
    }

    // ---------------------------------------------------------------- the Builder Code suffix (V3-C33)

    function test_suffix_claimBehavesTheSame() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        uint64 deadline = _deadline();
        bytes memory data = abi.encodeCall(
            escrow.claim,
            (drop, friend, _keySig(keyPk, drop, friend), _approval(APPROVER_PK, drop, friend, deadline), deadline)
        );
        _assertSameWithSuffix(stranger, data);
    }

    function test_suffix_createGiftBehavesTheSame() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(4, vm.addr(keyPk));
        bytes memory data = abi.encodeCall(
            escrow.createGift, (t, hex"0badc0de", _sign(keyPk, escrow.keyProofDigest(sender)), AMOUNT)
        );
        _assertSameWithSuffix(sender, data);
    }

    function test_suffix_everyExitBehavesTheSame() public {
        (uint256 declined, uint256 declineKey) = _personal();
        (uint256 takenBack,) = _personal();
        (uint256 drop,) = _drop(2);
        (uint256 expiring,) = _drop(2);
        _assertSameWithSuffix(stranger, abi.encodeCall(escrow.decline, (declined, _declineSig(declineKey, declined))));
        _assertSameWithSuffix(sender, abi.encodeCall(escrow.takeBack, (takenBack)));
        _assertSameWithSuffix(sender, abi.encodeCall(escrow.close, (drop)));
        vm.warp(escrow.getGift(expiring).expiry);
        _assertSameWithSuffix(stranger, abi.encodeCall(escrow.refund, (expiring)));
    }

    // ---------------------------------------------------------------- one door at a time (V3-C4)

    function test_reentry_aPayoutCannotCallBackIntoAnyFunction() public {
        (ReentrantToken token, uint256 drop, uint256 keyPk) = _reentrantDrop();
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);

        bytes[] memory payloads = new bytes[](5);
        payloads[0] = abi.encodeCall(escrow.claim, (drop, stranger, keySig, approval, deadline));
        payloads[1] = abi.encodeCall(escrow.refund, (drop));
        payloads[2] = abi.encodeCall(escrow.close, (drop));
        payloads[3] = abi.encodeCall(escrow.pause, ());
        payloads[4] = abi.encodeCall(escrow.rescueSurplus, (address(token), address(token)));
        for (uint256 i = 0; i < payloads.length; ++i) {
            token.arm(address(escrow), payloads[i]);
            vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
            escrow.claim(drop, friend, keySig, approval, deadline);
        }
        assertEq(escrow.getGift(drop).claimed, 0);
        assertEq(token.balanceOf(address(escrow)), 3 * AMOUNT);
    }

    function test_reentry_aPullCannotCallBackIn() public {
        (ReentrantToken token,,) = _reentrantDrop();
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.token = address(token);
        uint256 otherKey = _nextKey();
        GiftEscrow.GiftTerms memory inner = _terms(1, vm.addr(otherKey));
        inner.token = address(token);
        token.arm(
            address(escrow),
            abi.encodeCall(escrow.createGift, (inner, "", _sign(otherKey, escrow.keyProofDigest(address(token))), 1))
        );
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(sender));
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        vm.prank(sender);
        escrow.createGift(t, "", proof, AMOUNT);
    }

    function test_reentry_aRescueCannotCallBackIn() public {
        (ReentrantToken token, uint256 drop,) = _reentrantDrop();
        token.mint(address(escrow), 5);
        token.arm(address(escrow), abi.encodeCall(escrow.refund, (drop)));
        vm.prank(owner);
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        escrow.rescueSurplus(address(token), stranger);
    }

    // ---------------------------------------------------------------- a signature counts for one thing (V3-C12)

    function test_signatures_doNotCrossVaults() public {
        address[] memory tokens = new address[](1);
        tokens[0] = address(stock);
        TestEscrow other = new TestEscrow(owner, approverAddr, SERVICE_END, tokens);
        vm.prank(sender);
        stock.approve(address(other), type(uint256).max);

        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(2, vm.addr(keyPk));
        bytes memory proofHere = _sign(keyPk, escrow.keyProofDigest(sender));
        vm.prank(sender);
        vm.expectRevert(GiftEscrow.BadKeyProof.selector);
        other.createGift(t, "", proofHere, AMOUNT);

        uint256 here = _create(sender, t, "", keyPk, AMOUNT);
        bytes memory proofThere = _sign(keyPk, other.keyProofDigest(sender));
        vm.prank(sender);
        uint256 there = other.createGift(t, "", proofThere, AMOUNT);
        assertEq(here, there);

        uint64 deadline = _deadline();
        bytes memory keySigHere = _keySig(keyPk, here, friend);
        bytes memory approvalHere = _approval(APPROVER_PK, here, friend, deadline);
        bytes memory keySigThere = _sign(keyPk, other.claimDigest(there, friend));
        vm.expectRevert(GiftEscrow.BadKeySignature.selector);
        other.claim(there, friend, keySigHere, approvalHere, deadline);
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        other.claim(there, friend, keySigThere, approvalHere, deadline);
    }

    function test_signatures_doNotCrossChains() public {
        (uint256 drop, uint256 keyPk) = _drop(2);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);
        vm.chainId(block.chainid + 1);
        vm.expectRevert(GiftEscrow.BadKeySignature.selector);
        escrow.claim(drop, friend, keySig, approval, deadline);
        bytes memory keySigNow = _keySig(keyPk, drop, friend);
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        escrow.claim(drop, friend, keySigNow, approval, deadline);
    }

    function test_signatures_theCompact64ByteFormIsRefused() public {
        (uint256 drop, uint256 keyPk) = _drop(2);
        uint64 deadline = _deadline();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keyPk, escrow.claimDigest(drop, friend));
        bytes memory compact = abi.encodePacked(r, bytes32(uint256(s) | (uint256(v - 27) << 255)));
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);
        vm.expectRevert(GiftEscrow.BadKeySignature.selector);
        escrow.claim(drop, friend, compact, approval, deadline);
    }

    // ---------------------------------------------------------------- no "is this a person" tests (V3-C41, V3-C42)

    function test_codeAndTxOriginNeverMatter() public {
        vm.etch(sender, hex"00");
        (uint256 giftId, uint256 keyPk) = _personal();
        vm.etch(friend, hex"00");
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        vm.prank(stranger, makeAddr("some other origin"));
        escrow.claim(giftId, friend, keySig, approval, deadline);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    // ---------------------------------------------------------------- the owner's reach stops at surplus (V3-C8, V3-C34)

    function testFuzz_rescueSurplusNeverReachesOwedTokens(uint256 straySeed, uint256 slotsSeed, uint256 claimsSeed)
        public
    {
        uint32 slots = uint32(bound(slotsSeed, 2, 10));
        uint256 claims = bound(claimsSeed, 0, slots - 1);
        uint256 stray = bound(straySeed, 0, 1e30);
        uint256 keyPk = _nextKey();
        uint256 drop = _create(sender, _terms(slots, vm.addr(keyPk)), "", keyPk, AMOUNT);
        for (uint256 i = 0; i < claims; ++i) {
            _claim(drop, keyPk, address(uint160(0x20000 + i)));
        }
        stock.mint(address(escrow), stray);
        uint256 owed = escrow.liabilities(address(stock));

        vm.prank(owner);
        if (stray == 0) {
            vm.expectRevert(GiftEscrow.NothingToRescue.selector);
            escrow.rescueSurplus(address(stock), owner);
        } else {
            escrow.rescueSurplus(address(stock), owner);
        }
        assertEq(stock.balanceOf(owner), stray);
        assertEq(stock.balanceOf(address(escrow)), owed);

        vm.prank(sender);
        escrow.close(drop);
        assertEq(stock.balanceOf(address(escrow)), 0);
    }

    function test_nativeCoinIsNeverOwed_andRescuingItTouchesNoToken() public {
        _drop(3);
        vm.deal(address(escrow), 3 ether);
        uint256 tokensBefore = stock.balanceOf(address(escrow));
        vm.prank(owner);
        escrow.rescueSurplus(address(0), owner);
        assertEq(owner.balance, 3 ether);
        assertEq(stock.balanceOf(address(escrow)), tokensBefore);
        assertEq(escrow.liabilities(address(0)), 0);
    }

    // ---------------------------------------------------------------- shortcuts

    function claimFor(uint256 giftId, uint256 keyPk, address recipient) external {
        _claim(giftId, keyPk, recipient);
    }

    function _gatedDrop(address gate) internal returns (uint256 giftId, uint256 keyPk) {
        keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.gateToken = gate;
        t.gateMin = 1;
        giftId = _create(sender, t, "", keyPk, AMOUNT);
    }

    function _reentrantDrop() internal returns (ReentrantToken token, uint256 drop, uint256 keyPk) {
        token = new ReentrantToken();
        vm.prank(owner);
        escrow.listToken(address(token));
        token.mint(sender, 10 * AMOUNT);
        vm.prank(sender);
        token.approve(address(escrow), type(uint256).max);
        keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.token = address(token);
        drop = _create(sender, t, "", keyPk, AMOUNT);
    }

    function _assertCreateRefusedWithMismatch(address token) internal {
        vm.prank(owner);
        escrow.listToken(token);
        FeeToken(token).mint(sender, 10 * AMOUNT);
        vm.prank(sender);
        FeeToken(token).approve(address(escrow), type(uint256).max);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(2, vm.addr(keyPk));
        t.token = token;
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(sender));
        vm.expectRevert(GiftEscrow.AmountMismatch.selector);
        vm.prank(sender);
        escrow.createGift(t, "", proof, AMOUNT);
        assertEq(escrow.liabilities(token), 0);
        assertEq(escrow.nextGiftId(), 1);
    }

    /// @dev Runs `data` from `caller` twice from the same state, once plain and once with the suffix appended,
    ///      and requires the same success, return data, logs and resulting state.
    function _assertSameWithSuffix(address caller, bytes memory data) internal {
        uint256 snap = vm.snapshotState();
        vm.recordLogs();
        vm.prank(caller);
        (bool okPlain, bytes memory retPlain) = address(escrow).call(data);
        bytes32 logsPlain = _logsHash(vm.getRecordedLogs());
        bytes32 statePlain = _fingerprint();
        assertTrue(okPlain, "the plain call failed");

        vm.revertToState(snap);
        vm.recordLogs();
        vm.prank(caller);
        (bool okSuffixed, bytes memory retSuffixed) = address(escrow).call(abi.encodePacked(data, SUFFIX));
        assertTrue(okSuffixed, "the suffixed call failed");
        assertEq(retSuffixed, retPlain);
        assertEq(_logsHash(vm.getRecordedLogs()), logsPlain);
        assertEq(_fingerprint(), statePlain);
    }

    function _logsHash(Vm.Log[] memory logs) internal pure returns (bytes32 h) {
        for (uint256 i = 0; i < logs.length; ++i) {
            h = keccak256(abi.encode(h, logs[i].emitter, logs[i].topics, logs[i].data));
        }
    }

    function _fingerprint() internal view returns (bytes32 h) {
        uint256 next = escrow.nextGiftId();
        h = keccak256(
            abi.encode(
                next,
                escrow.liabilities(address(stock)),
                stock.balanceOf(address(escrow)),
                stock.balanceOf(sender),
                stock.balanceOf(friend),
                stock.balanceOf(stranger)
            )
        );
        for (uint256 id = 1; id < next; ++id) {
            h = keccak256(abi.encode(h, escrow.getGift(id), escrow.hasClaimed(id, friend)));
        }
    }
}
