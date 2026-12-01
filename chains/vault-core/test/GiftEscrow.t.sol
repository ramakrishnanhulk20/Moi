// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// GiftEscrow unit tests: every public and external function's happy path, every revert and every event, on a
// TestEscrow whose chain hooks are switches. Also writes test/vectors/v3-typed-data.json, the shared signing
// vectors the server and browser tests read.
// Does NOT cover: either chain's real token rules (the hooks here are switches, not Base's policy registry or
// BNB's compliance contracts); buyAndGift and the purchase paths, which live in the chain vaults; real tokens and
// live network state (fork suites in the chain projects); gas on a real chain; anything off chain. Boundaries,
// races and hostile tokens are in GiftEscrowEdges.t.sol; random sequences are in GiftEscrowInvariant.t.sol.

import {Vm} from "forge-std/Vm.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {GiftEscrow} from "../src/GiftEscrow.sol";
import {EscrowSetup} from "./support/EscrowSetup.sol";
import {TestEscrow} from "./support/TestEscrow.sol";
import {
    FragileReadToken,
    FragileTwinToken,
    MisleadingReadToken,
    PlainToken,
    ReentrantToken,
    RestingToken,
    SurchargeToken,
    TwinToken
} from "./support/Tokens.sol";

contract GiftEscrowTest is EscrowSetup {
    string internal constant DOMAIN_TYPE =
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
    string internal constant KEY_PROOF_TYPE = "KeyProof(address sender)";
    string internal constant CLAIM_TYPE = "Claim(uint256 giftId,address recipient)";
    string internal constant DECLINE_TYPE = "Decline(uint256 giftId)";
    string internal constant APPROVAL_TYPE = "Approval(uint256 giftId,address recipient,uint64 deadline,uint64 epoch)";
    string internal constant GIFT_TERMS_TYPE =
        "GiftTerms(address token,uint32 slots,uint64 opensAt,uint64 expiry,address gateToken,uint256 gateMin,bytes32 noteHash,address claimKey)";
    string internal constant SERVER_OK_TYPE =
        "ServerOk(address sender,bytes32 terms,uint256 amountIn,uint256 minStockOut,bytes32 route,uint64 deadline)";

    // ---------------------------------------------------------------- deployment

    function test_constructor_setsOwnerApproverServiceEndAndList() public view {
        assertEq(escrow.owner(), owner);
        assertEq(escrow.approver(), approverAddr);
        assertEq(escrow.serviceEnd(), SERVICE_END);
        assertEq(escrow.nextGiftId(), 1);
        address[] memory listed = escrow.listedTokens();
        assertEq(listed.length, 2);
        assertEq(listed[0], address(stock));
        assertEq(listed[1], address(otherStock));
        assertTrue(escrow.isListed(address(stock)));
        assertFalse(escrow.approverStopped());
        assertFalse(escrow.paused());
        (address next, uint64 effectiveAt) = escrow.pendingApprover();
        assertEq(next, address(0));
        assertEq(effectiveAt, 0);
    }

    function test_constructor_emitsFirstApproverAndListings() public {
        address[] memory tokens = new address[](1);
        tokens[0] = address(stock);
        vm.expectEmit(true, true, false, true);
        emit GiftEscrow.ApproverScheduled(address(0), approverAddr, uint64(block.timestamp));
        vm.expectEmit(true, false, false, false);
        emit GiftEscrow.TokenListed(address(stock));
        new TestEscrow(owner, approverAddr, SERVICE_END, tokens);
    }

    function test_constructor_revertsOnZeroApprover() public {
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        new TestEscrow(owner, address(0), SERVICE_END, new address[](0));
    }

    function test_constructor_revertsUnlessServiceEndIsLater() public {
        vm.expectRevert(GiftEscrow.ServiceEndInPast.selector);
        new TestEscrow(owner, approverAddr, uint64(block.timestamp), new address[](0));
        vm.expectRevert(GiftEscrow.ServiceEndInPast.selector);
        new TestEscrow(owner, approverAddr, uint64(block.timestamp) - 1, new address[](0));
    }

    function test_constructor_revertsOnZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new TestEscrow(address(0), approverAddr, SERVICE_END, new address[](0));
    }

    function test_constructor_oneBadTokenFailsTheDeploy() public {
        address[] memory tokens = new address[](2);
        tokens[0] = address(stock);
        tokens[1] = address(stock);
        vm.expectRevert(GiftEscrow.AlreadyListed.selector);
        new TestEscrow(owner, approverAddr, SERVICE_END, tokens);
        tokens[1] = address(0);
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        new TestEscrow(owner, approverAddr, SERVICE_END, tokens);
    }

    /// @dev An external call, so vm.expectRevert covers this deploy alone. The bare `new TestEscrow` above is safe
    ///      only because TestEscrow lives in test/: forge's dynamic test linking runs a bare `new` of a src contract
    ///      as a cheatcode, and an expected revert there ends the whole test at the first refusal, passing.
    function deployEscrow(address initialOwner, address initialApprover, uint64 serviceEnd_, address[] calldata tokens)
        external
        returns (TestEscrow)
    {
        return new TestEscrow(initialOwner, initialApprover, serviceEnd_, tokens);
    }

    /// @dev Written only by the last line of runTwoDeployRefusals. A refusal that cut that call short rolls the
    ///      write back with the rest of the call, so the probe reads zero.
    uint256 internal deployRefusalsPassed;

    /// @dev Two deployment refusals in a row through deployEscrow, then the sentinel. It runs as its own call because
    ///      an expected revert that ends a call early still lets that call pass: only a check in the caller sees it.
    function runTwoDeployRefusals() external {
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        this.deployEscrow(owner, address(0), SERVICE_END, new address[](0));
        vm.expectRevert(GiftEscrow.ServiceEndInPast.selector);
        this.deployEscrow(owner, approverAddr, uint64(block.timestamp), new address[](0));
        deployRefusalsPassed = 2;
    }

    /// @dev Guards the deployEscrow pattern. If either refusal ended the run early, as a bare `new` of a src contract
    ///      does under dynamic test linking, the sentinel was never written.
    function test_probe_twoDeployRefusalsInARowLetTheLinesAfterThemRun() public {
        this.runTwoDeployRefusals();
        assertEq(deployRefusalsPassed, 2, "a deployment refusal ended the run before the lines after it");
    }

    function test_domain_isMoiVersion3OnThisChainAndVault() public view {
        (, string memory name, string memory version, uint256 chainId, address verifyingContract,,) =
            escrow.eip712Domain();
        assertEq(name, "Moi");
        assertEq(version, "3");
        assertEq(chainId, block.chainid);
        assertEq(verifyingContract, address(escrow));
    }

    // ---------------------------------------------------------------- createGift

    function test_createGift_personal_recordsPullsAndEmits() public {
        uint256 keyPk = _nextKey();
        address key = vm.addr(keyPk);
        GiftEscrow.GiftTerms memory t = _terms(1, key);
        bytes memory note = hex"6d6f69";
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(sender));

        vm.expectEmit(true, true, true, true, address(escrow));
        emit GiftEscrow.GiftCreated(1, address(stock), sender, key, AMOUNT, 1, 0, t.expiry, address(0), 0);
        vm.prank(sender);
        uint256 giftId = escrow.createGift(t, note, proof, AMOUNT);

        assertEq(giftId, 1);
        assertEq(escrow.nextGiftId(), 2);
        GiftEscrow.Gift memory g = escrow.getGift(giftId);
        assertEq(g.sender, sender);
        assertEq(g.token, address(stock));
        assertEq(g.claimKey, key);
        assertEq(g.gateToken, address(0));
        assertEq(g.amountPerSlot, AMOUNT);
        assertEq(g.gateMin, 0);
        assertEq(g.opensAt, 0);
        assertEq(g.expiry, t.expiry);
        assertEq(g.slots, 1);
        assertEq(g.claimed, 0);
        assertEq(uint8(g.state), uint8(GiftEscrow.State.Open));
        assertEq(g.note, note);
        assertTrue(escrow.keyUsed(key));
        assertEq(escrow.slotsLeft(giftId), 1);
        assertEq(escrow.liabilities(address(stock)), AMOUNT);
        assertEq(stock.balanceOf(address(escrow)), AMOUNT);
        assertEq(stock.balanceOf(sender), FUNDING - AMOUNT);
    }

    function test_createGift_drop_withGateOpenTimeAndFullNote() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(25, vm.addr(keyPk));
        t.opensAt = uint64(block.timestamp) + 1 days;
        t.expiry = t.opensAt + 3 days;
        t.gateToken = address(otherStock);
        t.gateMin = 7;
        bytes memory note = new bytes(escrow.MAX_NOTE_BYTES());
        note[511] = 0x2a;

        uint256 giftId = _create(sender, t, note, keyPk, AMOUNT);

        GiftEscrow.Gift memory g = escrow.getGift(giftId);
        assertEq(g.slots, 25);
        assertEq(g.opensAt, t.opensAt);
        assertEq(g.gateToken, address(otherStock));
        assertEq(g.gateMin, 7);
        assertEq(g.note, note);
        assertEq(escrow.slotsLeft(giftId), 25);
        assertEq(escrow.liabilities(address(stock)), 25 * AMOUNT);
        assertEq(stock.balanceOf(address(escrow)), 25 * AMOUNT);
    }

    function test_createGift_acceptsTheLargestDrop() public {
        (uint256 giftId,) = _drop(escrow.MAX_SLOTS());
        assertEq(escrow.slotsLeft(giftId), 500);
        assertEq(stock.balanceOf(address(escrow)), 500 * AMOUNT);
    }

    function test_createGift_idsCountUpFromOne() public {
        (uint256 first,) = _personal();
        (uint256 second,) = _drop(3);
        assertEq(first, 1);
        assertEq(second, 2);
        assertEq(escrow.liabilities(address(stock)), 4 * AMOUNT);
    }

    function test_createGift_revertsWhilePaused() public {
        vm.prank(owner);
        escrow.pause();
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT, Pausable.EnforcedPause.selector);
    }

    function test_createGift_revertsWhenTheVaultItselfIsTheSender() public {
        uint256 keyPk = _nextKey();
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(address(escrow)));
        stock.mint(address(escrow), AMOUNT);
        vm.expectRevert(GiftEscrow.BadSender.selector);
        vm.prank(address(escrow));
        escrow.createGift(_terms(1, vm.addr(keyPk)), "", proof, AMOUNT);
        assertEq(escrow.nextGiftId(), 1);
    }

    function test_createGift_revertsOnUnlistedToken() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.token = address(new PlainToken("Unlisted", "UNL"));
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.TokenNotListed.selector);
    }

    function test_createGift_revertsWhenTheChainNoLongerSeesAStock() public {
        escrow.setNotStock(address(stock), true);
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.NotStockToken.selector);
    }

    function test_createGift_revertsOnBadSlotCount() public {
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(0, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.BadSlotCount.selector);
        _createExpectRevert(_terms(501, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.BadSlotCount.selector);
    }

    function test_createGift_revertsOnZeroAmount() public {
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, 0, GiftEscrow.ZeroAmount.selector);
    }

    function test_createGift_revertsWhenTheTotalWouldOverflow() public {
        uint256 keyPk = _nextKey();
        uint256 tooMuch = type(uint256).max / 2 + 1;
        _createExpectRevert(_terms(2, vm.addr(keyPk)), "", keyPk, tooMuch, GiftEscrow.AmountTooLarge.selector);
        // The largest total that fits passes the check and fails only on the sender's balance.
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(sender));
        vm.expectRevert(
            abi.encodeWithSelector(
                IERC20Errors.ERC20InsufficientBalance.selector, sender, FUNDING, type(uint256).max
            )
        );
        vm.prank(sender);
        escrow.createGift(_terms(1, vm.addr(keyPk)), "", proof, type(uint256).max);
    }

    function test_createGift_revertsOnZeroClaimKey() public {
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, address(0)), "", keyPk, AMOUNT, GiftEscrow.ZeroClaimKey.selector);
    }

    function test_createGift_revertsOnAClaimKeyUsedBefore_evenAfterThatGiftEnded() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        vm.prank(sender);
        escrow.takeBack(giftId);
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.ClaimKeyAlreadyUsed.selector);
    }

    function test_createGift_timeRules() public {
        uint256 keyPk = _nextKey();
        address key = vm.addr(keyPk);
        uint64 nowTs = uint64(block.timestamp);
        GiftEscrow.GiftTerms memory t = _terms(1, key);

        t.opensAt = t.expiry;
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.OpensAtNotBeforeExpiry.selector);
        t.opensAt = nowTs * 1000;
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.OpensAtNotBeforeExpiry.selector);

        t.opensAt = 0;
        t.expiry = nowTs + 1 hours - 1;
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.ClaimWindowTooShort.selector);
        t.opensAt = nowTs + 1 days;
        t.expiry = t.opensAt + 1 hours - 1;
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.ClaimWindowTooShort.selector);

        t.opensAt = 0;
        t.expiry = nowTs + 90 days + 1;
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.LifetimeTooLong.selector);
        t.expiry = (nowTs + 7 days) * 1000;
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.LifetimeTooLong.selector);

        vm.warp(SERVICE_END - 10 days);
        t.expiry = SERVICE_END + 1;
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.ExpiryAfterServiceEnd.selector);
        t.expiry = SERVICE_END;
        assertEq(_create(sender, t, "", keyPk, AMOUNT), 1);
    }

    function test_createGift_acceptsEveryTimeBoundaryExactly() public {
        uint64 nowTs = uint64(block.timestamp);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.expiry = nowTs + 1 hours;
        _create(sender, t, "", keyPk, AMOUNT);

        keyPk = _nextKey();
        t = _terms(1, vm.addr(keyPk));
        t.opensAt = nowTs + 1 days;
        t.expiry = t.opensAt + 1 hours;
        _create(sender, t, "", keyPk, AMOUNT);

        keyPk = _nextKey();
        t = _terms(1, vm.addr(keyPk));
        t.expiry = nowTs + 90 days;
        _create(sender, t, "", keyPk, AMOUNT);

        // An open time already in the past counts from now, like zero.
        keyPk = _nextKey();
        t = _terms(1, vm.addr(keyPk));
        t.opensAt = nowTs - 1;
        t.expiry = nowTs + 1 hours;
        _create(sender, t, "", keyPk, AMOUNT);
        assertEq(escrow.nextGiftId(), 5);
    }

    function test_createGift_revertsOnALongNote() public {
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, vm.addr(keyPk)), new bytes(513), keyPk, AMOUNT, GiftEscrow.NoteTooLong.selector);
    }

    function test_createGift_revertsOnAHalfSetGate() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.gateToken = address(otherStock);
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.BadGate.selector);
        t.gateToken = address(0);
        t.gateMin = 1;
        _createExpectRevert(t, "", keyPk, AMOUNT, GiftEscrow.BadGate.selector);
    }

    function test_createGift_revertsOnABadKeyProof() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        bytes memory good = _sign(keyPk, escrow.keyProofDigest(sender));
        bytes[] memory bad = new bytes[](6);
        bad[0] = _sign(STRANGER_PK, escrow.keyProofDigest(sender));
        bad[1] = _sign(keyPk, escrow.keyProofDigest(stranger));
        bad[2] = _highS(good);
        bad[3] = abi.encodePacked(bytes32(0), bytes32(0));
        bad[4] = "";
        bad[5] = _sign(keyPk, escrow.claimDigest(1, sender));
        for (uint256 i = 0; i < bad.length; ++i) {
            vm.expectRevert(GiftEscrow.BadKeyProof.selector);
            vm.prank(sender);
            escrow.createGift(t, "", bad[i], AMOUNT);
        }
        vm.prank(sender);
        escrow.createGift(t, "", good, AMOUNT);
    }

    function test_createGift_aProofCopiedFromAPendingCreationIsUselessToAnyoneElse() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        bytes memory senderProof = _sign(keyPk, escrow.keyProofDigest(sender));
        stock.mint(stranger, AMOUNT);
        vm.prank(stranger);
        stock.approve(address(escrow), AMOUNT);
        vm.expectRevert(GiftEscrow.BadKeyProof.selector);
        vm.prank(stranger);
        escrow.createGift(t, "", senderProof, AMOUNT);
        assertFalse(escrow.keyUsed(vm.addr(keyPk)));
    }

    function test_createGift_revertsWhenTheVaultCouldNotHoldAndSend() public {
        escrow.setVaultRefused(address(stock), true);
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.VaultCannotHoldAndSend.selector);
    }

    function test_createGift_revertsForASenderTheTokenAlreadyRefuses() public {
        escrow.setSenderBlocked(address(stock), sender, true);
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.SenderNotAllowed.selector);
    }

    function test_createGift_revertsForASenderWhoCanSendButNotReceive() public {
        escrow.setSenderCannotReceive(address(stock), sender, true);
        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.SenderCannotReceive.selector);

        // The send rule is read first, so a sender refused both ways hears that one.
        escrow.setSenderBlocked(address(stock), sender, true);
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.SenderNotAllowed.selector);
        assertEq(escrow.nextGiftId(), 1);

        // The rule is read for the gift's own token, so a token that still pays this sender back is fine.
        otherStock.mint(sender, AMOUNT);
        vm.prank(sender);
        otherStock.approve(address(escrow), AMOUNT);
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.token = address(otherStock);
        assertEq(_create(sender, t, "", keyPk, AMOUNT), 1);
    }

    function test_owedTokensAndGiftAt_seeOnlyWhatIsOwed() public {
        assertEq(escrow.owedTokens().length, 0);
        uint256 keyPk = _nextKey();
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(sender));
        vm.prank(sender);
        uint256 giftId = escrow.createGift(_terms(1, vm.addr(keyPk)), "", proof, AMOUNT);
        address[] memory owed = escrow.owedTokens();
        assertEq(owed.length, 1);
        assertEq(owed[0], address(stock));
        assertEq(escrow.giftSenderAt(giftId), sender);
        vm.prank(sender);
        escrow.takeBack(giftId);
        assertEq(escrow.owedTokens().length, 0);
    }

    function test_createGift_aFailedPullLeavesNothingRecorded() public {
        uint256 keyPk = _nextKey();
        address key = vm.addr(keyPk);
        stock.mint(stranger, AMOUNT);
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(stranger));
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(escrow), 0, AMOUNT)
        );
        vm.prank(stranger);
        escrow.createGift(_terms(1, key), "", proof, AMOUNT);
        assertEq(escrow.nextGiftId(), 1);
        assertFalse(escrow.keyUsed(key));
        assertEq(escrow.liabilities(address(stock)), 0);
        assertEq(uint8(escrow.getGift(1).state), uint8(GiftEscrow.State.None));
    }

    // ---------------------------------------------------------------- claim

    function test_claim_personal_paysTheNamedRecipientAndEnds() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);

        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.GiftClaimed(giftId, friend, stranger, AMOUNT, 1);
        vm.prank(stranger);
        escrow.claim(giftId, friend, keySig, approval, deadline);

        assertEq(stock.balanceOf(friend), AMOUNT);
        assertEq(stock.balanceOf(stranger), 0);
        assertTrue(escrow.hasClaimed(giftId, friend));
        GiftEscrow.Gift memory g = escrow.getGift(giftId);
        assertEq(uint8(g.state), uint8(GiftEscrow.State.Claimed));
        assertEq(g.claimed, 1);
        assertEq(escrow.slotsLeft(giftId), 0);
        assertEq(escrow.liabilities(address(stock)), 0);
        assertEq(stock.balanceOf(address(escrow)), 0);
    }

    function test_claim_drop_paysEachRecipientOnce_andTheLastSlotEndsIt() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        address[3] memory people = [friend, stranger, makeAddr("third")];
        for (uint256 i = 0; i < 3; ++i) {
            _claim(giftId, keyPk, people[i]);
            assertEq(stock.balanceOf(people[i]), AMOUNT);
            assertEq(escrow.getGift(giftId).claimed, i + 1);
        }
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.Claimed));
        assertEq(escrow.liabilities(address(stock)), 0);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        this.claimFor(giftId, keyPk, makeAddr("fourth"));
    }

    function test_claim_revertsOnAGiftThatWasNeverCreated() public {
        uint256 keyPk = _nextKey();
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        this.claimFor(7, keyPk, friend);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        this.claimFor(0, keyPk, friend);
    }

    function test_claim_revertsOnceTheGiftHasEnded() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        vm.prank(sender);
        escrow.takeBack(giftId);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        this.claimFor(giftId, keyPk, friend);
    }

    function test_claim_revertsBeforeTheOpenTime() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.opensAt = uint64(block.timestamp) + 1 days;
        t.expiry = t.opensAt + 1 days;
        uint256 giftId = _create(sender, t, "", keyPk, AMOUNT);
        vm.expectRevert(GiftEscrow.NotOpenYet.selector);
        this.claimFor(giftId, keyPk, friend);
    }

    function test_claim_revertsFromExpiryOn() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        vm.warp(escrow.getGift(giftId).expiry);
        vm.expectRevert(GiftEscrow.GiftExpired.selector);
        this.claimFor(giftId, keyPk, friend);
    }

    function test_claim_revertsWhileTheApproverIsStopped() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        vm.prank(owner);
        escrow.stopApprover();
        vm.expectRevert(GiftEscrow.ApproverStopped.selector);
        this.claimFor(giftId, keyPk, friend);
    }

    function test_claim_revertsOnARefusedRecipient() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        vm.expectRevert(GiftEscrow.BadRecipient.selector);
        this.claimFor(giftId, keyPk, address(0));
        vm.expectRevert(GiftEscrow.BadRecipient.selector);
        this.claimFor(giftId, keyPk, address(escrow));
        escrow.setRecipientRefused(friend, true);
        vm.expectRevert(GiftEscrow.BadRecipient.selector);
        this.claimFor(giftId, keyPk, friend);
    }

    function test_claim_revertsOnASecondSlotForTheSameRecipient() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        _claim(giftId, keyPk, friend);
        vm.expectRevert(GiftEscrow.AlreadyClaimed.selector);
        this.claimFor(giftId, keyPk, friend);
    }

    function test_claim_revertsOnABadKeySignature() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        uint64 deadline = _deadline();
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        bytes memory good = _keySig(keyPk, giftId, friend);
        bytes[] memory bad = new bytes[](6);
        bad[0] = _keySig(STRANGER_PK, giftId, friend);
        bad[1] = _keySig(keyPk, giftId, stranger);
        bad[2] = _declineSig(keyPk, giftId);
        bad[3] = _highS(good);
        bad[4] = abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(2)));
        bad[5] = _keySig(keyPk, giftId + 1, friend);
        for (uint256 i = 0; i < bad.length; ++i) {
            vm.expectRevert(GiftEscrow.BadKeySignature.selector);
            escrow.claim(giftId, friend, bad[i], approval, deadline);
        }
        escrow.claim(giftId, friend, good, approval, deadline);
    }

    function test_claim_approvalDeadlineWindow() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        uint64 nowTs = uint64(block.timestamp);

        bytes memory keySig = _keySig(keyPk, giftId, friend);
        uint64 late = nowTs - 1;
        bytes memory lateApproval = _approval(APPROVER_PK, giftId, friend, late);
        vm.expectRevert(GiftEscrow.ApprovalExpired.selector);
        escrow.claim(giftId, friend, keySig, lateApproval, late);

        uint64 far = nowTs + escrow.MAX_APPROVAL_WINDOW() + 1;
        bytes memory farApproval = _approval(APPROVER_PK, giftId, friend, far);
        vm.expectRevert(GiftEscrow.ApprovalWindowTooLong.selector);
        escrow.claim(giftId, friend, keySig, farApproval, far);

        escrow.claim(giftId, friend, _keySig(keyPk, giftId, friend), _approval(APPROVER_PK, giftId, friend, nowTs), nowTs);
        uint64 edge = nowTs + escrow.MAX_APPROVAL_WINDOW();
        escrow.claim(
            giftId, stranger, _keySig(keyPk, giftId, stranger), _approval(APPROVER_PK, giftId, stranger, edge), edge
        );
        assertEq(escrow.getGift(giftId).claimed, 2);
    }

    function test_claim_revertsOnABadApproval() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes[] memory bad = new bytes[](7);
        bad[0] = _approval(STRANGER_PK, giftId, friend, deadline);
        bad[1] = _approval(APPROVER_PK, giftId, stranger, deadline);
        bad[2] = _approval(APPROVER_PK, giftId, friend, deadline + 1);
        bad[3] = _approval(keyPk, giftId, friend, deadline);
        bad[4] = _highS(_approval(APPROVER_PK, giftId, friend, deadline));
        bad[5] = _sign(APPROVER_PK, escrow.claimDigest(giftId, friend));
        bad[6] = _sign(APPROVER_PK, escrow.approvalDigest(giftId, friend, deadline, escrow.approvalEpoch() + 1));
        for (uint256 i = 0; i < bad.length; ++i) {
            vm.expectRevert(GiftEscrow.BadApproval.selector);
            escrow.claim(giftId, friend, keySig, bad[i], deadline);
        }
    }

    function test_claim_holderGate() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.gateToken = address(otherStock);
        t.gateMin = 10;
        uint256 giftId = _create(sender, t, "", keyPk, AMOUNT);

        otherStock.mint(friend, 9);
        vm.expectRevert(GiftEscrow.GateNotMet.selector);
        this.claimFor(giftId, keyPk, friend);
        otherStock.mint(friend, 1);
        _claim(giftId, keyPk, friend);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    function test_claim_revertsWhenTheTokenNoLongerAllowsTheOriginalSender() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        escrow.setSenderBlocked(address(stock), sender, true);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        this.claimFor(giftId, keyPk, friend);
    }

    function test_claim_aFailedPayoutUndoesTheWholeClaim() public {
        (uint256 giftId, uint256 keyPk) = _drop(2);
        escrow.setPayReverts(true);
        vm.expectRevert(TestEscrow.PayRefused.selector);
        this.claimFor(giftId, keyPk, friend);
        assertFalse(escrow.hasClaimed(giftId, friend));
        assertEq(escrow.getGift(giftId).claimed, 0);
        assertEq(escrow.liabilities(address(stock)), 2 * AMOUNT);
    }

    function test_claim_ignoresPauseAndDelisting() public {
        (uint256 giftId, uint256 keyPk) = _drop(2);
        vm.startPrank(owner);
        escrow.pause();
        escrow.delistToken(address(stock));
        vm.stopPrank();
        _claim(giftId, keyPk, friend);
        assertEq(stock.balanceOf(friend), AMOUNT);
    }

    // ---------------------------------------------------------------- decline

    function test_decline_sendsAPersonalGiftBackToItsSender() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        bytes memory sig = _declineSig(keyPk, giftId);
        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.GiftDeclined(giftId, sender, AMOUNT);
        vm.prank(stranger);
        escrow.decline(giftId, sig);
        assertEq(stock.balanceOf(sender), FUNDING);
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.Declined));
        assertEq(escrow.liabilities(address(stock)), 0);
    }

    function test_decline_reverts() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        (uint256 dropId, uint256 dropKey) = _drop(2);
        bytes memory sig = _declineSig(keyPk, giftId);
        bytes memory dropSig = _declineSig(dropKey, dropId);
        bytes memory strangerSig = _declineSig(STRANGER_PK, giftId);
        bytes memory claimTypeSig = _keySig(keyPk, giftId, sender);

        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.decline(99, sig);
        vm.expectRevert(GiftEscrow.NotPersonalGift.selector);
        escrow.decline(dropId, dropSig);
        vm.expectRevert(GiftEscrow.BadKeySignature.selector);
        escrow.decline(giftId, strangerSig);
        vm.expectRevert(GiftEscrow.BadKeySignature.selector);
        escrow.decline(giftId, claimTypeSig);
        vm.expectRevert(GiftEscrow.BadKeySignature.selector);
        escrow.decline(giftId, _highS(sig));

        escrow.decline(giftId, sig);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.decline(giftId, sig);
    }

    function test_decline_aFailedPayoutUndoesIt() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        escrow.setPayReverts(true);
        bytes memory sig = _declineSig(keyPk, giftId);
        vm.expectRevert(TestEscrow.PayRefused.selector);
        escrow.decline(giftId, sig);
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.Open));
        assertEq(escrow.liabilities(address(stock)), AMOUNT);
    }

    // ---------------------------------------------------------------- takeBack

    function test_takeBack_returnsAPersonalGiftToItsSender() public {
        (uint256 giftId,) = _personal();
        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.GiftTakenBack(giftId, sender, AMOUNT);
        vm.prank(sender);
        escrow.takeBack(giftId);
        assertEq(stock.balanceOf(sender), FUNDING);
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.TakenBack));
        assertEq(escrow.liabilities(address(stock)), 0);
        assertEq(escrow.slotsLeft(giftId), 0);
    }

    function test_takeBack_worksBeforeAnUnlockDate() public {
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.opensAt = uint64(block.timestamp) + 2 days;
        t.expiry = t.opensAt + 1 days;
        uint256 giftId = _create(sender, t, "", keyPk, AMOUNT);
        vm.prank(sender);
        escrow.takeBack(giftId);
        assertEq(stock.balanceOf(sender), FUNDING);
    }

    function test_takeBack_reverts() public {
        (uint256 giftId,) = _personal();
        (uint256 dropId,) = _drop(2);

        vm.prank(sender);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.takeBack(99);
        vm.prank(stranger);
        vm.expectRevert(GiftEscrow.NotSender.selector);
        escrow.takeBack(giftId);
        vm.prank(sender);
        vm.expectRevert(GiftEscrow.NotPersonalGift.selector);
        escrow.takeBack(dropId);

        vm.warp(escrow.getGift(giftId).expiry);
        vm.prank(sender);
        vm.expectRevert(GiftEscrow.GiftExpired.selector);
        escrow.takeBack(giftId);
    }

    function test_takeBack_aFailedPayoutUndoesIt() public {
        (uint256 giftId,) = _personal();
        escrow.setPayReverts(true);
        vm.prank(sender);
        vm.expectRevert(TestEscrow.PayRefused.selector);
        escrow.takeBack(giftId);
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.Open));
    }

    // ---------------------------------------------------------------- close

    function test_close_returnsOnlyTheUnclaimedSlots() public {
        (uint256 giftId, uint256 keyPk) = _drop(5);
        _claim(giftId, keyPk, friend);
        _claim(giftId, keyPk, stranger);

        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.DropClosed(giftId, sender, 3 * AMOUNT, 3);
        vm.prank(sender);
        escrow.close(giftId);

        assertEq(stock.balanceOf(sender), FUNDING - 2 * AMOUNT);
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.Closed));
        assertEq(escrow.liabilities(address(stock)), 0);
        assertEq(stock.balanceOf(address(escrow)), 0);
    }

    function test_close_stillWorksAfterExpiry() public {
        (uint256 giftId,) = _drop(2);
        vm.warp(escrow.getGift(giftId).expiry + 1 days);
        vm.prank(sender);
        escrow.close(giftId);
        assertEq(stock.balanceOf(sender), FUNDING);
    }

    function test_close_reverts() public {
        (uint256 giftId,) = _personal();
        (uint256 dropId,) = _drop(2);

        vm.prank(sender);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.close(99);
        vm.prank(stranger);
        vm.expectRevert(GiftEscrow.NotSender.selector);
        escrow.close(dropId);
        vm.prank(sender);
        vm.expectRevert(GiftEscrow.NotADrop.selector);
        escrow.close(giftId);

        vm.prank(sender);
        escrow.close(dropId);
        vm.prank(sender);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.close(dropId);
    }

    function test_close_aFailedPayoutUndoesIt() public {
        (uint256 dropId,) = _drop(2);
        escrow.setPayReverts(true);
        vm.prank(sender);
        vm.expectRevert(TestEscrow.PayRefused.selector);
        escrow.close(dropId);
        assertEq(uint8(escrow.getGift(dropId).state), uint8(GiftEscrow.State.Open));
    }

    // ---------------------------------------------------------------- refund

    function test_refund_anyoneSendsTheUnclaimedRestToTheSender() public {
        (uint256 giftId, uint256 keyPk) = _drop(4);
        _claim(giftId, keyPk, friend);
        vm.warp(escrow.getGift(giftId).expiry);

        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.GiftRefunded(giftId, sender, 3 * AMOUNT, 3);
        vm.prank(stranger);
        escrow.refund(giftId);

        assertEq(stock.balanceOf(sender), FUNDING - AMOUNT);
        assertEq(stock.balanceOf(stranger), 0);
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.Refunded));
        assertEq(escrow.liabilities(address(stock)), 0);
    }

    function test_refund_reverts() public {
        (uint256 giftId,) = _personal();
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.refund(99);
        vm.expectRevert(GiftEscrow.GiftNotExpired.selector);
        escrow.refund(giftId);
        vm.warp(escrow.getGift(giftId).expiry);
        escrow.refund(giftId);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        escrow.refund(giftId);
    }

    function test_refund_aFailedPayoutUndoesIt() public {
        (uint256 giftId,) = _personal();
        vm.warp(escrow.getGift(giftId).expiry);
        escrow.setPayReverts(true);
        vm.expectRevert(TestEscrow.PayRefused.selector);
        escrow.refund(giftId);
        assertEq(uint8(escrow.getGift(giftId).state), uint8(GiftEscrow.State.Open));
        assertEq(escrow.liabilities(address(stock)), AMOUNT);
    }

    // ---------------------------------------------------------------- the approver

    function test_scheduleApprover_takesEffectOnlyAfterTheDelay() public {
        uint64 effectiveAt = uint64(block.timestamp) + escrow.APPROVER_DELAY();
        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.ApproverScheduled(approverAddr, nextApprover, effectiveAt);
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);

        (address next, uint64 at) = escrow.pendingApprover();
        assertEq(next, nextApprover);
        assertEq(at, effectiveAt);
        assertEq(escrow.approver(), approverAddr);

        vm.warp(effectiveAt - 1);
        assertEq(escrow.approver(), approverAddr);
        vm.warp(effectiveAt);
        assertEq(escrow.approver(), nextApprover);
        (next, at) = escrow.pendingApprover();
        assertEq(next, address(0));
        assertEq(at, 0);
    }

    function test_scheduleApprover_reverts() public {
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        escrow.scheduleApprover(address(0));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.scheduleApprover(nextApprover);
    }

    function test_scheduleApprover_againRestartsTheClock() public {
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + 47 hours);
        address third = makeAddr("third approver");
        vm.prank(owner);
        escrow.scheduleApprover(third);
        vm.warp(block.timestamp + 2 hours);
        assertEq(escrow.approver(), approverAddr);
        vm.warp(block.timestamp + 46 hours);
        assertEq(escrow.approver(), third);
    }

    function test_scheduleApprover_settlesADueChangeFirst() public {
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY());
        address third = makeAddr("third approver");
        uint64 effectiveAt = uint64(block.timestamp) + escrow.APPROVER_DELAY();
        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.ApproverScheduled(nextApprover, third, effectiveAt);
        vm.prank(owner);
        escrow.scheduleApprover(third);
        assertEq(escrow.approver(), nextApprover);
    }

    function test_cancelApproverChange() public {
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NoApproverChange.selector);
        escrow.cancelApproverChange();

        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.cancelApproverChange();

        vm.expectEmit(true, false, false, false, address(escrow));
        emit GiftEscrow.ApproverChangeCancelled(nextApprover);
        vm.prank(owner);
        escrow.cancelApproverChange();
        vm.warp(block.timestamp + escrow.APPROVER_DELAY());
        assertEq(escrow.approver(), approverAddr);

        // Once a change has taken effect there is nothing left to cancel.
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY());
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NoApproverChange.selector);
        escrow.cancelApproverChange();
        assertEq(escrow.approver(), nextApprover);
    }

    function test_stopApprover() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.stopApprover();

        vm.expectEmit(true, false, false, false, address(escrow));
        emit GiftEscrow.ApproverHalted(approverAddr);
        vm.prank(owner);
        escrow.stopApprover();
        assertTrue(escrow.approverStopped());
        assertEq(escrow.approver(), approverAddr);

        vm.prank(owner);
        vm.expectRevert(GiftEscrow.ApproverAlreadyStopped.selector);
        escrow.stopApprover();
    }

    function test_stopApprover_settlesFirst_soItStopsTheApproverNowInEffect() public {
        vm.startPrank(owner);
        escrow.stopApprover();
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY());
        assertFalse(escrow.approverStopped());
        vm.expectEmit(true, false, false, false, address(escrow));
        emit GiftEscrow.ApproverHalted(nextApprover);
        escrow.stopApprover();
        vm.stopPrank();
        assertTrue(escrow.approverStopped());
    }

    /// @dev V3-C13 and V3-C80: one epoch per approver term. A stop and a change that takes effect each add one,
    ///      the change from its effectiveAt whether or not anything has settled it, and nothing else moves it.
    function test_approvalEpoch_movesByOneOnEachStopAndEachChangeThatTakesEffect_andOnNothingElse() public {
        assertEq(escrow.approvalEpoch(), 0);
        vm.startPrank(owner);
        escrow.pause();
        escrow.unpause();
        escrow.scheduleApprover(nextApprover);
        escrow.cancelApproverChange();
        assertEq(escrow.approvalEpoch(), 0, "pausing, scheduling or cancelling moved the epoch");

        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY() - 1);
        assertEq(escrow.approvalEpoch(), 0, "a waiting change moved the epoch early");
        vm.warp(block.timestamp + 1);
        assertEq(escrow.approvalEpoch(), 1, "a rotation that took effect left the epoch alone");
        escrow.pause();
        assertEq(escrow.approver(), nextApprover);
        assertEq(escrow.approvalEpoch(), 1, "settling counted the rotation twice");

        escrow.stopApprover();
        assertEq(escrow.approvalEpoch(), 2, "a stop moved the epoch by other than one");
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY());
        assertFalse(escrow.approverStopped());
        assertEq(escrow.approvalEpoch(), 3, "lifting the stop left the epoch alone");

        // A stop that lands while a change is due settles it first and still adds exactly one to what was shown.
        escrow.stopApprover();
        vm.stopPrank();
        assertEq(escrow.approvalEpoch(), 4, "a stop with a change due moved the epoch by other than one");
        assertTrue(escrow.approverStopped());
    }

    function test_approverChanged_firesOnceAtSettlement_withTheStopFlag() public {
        (uint256 drop, uint256 keyPk) = _drop(3);
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY());

        // Creation never settles the approver, so nothing is announced until a call that does.
        vm.recordLogs();
        _personal();
        assertEq(_approverChangedLogs().length, 0);

        vm.recordLogs();
        vm.prank(owner);
        escrow.pause();
        Vm.Log[] memory changed = _approverChangedLogs();
        assertEq(changed.length, 1);
        assertEq(changed[0].data, abi.encode(approverAddr, nextApprover, false));
        vm.prank(owner);
        escrow.unpause();
        assertEq(_approverChangedLogs().length, 0);

        vm.startPrank(owner);
        escrow.stopApprover();
        escrow.scheduleApprover(approverAddr);
        vm.stopPrank();
        vm.warp(block.timestamp + escrow.APPROVER_DELAY());

        // A claim signed by the incoming approver settles it first, and the announcement says the stop ended.
        vm.recordLogs();
        _claim(drop, keyPk, friend);
        changed = _approverChangedLogs();
        assertEq(changed.length, 1);
        assertEq(changed[0].data, abi.encode(nextApprover, approverAddr, true));
        _claim(drop, keyPk, stranger);
        assertEq(_approverChangedLogs().length, 0);
    }

    function test_checkServerOk_needsTheCurrentApproverWithinTheBuyWindow() public {
        bytes32 terms = keccak256("terms");
        bytes32 route = keccak256("route");
        uint64 nowTs = uint64(block.timestamp);
        uint64 deadline = nowTs + escrow.MAX_BUY_WINDOW();
        bytes memory ok = _sign(APPROVER_PK, escrow.serverOkDigest(sender, terms, 100, 90, route, deadline));
        escrow.checkServerOk(sender, terms, 100, 90, route, deadline, ok);

        bytes memory atNow = _sign(APPROVER_PK, escrow.serverOkDigest(sender, terms, 100, 90, route, nowTs));
        escrow.checkServerOk(sender, terms, 100, 90, route, nowTs, atNow);

        vm.expectRevert(GiftEscrow.ServerOkExpired.selector);
        escrow.checkServerOk(sender, terms, 100, 90, route, nowTs - 1, ok);
        vm.expectRevert(GiftEscrow.ServerOkWindowTooLong.selector);
        escrow.checkServerOk(sender, terms, 100, 90, route, deadline + 1, ok);

        bytes[] memory bad = new bytes[](3);
        bad[0] = _sign(STRANGER_PK, escrow.serverOkDigest(sender, terms, 100, 90, route, deadline));
        bad[1] = _highS(ok);
        bad[2] = _sign(APPROVER_PK, escrow.approvalDigest(1, sender, deadline, 0));
        for (uint256 i = 0; i < bad.length; ++i) {
            vm.expectRevert(GiftEscrow.BadServerOk.selector);
            escrow.checkServerOk(sender, terms, 100, 90, route, deadline, bad[i]);
        }
        // Every field is bound: change one and the same signature fails.
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        escrow.checkServerOk(stranger, terms, 100, 90, route, deadline, ok);
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        escrow.checkServerOk(sender, keccak256("other"), 100, 90, route, deadline, ok);
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        escrow.checkServerOk(sender, terms, 101, 90, route, deadline, ok);
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        escrow.checkServerOk(sender, terms, 100, 1, route, deadline, ok);
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        escrow.checkServerOk(sender, terms, 100, 90, bytes32(0), deadline, ok);
    }

    /// @dev V3-C17. A change that is due but not yet in storage has already handed purchase approvals to
    ///      the new approver, so the first purchase after effectiveAt settles before it checks the signature.
    function test_checkServerOk_usesTheApproverInEffect_evenBeforeAnyoneSettles() public {
        vm.prank(owner);
        escrow.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + escrow.APPROVER_DELAY());
        bytes32 terms = keccak256("terms");
        uint64 deadline = _deadline();
        bytes memory oldOk = _sign(APPROVER_PK, escrow.serverOkDigest(sender, terms, 1, 1, bytes32(0), deadline));
        bytes memory newOk = _sign(NEXT_APPROVER_PK, escrow.serverOkDigest(sender, terms, 1, 1, bytes32(0), deadline));
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        escrow.checkServerOk(sender, terms, 1, 1, bytes32(0), deadline, oldOk);
        escrow.checkServerOk(sender, terms, 1, 1, bytes32(0), deadline, newOk);
    }

    // ---------------------------------------------------------------- pause

    function test_pauseAndUnpause() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.pause();

        vm.expectEmit(false, false, false, true, address(escrow));
        emit Pausable.Paused(owner);
        vm.prank(owner);
        escrow.pause();
        assertTrue(escrow.paused());
        vm.prank(owner);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.pause();

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.unpause();
        vm.expectEmit(false, false, false, true, address(escrow));
        emit Pausable.Unpaused(owner);
        vm.prank(owner);
        escrow.unpause();
        assertFalse(escrow.paused());
        vm.prank(owner);
        vm.expectRevert(Pausable.ExpectedPause.selector);
        escrow.unpause();

        (uint256 giftId,) = _personal();
        assertEq(giftId, 1);
    }

    // ---------------------------------------------------------------- the token list

    function test_listToken() public {
        PlainToken fresh = new PlainToken("Fresh", "FRS");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.listToken(address(fresh));

        vm.expectEmit(true, false, false, false, address(escrow));
        emit GiftEscrow.TokenListed(address(fresh));
        vm.prank(owner);
        escrow.listToken(address(fresh));
        assertTrue(escrow.isListed(address(fresh)));
        assertEq(escrow.listedTokens()[2], address(fresh));

        vm.startPrank(owner);
        vm.expectRevert(GiftEscrow.AlreadyListed.selector);
        escrow.listToken(address(fresh));
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        escrow.listToken(address(0));
        PlainToken coin = new PlainToken("Pay-in coin", "USD");
        escrow.setNotStock(address(coin), true);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        escrow.listToken(address(coin));
        vm.stopPrank();
    }

    function test_listToken_capsTheListAt32() public {
        vm.startPrank(owner);
        for (uint256 i = escrow.listedTokens().length; i < escrow.MAX_TOKENS(); ++i) {
            escrow.listToken(address(new PlainToken("Filler", "FIL")));
        }
        assertEq(escrow.listedTokens().length, 32);
        address extra = address(new PlainToken("Extra", "EXT"));
        vm.expectRevert(GiftEscrow.TooManyTokens.selector);
        escrow.listToken(extra);
        escrow.delistToken(address(otherStock));
        escrow.listToken(extra);
        vm.stopPrank();
        assertEq(escrow.listedTokens().length, 32);
    }

    function test_delistToken() public {
        PlainToken third = new PlainToken("Third", "THR");
        vm.prank(owner);
        escrow.listToken(address(third));

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.delistToken(address(stock));

        vm.expectEmit(true, false, false, false, address(escrow));
        emit GiftEscrow.TokenDelisted(address(stock));
        vm.prank(owner);
        escrow.delistToken(address(stock));
        address[] memory listed = escrow.listedTokens();
        assertEq(listed.length, 2);
        assertEq(listed[0], address(third));
        assertEq(listed[1], address(otherStock));
        assertFalse(escrow.isListed(address(stock)));

        vm.prank(owner);
        escrow.delistToken(address(otherStock));
        listed = escrow.listedTokens();
        assertEq(listed.length, 1);
        assertEq(listed[0], address(third));

        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NotListed.selector);
        escrow.delistToken(address(stock));

        uint256 keyPk = _nextKey();
        _createExpectRevert(_terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT, GiftEscrow.TokenNotListed.selector);
    }

    // ---------------------------------------------------------------- rescueSurplus

    function test_rescueSurplus_paysOnlyWhatIsAboveLiabilities() public {
        _drop(4);
        stock.mint(address(escrow), 123);
        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.SurplusRescued(address(stock), stranger, 123);
        vm.prank(owner);
        escrow.rescueSurplus(address(stock), stranger);
        assertEq(stock.balanceOf(stranger), 123);
        assertEq(stock.balanceOf(address(escrow)), 4 * AMOUNT);

        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NothingToRescue.selector);
        escrow.rescueSurplus(address(stock), stranger);
    }

    function test_rescueSurplus_paysNothingWhenTheVaultIsShort() public {
        _drop(4);
        deal(address(stock), address(escrow), 4 * AMOUNT - 1);
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NothingToRescue.selector);
        escrow.rescueSurplus(address(stock), stranger);
    }

    function test_rescueSurplus_anUnlistedStrayToken() public {
        PlainToken stray = new PlainToken("Stray", "STR");
        stray.mint(address(escrow), 5e18);
        vm.prank(owner);
        escrow.rescueSurplus(address(stray), stranger);
        assertEq(stray.balanceOf(stranger), 5e18);
    }

    function test_rescueSurplus_nativeCoin() public {
        _personal();
        vm.deal(address(escrow), 1 ether);
        vm.expectEmit(true, true, false, true, address(escrow));
        emit GiftEscrow.SurplusRescued(address(0), stranger, 1 ether);
        vm.prank(owner);
        escrow.rescueSurplus(address(0), stranger);
        assertEq(stranger.balance, 1 ether);
        assertEq(address(escrow).balance, 0);
        assertEq(stock.balanceOf(address(escrow)), AMOUNT);

        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NothingToRescue.selector);
        escrow.rescueSurplus(address(0), stranger);
    }

    function test_rescueSurplus_reverts() public {
        stock.mint(address(escrow), 1);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.rescueSurplus(address(stock), stranger);
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        escrow.rescueSurplus(address(stock), address(0));
    }

    function test_rescueSurplus_cannotDrainAnOwedTokenThroughItsSecondAddress() public {
        TwinToken twin = new TwinToken();
        vm.prank(owner);
        escrow.listToken(address(twin));
        twin.mint(sender, 10 * AMOUNT);
        vm.prank(sender);
        twin.approve(address(escrow), type(uint256).max);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.token = address(twin);
        _create(sender, t, "", keyPk, AMOUNT);
        twin.mint(address(escrow), 7);

        // Through the front, everything looks like surplus; the check after paying catches it.
        address front = twin.front();
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.Insolvent.selector, address(twin)));
        escrow.rescueSurplus(front, stranger);
        assertEq(twin.balanceOf(address(escrow)), 3 * AMOUNT + 7);

        // The real surplus still comes out through the real address.
        vm.prank(owner);
        escrow.rescueSurplus(address(twin), stranger);
        assertEq(twin.balanceOf(stranger), 7);
    }

    function test_rescueSurplus_aShortTokenBlocksOnlyItsOwnRescue() public {
        _drop(2);
        otherStock.mint(sender, 3 * AMOUNT);
        vm.prank(sender);
        otherStock.approve(address(escrow), type(uint256).max);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(3, vm.addr(keyPk));
        t.token = address(otherStock);
        _create(sender, t, "", keyPk, AMOUNT);
        // An issuer seizure leaves the vault one unit short in the first token.
        deal(address(stock), address(escrow), 2 * AMOUNT - 1);
        otherStock.mint(address(escrow), 9);
        vm.deal(address(escrow), 1 ether);

        vm.startPrank(owner);
        escrow.rescueSurplus(address(0), stranger);
        escrow.rescueSurplus(address(otherStock), stranger);
        vm.expectRevert(GiftEscrow.NothingToRescue.selector);
        escrow.rescueSurplus(address(stock), stranger);
        vm.stopPrank();

        assertEq(stranger.balance, 1 ether);
        assertEq(otherStock.balanceOf(stranger), 9);
        assertEq(otherStock.balanceOf(address(escrow)), 3 * AMOUNT);
        assertEq(stock.balanceOf(address(escrow)), 2 * AMOUNT - 1);
    }

    function test_rescueSurplus_revertsWhenTheTransferTakesMoreThanTheSurplus() public {
        SurchargeToken surcharge = new SurchargeToken();
        vm.prank(owner);
        escrow.listToken(address(surcharge));
        surcharge.mint(sender, 10 * AMOUNT);
        vm.prank(sender);
        surcharge.approve(address(escrow), type(uint256).max);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(2, vm.addr(keyPk));
        t.token = address(surcharge);
        _create(sender, t, "", keyPk, AMOUNT);
        surcharge.mint(address(escrow), 5);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.Insolvent.selector, address(surcharge)));
        escrow.rescueSurplus(address(surcharge), stranger);
        assertEq(surcharge.balanceOf(address(escrow)), 2 * AMOUNT + 5);
    }

    /// @dev V3-C39, a gap first kept on purpose and then decided again (threat model section 6.7). An owed token
    ///      whose balanceOf fails used to block every rescue. No gift in it can pay out either, because every payout
    ///      reads that balance, so the check before paying now leaves it out, whether it reverts or burns all the gas
    ///      it is handed.
    function test_rescueSurplus_anUnreadableOwedTokenNoLongerBlocksOtherRescues() public {
        (FragileReadToken fragile, uint256 giftId) = _fragileGift();
        FragileReadToken.Mode[2] memory modes = [FragileReadToken.Mode.Revert, FragileReadToken.Mode.BurnGas];
        for (uint256 i = 0; i < modes.length; ++i) {
            fragile.setMode(modes[i]);
            vm.deal(address(escrow), 1 ether);
            otherStock.mint(address(escrow), 9);
            vm.startPrank(owner);
            escrow.rescueSurplus(address(0), stranger);
            escrow.rescueSurplus(address(otherStock), stranger);
            vm.stopPrank();
        }
        assertEq(stranger.balance, 2 ether);
        assertEq(otherStock.balanceOf(stranger), 18);

        fragile.setMode(FragileReadToken.Mode.Revert);
        vm.prank(owner);
        vm.expectRevert(FragileReadToken.ReadRefused.selector);
        escrow.rescueSurplus(address(fragile), stranger);
        // The payout reads the balance under the same cap as the check and refuses a failed read (V3-C3 (b)).
        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, address(fragile)));
        escrow.takeBack(giftId);
        assertEq(escrow.liabilities(address(fragile)), AMOUNT);
    }

    /// @dev V3-C8 (a). An owed token that turns unreadable while the rescue pays is skipped, the same as
    ///      one that was unreadable before: a token able to break its own reads could lie in them too, so its failure
    ///      says nothing either way, and none of its gifts can pay out while it stays broken.
    function test_rescueSurplus_anOwedTokenThatTurnsUnreadableDuringItIsSkipped() public {
        (FragileReadToken fragile,) = _fragileGift();
        ReentrantToken flipper = new ReentrantToken();
        flipper.mint(address(escrow), 5);
        flipper.arm(address(fragile), abi.encodeCall(FragileReadToken.setMode, (FragileReadToken.Mode.Revert)));
        vm.prank(owner);
        escrow.rescueSurplus(address(flipper), stranger);
        assertEq(flipper.balanceOf(stranger), 5);
        assertEq(flipper.balanceOf(address(escrow)), 0);
        assertEq(uint8(fragile.mode()), uint8(FragileReadToken.Mode.Revert));

        fragile.setMode(FragileReadToken.Mode.Honest);
        assertEq(fragile.balanceOf(address(escrow)), AMOUNT);
        assertEq(escrow.liabilities(address(fragile)), AMOUNT);
    }

    /// @dev A failed read counts for nothing on either side of the rescue, whatever number its revert leaves behind:
    ///      one that fails before paying with a huge number and then answers its real, lower balance is left out, and
    ///      one that answers before and then fails leaving zero, which would look drained, is skipped.
    function test_rescueSurplus_aFailedReadEitherSideIsSkipped_whateverNumberItLeaves() public {
        MisleadingReadToken mis = new MisleadingReadToken();
        _listedGift(mis, 1);
        ReentrantToken flipper = new ReentrantToken();

        mis.setFailing(true, type(uint256).max);
        flipper.mint(address(escrow), 5);
        flipper.arm(address(mis), abi.encodeCall(MisleadingReadToken.setFailing, (false, 0)));
        vm.prank(owner);
        escrow.rescueSurplus(address(flipper), stranger);
        assertFalse(mis.failing());

        flipper.mint(address(escrow), 5);
        flipper.arm(address(mis), abi.encodeCall(MisleadingReadToken.setFailing, (true, 0)));
        vm.prank(owner);
        escrow.rescueSurplus(address(flipper), stranger);
        assertTrue(mis.failing());

        assertEq(flipper.balanceOf(stranger), 10);
        mis.setFailing(false, 0);
        assertEq(mis.balanceOf(address(escrow)), AMOUNT);
        assertEq(escrow.liabilities(address(mis)), AMOUNT);
    }

    /// @dev A case found in review, run in the core. The owed token answers only while the vault holds more than a
    ///      resting amount of what the rescue pays out, so it reads fine before paying and fails after. Before V3-C8 (a)
    ///      also skipped a read that fails after the rescue pays, such a token, once gifted, froze every rescue of
    ///      native coin and of the token it watches.
    function test_rescueSurplus_aTokenReadableOnlyAwayFromRestNoLongerBlocksARescue() public {
        RestingToken resting = new RestingToken();
        _listedGift(resting, 1);
        _listedGift(otherStock, 3);

        resting.arm(address(0), 0);
        vm.deal(address(escrow), 1 ether);
        vm.prank(owner);
        escrow.rescueSurplus(address(0), stranger);
        assertEq(stranger.balance, 1 ether);

        resting.arm(address(otherStock), 3 * AMOUNT);
        otherStock.mint(address(escrow), 9);
        vm.prank(owner);
        escrow.rescueSurplus(address(otherStock), stranger);
        assertEq(otherStock.balanceOf(stranger), 9);
        assertEq(otherStock.balanceOf(address(escrow)), 3 * AMOUNT);

        resting.disarm();
        assertEq(resting.balanceOf(address(escrow)), AMOUNT);
        assertEq(escrow.liabilities(address(resting)), AMOUNT);
    }

    /// @dev V3-C8 (a) makes the floor carry the alias check: a read that fails after the rescue pays is skipped, so a
    ///      read the caller starved there would let a rescue through an alias lower the real token unseen. The real
    ///      address here runs out of gas unless handed nearly all of BALANCE_READ_GAS, and the rescue goes through
    ///      the alias with its gas limit swept one step at a time past both reads. No limit may let it pay; each is
    ///      refused with BalanceReadGasTooLow, Insolvent or plain out of gas.
    function test_rescueSurplus_noGasLimitLetsARescueThroughAnAliasLowerTheRealToken() public {
        FragileTwinToken twin = new FragileTwinToken();
        _listedGift(twin, 3);
        twin.mint(address(escrow), 7);
        // Like FragileReadToken, it spends well under 1,000 gas before gasleft(), with the optimizer on or off.
        twin.setMinGas(escrow.BALANCE_READ_GAS() - 1_000);
        twin.setMode(FragileReadToken.Mode.NeedsGas);
        address front = twin.front();

        bool sawGasTooLow;
        bool sawInsolvent;
        bool drained;
        for (uint256 g = 100_000; g <= 300_000; g += 100) {
            vm.prank(owner);
            try escrow.rescueSurplus{gas: g}(front, stranger) {
                drained = true;
                break;
            } catch (bytes memory reason) {
                if (reason.length < 4) continue;
                bytes4 selector = bytes4(reason);
                if (selector == GiftEscrow.BalanceReadGasTooLow.selector) sawGasTooLow = true;
                if (selector == GiftEscrow.Insolvent.selector) sawInsolvent = true;
            }
        }
        assertFalse(drained, "a rescue through the alias lowered the real token");
        assertTrue(sawGasTooLow, "no starved rescue was refused with BalanceReadGasTooLow");
        assertTrue(sawInsolvent, "no rescue got far enough to be refused Insolvent");
        assertEq(twin.ledgerOf(address(escrow)), 3 * AMOUNT + 7);

        vm.prank(owner);
        escrow.rescueSurplus(address(twin), stranger);
        assertEq(twin.ledgerOf(stranger), 7);
    }

    /// @dev The floor runs before the read, so a starved read never reaches the token at all. The sweep finds the
    ///      lowest gas limit at which the rescue gets as far as its first balance read and is refused there; at that
    ///      limit the owed token's balanceOf must not be called.
    function test_rescueSurplus_aStarvedReadIsRefusedBeforeTheTokenIsCalled() public {
        (FragileReadToken fragile,) = _fragileGift();
        vm.deal(address(escrow), 1 ether);
        uint256 g = 20_000;
        bool refused;
        for (; g <= 300_000; g += 50) {
            vm.prank(owner);
            try escrow.rescueSurplus{gas: g}(address(0), stranger) {
                break;
            } catch (bytes memory reason) {
                if (reason.length >= 4 && bytes4(reason) == GiftEscrow.BalanceReadGasTooLow.selector) {
                    refused = true;
                    break;
                }
            }
        }
        assertTrue(refused, "no gas limit was refused with BalanceReadGasTooLow");
        vm.expectCall(address(fragile), abi.encodeCall(FragileReadToken.balanceOf, (address(escrow))), 0);
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.BalanceReadGasTooLow.selector);
        escrow.rescueSurplus{gas: g}(address(0), stranger);
    }

    /// @dev The bound on _otherOwedBalances counts on this: a watched token is read twice, and one whose read fails
    ///      before the rescue pays is not read again after, so a broken token costs the rescue one capped read.
    function test_rescueSurplus_readsAWatchedTokenTwiceAndAnUnwatchedOneOnce() public {
        (FragileReadToken fragile,) = _fragileGift();
        _listedGift(otherStock, 1);
        fragile.setMode(FragileReadToken.Mode.Revert);
        vm.deal(address(escrow), 1 ether);
        vm.expectCall(address(fragile), abi.encodeCall(FragileReadToken.balanceOf, (address(escrow))), 1);
        vm.expectCall(address(otherStock), abi.encodeCall(otherStock.balanceOf, (address(escrow))), 2);
        vm.prank(owner);
        escrow.rescueSurplus(address(0), stranger);
    }

    /// @dev Sweeps the rescue's gas limit one step at a time past both balance reads. The owed token runs out of gas
    ///      unless handed nearly all of BALANCE_READ_GAS, so without the floor a read the caller starved would pass for
    ///      a token that cannot be read. The floor refuses every such limit with its own error instead; the alias
    ///      sweep above shows why that matters once such a token is skipped.
    function test_rescueSurplus_aStarvedReadGetsItsOwnErrorAndNeverMakesAnHonestTokenLookShort() public {
        (FragileReadToken fragile,) = _fragileGift();
        // The token spends 342 gas before gasleft(), 489 with the optimizer off as coverage builds it.
        fragile.setMinGas(escrow.BALANCE_READ_GAS() - 1_000);
        fragile.setMode(FragileReadToken.Mode.NeedsGas);
        vm.deal(address(escrow), 1 ether);
        bool sawGasTooLow;
        bool paid;
        for (uint256 g = 100_000; g <= 300_000; g += 100) {
            vm.prank(owner);
            try escrow.rescueSurplus{gas: g}(address(0), stranger) {
                paid = true;
                break;
            } catch (bytes memory reason) {
                if (reason.length < 4) continue;
                bytes4 selector = bytes4(reason);
                assertTrue(selector != GiftEscrow.Insolvent.selector, "a starved read made an honest token look short");
                if (selector == GiftEscrow.BalanceReadGasTooLow.selector) sawGasTooLow = true;
            }
        }
        assertTrue(sawGasTooLow, "no starved rescue was refused with BalanceReadGasTooLow");
        assertTrue(paid, "the rescue never succeeded with enough gas");
        assertEq(stranger.balance, 1 ether);
    }

    // ---------------------------------------------------------------- ownership

    function test_ownership_movesInTwoSteps() public {
        vm.expectEmit(true, true, false, false, address(escrow));
        emit Ownable2Step.OwnershipTransferStarted(owner, stranger);
        vm.prank(owner);
        escrow.transferOwnership(stranger);
        assertEq(escrow.owner(), owner);
        assertEq(escrow.pendingOwner(), stranger);

        vm.prank(friend);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, friend));
        escrow.acceptOwnership();

        vm.expectEmit(true, true, false, false, address(escrow));
        emit Ownable.OwnershipTransferred(owner, stranger);
        vm.prank(stranger);
        escrow.acceptOwnership();
        assertEq(escrow.owner(), stranger);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        escrow.pause();
    }

    function test_transferOwnership_onlyTheOwner() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.transferOwnership(stranger);
    }

    function test_renounceOwnership_alwaysReverts() public {
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.RenounceDisabled.selector);
        escrow.renounceOwnership();
        assertEq(escrow.owner(), owner);
    }

    // ---------------------------------------------------------------- reads

    function test_getGift_ofAnUnknownIdIsEmpty() public view {
        GiftEscrow.Gift memory g = escrow.getGift(12345);
        assertEq(uint8(g.state), uint8(GiftEscrow.State.None));
        assertEq(g.sender, address(0));
        assertEq(escrow.slotsLeft(12345), 0);
        assertFalse(escrow.hasClaimed(12345, friend));
    }

    function test_approverStopped_readsTheEffectiveState() public {
        vm.startPrank(owner);
        escrow.stopApprover();
        escrow.scheduleApprover(nextApprover);
        vm.stopPrank();
        vm.warp(block.timestamp + escrow.APPROVER_DELAY() - 1);
        assertTrue(escrow.approverStopped());
        vm.warp(block.timestamp + 1);
        assertFalse(escrow.approverStopped());
    }

    function test_termsHash_matchesAnIndependentEncoding() public {
        GiftEscrow.GiftTerms memory t = _terms(9, makeAddr("key"));
        t.opensAt = 1;
        t.gateToken = address(otherStock);
        t.gateMin = 3;
        bytes memory note = hex"0102";
        bytes32 expected = keccak256(
            abi.encode(
                keccak256(bytes(GIFT_TERMS_TYPE)),
                t.token,
                t.slots,
                t.opensAt,
                t.expiry,
                t.gateToken,
                t.gateMin,
                keccak256(note),
                t.claimKey
            )
        );
        assertEq(escrow.termsHash(t, note), expected);
        assertTrue(escrow.termsHash(t, hex"0103") != expected);
        t.claimKey = makeAddr("other key");
        assertTrue(escrow.termsHash(t, note) != expected);
    }

    // ---------------------------------------------------------------- shared signing vectors

    uint256 internal constant VECTOR_CHAIN_ID = 8453;
    address internal constant VECTOR_VAULT = 0x4d6F690000000000000000000000000000000003;
    address internal constant V_SENDER = 0x1111111111111111111111111111111111111111;
    address internal constant V_RECIPIENT = 0x2222222222222222222222222222222222222222;
    address internal constant V_TOKEN = 0x3333333333333333333333333333333333333333;
    address internal constant V_GATE = 0x4444444444444444444444444444444444444444;
    address internal constant V_KEY = 0x5555555555555555555555555555555555555555;
    uint256 internal constant V_GIFT_ID = 42;
    uint64 internal constant V_DEADLINE = 1_794_700_300;
    /// @dev Not zero, so an encoder that always signs epoch zero fails against this vector.
    uint64 internal constant V_EPOCH = 3;

    /// @dev Proves every digest against an encoding built here from the type strings, then writes the vectors
    ///      the server and browser tests check their own encoders against (V3-C12).
    function test_writesTheSharedTypedDataVectors() public {
        vm.chainId(VECTOR_CHAIN_ID);
        deployCodeTo(
            "TestEscrow.sol:TestEscrow", abi.encode(owner, approverAddr, SERVICE_END, new address[](0)), VECTOR_VAULT
        );
        TestEscrow v = TestEscrow(VECTOR_VAULT);
        bytes32 separator = keccak256(
            abi.encode(keccak256(bytes(DOMAIN_TYPE)), keccak256("Moi"), keccak256("3"), VECTOR_CHAIN_ID, VECTOR_VAULT)
        );

        assertEq(v.KEY_PROOF_TYPEHASH(), keccak256(bytes(KEY_PROOF_TYPE)));
        assertEq(v.CLAIM_TYPEHASH(), keccak256(bytes(CLAIM_TYPE)));
        assertEq(v.DECLINE_TYPEHASH(), keccak256(bytes(DECLINE_TYPE)));
        assertEq(v.APPROVAL_TYPEHASH(), keccak256(bytes(APPROVAL_TYPE)));
        assertEq(v.GIFT_TERMS_TYPEHASH(), keccak256(bytes(GIFT_TERMS_TYPE)));
        assertEq(v.SERVER_OK_TYPEHASH(), keccak256(bytes(SERVER_OK_TYPE)));

        string memory root = "v3";
        string memory domain = "domain";
        vm.serializeString(domain, "name", "Moi");
        vm.serializeString(domain, "version", "3");
        vm.serializeString(domain, "chainId", vm.toString(VECTOR_CHAIN_ID));
        vm.serializeAddress(domain, "verifyingContract", VECTOR_VAULT);
        domain = vm.serializeBytes32(domain, "separator", separator);
        vm.serializeString(root, "domain", domain);

        bytes32 structHash = keccak256(abi.encode(keccak256(bytes(KEY_PROOF_TYPE)), V_SENDER));
        assertEq(v.keyProofDigest(V_SENDER), _typed(separator, structHash));
        string memory entry = "KeyProof";
        vm.serializeString(entry, "type", KEY_PROOF_TYPE);
        vm.serializeAddress(entry, "sender", V_SENDER);
        vm.serializeBytes32(entry, "structHash", structHash);
        entry = vm.serializeBytes32(entry, "digest", _typed(separator, structHash));
        vm.serializeString(root, "KeyProof", entry);

        structHash = keccak256(abi.encode(keccak256(bytes(CLAIM_TYPE)), V_GIFT_ID, V_RECIPIENT));
        assertEq(v.claimDigest(V_GIFT_ID, V_RECIPIENT), _typed(separator, structHash));
        entry = "Claim";
        vm.serializeString(entry, "type", CLAIM_TYPE);
        vm.serializeString(entry, "giftId", vm.toString(V_GIFT_ID));
        vm.serializeAddress(entry, "recipient", V_RECIPIENT);
        vm.serializeBytes32(entry, "structHash", structHash);
        entry = vm.serializeBytes32(entry, "digest", _typed(separator, structHash));
        vm.serializeString(root, "Claim", entry);

        structHash = keccak256(abi.encode(keccak256(bytes(DECLINE_TYPE)), V_GIFT_ID));
        assertEq(v.declineDigest(V_GIFT_ID), _typed(separator, structHash));
        entry = "Decline";
        vm.serializeString(entry, "type", DECLINE_TYPE);
        vm.serializeString(entry, "giftId", vm.toString(V_GIFT_ID));
        vm.serializeBytes32(entry, "structHash", structHash);
        entry = vm.serializeBytes32(entry, "digest", _typed(separator, structHash));
        vm.serializeString(root, "Decline", entry);

        structHash =
            keccak256(abi.encode(keccak256(bytes(APPROVAL_TYPE)), V_GIFT_ID, V_RECIPIENT, V_DEADLINE, V_EPOCH));
        assertEq(v.approvalDigest(V_GIFT_ID, V_RECIPIENT, V_DEADLINE, V_EPOCH), _typed(separator, structHash));
        entry = "Approval";
        vm.serializeString(entry, "type", APPROVAL_TYPE);
        vm.serializeString(entry, "giftId", vm.toString(V_GIFT_ID));
        vm.serializeAddress(entry, "recipient", V_RECIPIENT);
        vm.serializeString(entry, "deadline", vm.toString(V_DEADLINE));
        vm.serializeString(entry, "epoch", vm.toString(V_EPOCH));
        vm.serializeBytes32(entry, "structHash", structHash);
        entry = vm.serializeBytes32(entry, "digest", _typed(separator, structHash));
        vm.serializeString(root, "Approval", entry);

        bytes32 terms = _writeGiftTermsVector(v, separator, root);
        _writeServerOkVector(v, separator, root, terms);
    }

    function _writeGiftTermsVector(TestEscrow v, bytes32 separator, string memory root)
        internal
        returns (bytes32 structHash)
    {
        GiftEscrow.GiftTerms memory t = GiftEscrow.GiftTerms({
            token: V_TOKEN,
            slots: 25,
            opensAt: 1_794_703_600,
            expiry: 1_795_304_800,
            gateToken: V_GATE,
            gateMin: 1e18,
            claimKey: V_KEY
        });
        bytes memory note = bytes("a note from moi");
        structHash = keccak256(
            abi.encode(
                keccak256(bytes(GIFT_TERMS_TYPE)),
                t.token,
                t.slots,
                t.opensAt,
                t.expiry,
                t.gateToken,
                t.gateMin,
                keccak256(note),
                t.claimKey
            )
        );
        assertEq(v.termsHash(t, note), structHash);
        string memory entry = "GiftTerms";
        vm.serializeString(entry, "type", GIFT_TERMS_TYPE);
        vm.serializeAddress(entry, "token", t.token);
        vm.serializeString(entry, "slots", vm.toString(t.slots));
        vm.serializeString(entry, "opensAt", vm.toString(t.opensAt));
        vm.serializeString(entry, "expiry", vm.toString(t.expiry));
        vm.serializeAddress(entry, "gateToken", t.gateToken);
        vm.serializeString(entry, "gateMin", vm.toString(t.gateMin));
        vm.serializeBytes(entry, "note", note);
        vm.serializeBytes32(entry, "noteHash", keccak256(note));
        vm.serializeAddress(entry, "claimKey", t.claimKey);
        vm.serializeBytes32(entry, "structHash", structHash);
        entry = vm.serializeBytes32(entry, "digest", _typed(separator, structHash));
        vm.serializeString(root, "GiftTerms", entry);
    }

    function _writeServerOkVector(TestEscrow v, bytes32 separator, string memory root, bytes32 terms) internal {
        uint256 amountIn = 25_000_000;
        uint256 minStockOut = 123_456_789;
        bytes32 route = keccak256(hex"ad43f73d");
        bytes32 structHash = keccak256(
            abi.encode(keccak256(bytes(SERVER_OK_TYPE)), V_SENDER, terms, amountIn, minStockOut, route, V_DEADLINE)
        );
        assertEq(v.serverOkDigest(V_SENDER, terms, amountIn, minStockOut, route, V_DEADLINE), _typed(separator, structHash));
        string memory entry = "ServerOk";
        vm.serializeString(entry, "type", SERVER_OK_TYPE);
        vm.serializeAddress(entry, "sender", V_SENDER);
        vm.serializeBytes32(entry, "terms", terms);
        vm.serializeString(entry, "amountIn", vm.toString(amountIn));
        vm.serializeString(entry, "minStockOut", vm.toString(minStockOut));
        vm.serializeBytes32(entry, "route", route);
        vm.serializeString(entry, "deadline", vm.toString(V_DEADLINE));
        vm.serializeBytes32(entry, "structHash", structHash);
        entry = vm.serializeBytes32(entry, "digest", _typed(separator, structHash));
        string memory json = vm.serializeString(root, "ServerOk", entry);
        vm.writeJson(json, "./test/vectors/v3-typed-data.json");
    }

    function _typed(bytes32 separator, bytes32 structHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", separator, structHash));
    }

    // ---------------------------------------------------------------- shortcuts

    /// @dev An external hop so vm.expectRevert can sit before a claim whose signatures need view calls.
    function claimFor(uint256 giftId, uint256 keyPk, address recipient) external {
        _claim(giftId, keyPk, recipient);
    }

    /// @dev The ApproverChanged logs this escrow emitted since the last recordLogs, which this call also clears.
    function _approverChangedLogs() internal view returns (Vm.Log[] memory found) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        found = new Vm.Log[](logs.length);
        uint256 n;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(escrow) && logs[i].topics[0] == GiftEscrow.ApproverChanged.selector) {
                found[n++] = logs[i];
            }
        }
        assembly ("memory-safe") {
            mstore(found, n)
        }
    }

    function _fragileGift() internal returns (FragileReadToken fragile, uint256 giftId) {
        fragile = new FragileReadToken();
        vm.prank(owner);
        escrow.listToken(address(fragile));
        fragile.mint(sender, AMOUNT);
        vm.prank(sender);
        fragile.approve(address(escrow), type(uint256).max);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.token = address(fragile);
        giftId = _create(sender, t, "", keyPk, AMOUNT);
    }

    function _createExpectRevert(
        GiftEscrow.GiftTerms memory t,
        bytes memory note,
        uint256 keyPk,
        uint256 amount,
        bytes4 err
    ) internal {
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(sender));
        vm.expectRevert(err);
        vm.prank(sender);
        escrow.createGift(t, note, proof, amount);
    }
}
