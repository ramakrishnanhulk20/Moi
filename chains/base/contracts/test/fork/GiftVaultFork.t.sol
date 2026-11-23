// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// GiftVault against Coinbase's real NVDAc stock token, Base's real B20 factory and Base's real Policy Registry,
// on a copy of Base mainnet at the latest block. Run from chains/base/contracts:
//   forge test --fork-url https://mainnet.base.org --hardfork base:Cobalt --match-path "test/fork/GiftVaultFork.t.sol"
// Every token-side refusal below comes from Base's own precompiles, and blocked addresses are set by
// impersonating the real admin of block list 5.
// Does NOT cover: Denim-only token rules (Foundry 1.8.6 runs Cobalt-era token logic on a fork, so the executor
// rule on every transfer path and the token's own address as a receiver are proven on base-anvil v1.5.1 and live
// Base Sepolia instead); an issuer pausing NVDAc, seizure, or a multiplier change while a gift is open (the unit
// suite covers those on base-std's mocks); an allow list replacing block list 5; other stock tokens as gifts;
// malformed signatures and hostile gate tokens (unit suite); mainnet gas prices and the L1 data fee; fuzz or
// invariant runs; anything off chain.

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftVault} from "../../src/GiftVault.sol";

contract GiftVaultForkTest is Test {
    address internal constant NVDA = 0xb20000000000000000000078ee7ce2fE4908108C;
    /// @dev HIMSc, a second live Coinbase stock token, used only as a recipient that must be refused.
    address internal constant HIMS = 0xB20000000000000000000043a599976181Bcf336;
    /// @dev Aerodrome NVDAc pool. Stock tokens keep balances inside the precompile, so tests fund
    ///      wallets with real transfers from it instead of deal.
    address internal constant POOL = 0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC;
    /// @dev A sanctioned address that block list 5 refuses.
    address internal constant BLOCKED = 0x098B716B8Aaf21512996dC57EB0615e2383E2f96;
    /// @dev Admin of block list 5 in the Policy Registry, read with policyAdmin(5).
    address internal constant POLICY_ADMIN = 0xEC0F05C174e54FBf0Fe16ad930a8AFEbCe612812;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    uint64 internal constant BLOCKLIST = 5;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end (C7).
    uint64 internal constant SERVICE_END = 1_814_399_999;

    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant STRANGER_APPROVER_PK = 0xBAD;
    uint256 internal constant FIRST_CLAIM_KEY_PK = 0xC1A1;
    /// @dev 10 NVDAc. Stock tokens have 8 decimals.
    uint256 internal constant FUNDING = 10e8;
    /// @dev Half an NVDAc per slot.
    uint256 internal constant AMOUNT = 0.5e8;
    uint64 internal constant LIFETIME = 7 days;

    IB20Asset internal nvda = IB20Asset(NVDA);
    GiftVault internal vault;
    address internal owner;
    address internal approver;
    address internal sender;
    address internal friend;
    address internal stranger;
    uint256 private _keyCount;

    function setUp() public {
        assertEq(block.chainid, 8453, "run with --fork-url pointing at Base mainnet");
        assertEq(nvda.decimals(), 8);
        assertEq(nvda.policyId(B20Constants.TRANSFER_SENDER_POLICY), BLOCKLIST);
        assertEq(nvda.policyId(B20Constants.TRANSFER_RECEIVER_POLICY), BLOCKLIST);
        assertEq(nvda.policyId(B20Constants.TRANSFER_EXECUTOR_POLICY), BLOCKLIST);
        assertEq(StdPrecompiles.POLICY_REGISTRY.policyAdmin(BLOCKLIST), POLICY_ADMIN);
        assertGe(nvda.balanceOf(POOL), FUNDING * 2);

        owner = makeAddr("owner");
        approver = vm.addr(APPROVER_PK);
        sender = makeAddr("sender");
        friend = makeAddr("friend");
        stranger = makeAddr("stranger");

        address[] memory tokens = new address[](1);
        tokens[0] = NVDA;
        vault = new GiftVault(owner, approver, SERVICE_END, tokens);
        assertTrue(vault.isListed(NVDA));
        assertEq(nvda.balanceOf(address(vault)), 0);

        vm.prank(POOL);
        assertTrue(nvda.transfer(sender, FUNDING));
        assertEq(nvda.balanceOf(sender), FUNDING);
    }

    function _nextKeyPk() internal returns (uint256) {
        return FIRST_CLAIM_KEY_PK + _keyCount++;
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _params(uint32 slots, uint256 amountPerSlot, address key)
        internal
        view
        returns (GiftVault.CreateParams memory p)
    {
        p.token = NVDA;
        p.amountPerSlot = amountPerSlot;
        p.slots = slots;
        p.claimKey = key;
        p.expiry = uint64(block.timestamp) + LIFETIME;
    }

    /// @dev Approves exactly the total, as Moi's sender flow will, then locks it.
    function _createWith(GiftVault.CreateParams memory p, uint256 keyPk) internal returns (uint256 giftId) {
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(sender));
        vm.startPrank(sender);
        nvda.approve(address(vault), p.amountPerSlot * p.slots);
        giftId = vault.createGift(p, proof);
        vm.stopPrank();
    }

    function _create(uint32 slots) internal returns (uint256 giftId, uint256 keyPk) {
        keyPk = _nextKeyPk();
        giftId = _createWith(_params(slots, AMOUNT, vm.addr(keyPk)), keyPk);
    }

    function _keySig(uint256 keyPk, uint256 giftId, address recipient) internal view returns (bytes memory) {
        return _sign(keyPk, vault.claimDigest(giftId, recipient));
    }

    function _approval(uint256 approverPk, uint256 giftId, address recipient, uint64 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(approverPk, vault.approvalDigest(giftId, recipient, deadline));
    }

    function _deadline() internal view returns (uint64) {
        return uint64(block.timestamp) + 5 minutes;
    }

    function _claim(uint256 giftId, uint256 keyPk, address recipient) internal {
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, recipient);
        bytes memory approval = _approval(APPROVER_PK, giftId, recipient, deadline);
        vault.claim(giftId, recipient, keySig, deadline, approval);
    }

    function _setBlocked(address account, bool blocked) internal {
        address[] memory accounts = new address[](1);
        accounts[0] = account;
        vm.prank(POLICY_ADMIN);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(BLOCKLIST, blocked, accounts);
    }

    function _assertStillOpen(uint256 giftId, uint256 owed) internal view {
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftVault.State.Open));
        assertEq(vault.liabilities(NVDA), owed);
        assertEq(nvda.balanceOf(address(vault)), owed);
    }

    // (a) Also the gas figures for a one-slot createGift and an ungated claim.
    function test_personalGiftCreateThenClaimPaysRecipientExactlyWithMemo() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        assertEq(nvda.balanceOf(address(vault)), AMOUNT);
        assertEq(nvda.balanceOf(sender), FUNDING - AMOUNT);
        assertEq(vault.liabilities(NVDA), AMOUNT);
        assertTrue(vault.claimKeyUsed(vm.addr(keyPk)));

        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);

        vm.expectEmit(address(vault));
        emit GiftVault.GiftClaimed(giftId, friend, friend, AMOUNT, 1);
        vm.expectEmit(NVDA);
        emit IB20.Transfer(address(vault), friend, AMOUNT);
        vm.expectEmit(NVDA);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(friend);
        vault.claim(giftId, friend, keySig, deadline, approval);

        assertEq(nvda.balanceOf(friend), AMOUNT);
        assertEq(nvda.balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(NVDA), 0);
        assertTrue(vault.hasClaimed(giftId, friend));
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftVault.State.Claimed));
    }

    // (b)
    function test_strangerSubmitsClaimAndTokensStillGoToSignedRecipient() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);

        vm.expectEmit(address(vault));
        emit GiftVault.GiftClaimed(giftId, friend, stranger, AMOUNT, 1);
        vm.prank(stranger);
        vault.claim(giftId, friend, keySig, deadline, approval);

        assertEq(nvda.balanceOf(friend), AMOUNT);
        assertEq(nvda.balanceOf(stranger), 0);
    }

    // (c)
    function test_approvalForDifferentRecipientReverts() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approvalForStranger = _approval(APPROVER_PK, giftId, stranger, deadline);

        vm.expectRevert(GiftVault.BadApproval.selector);
        vault.claim(giftId, friend, keySig, deadline, approvalForStranger);
        _assertStillOpen(giftId, AMOUNT);
    }

    // (d)
    function test_approvalPastDeadlineOrBeyondWindowReverts() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        bytes memory keySig = _keySig(keyPk, giftId, friend);

        uint64 lapsed = uint64(block.timestamp);
        bytes memory lapsedApproval = _approval(APPROVER_PK, giftId, friend, lapsed);
        vm.warp(block.timestamp + 1);
        vm.expectRevert(GiftVault.ApprovalExpired.selector);
        vault.claim(giftId, friend, keySig, lapsed, lapsedApproval);

        uint64 tooFar = uint64(block.timestamp) + vault.MAX_APPROVAL_WINDOW() + 1;
        bytes memory tooFarApproval = _approval(APPROVER_PK, giftId, friend, tooFar);
        vm.expectRevert(GiftVault.ApprovalWindowTooLong.selector);
        vault.claim(giftId, friend, keySig, tooFar, tooFarApproval);
        _assertStillOpen(giftId, AMOUNT);
    }

    // (e)
    function test_approvalByNonApproverReverts() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory forged = _approval(STRANGER_APPROVER_PK, giftId, friend, deadline);

        vm.expectRevert(GiftVault.BadApproval.selector);
        vault.claim(giftId, friend, keySig, deadline, forged);
        _assertStillOpen(giftId, AMOUNT);
    }

    // (f)
    function test_secondClaimOfAPersonalGiftReverts() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        vault.claim(giftId, friend, keySig, deadline, approval);

        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vault.claim(giftId, friend, keySig, deadline, approval);
        assertEq(nvda.balanceOf(friend), AMOUNT);
    }

    // (g)
    function test_claimToBlockedAddressRefusedByTokenAndGiftStaysOpen() public {
        assertFalse(StdPrecompiles.POLICY_REGISTRY.isAuthorized(BLOCKLIST, BLOCKED));
        (uint256 giftId, uint256 keyPk) = _create(1);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, BLOCKED);
        bytes memory approval = _approval(APPROVER_PK, giftId, BLOCKED, deadline);

        vm.expectRevert(
            abi.encodeWithSelector(IB20.PolicyForbids.selector, B20Constants.TRANSFER_RECEIVER_POLICY, BLOCKLIST)
        );
        vault.claim(giftId, BLOCKED, keySig, deadline, approval);
        _assertStillOpen(giftId, AMOUNT);
        assertEq(nvda.balanceOf(BLOCKED), 0);
    }

    // (h)
    function test_blockedSenderCannotBeReleasedAndRefundIsRefusedByToken() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        assertTrue(vault.senderAllowed(giftId));

        _setBlocked(sender, true);
        assertFalse(StdPrecompiles.POLICY_REGISTRY.isAuthorized(BLOCKLIST, sender));
        assertFalse(vault.senderAllowed(giftId));

        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        vm.expectRevert(GiftVault.SenderNotAllowed.selector);
        vault.claim(giftId, friend, keySig, deadline, approval);
        _assertStillOpen(giftId, AMOUNT);

        // The sender is now blocked as a receiver too, so the token itself refuses the refund.
        vm.warp(vault.getGift(giftId).expiry);
        vm.expectRevert(
            abi.encodeWithSelector(IB20.PolicyForbids.selector, B20Constants.TRANSFER_RECEIVER_POLICY, BLOCKLIST)
        );
        vault.refund(giftId);
        _assertStillOpen(giftId, AMOUNT);
    }

    // (i)
    function test_refundOnlyFromExpiryAndClaimAtExpiryReverts() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        uint64 expiry = vault.getGift(giftId).expiry;

        vm.warp(expiry - 1);
        vm.expectRevert(GiftVault.GiftNotExpired.selector);
        vault.refund(giftId);

        vm.warp(expiry);
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        vm.expectRevert(GiftVault.GiftExpired.selector);
        vault.claim(giftId, friend, keySig, deadline, approval);

        vm.expectEmit(address(vault));
        emit GiftVault.GiftRefunded(giftId, sender, AMOUNT, 1);
        vm.prank(stranger);
        vault.refund(giftId);

        assertEq(nvda.balanceOf(sender), FUNDING);
        assertEq(nvda.balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(NVDA), 0);
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftVault.State.Refunded));
    }

    // (j)
    function test_unlistedTokenRefusedAndOnlyCreatedAssetTokensCanBeListed() public {
        uint256 keyPk = _nextKeyPk();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        p.token = HIMS;
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(sender));
        vm.prank(sender);
        vm.expectRevert(GiftVault.TokenNotListed.selector);
        vault.createGift(p, proof);

        assertFalse(StdPrecompiles.B20_FACTORY.isB20(USDC));
        vm.prank(owner);
        vm.expectRevert(GiftVault.NotAssetB20.selector);
        vault.setTokenListed(USDC, true);
        assertFalse(vault.isListed(USDC));

        address uncreated = address((uint160(0xB2) << 152) | uint160(0xCAFE));
        assertTrue(StdPrecompiles.B20_FACTORY.isB20(uncreated));
        vm.prank(owner);
        vm.expectRevert(GiftVault.NotAssetB20.selector);
        vault.setTokenListed(uncreated, true);

        vm.expectEmit(address(vault));
        emit GiftVault.TokenListed(HIMS, true);
        vm.prank(owner);
        vault.setTokenListed(HIMS, true);
        assertTrue(vault.isListed(HIMS));
    }

    // (k)
    function test_keyProofCopiedByAnotherAddressRevertsAndKeyStaysUnused() public {
        uint256 keyPk = _nextKeyPk();
        address key = vm.addr(keyPk);
        GiftVault.CreateParams memory p = _params(1, AMOUNT, key);
        bytes memory senderProof = _sign(keyPk, vault.keyProofDigest(sender));

        vm.prank(stranger);
        vm.expectRevert(GiftVault.BadKeyProof.selector);
        vault.createGift(p, senderProof);
        assertFalse(vault.claimKeyUsed(key));

        vm.startPrank(sender);
        nvda.approve(address(vault), AMOUNT);
        uint256 giftId = vault.createGift(p, senderProof);
        vm.stopPrank();
        assertEq(vault.getGift(giftId).claimKey, key);
        assertTrue(vault.claimKeyUsed(key));
    }

    // (l)
    function test_rescueSurplusReturnsOnlyTheSurplus() public {
        (uint256 giftId, uint256 keyPk) = _create(1);

        vm.prank(owner);
        vm.expectRevert(GiftVault.NothingToRescue.selector);
        vault.rescueSurplus(NVDA, owner);

        uint256 stray = 0.25e8;
        vm.prank(POOL);
        assertTrue(nvda.transfer(address(vault), stray));
        assertEq(nvda.balanceOf(address(vault)), AMOUNT + stray);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.rescueSurplus(NVDA, stranger);

        vm.expectEmit(address(vault));
        emit GiftVault.SurplusRescued(NVDA, owner, stray);
        vm.prank(owner);
        vault.rescueSurplus(NVDA, owner);
        assertEq(nvda.balanceOf(owner), stray);
        _assertStillOpen(giftId, AMOUNT);

        vm.prank(owner);
        vm.expectRevert(GiftVault.NothingToRescue.selector);
        vault.rescueSurplus(NVDA, owner);

        _claim(giftId, keyPk, friend);
        assertEq(nvda.balanceOf(friend), AMOUNT);
    }

    // (m)
    function test_renounceOwnershipReverts() public {
        vm.prank(owner);
        vm.expectRevert(GiftVault.RenounceDisabled.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), owner);
    }

    // (n)
    function test_pauseBlocksCreateAndClaimButNotDeclineCloseOrRefund() public {
        (uint256 personal, uint256 personalKey) = _create(1);
        (uint256 drop, uint256 dropKey) = _create(3);
        (uint256 expiring,) = _create(2);
        vm.prank(owner);
        vault.pause();

        uint256 newKeyPk = _nextKeyPk();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(newKeyPk));
        bytes memory proof = _sign(newKeyPk, vault.keyProofDigest(sender));
        vm.startPrank(sender);
        nvda.approve(address(vault), AMOUNT);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.createGift(p, proof);
        vm.stopPrank();

        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(dropKey, drop, friend);
        bytes memory approval = _approval(APPROVER_PK, drop, friend, deadline);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.claim(drop, friend, keySig, deadline, approval);

        bytes memory declineSig = _sign(personalKey, vault.declineDigest(personal));
        vault.decline(personal, declineSig);
        vm.prank(sender);
        vault.close(drop);
        vm.warp(vault.getGift(expiring).expiry);
        vault.refund(expiring);
        assertEq(nvda.balanceOf(sender), FUNDING);
        assertEq(nvda.balanceOf(address(vault)), 0);
    }

    // (o)
    function test_giftSharesPerSlotFollowTheTokensMultiplier() public {
        (uint256 giftId,) = _create(1);
        assertGt(nvda.uiMultiplier(), 1e18);
        uint256 shares = vault.giftSharesPerSlot(giftId);
        assertEq(shares, nvda.toUIAmount(AMOUNT));
        assertGt(shares, AMOUNT);
    }

    // (p)
    function test_threeSlotDropEndToEndWithMemos() public {
        (uint256 giftId, uint256 keyPk) = _create(3);
        assertEq(nvda.balanceOf(address(vault)), 3 * AMOUNT);
        address[4] memory recipients = [friend, makeAddr("second"), makeAddr("third"), makeAddr("fourth")];

        for (uint32 i = 0; i < 3; ++i) {
            uint64 deadline = _deadline();
            bytes memory keySig = _keySig(keyPk, giftId, recipients[i]);
            bytes memory approval = _approval(APPROVER_PK, giftId, recipients[i], deadline);
            vm.expectEmit(address(vault));
            emit GiftVault.GiftClaimed(giftId, recipients[i], stranger, AMOUNT, i + 1);
            vm.expectEmit(NVDA);
            emit IB20.Transfer(address(vault), recipients[i], AMOUNT);
            vm.expectEmit(NVDA);
            emit IB20.Memo(address(vault), bytes32(giftId));
            vm.prank(stranger);
            vault.claim(giftId, recipients[i], keySig, deadline, approval);
            assertEq(nvda.balanceOf(recipients[i]), AMOUNT);
        }
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftVault.State.Claimed));
        assertEq(vault.slotsLeft(giftId), 0);

        uint64 lastDeadline = _deadline();
        bytes memory lastKeySig = _keySig(keyPk, giftId, recipients[3]);
        bytes memory lastApproval = _approval(APPROVER_PK, giftId, recipients[3], lastDeadline);
        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vault.claim(giftId, recipients[3], lastKeySig, lastDeadline, lastApproval);
        assertEq(nvda.balanceOf(recipients[3]), 0);
        assertEq(nvda.balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(NVDA), 0);
    }

    // (q) Also the gas figure for decline.
    function test_declineReturnsThePersonalGiftToItsSenderWithMemo() public {
        (uint256 giftId, uint256 keyPk) = _create(1);
        bytes memory declineSig = _sign(keyPk, vault.declineDigest(giftId));

        vm.expectEmit(address(vault));
        emit GiftVault.GiftDeclined(giftId, sender, AMOUNT);
        vm.expectEmit(NVDA);
        emit IB20.Transfer(address(vault), sender, AMOUNT);
        vm.expectEmit(NVDA);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(friend);
        vault.decline(giftId, declineSig);

        assertEq(nvda.balanceOf(sender), FUNDING);
        assertEq(nvda.balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(NVDA), 0);
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftVault.State.Declined));
    }

    // (r)
    function test_createGiftRefusedOnceTheVaultIsOnBlockList5() public {
        _setBlocked(address(vault), true);
        assertFalse(StdPrecompiles.POLICY_REGISTRY.isAuthorized(BLOCKLIST, address(vault)));

        uint256 keyPk = _nextKeyPk();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(sender));
        vm.startPrank(sender);
        nvda.approve(address(vault), AMOUNT);
        vm.expectRevert(GiftVault.VaultNotAuthorized.selector);
        vault.createGift(p, proof);
        vm.stopPrank();
        assertFalse(vault.claimKeyUsed(vm.addr(keyPk)));
        assertEq(nvda.balanceOf(sender), FUNDING);

        _setBlocked(address(vault), false);
        vm.prank(sender);
        vault.createGift(p, proof);
        assertEq(nvda.balanceOf(address(vault)), AMOUNT);
    }

    // (s) The gas figures for a 500-slot createGift, a gated claim and close.
    function test_gatedDropOf500SlotsClaimThenClose() public {
        uint256 keyPk = _nextKeyPk();
        uint256 perSlot = 1e5;
        GiftVault.CreateParams memory p = _params(500, perSlot, vm.addr(keyPk));
        p.gateToken = NVDA;
        p.gateMin = 1e8;
        uint256 giftId = _createWith(p, keyPk);
        assertEq(nvda.balanceOf(address(vault)), 500 * perSlot);

        vm.prank(POOL);
        assertTrue(nvda.transfer(friend, 1e8));
        _claim(giftId, keyPk, friend);
        assertEq(nvda.balanceOf(friend), 1e8 + perSlot);

        vm.expectEmit(address(vault));
        emit GiftVault.DropClosed(giftId, sender, 499 * perSlot, 499);
        vm.prank(sender);
        vault.close(giftId);
        assertEq(nvda.balanceOf(sender), FUNDING - perSlot);
        assertEq(nvda.balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(NVDA), 0);
    }

    // (t) Also the gas figure for refund.
    function test_partialDropRefundReturnsTheRestWithMemo() public {
        (uint256 giftId, uint256 keyPk) = _create(3);
        _claim(giftId, keyPk, friend);
        vm.warp(vault.getGift(giftId).expiry);

        vm.expectEmit(address(vault));
        emit GiftVault.GiftRefunded(giftId, sender, 2 * AMOUNT, 2);
        vm.expectEmit(NVDA);
        emit IB20.Transfer(address(vault), sender, 2 * AMOUNT);
        vm.expectEmit(NVDA);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(stranger);
        vault.refund(giftId);

        assertEq(nvda.balanceOf(sender), FUNDING - AMOUNT);
        assertEq(nvda.balanceOf(friend), AMOUNT);
        assertEq(nvda.balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(NVDA), 0);
    }

    // (u)
    function test_claimToAnotherLiveStockTokenIsRefused() public {
        assertTrue(StdPrecompiles.B20_FACTORY.isB20Initialized(HIMS));
        (uint256 giftId, uint256 keyPk) = _create(2);
        address[3] memory refused = [HIMS, NVDA, address(vault)];
        for (uint256 i = 0; i < refused.length; ++i) {
            uint64 deadline = _deadline();
            bytes memory keySig = _keySig(keyPk, giftId, refused[i]);
            bytes memory approval = _approval(APPROVER_PK, giftId, refused[i], deadline);
            vm.expectRevert(GiftVault.BadRecipient.selector);
            vault.claim(giftId, refused[i], keySig, deadline, approval);
        }
        _assertStillOpen(giftId, 2 * AMOUNT);
    }

    // (v)
    function test_gateRefusesARecipientBelowTheMinimum() public {
        uint256 keyPk = _nextKeyPk();
        GiftVault.CreateParams memory p = _params(2, AMOUNT, vm.addr(keyPk));
        p.gateToken = NVDA;
        p.gateMin = 1e8;
        uint256 giftId = _createWith(p, keyPk);
        vm.prank(POOL);
        assertTrue(nvda.transfer(friend, 1e8 - 1));

        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        vm.expectRevert(GiftVault.GateNotMet.selector);
        vault.claim(giftId, friend, keySig, deadline, approval);
        _assertStillOpen(giftId, 2 * AMOUNT);
    }
}
