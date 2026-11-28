// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// GiftEscrow edge cases: exact time boundaries, races between a claim and every exit, the approver stop and its
// lifting (with a change waiting or scheduled after it), approvals from an earlier approver term, a blocked sender, a
// sender who can no longer receive, tokens that take a fee or over-deliver on the way in or move the wrong amount on
// the way out, tokens whose balance cannot be read within the cap, hostile gate tokens, Moi's 29-byte Builder Code
// suffix, re-entry from a token, signature replay across vaults and chains, v of 0 or 1, two owed addresses of one
// ledger and the alias drain that stays a named residual (N16), and fuzzed money math.
// Does NOT cover: either chain's real token rules or real tokens (the chain projects' fork suites); buyAndGift;
// a gate token that answers with a large but false balance, which passes by design (V3-C23: the server shows a
// drop as holders-only only for gate tokens on Moi's own list); gas on a real chain; anything off chain.

import {Vm} from "forge-std/Vm.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {GiftEscrow} from "../src/GiftEscrow.sol";
import {EscrowSetup} from "./support/EscrowSetup.sol";
import {TestEscrow} from "./support/TestEscrow.sol";
import {
    BonusToken,
    FeeToken,
    FragileReadToken,
    FragileTwinToken,
    GasReporterGate,
    HostileGate,
    MisleadingReadToken,
    PlainToken,
    RebateToken,
    ReentrantToken,
    SurchargeToken
} from "./support/Tokens.sol";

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

    /// @dev The audit's second F4 case. Lifting a stop by scheduling the same key again, as scheduleApprover's
    ///      NatSpec describes, used to revive every approval signed before the stop. The stop moved the epoch, so
    ///      they stay dead, while an approval signed after the lift pays.
    function test_aPreStopApprovalStaysDeadWhenTheSameKeyLiftsTheStop() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        uint64 deadline = uint64(block.timestamp) + 4 days;
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory preStop = _approval(APPROVER_PK, drop, friend, deadline);
        vm.startPrank(owner);
        escrow.stopApprover();
        escrow.scheduleApprover(approverAddr);
        vm.stopPrank();

        vm.warp(deadline - 5 minutes);
        assertFalse(escrow.approverStopped());
        assertEq(escrow.approver(), approverAddr);
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        escrow.claim(drop, friend, keySig, preStop, deadline);

        escrow.claim(drop, friend, keySig, _approval(APPROVER_PK, drop, friend, deadline), deadline);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    /// @dev The audit's first F4 case. The chain sees an approval's deadline, never the moment it was signed, so
    ///      one signed days ahead still pays inside its last MAX_APPROVAL_WINDOW when nothing has been stopped.
    ///      That half is a named non-goal here: the server never signs a deadline more than MAX_APPROVAL_WINDOW past
    ///      its own clock (V3-C25). Abuse of the signing service is handled as key theft, and the stop that calls
    ///      for kills such an approval for good, whichever key comes back.
    function test_anApprovalSignedDaysAhead_paysOnlyUntilTheStopItsAbuseCallsFor() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        uint64 deadline = uint64(block.timestamp) + 6 days;
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory early = _approval(APPROVER_PK, drop, friend, deadline);

        uint256 snap = vm.snapshotState();
        vm.warp(deadline - 5 minutes);
        escrow.claim(drop, friend, keySig, early, deadline);
        assertEq(stock.balanceOf(friend), AMOUNT, "the non-goal changed: update V3-C25 and this test");
        vm.revertToState(snap);

        vm.startPrank(owner);
        escrow.stopApprover();
        escrow.scheduleApprover(approverAddr);
        vm.stopPrank();
        vm.warp(deadline - 5 minutes);
        assertFalse(escrow.approverStopped());
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        escrow.claim(drop, friend, keySig, early, deadline);
        assertEq(stock.balanceOf(friend), 0);
    }

    /// @dev The review's ruling 3: an approval is good only in the approver term it was signed in. Key A signs one
    ///      with a far deadline, the owner rotates to B and back to A, and the old approval stays dead although A is
    ///      the approver again and the deadline is near. When only a stop moved the epoch, it paid.
    function test_anApprovalFromAnEarlierTermOfTheSameKeyStaysDead_AtoBtoA() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        uint256 delay = escrow.APPROVER_DELAY();
        uint64 deadline = uint64(block.timestamp + 2 * delay + 1 hours);
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory firstTerm = _approval(APPROVER_PK, drop, friend, deadline);

        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + delay);
        vm.prank(owner);
        escrow.scheduleApprover(approverAddr);
        vm.warp(block.timestamp + delay);
        assertEq(escrow.approver(), approverAddr);
        assertEq(escrow.approvalEpoch(), 2);

        vm.warp(deadline - 5 minutes);
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        escrow.claim(drop, friend, keySig, firstTerm, deadline);
        escrow.claim(drop, friend, keySig, _approval(APPROVER_PK, drop, friend, deadline), deadline);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    /// @dev The review's ruling 3. A stopped key can still sign; what it signs during the stop is for the stop's own
    ///      epoch, and it dies when the same key is rescheduled and lifts the stop.
    function test_anApprovalSignedDuringAStopByTheStoppedKey_isDeadOnceThatKeyLiftsTheStop() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        vm.startPrank(owner);
        escrow.stopApprover();
        escrow.scheduleApprover(approverAddr);
        vm.stopPrank();
        uint256 liftAt = block.timestamp + escrow.APPROVER_DELAY();
        uint64 deadline = uint64(liftAt + 1 hours);
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory duringStop = _approval(APPROVER_PK, drop, friend, deadline);
        assertEq(escrow.approvalEpoch(), 1);

        vm.warp(deadline - 5 minutes);
        assertFalse(escrow.approverStopped());
        assertEq(escrow.approver(), approverAddr);
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        escrow.claim(drop, friend, keySig, duringStop, deadline);
        escrow.claim(drop, friend, keySig, _approval(APPROVER_PK, drop, friend, deadline), deadline);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    /// @dev approvalEpoch() never lags the lazy settle. From effectiveAt it reads the new term's epoch while storage
    ///      still holds the old one, so a server that signs for what it reads is never a term behind, and an
    ///      approval the incoming key signed for the old epoch is already dead. The settle comes later, inside the
    ///      first claim, which announces it.
    function test_approvalEpoch_readsTheNewTermFromTheMomentTheChangeIsDue_beforeAnySettle() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        uint256 effectiveAt = block.timestamp + escrow.APPROVER_DELAY();
        uint64 deadline = uint64(effectiveAt + 5 minutes);
        bytes memory keySig = _keySig(keyPk, drop, friend);

        vm.warp(effectiveAt - 1);
        assertEq(escrow.approvalEpoch(), 0);
        bytes memory oldEpoch = _sign(NEXT_APPROVER_PK, escrow.approvalDigest(drop, friend, deadline, 0));

        vm.warp(effectiveAt);
        assertEq(escrow.approvalEpoch(), 1);
        assertEq(escrow.approver(), nextApprover);
        vm.expectRevert(GiftEscrow.BadApproval.selector);
        escrow.claim(drop, friend, keySig, oldEpoch, deadline);

        bytes memory current = _approval(NEXT_APPROVER_PK, drop, friend, deadline);
        vm.expectEmit(false, false, false, true, address(escrow));
        emit GiftEscrow.ApproverChanged(approverAddr, nextApprover, false);
        escrow.claim(drop, friend, keySig, current, deadline);
        assertEq(escrow.approvalEpoch(), 1);
        assertEq(stock.balanceOf(friend), AMOUNT);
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

    // ---------------------------------------------------------------- pay out only what was owed (V3-C1)

    /// @dev The audit's F1: the token takes one extra unit from the vault on every payout. Before the fix the claim
    ///      paid and left the vault one unit short of the other gift, which then had no exit that could pay.
    function test_aTokenThatTakesMoreThanItSends_failsTheClaimClosed() public {
        SurchargeToken sur = new SurchargeToken();
        _listAndFund(sur);
        uint256 k1 = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(k1));
        t.token = address(sur);
        uint256 g1 = _create(sender, t, "", k1, AMOUNT);
        uint256 k2 = _nextKey();
        t.claimKey = vm.addr(k2);
        _create(sender, t, "", k2, AMOUNT);
        assertEq(sur.balanceOf(address(escrow)), 2 * AMOUNT, "both creations passed the inbound check");

        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, address(sur)));
        this.claimFor(g1, k1, friend);
        assertEq(sur.balanceOf(address(escrow)), escrow.liabilities(address(sur)));
        assertEq(uint8(escrow.getGift(g1).state), uint8(GiftEscrow.State.Open));
        assertEq(sur.balanceOf(friend), 0);
    }

    function test_aTokenThatTakesMoreThanItSends_failsEveryExitClosed() public {
        SurchargeToken sur = new SurchargeToken();
        _listAndFund(sur);
        uint256 declineKey = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(declineKey));
        t.token = address(sur);
        uint256 declined = _create(sender, t, "", declineKey, AMOUNT);
        uint256 takeKey = _nextKey();
        t.claimKey = vm.addr(takeKey);
        uint256 takenBack = _create(sender, t, "", takeKey, AMOUNT);
        uint256 dropKey = _nextKey();
        t = _terms(3, vm.addr(dropKey));
        t.token = address(sur);
        uint256 drop = _create(sender, t, "", dropKey, AMOUNT);
        bytes memory mismatch = abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, address(sur));

        bytes memory declineSig = _declineSig(declineKey, declined);
        vm.expectRevert(mismatch);
        escrow.decline(declined, declineSig);
        vm.startPrank(sender);
        vm.expectRevert(mismatch);
        escrow.takeBack(takenBack);
        vm.expectRevert(mismatch);
        escrow.close(drop);
        vm.stopPrank();
        vm.warp(escrow.getGift(drop).expiry);
        vm.expectRevert(mismatch);
        escrow.refund(drop);

        assertEq(sur.balanceOf(address(escrow)), 5 * AMOUNT);
        assertEq(escrow.liabilities(address(sur)), 5 * AMOUNT);
    }

    /// @dev A payout that leaves more behind than it should is refused too: the vault's ledger would no longer
    ///      match what left it, and a balance that grows on the way out is not a token the vault understands.
    function test_aPayoutThatLeavesTheVaultTooFullAlsoFailsClosed() public {
        RebateToken reb = new RebateToken();
        _listAndFund(reb);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.token = address(reb);
        uint256 drop = _create(sender, t, "", keyPk, AMOUNT);
        bytes memory mismatch = abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, address(reb));

        reb.setRebate(1);
        vm.expectRevert(mismatch);
        this.claimFor(drop, keyPk, friend);
        reb.setRebate(AMOUNT + 1);
        vm.expectRevert(mismatch);
        this.claimFor(drop, keyPk, friend);

        reb.setRebate(0);
        _claim(drop, keyPk, friend);
        assertEq(reb.balanceOf(friend), AMOUNT);
        assertEq(reb.balanceOf(address(escrow)), escrow.liabilities(address(reb)));
    }

    /// @dev The review's ruling 2. A payout reads the vault's balance the way the rescue check does, under
    ///      BALANCE_READ_GAS, so a token that check leaves out as unreadable cannot pay out either. This token is
    ///      honest but needs more than BALANCE_READ_GAS to answer, so an uncapped read would have paid with enough gas.
    function test_aTokenWhoseBalanceOfNeedsMoreThanTheReadCap_cannotPayOut() public {
        FragileReadToken costly = new FragileReadToken();
        _listAndFund(costly);
        uint256 declineKey = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(declineKey));
        t.token = address(costly);
        uint256 declined = _create(sender, t, "", declineKey, AMOUNT);
        uint256 takeKey = _nextKey();
        t.claimKey = vm.addr(takeKey);
        uint256 takenBack = _create(sender, t, "", takeKey, AMOUNT);
        uint256 dropKey = _nextKey();
        t = _terms(3, vm.addr(dropKey));
        t.token = address(costly);
        uint256 drop = _create(sender, t, "", dropKey, AMOUNT);
        costly.setMinGas(escrow.BALANCE_READ_GAS() + 50_000);
        costly.setMode(FragileReadToken.Mode.NeedsGas);
        bytes memory mismatch = abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, address(costly));

        vm.expectRevert(mismatch);
        this.claimFor(drop, dropKey, friend);
        bytes memory declineSig = _declineSig(declineKey, declined);
        vm.expectRevert(mismatch);
        escrow.decline(declined, declineSig);
        vm.startPrank(sender);
        vm.expectRevert(mismatch);
        escrow.takeBack(takenBack);
        vm.expectRevert(mismatch);
        escrow.close(drop);
        vm.stopPrank();
        vm.warp(escrow.getGift(drop).expiry);
        vm.expectRevert(mismatch);
        escrow.refund(drop);
        assertEq(escrow.liabilities(address(costly)), 5 * AMOUNT);

        costly.setMode(FragileReadToken.Mode.Honest);
        escrow.refund(drop);
        assertEq(escrow.liabilities(address(costly)), 2 * AMOUNT);
        assertEq(costly.balanceOf(address(escrow)), 2 * AMOUNT);
    }

    /// @dev A failed read never counts, whatever its revert leaves behind. The token's failed balanceOf hands back
    ///      exactly the number a passing payout would need, once on the read before the payment and once on the read
    ///      after, and the payout is still refused both times.
    function test_aBalanceReadThatFailsEitherSideOfAPayout_isRefused_evenWhenItLeavesTheRightNumber() public {
        MisleadingReadToken mis = new MisleadingReadToken();
        _listAndFund(mis);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.token = address(mis);
        uint256 drop = _create(sender, t, "", keyPk, AMOUNT);
        bytes memory mismatch = abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, address(mis));
        uint256 held = 3 * AMOUNT;

        mis.setFailing(true, held);
        mis.flipOnTransfer(false, 0);
        vm.expectRevert(mismatch);
        this.claimFor(drop, keyPk, friend);

        mis.setFailing(false, 0);
        mis.flipOnTransfer(true, held - AMOUNT);
        vm.expectRevert(mismatch);
        this.claimFor(drop, keyPk, friend);

        mis.flipOnTransfer(false, 0);
        _claim(drop, keyPk, friend);
        assertEq(mis.balanceOf(friend), AMOUNT);
        assertEq(mis.balanceOf(address(escrow)), escrow.liabilities(address(mis)));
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

    /// @dev The audit's F5. The gate answers with the gas it was handed and the minimum sits just under GATE_GAS,
    ///      so the gate holds only when it really got its full GATE_GAS (V3-C23). Sweeping the claim's gas limit
    ///      through the floor one step at a time, a claim that gets past the floor must never read as "does not
    ///      hold", and one that does not must be refused with GateGasTooLow.
    function test_starvedGate_getsItsFullGateGasWheneverTheFloorPasses_elseItsOwnError() public {
        GasReporterGate gate = new GasReporterGate();
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.gateToken = address(gate);
        // The gate spends 238 gas of its own before gasleft(), 420 with the optimizer off as coverage builds it,
        // while a floor of bare GATE_GAS would hand it as little as about 46,300.
        t.gateMin = escrow.GATE_GAS() - 1_000;
        uint256 drop = _create(sender, t, "", keyPk, AMOUNT);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);

        bool sawGasTooLow;
        bool paid;
        // The ceiling sits well above what a claim needs now that each payout read must get its full
        // BALANCE_READ_GAS; the loop stops at the first claim that pays.
        for (uint256 gasLimit = 60_000; gasLimit <= 400_000; gasLimit += 25) {
            try escrow.claim{gas: gasLimit}(drop, friend, keySig, approval, deadline) {
                paid = true;
                break;
            } catch (bytes memory reason) {
                if (reason.length < 4) continue;
                bytes4 selector = bytes4(reason);
                assertTrue(selector != GiftEscrow.GateNotMet.selector, "the gate got less than its full GATE_GAS");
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

    /// @dev Every state-changing entry point, the owner's included, is tried from inside a payout. Each must stop at
    ///      the shared guard: without it the call would fail its own checks or go through, and either way the
    ///      claim would end with some other result than ReentrancyGuardReentrantCall.
    function test_reentry_aPayoutCannotCallBackIntoAnyFunction() public {
        (ReentrantToken token, uint256 drop, uint256 keyPk) = _reentrantDrop();
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);

        bytes[] memory payloads = _everyStateChangingCall(address(token), drop, keyPk, deadline);
        for (uint256 i = 0; i < payloads.length; ++i) {
            token.arm(address(escrow), payloads[i]);
            vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
            escrow.claim(drop, friend, keySig, approval, deadline);
        }
        assertEq(escrow.getGift(drop).claimed, 0);
        assertEq(token.balanceOf(address(escrow)), 3 * AMOUNT);
        assertEq(escrow.owner(), owner);
        assertFalse(escrow.paused());
        assertFalse(escrow.approverStopped());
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

    /// @dev ecrecover takes only 27 and 28, so the same r and s with v written as 0 or 1 recover nothing and are
    ///      refused at all three checks. Everything that signs for the vault must write 27 or 28 (V3-C11).
    function test_signatures_aVOfZeroOrOneIsRefused_onKeyProofClaimAndApproval() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(2, vm.addr(keyPk));
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(sender));
        for (uint8 v = 0; v < 2; ++v) {
            vm.prank(sender);
            vm.expectRevert(GiftEscrow.BadKeyProof.selector);
            escrow.createGift(t, "", _withV(proof, v), AMOUNT);
        }
        vm.prank(sender);
        uint256 drop = escrow.createGift(t, "", proof, AMOUNT);

        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, drop, friend);
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);
        for (uint8 v = 0; v < 2; ++v) {
            vm.expectRevert(GiftEscrow.BadKeySignature.selector);
            escrow.claim(drop, friend, _withV(keySig, v), approval, deadline);
            vm.expectRevert(GiftEscrow.BadApproval.selector);
            escrow.claim(drop, friend, keySig, _withV(approval, v), deadline);
        }
        escrow.claim(drop, friend, keySig, approval, deadline);
        assertEq(stock.balanceOf(friend), AMOUNT);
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

    /// @dev Named in the threat model (N16): when both addresses of one ledger are owed, rescuing the surplus under
    ///      either lowers the other, so both rescues revert Insolvent. Liveness only: nothing leaves the vault, both
    ///      gifts still pay out in full, and the surplus comes out once one address is no longer owed.
    function test_twoOwedAliases_leaveTheirSurplusUnrescuable_butEveryGiftStillPays() public {
        FragileTwinToken twin = new FragileTwinToken();
        (uint256 mainGift, uint256 mainKey) = _listedGift(twin, 2);
        address front = twin.front();
        vm.prank(owner);
        escrow.listToken(front);
        twin.mint(sender, 3 * AMOUNT);
        uint256 frontKey = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(frontKey));
        t.token = front;
        uint256 frontGift = _create(sender, t, "", frontKey, AMOUNT);
        twin.mint(address(escrow), 7);
        uint256 held = 5 * AMOUNT + 7;

        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.Insolvent.selector, front));
        escrow.rescueSurplus(address(twin), stranger);
        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.Insolvent.selector, address(twin)));
        escrow.rescueSurplus(front, stranger);
        vm.stopPrank();
        assertEq(twin.ledgerOf(address(escrow)), held);
        assertEq(twin.ledgerOf(stranger), 0);

        _claim(mainGift, mainKey, friend);
        _claim(frontGift, frontKey, friend);
        vm.startPrank(sender);
        escrow.close(mainGift);
        escrow.close(frontGift);
        vm.stopPrank();
        assertEq(twin.ledgerOf(friend), 2 * AMOUNT);
        assertEq(escrow.liabilities(address(twin)) + escrow.liabilities(front), 0);

        vm.prank(owner);
        escrow.rescueSurplus(address(twin), stranger);
        assertEq(twin.ledgerOf(stranger), 7);
        assertEq(twin.ledgerOf(address(escrow)), 0);
    }

    /// @dev The documented residual N16, asserted as it stands so a change to it is seen. The check skips an owed
    ///      token it cannot read, so while a token's real address is unreadable, a rescue through its alias sees the
    ///      whole balance as surplus and pays it out, owed stock included. Since ruling 1 the same holds when the
    ///      token breaks its own read during the rescue's transfer. It needs the owner key and a token with a second
    ///      address that can break its own reads, which could as well lie in them. While the token stays readable
    ///      the same rescue reverts Insolvent.
    function test_N16_anOwedTokenUnreadableAtTheCheck_canBeDrainedThroughItsAlias() public {
        FragileTwinToken twin = new FragileTwinToken();
        _listedGift(twin, 3);
        twin.mint(address(escrow), 7);
        address front = twin.front();
        uint256 held = 3 * AMOUNT + 7;

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.Insolvent.selector, address(twin)));
        escrow.rescueSurplus(front, stranger);

        uint256 snap = vm.snapshotState();
        twin.setMode(FragileReadToken.Mode.Revert);
        vm.prank(owner);
        escrow.rescueSurplus(front, stranger);
        assertEq(twin.ledgerOf(stranger), held, "N16 changed: update the threat model and this test");
        assertEq(twin.ledgerOf(address(escrow)), 0);
        vm.revertToState(snap);

        twin.switchOnFrontTransfer(FragileReadToken.Mode.Revert);
        vm.prank(owner);
        escrow.rescueSurplus(front, stranger);
        assertEq(twin.ledgerOf(stranger), held, "N16 changed: update the threat model and this test");
        assertEq(escrow.liabilities(address(twin)), 3 * AMOUNT);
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

    /// @dev One call to each of GiftEscrow's 14 state-changing functions and to the three chain stand-ins TestEscrow
    ///      adds (listToken, delistToken, checkServerOk). renounceOwnership writes nothing, and the test switches
    ///      are not vault functions. Arguments are well formed where that is cheap, so a door left unguarded would
    ///      mostly go through.
    function _everyStateChangingCall(address caller, uint256 drop, uint256 dropKey, uint64 deadline)
        internal
        returns (bytes[] memory calls)
    {
        (uint256 personal, uint256 personalKey) = _personal();
        calls = new bytes[](17);
        calls[0] = abi.encodeCall(
            escrow.claim,
            (drop, stranger, _keySig(dropKey, drop, stranger), _approval(APPROVER_PK, drop, stranger, deadline), deadline)
        );
        calls[1] = _createGiftCall(caller);
        calls[2] = abi.encodeCall(escrow.decline, (personal, _declineSig(personalKey, personal)));
        calls[3] = abi.encodeCall(escrow.takeBack, (personal));
        calls[4] = abi.encodeCall(escrow.close, (drop));
        calls[5] = abi.encodeCall(escrow.refund, (drop));
        calls[6] = abi.encodeCall(escrow.scheduleApprover, (nextApprover));
        calls[7] = abi.encodeCall(escrow.cancelApproverChange, ());
        calls[8] = abi.encodeCall(escrow.stopApprover, ());
        calls[9] = abi.encodeCall(escrow.pause, ());
        calls[10] = abi.encodeCall(escrow.unpause, ());
        calls[11] = abi.encodeCall(escrow.rescueSurplus, (caller, caller));
        calls[12] = abi.encodeCall(escrow.transferOwnership, (caller));
        calls[13] = abi.encodeCall(escrow.acceptOwnership, ());
        calls[14] = abi.encodeCall(escrow.listToken, (address(new PlainToken("Fresh", "FRS"))));
        calls[15] = abi.encodeCall(escrow.delistToken, (address(otherStock)));
        calls[16] = _serverOkCall(caller, deadline);
    }

    function _createGiftCall(address caller) internal returns (bytes memory) {
        uint256 freshKey = _nextKey();
        bytes memory proof = _sign(freshKey, escrow.keyProofDigest(caller));
        return abi.encodeCall(escrow.createGift, (_terms(1, vm.addr(freshKey)), "", proof, 1));
    }

    function _serverOkCall(address caller, uint64 deadline) internal view returns (bytes memory) {
        bytes32 terms = keccak256("terms");
        bytes memory ok = _sign(APPROVER_PK, escrow.serverOkDigest(caller, terms, 1, 1, bytes32(0), deadline));
        return abi.encodeCall(escrow.checkServerOk, (caller, terms, 1, 1, bytes32(0), deadline, ok));
    }

    /// @dev The same r and s with v written as `v` (0 or 1) instead of 27 or 28.
    function _withV(bytes memory sig, uint8 v) internal pure returns (bytes memory out) {
        out = bytes.concat(sig);
        out[64] = bytes1(v);
    }

    function _listAndFund(PlainToken token) internal {
        vm.prank(owner);
        escrow.listToken(address(token));
        token.mint(sender, 10 * AMOUNT);
        vm.prank(sender);
        token.approve(address(escrow), type(uint256).max);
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
