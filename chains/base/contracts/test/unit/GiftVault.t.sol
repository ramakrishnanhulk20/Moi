// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// GiftVault unit tests on base-std's Solidity reference mocks of the B20 factory, the stock token and the Policy
// Registry. Run with FOUNDRY_PROFILE=unit, which leaves the precompile addresses empty so BaseTest etches the
// mocks there. The stand-in stock token is an ASSET token made through the mock factory, with one block list on
// the sender, receiver, executor and mint receiver scopes and a separate seize-exempt list, the shape Coinbase's
// stock tokens have on mainnet.
// Does NOT cover: Denim rules as the chain runs them (the mocks follow the reference spec, but only base-anvil
// v1.5.1 and live Base Sepolia prove the executor rule on every path and the token-address receiver rule);
// anywhere the Rust precompiles differ from these Solidity mocks (gas, the order of token-side checks, return
// data shapes); Coinbase's real tokens and block list (test/fork does that); mainnet gas; anything off chain.

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {BaseTest} from "base-std-test/lib/BaseTest.sol";
import {MockB20Storage} from "base-std-test/lib/mocks/MockB20Storage.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftVault} from "../../src/GiftVault.sol";

contract GiftVaultTest is BaseTest {
    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant NEXT_APPROVER_PK = 0xA771;
    uint256 internal constant STRANGER_PK = 0xBAD;
    uint256 internal constant FIRST_KEY_PK = 0xC1A1;
    /// @dev 15 Nov 2026. Foundry's default timestamp of 1 would make every time window trivially true.
    uint256 internal constant START = 1_794_700_000;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end (C7).
    uint64 internal constant SERVICE_END = 1_814_399_999;
    /// @dev 1,000 stand-in shares at 8 decimals, as Coinbase's stock tokens use.
    uint256 internal constant FUNDING = 1_000e8;
    uint256 internal constant AMOUNT = 0.5e8;
    uint64 internal constant LIFETIME = 7 days;
    uint256 internal constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    GiftVault internal vault;
    address internal stock;
    address internal otherStock;
    uint64 internal blockList;
    uint64 internal seizeList;
    address internal issuer = makeAddr("issuer");
    address internal owner = makeAddr("owner");
    address internal sender = makeAddr("sender");
    address internal friend = makeAddr("friend");
    address internal stranger = makeAddr("stranger");
    address internal approverAddr = vm.addr(APPROVER_PK);
    address internal nextApprover = vm.addr(NEXT_APPROVER_PK);
    uint256 private _keyCount;

    function setUp() public override {
        super.setUp();
        assertFalse(livePrecompiles, "run with FOUNDRY_PROFILE=unit so base-std etches its mocks");
        vm.warp(START);

        vm.startPrank(issuer);
        blockList = StdPrecompiles.POLICY_REGISTRY.createPolicy(issuer, IPolicyRegistry.PolicyType.BLOCKLIST);
        seizeList = StdPrecompiles.POLICY_REGISTRY.createPolicy(issuer, IPolicyRegistry.PolicyType.BLOCKLIST);
        vm.stopPrank();
        stock = _createStock("moi-unit-stock");
        otherStock = _createStock("moi-unit-other-stock");

        address[] memory tokens = new address[](1);
        tokens[0] = stock;
        vault = new GiftVault(owner, approverAddr, SERVICE_END, tokens);

        vm.prank(issuer);
        IB20(stock).mint(sender, FUNDING);
        vm.prank(sender);
        IB20(stock).approve(address(vault), type(uint256).max);
    }

    // ---------------------------------------------------------------- helpers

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

    function _nextKey() internal returns (uint256) {
        return FIRST_KEY_PK + _keyCount++;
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
        p.token = stock;
        p.amountPerSlot = amountPerSlot;
        p.slots = slots;
        p.claimKey = key;
        p.expiry = uint64(block.timestamp) + LIFETIME;
    }

    function _create(address from, GiftVault.CreateParams memory p, uint256 keyPk) internal returns (uint256 giftId) {
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(from));
        vm.prank(from);
        giftId = vault.createGift(p, proof);
    }

    function _personal() internal returns (uint256 giftId, uint256 keyPk) {
        keyPk = _nextKey();
        giftId = _create(sender, _params(1, AMOUNT, vm.addr(keyPk)), keyPk);
    }

    function _drop(uint32 slots) internal returns (uint256 giftId, uint256 keyPk) {
        keyPk = _nextKey();
        giftId = _create(sender, _params(slots, AMOUNT, vm.addr(keyPk)), keyPk);
    }

    function _gatedDrop(address gateToken, uint256 gateMin) internal returns (uint256 giftId, uint256 keyPk) {
        keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(3, AMOUNT, vm.addr(keyPk));
        p.gateToken = gateToken;
        p.gateMin = gateMin;
        giftId = _create(sender, p, keyPk);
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
        _claimWith(APPROVER_PK, giftId, keyPk, recipient);
    }

    function _claimWith(uint256 approverPk, uint256 giftId, uint256 keyPk, address recipient) internal {
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, recipient);
        bytes memory approval = _approval(approverPk, giftId, recipient, deadline);
        vault.claim(giftId, recipient, keySig, deadline, approval);
    }

    /// @dev Signatures are made before expectRevert, because their digests are external calls themselves.
    function _expectClaimRevert(bytes memory err, uint256 approverPk, uint256 giftId, uint256 keyPk, address recipient)
        internal
    {
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, recipient);
        bytes memory approval = _approval(approverPk, giftId, recipient, deadline);
        vm.expectRevert(err);
        vault.claim(giftId, recipient, keySig, deadline, approval);
    }

    function _expectCreateRevert(GiftVault.CreateParams memory p, uint256 keyPk, bytes4 selector) internal {
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(sender));
        vm.expectRevert(selector);
        vm.prank(sender);
        vault.createGift(p, proof);
    }

    function _setBlocked(address account, bool blocked) internal {
        address[] memory accounts = new address[](1);
        accounts[0] = account;
        vm.prank(issuer);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(blockList, blocked, accounts);
    }

    function _setStockTransfersPaused(bool paused) internal {
        IB20.PausableFeature[] memory features = new IB20.PausableFeature[](1);
        features[0] = IB20.PausableFeature.TRANSFER;
        vm.prank(issuer);
        if (paused) {
            IB20(stock).pause(features);
        } else {
            IB20(stock).unpause(features);
        }
    }

    function _state(uint256 giftId) internal view returns (GiftVault.State) {
        return vault.getGift(giftId).state;
    }

    /// @dev A token whose transfers misbehave, planted at an ASSET-shaped address the mock factory reports as
    ///      created, then listed by the owner. Stands in for a broken token the owner listed by mistake.
    function _misbehavingStock() internal returns (MisbehavingStock fake) {
        address at = address((uint160(0xB2) << 152) | uint160(0xFA4E));
        vm.etch(at, address(new MisbehavingStock()).code);
        vm.store(at, MockB20Storage.initializedSlot(), bytes32(uint256(1)));
        fake = MisbehavingStock(at);
        vm.prank(owner);
        vault.setTokenListed(at, true);
        fake.credit(sender, FUNDING);
    }

    // ---------------------------------------------------------------- constructor

    function test_constructor_setsOwnerApproverServiceEndAndList() public {
        address[] memory tokens = new address[](2);
        tokens[0] = stock;
        tokens[1] = otherStock;
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));

        vm.expectEmit(predicted);
        emit Ownable.OwnershipTransferred(address(0), owner);
        vm.expectEmit(predicted);
        emit GiftVault.ApproverScheduled(address(0), approverAddr, uint64(block.timestamp));
        vm.expectEmit(predicted);
        emit GiftVault.TokenListed(stock, true);
        vm.expectEmit(predicted);
        emit GiftVault.TokenListed(otherStock, true);
        GiftVault fresh = new GiftVault(owner, approverAddr, SERVICE_END, tokens);

        assertEq(address(fresh), predicted);
        assertEq(fresh.owner(), owner);
        assertEq(fresh.approver(), approverAddr);
        assertEq(fresh.serviceEnd(), SERVICE_END);
        assertEq(fresh.nextGiftId(), 1);
        (address pending, uint64 effectiveAt) = fresh.pendingApprover();
        assertEq(pending, address(0));
        assertEq(effectiveAt, 0);
        address[] memory listed = fresh.listedTokens();
        assertEq(listed.length, 2);
        assertEq(listed[0], stock);
        assertEq(listed[1], otherStock);
    }

    function test_constructor_revertsOnZeroOwner() public {
        address[] memory tokens = new address[](0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new GiftVault(address(0), approverAddr, SERVICE_END, tokens);
    }

    function test_constructor_revertsOnZeroApprover() public {
        address[] memory tokens = new address[](0);
        vm.expectRevert(GiftVault.ZeroAddress.selector);
        new GiftVault(owner, address(0), SERVICE_END, tokens);
    }

    function test_constructor_revertsWhenServiceEndIsNotInTheFuture() public {
        address[] memory tokens = new address[](0);
        vm.expectRevert(GiftVault.ServiceEndInPast.selector);
        new GiftVault(owner, approverAddr, uint64(block.timestamp), tokens);
        vm.expectRevert(GiftVault.ServiceEndInPast.selector);
        new GiftVault(owner, approverAddr, uint64(block.timestamp) - 1, tokens);
    }

    function test_constructor_revertsOnATokenThatIsNotAnAssetB20() public {
        address[] memory tokens = new address[](2);
        tokens[0] = stock;
        tokens[1] = makeAddr("not a token");
        vm.expectRevert(GiftVault.NotAssetB20.selector);
        new GiftVault(owner, approverAddr, SERVICE_END, tokens);
    }

    function test_constructor_revertsPastMaxTokens() public {
        uint256 count = vault.MAX_TOKENS() + 1;
        address[] memory tokens = new address[](count);
        for (uint256 i = 0; i < count; ++i) {
            tokens[i] = _createStock(bytes32(i + 1));
        }
        vm.expectRevert(GiftVault.TooManyTokens.selector);
        new GiftVault(owner, approverAddr, SERVICE_END, tokens);
    }

    // ---------------------------------------------------------------- createGift

    function test_createGift_personalGiftRecordsPullsAndEmits() public {
        uint256 keyPk = _nextKey();
        address key = vm.addr(keyPk);
        GiftVault.CreateParams memory p = _params(1, AMOUNT, key);
        p.sealedNote = hex"c0ffee";
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(sender));

        vm.expectEmit(address(vault));
        emit GiftVault.GiftCreated(1, stock, sender, key, AMOUNT, 1, 0, p.expiry, address(0), 0);
        vm.expectEmit(stock);
        emit IB20.Transfer(sender, address(vault), AMOUNT);
        vm.prank(sender);
        uint256 giftId = vault.createGift(p, proof);

        assertEq(giftId, 1);
        assertEq(vault.nextGiftId(), 2);
        assertTrue(vault.claimKeyUsed(key));
        assertEq(vault.liabilities(stock), AMOUNT);
        assertEq(IB20(stock).balanceOf(address(vault)), AMOUNT);
        assertEq(IB20(stock).balanceOf(sender), FUNDING - AMOUNT);
        assertEq(vault.slotsLeft(giftId), 1);

        GiftVault.Gift memory gift = vault.getGift(giftId);
        assertEq(gift.token, stock);
        assertEq(gift.sender, sender);
        assertEq(gift.claimKey, key);
        assertEq(gift.gateToken, address(0));
        assertEq(gift.amountPerSlot, AMOUNT);
        assertEq(gift.gateMin, 0);
        assertEq(gift.opensAt, 0);
        assertEq(gift.expiry, p.expiry);
        assertEq(gift.slots, 1);
        assertEq(gift.claimed, 0);
        assertEq(uint8(gift.state), uint8(GiftVault.State.Open));
        assertEq(gift.sealedNote, hex"c0ffee");
    }

    function test_createGift_dropOf500SlotsPullsTheWholeTotal() public {
        uint256 keyPk = _nextKey();
        uint256 giftId = _create(sender, _params(500, 1e6, vm.addr(keyPk)), keyPk);
        assertEq(IB20(stock).balanceOf(address(vault)), 500e6);
        assertEq(vault.liabilities(stock), 500e6);
        assertEq(vault.slotsLeft(giftId), 500);
    }

    function test_createGift_acceptsEveryBoundary() public {
        address[] memory tokens = new address[](1);
        tokens[0] = stock;
        uint64 shortEnd = uint64(block.timestamp) + 10 days;
        GiftVault shortVault = new GiftVault(owner, approverAddr, shortEnd, tokens);
        vm.prank(sender);
        IB20(stock).approve(address(shortVault), type(uint256).max);

        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        p.expiry = shortEnd;
        p.sealedNote = new bytes(512);
        bytes memory proof = _sign(keyPk, shortVault.keyProofDigest(sender));
        vm.prank(sender);
        shortVault.createGift(p, proof);

        keyPk = _nextKey();
        p = _params(2, AMOUNT, vm.addr(keyPk));
        p.expiry = uint64(block.timestamp) + vault.MIN_CLAIM_WINDOW();
        _create(sender, p, keyPk);

        keyPk = _nextKey();
        p = _params(2, AMOUNT, vm.addr(keyPk));
        p.expiry = uint64(block.timestamp) + vault.MAX_LIFETIME();
        p.opensAt = p.expiry - vault.MIN_CLAIM_WINDOW();
        _create(sender, p, keyPk);

        keyPk = _nextKey();
        p = _params(2, AMOUNT, vm.addr(keyPk));
        p.opensAt = uint64(block.timestamp) - 1 days;
        _create(sender, p, keyPk);
        assertEq(vault.nextGiftId(), 4);
    }

    function test_createGift_revertsForAnUnlistedToken() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        p.token = otherStock;
        _expectCreateRevert(p, keyPk, GiftVault.TokenNotListed.selector);
    }

    function test_createGift_revertsOnZeroAmount() public {
        uint256 keyPk = _nextKey();
        _expectCreateRevert(_params(1, 0, vm.addr(keyPk)), keyPk, GiftVault.ZeroAmount.selector);
    }

    function test_createGift_revertsOnZeroOrTooManySlots() public {
        uint256 keyPk = _nextKey();
        _expectCreateRevert(_params(0, AMOUNT, vm.addr(keyPk)), keyPk, GiftVault.BadSlotCount.selector);
        _expectCreateRevert(_params(501, AMOUNT, vm.addr(keyPk)), keyPk, GiftVault.BadSlotCount.selector);
    }

    function test_createGift_revertsWhenTheTotalWouldOverflow() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(2, type(uint256).max / 2 + 1, vm.addr(keyPk));
        _expectCreateRevert(p, keyPk, GiftVault.AmountTooLarge.selector);
    }

    function test_createGift_revertsOnZeroClaimKey() public {
        uint256 keyPk = _nextKey();
        _expectCreateRevert(_params(1, AMOUNT, address(0)), keyPk, GiftVault.ZeroClaimKey.selector);
    }

    function test_createGift_revertsOnAReusedClaimKey() public {
        (, uint256 keyPk) = _personal();
        _expectCreateRevert(_params(1, AMOUNT, vm.addr(keyPk)), keyPk, GiftVault.ClaimKeyAlreadyUsed.selector);
    }

    function test_createGift_revertsWhenOpenTimeIsNotBeforeExpiry() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(2, AMOUNT, vm.addr(keyPk));
        p.opensAt = p.expiry;
        _expectCreateRevert(p, keyPk, GiftVault.OpensAtNotBeforeExpiry.selector);
    }

    function test_createGift_revertsOnAClaimWindowUnderOneHour() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        p.expiry = uint64(block.timestamp) + vault.MIN_CLAIM_WINDOW() - 1;
        _expectCreateRevert(p, keyPk, GiftVault.ClaimWindowTooShort.selector);

        p = _params(2, AMOUNT, vm.addr(keyPk));
        p.opensAt = uint64(block.timestamp) + 2 days;
        p.expiry = p.opensAt + vault.MIN_CLAIM_WINDOW() - 1;
        _expectCreateRevert(p, keyPk, GiftVault.ClaimWindowTooShort.selector);
    }

    function test_createGift_revertsOnALifetimeOver90DaysIncludingMilliseconds() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        p.expiry = uint64(block.timestamp) + vault.MAX_LIFETIME() + 1;
        _expectCreateRevert(p, keyPk, GiftVault.LifetimeTooLong.selector);

        p.expiry = (uint64(block.timestamp) + LIFETIME) * 1000;
        _expectCreateRevert(p, keyPk, GiftVault.LifetimeTooLong.selector);
    }

    function test_createGift_revertsOnExpiryAfterServiceEnd() public {
        address[] memory tokens = new address[](1);
        tokens[0] = stock;
        GiftVault shortVault = new GiftVault(owner, approverAddr, uint64(block.timestamp) + 30 days, tokens);
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        p.expiry = uint64(block.timestamp) + 31 days;
        bytes memory proof = _sign(keyPk, shortVault.keyProofDigest(sender));
        vm.expectRevert(GiftVault.ExpiryAfterServiceEnd.selector);
        vm.prank(sender);
        shortVault.createGift(p, proof);
    }

    function test_createGift_revertsOnANoteOverTheCap() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        p.sealedNote = new bytes(513);
        _expectCreateRevert(p, keyPk, GiftVault.NoteTooLong.selector);
    }

    function test_createGift_revertsOnAHalfSetGate() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(3, AMOUNT, vm.addr(keyPk));
        p.gateToken = otherStock;
        _expectCreateRevert(p, keyPk, GiftVault.BadGate.selector);

        p.gateToken = address(0);
        p.gateMin = 1;
        _expectCreateRevert(p, keyPk, GiftVault.BadGate.selector);
    }

    function test_createGift_revertsWhileTheTokenPausesTransfers() public {
        _setStockTransfersPaused(true);
        uint256 keyPk = _nextKey();
        _expectCreateRevert(_params(1, AMOUNT, vm.addr(keyPk)), keyPk, GiftVault.TransfersPaused.selector);
    }

    function test_createGift_revertsForATokenThatBlocksTheVault() public {
        _setBlocked(address(vault), true);
        uint256 keyPk = _nextKey();
        _expectCreateRevert(_params(1, AMOUNT, vm.addr(keyPk)), keyPk, GiftVault.VaultNotAuthorized.selector);
        assertFalse(vault.claimKeyUsed(vm.addr(keyPk)));
    }

    function test_createGift_keyProofCopiedByAnotherAddressRevertsAndKeyStaysUnused() public {
        uint256 keyPk = _nextKey();
        address key = vm.addr(keyPk);
        GiftVault.CreateParams memory p = _params(1, AMOUNT, key);
        bytes memory senderProof = _sign(keyPk, vault.keyProofDigest(sender));

        vm.prank(issuer);
        IB20(stock).mint(stranger, AMOUNT);
        vm.prank(stranger);
        IB20(stock).approve(address(vault), AMOUNT);
        vm.expectRevert(GiftVault.BadKeyProof.selector);
        vm.prank(stranger);
        vault.createGift(p, senderProof);
        assertFalse(vault.claimKeyUsed(key));

        bytes memory wrongKeyProof = _sign(STRANGER_PK, vault.keyProofDigest(sender));
        vm.expectRevert(GiftVault.BadKeyProof.selector);
        vm.prank(sender);
        vault.createGift(p, wrongKeyProof);

        vm.prank(sender);
        uint256 giftId = vault.createGift(p, senderProof);
        assertEq(vault.getGift(giftId).claimKey, key);
    }

    function test_createGift_revertsWhenLessThanTheTotalArrives() public {
        MisbehavingStock fake = _misbehavingStock();
        fake.setModes(true, false);
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        p.token = address(fake);
        _expectCreateRevert(p, keyPk, GiftVault.AmountMismatch.selector);
        assertEq(vault.liabilities(address(fake)), 0);
        assertFalse(vault.claimKeyUsed(vm.addr(keyPk)));
    }

    function test_createGift_blockedSenderIsRefusedByTheTokenAndNothingIsRecorded() public {
        _setBlocked(sender, true);
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(sender));
        vm.expectRevert(
            abi.encodeWithSelector(IB20.PolicyForbids.selector, B20Constants.TRANSFER_SENDER_POLICY, blockList)
        );
        vm.prank(sender);
        vault.createGift(p, proof);
        assertFalse(vault.claimKeyUsed(vm.addr(keyPk)));
        assertEq(vault.nextGiftId(), 1);
        assertEq(vault.liabilities(stock), 0);
    }

    // ---------------------------------------------------------------- claim

    function test_claim_personalGiftPaysTheRecipientWithTheGiftIdAsMemo() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);

        vm.expectEmit(address(vault));
        emit GiftVault.GiftClaimed(giftId, friend, stranger, AMOUNT, 1);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), friend, AMOUNT);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(stranger);
        vault.claim(giftId, friend, keySig, deadline, approval);

        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
        assertEq(IB20(stock).balanceOf(stranger), 0);
        assertEq(IB20(stock).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(stock), 0);
        assertTrue(vault.hasClaimed(giftId, friend));
        assertEq(vault.slotsLeft(giftId), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Claimed));
    }

    function test_claim_threeSlotDropPaysThreeRecipientsThenRefusesAFourth() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        address[4] memory recipients = [friend, makeAddr("second"), makeAddr("third"), makeAddr("fourth")];
        for (uint32 i = 0; i < 3; ++i) {
            uint64 deadline = _deadline();
            bytes memory keySig = _keySig(keyPk, giftId, recipients[i]);
            bytes memory approval = _approval(APPROVER_PK, giftId, recipients[i], deadline);
            vm.expectEmit(address(vault));
            emit GiftVault.GiftClaimed(giftId, recipients[i], address(this), AMOUNT, i + 1);
            vault.claim(giftId, recipients[i], keySig, deadline, approval);
            assertEq(IB20(stock).balanceOf(recipients[i]), AMOUNT);
            assertEq(vault.slotsLeft(giftId), 2 - i);
        }
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Claimed));

        _expectClaimRevert(abi.encodePacked(GiftVault.GiftNotOpen.selector), APPROVER_PK, giftId, keyPk, recipients[3]);
        assertEq(IB20(stock).balanceOf(recipients[3]), 0);
        assertEq(IB20(stock).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(stock), 0);
    }

    function test_claim_sameRecipientTwiceIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        _claim(giftId, keyPk, friend);
        _expectClaimRevert(abi.encodePacked(GiftVault.AlreadyClaimed.selector), APPROVER_PK, giftId, keyPk, friend);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
        assertEq(vault.slotsLeft(giftId), 2);
    }

    function test_claim_oneApprovalReplayedIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        address second = makeAddr("second");
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        vault.claim(giftId, friend, keySig, deadline, approval);

        vm.expectRevert(GiftVault.AlreadyClaimed.selector);
        vault.claim(giftId, friend, keySig, deadline, approval);

        bytes memory secondKeySig = _keySig(keyPk, giftId, second);
        vm.expectRevert(GiftVault.BadApproval.selector);
        vault.claim(giftId, second, secondKeySig, deadline, approval);
        assertEq(vault.slotsLeft(giftId), 2);
    }

    function test_claim_keyProofPresentedAsAClaimSignatureIsRefused() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(sender));
        vm.prank(sender);
        uint256 giftId = vault.createGift(p, proof);

        uint64 deadline = _deadline();
        bytes memory approvalForSender = _approval(APPROVER_PK, giftId, sender, deadline);
        vm.expectRevert(GiftVault.BadKeySignature.selector);
        vault.claim(giftId, sender, proof, deadline, approvalForSender);
        bytes memory approvalForFriend = _approval(APPROVER_PK, giftId, friend, deadline);
        vm.expectRevert(GiftVault.BadKeySignature.selector);
        vault.claim(giftId, friend, proof, deadline, approvalForFriend);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
    }

    function test_claim_declineSignaturePresentedAsAClaimIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        bytes memory declineSig = _sign(keyPk, vault.declineDigest(giftId));
        uint64 deadline = _deadline();
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        vm.expectRevert(GiftVault.BadKeySignature.selector);
        vault.claim(giftId, friend, declineSig, deadline, approval);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
    }

    function test_claim_keySignatureFromAnotherKeyOrForAnotherRecipientIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        uint64 deadline = _deadline();
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        bytes memory strangerSig = _keySig(STRANGER_PK, giftId, friend);
        vm.expectRevert(GiftVault.BadKeySignature.selector);
        vault.claim(giftId, friend, strangerSig, deadline, approval);

        bytes memory sigForStranger = _keySig(keyPk, giftId, stranger);
        vm.expectRevert(GiftVault.BadKeySignature.selector);
        vault.claim(giftId, friend, sigForStranger, deadline, approval);
    }

    function test_claim_approvalForAnotherRecipientOrByAnotherKeyIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approvalForStranger = _approval(APPROVER_PK, giftId, stranger, deadline);
        vm.expectRevert(GiftVault.BadApproval.selector);
        vault.claim(giftId, friend, keySig, deadline, approvalForStranger);

        bytes memory forged = _approval(STRANGER_PK, giftId, friend, deadline);
        vm.expectRevert(GiftVault.BadApproval.selector);
        vault.claim(giftId, friend, keySig, deadline, forged);

        bytes memory otherDeadline = _approval(APPROVER_PK, giftId, friend, deadline + 1);
        vm.expectRevert(GiftVault.BadApproval.selector);
        vault.claim(giftId, friend, keySig, deadline, otherDeadline);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
    }

    function test_claim_malformedHighSAndUnrecoverableSignaturesNeverMatch() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        uint64 deadline = _deadline();
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        bytes memory keySig = _keySig(keyPk, giftId, friend);

        bytes[4] memory bad = [
            _compact(keySig),
            _highS(keySig),
            abi.encodePacked(bytes32(0), bytes32(0), uint8(27)),
            abi.encodePacked(keySig, uint8(0))
        ];
        for (uint256 i = 0; i < bad.length; ++i) {
            vm.expectRevert(GiftVault.BadKeySignature.selector);
            vault.claim(giftId, friend, bad[i], deadline, approval);
        }
        bytes memory highSApproval = _highS(approval);
        vm.expectRevert(GiftVault.BadApproval.selector);
        vault.claim(giftId, friend, keySig, deadline, highSApproval);

        vault.claim(giftId, friend, keySig, deadline, approval);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
    }

    /// @dev The same signature with s mirrored into the upper half and v flipped. Raw ecrecover still returns
    ///      the signer for it, which is exactly what C16 must refuse.
    function _highS(bytes memory sig) internal pure returns (bytes memory) {
        (bytes32 r, bytes32 s, uint8 v) = _split(sig);
        return abi.encodePacked(r, bytes32(SECP256K1_N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
    }

    /// @dev The same signature in ERC-2098's 64-byte form, which the vault must not accept.
    function _compact(bytes memory sig) internal pure returns (bytes memory) {
        (bytes32 r, bytes32 s, uint8 v) = _split(sig);
        return abi.encodePacked(r, bytes32(uint256(s) | (uint256(v - 27) << 255)));
    }

    function _split(bytes memory sig) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        assembly ("memory-safe") {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
    }

    function test_claim_approvalDeadlineMustBeLiveAndWithinTenMinutes() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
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

        uint64 edge = uint64(block.timestamp);
        bytes memory edgeApproval = _approval(APPROVER_PK, giftId, friend, edge);
        vault.claim(giftId, friend, keySig, edge, edgeApproval);

        address second = makeAddr("second");
        uint64 farEdge = uint64(block.timestamp) + vault.MAX_APPROVAL_WINDOW();
        bytes memory secondKeySig = _keySig(keyPk, giftId, second);
        bytes memory farEdgeApproval = _approval(APPROVER_PK, giftId, second, farEdge);
        vault.claim(giftId, second, secondKeySig, farEdge, farEdgeApproval);
        assertEq(vault.slotsLeft(giftId), 1);
    }

    function test_claim_deadlineWrittenInMillisecondsIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        uint64 millis = uint64(block.timestamp + 5 minutes) * 1000;
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, millis);
        vm.expectRevert(GiftVault.ApprovalWindowTooLong.selector);
        vault.claim(giftId, friend, keySig, millis, approval);
    }

    function test_claim_beforeTheOpenTimeIsRefused() public {
        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(3, AMOUNT, vm.addr(keyPk));
        p.opensAt = uint64(block.timestamp) + 1 days;
        uint256 giftId = _create(sender, p, keyPk);

        vm.warp(p.opensAt - 1);
        _expectClaimRevert(abi.encodePacked(GiftVault.NotOpenYet.selector), APPROVER_PK, giftId, keyPk, friend);
        vm.warp(p.opensAt);
        _claim(giftId, keyPk, friend);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
    }

    function test_claim_atExpiryIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        uint64 expiry = vault.getGift(giftId).expiry;
        vm.warp(expiry - 1);
        _claim(giftId, keyPk, friend);
        vm.warp(expiry);
        _expectClaimRevert(abi.encodePacked(GiftVault.GiftExpired.selector), APPROVER_PK, giftId, keyPk, stranger);
    }

    function test_claim_toZeroTheVaultTheTokenOrAnotherLiveB20IsRefused() public {
        (uint256 giftId, uint256 keyPk) = _drop(2);
        address[4] memory refused = [address(0), address(vault), stock, otherStock];
        for (uint256 i = 0; i < refused.length; ++i) {
            _expectClaimRevert(abi.encodePacked(GiftVault.BadRecipient.selector), APPROVER_PK, giftId, keyPk, refused[i]);
        }

        // Same address shape as a token, but never created: an ordinary account the bare prefix would wrongly catch.
        address shaped = address((uint160(0xB2) << 152) | uint160(0xCAFE));
        assertTrue(StdPrecompiles.B20_FACTORY.isB20(shaped));
        assertFalse(StdPrecompiles.B20_FACTORY.isB20Initialized(shaped));
        _claim(giftId, keyPk, shaped);
        assertEq(IB20(stock).balanceOf(shaped), AMOUNT);
    }

    function test_claim_unknownGiftIsNotOpen() public {
        uint256 keyPk = _nextKey();
        _expectClaimRevert(abi.encodePacked(GiftVault.GiftNotOpen.selector), APPROVER_PK, 7, keyPk, friend);
    }

    function test_claim_blockedOriginalSenderIsRefusedAndTheTokenRefusesTheReturnToo() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        assertTrue(vault.senderAllowed(giftId));
        _setBlocked(sender, true);
        assertFalse(vault.senderAllowed(giftId));
        _expectClaimRevert(abi.encodePacked(GiftVault.SenderNotAllowed.selector), APPROVER_PK, giftId, keyPk, friend);

        vm.warp(vault.getGift(giftId).expiry);
        vm.expectRevert(
            abi.encodeWithSelector(IB20.PolicyForbids.selector, B20Constants.TRANSFER_RECEIVER_POLICY, blockList)
        );
        vault.refund(giftId);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
        assertEq(vault.liabilities(stock), AMOUNT);

        _setBlocked(sender, false);
        vault.refund(giftId);
        assertEq(IB20(stock).balanceOf(sender), FUNDING);
    }

    function test_claim_toABlockedRecipientIsRefusedByTheTokenAndTheGiftStaysOpen() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        _setBlocked(friend, true);
        _expectClaimRevert(
            abi.encodeWithSelector(IB20.PolicyForbids.selector, B20Constants.TRANSFER_RECEIVER_POLICY, blockList),
            APPROVER_PK,
            giftId,
            keyPk,
            friend
        );
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
        assertFalse(vault.hasClaimed(giftId, friend));
        assertEq(vault.liabilities(stock), AMOUNT);
    }

    function test_claim_issuerPauseFreezesPayoutsButTheGiftStaysOpen() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        _setStockTransfersPaused(true);
        _expectClaimRevert(
            abi.encodeWithSelector(IB20.ContractPaused.selector, IB20.PausableFeature.TRANSFER),
            APPROVER_PK,
            giftId,
            keyPk,
            friend
        );
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
        _setStockTransfersPaused(false);
        _claim(giftId, keyPk, friend);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
    }

    function test_claim_signaturesDoNotCrossVaultsOrChains() public {
        address[] memory tokens = new address[](1);
        tokens[0] = stock;
        GiftVault twin = new GiftVault(owner, approverAddr, SERVICE_END, tokens);
        vm.prank(sender);
        IB20(stock).approve(address(twin), type(uint256).max);

        uint256 keyPk = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(keyPk));
        bytes memory vaultProof = _sign(keyPk, vault.keyProofDigest(sender));
        vm.expectRevert(GiftVault.BadKeyProof.selector);
        vm.prank(sender);
        twin.createGift(p, vaultProof);

        bytes memory twinProof = _sign(keyPk, twin.keyProofDigest(sender));
        vm.prank(sender);
        uint256 twinGift = twin.createGift(p, twinProof);
        vm.prank(sender);
        uint256 giftId = vault.createGift(p, vaultProof);
        assertEq(twinGift, giftId);

        uint64 deadline = _deadline();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);
        vm.expectRevert(GiftVault.BadKeySignature.selector);
        twin.claim(twinGift, friend, keySig, deadline, approval);

        uint256 realChain = block.chainid;
        vm.chainId(realChain + 1);
        vm.expectRevert(GiftVault.BadKeySignature.selector);
        vault.claim(giftId, friend, keySig, deadline, approval);
        vm.chainId(realChain);
        vault.claim(giftId, friend, keySig, deadline, approval);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
    }

    function test_claim_payoutFailuresRevertTheWholeCallOnEveryPath() public {
        MisbehavingStock fake = _misbehavingStock();
        uint256[4] memory keys = [_nextKey(), _nextKey(), _nextKey(), _nextKey()];
        uint32[4] memory slots = [uint32(1), 1, 3, 3];
        uint256[4] memory ids;
        for (uint256 i = 0; i < 4; ++i) {
            GiftVault.CreateParams memory p = _params(slots[i], AMOUNT, vm.addr(keys[i]));
            p.token = address(fake);
            ids[i] = _create(sender, p, keys[i]);
        }
        fake.setModes(false, true);

        _expectClaimRevert(abi.encodePacked(GiftVault.TransferFailed.selector), APPROVER_PK, ids[0], keys[0], friend);
        bytes memory declineSig = _sign(keys[1], vault.declineDigest(ids[1]));
        vm.expectRevert(GiftVault.TransferFailed.selector);
        vault.decline(ids[1], declineSig);
        vm.expectRevert(GiftVault.TransferFailed.selector);
        vm.prank(sender);
        vault.close(ids[2]);
        vm.warp(vault.getGift(ids[3]).expiry);
        vm.expectRevert(GiftVault.TransferFailed.selector);
        vault.refund(ids[3]);

        for (uint256 i = 0; i < 4; ++i) {
            assertEq(uint8(_state(ids[i])), uint8(GiftVault.State.Open));
        }
        assertEq(vault.liabilities(address(fake)), 8 * AMOUNT);
    }

    // ---------------------------------------------------------------- holder gate

    function test_claim_gatePassesAtTheMinimumAndRefusesBelowIt() public {
        (uint256 giftId, uint256 keyPk) = _gatedDrop(otherStock, 10e8);
        address holder = makeAddr("holder");
        address shortHolder = makeAddr("short holder");
        vm.startPrank(issuer);
        IB20(otherStock).mint(holder, 10e8);
        IB20(otherStock).mint(shortHolder, 10e8 - 1);
        vm.stopPrank();

        _claim(giftId, keyPk, holder);
        assertEq(IB20(stock).balanceOf(holder), AMOUNT);
        _expectClaimRevert(abi.encodePacked(GiftVault.GateNotMet.selector), APPROVER_PK, giftId, keyPk, shortHolder);
        _expectClaimRevert(abi.encodePacked(GiftVault.GateNotMet.selector), APPROVER_PK, giftId, keyPk, friend);
        assertEq(vault.slotsLeft(giftId), 2);
    }

    function test_claim_revertingGateIsRefusedWithoutChangingState() public {
        _assertGateRefusedWithoutStateChange(address(new RevertingGate()));
    }

    function test_claim_gateReturning64BytesIsRefusedWithoutChangingState() public {
        _assertGateRefusedWithoutStateChange(address(new LongAnswerGate()));
    }

    function test_claim_gateThatBurnsAllItsGasIsRefusedWithoutChangingState() public {
        _assertGateRefusedWithoutStateChange(address(new BurnerGate()));
    }

    function test_claim_gateNeedingMoreThanGateGasIsRefused() public {
        uint256 work = vault.GATE_GAS() + 10_000;
        _assertGateRefusedWithoutStateChange(address(new GreedyGate(work)));
    }

    function test_claim_gateWithNoCodeIsRefused() public {
        _assertGateRefusedWithoutStateChange(makeAddr("empty gate"));
    }

    function test_claim_gateThatReentersClaimIsRefusedWithoutChangingState() public {
        ReenteringGate gate = new ReenteringGate();
        (uint256 giftId, uint256 keyPk) = _gatedDrop(address(gate), 1);
        uint64 deadline = _deadline();
        bytes memory strangerKeySig = _keySig(keyPk, giftId, stranger);
        bytes memory strangerApproval = _approval(APPROVER_PK, giftId, stranger, deadline);
        gate.arm(
            address(vault),
            abi.encodeCall(GiftVault.claim, (giftId, stranger, strangerKeySig, deadline, strangerApproval))
        );

        _expectClaimRevert(abi.encodePacked(GiftVault.GateNotMet.selector), APPROVER_PK, giftId, keyPk, friend);
        assertFalse(vault.hasClaimed(giftId, friend));
        assertFalse(vault.hasClaimed(giftId, stranger));
        assertEq(vault.getGift(giftId).claimed, 0);
        assertEq(IB20(stock).balanceOf(stranger), 0);
        assertEq(IB20(stock).balanceOf(address(vault)), 3 * AMOUNT);
        assertEq(vault.liabilities(stock), 3 * AMOUNT);

        // The payload the gate tried to slip in was a real, valid claim: disarmed, the same signatures pay.
        gate.arm(address(0), "");
        vault.claim(giftId, stranger, strangerKeySig, deadline, strangerApproval);
        assertEq(IB20(stock).balanceOf(stranger), AMOUNT);
    }

    function test_claim_starvedGateIsRefusedWithItsOwnErrorNeverAsNotHolding() public {
        GreedyGate gate = new GreedyGate(40_000);
        (uint256 giftId, uint256 keyPk) = _gatedDrop(address(gate), 1);
        uint64 deadline = uint64(block.timestamp) + vault.MAX_APPROVAL_WINDOW();
        bytes memory keySig = _keySig(keyPk, giftId, friend);
        bytes memory approval = _approval(APPROVER_PK, giftId, friend, deadline);

        bool sawGasTooLow;
        bool paid;
        for (uint256 gasLimit = 40_000; gasLimit <= 600_000; gasLimit += 250) {
            try vault.claim{gas: gasLimit}(giftId, friend, keySig, deadline, approval) {
                paid = true;
                break;
            } catch (bytes memory reason) {
                if (reason.length < 4) continue;
                bytes4 selector = bytes4(reason);
                assertTrue(selector != GiftVault.GateNotMet.selector, "a gas-starved gate read as does not hold");
                if (selector == GiftVault.GateGasTooLow.selector) sawGasTooLow = true;
            }
        }
        assertTrue(sawGasTooLow, "no starved claim was refused with GateGasTooLow");
        assertTrue(paid, "the claim never succeeded with enough gas");
        assertTrue(vault.hasClaimed(giftId, friend));
    }

    function test_gateIsNeverCalledByDeclineCloseOrRefund() public {
        address gate = address(new RevertingGate());
        uint256 personalKey = _nextKey();
        GiftVault.CreateParams memory p = _params(1, AMOUNT, vm.addr(personalKey));
        p.gateToken = gate;
        p.gateMin = 1;
        uint256 personal = _create(sender, p, personalKey);
        (uint256 closing,) = _gatedDrop(gate, 1);
        (uint256 expiring,) = _gatedDrop(gate, 1);

        bytes memory declineSig = _sign(personalKey, vault.declineDigest(personal));
        vm.expectCall(gate, abi.encodeWithSelector(IB20.balanceOf.selector), 0);
        vault.decline(personal, declineSig);
        vm.prank(sender);
        vault.close(closing);
        vm.warp(vault.getGift(expiring).expiry);
        vault.refund(expiring);
        assertEq(IB20(stock).balanceOf(sender), FUNDING);
    }

    function _assertGateRefusedWithoutStateChange(address gate) internal {
        (uint256 giftId, uint256 keyPk) = _gatedDrop(gate, 1);
        _expectClaimRevert(abi.encodePacked(GiftVault.GateNotMet.selector), APPROVER_PK, giftId, keyPk, friend);
        assertFalse(vault.hasClaimed(giftId, friend));
        assertEq(vault.getGift(giftId).claimed, 0);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
        assertEq(IB20(stock).balanceOf(friend), 0);
        assertEq(vault.liabilities(stock), 3 * AMOUNT);
    }

    // ---------------------------------------------------------------- decline

    function test_decline_returnsAPersonalGiftToItsSenderWithTheMemo() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        bytes memory declineSig = _sign(keyPk, vault.declineDigest(giftId));

        vm.expectEmit(address(vault));
        emit GiftVault.GiftDeclined(giftId, sender, AMOUNT);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), sender, AMOUNT);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(friend);
        vault.decline(giftId, declineSig);

        assertEq(IB20(stock).balanceOf(sender), FUNDING);
        assertEq(vault.liabilities(stock), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Declined));
        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vault.decline(giftId, declineSig);
    }

    function test_decline_onADropIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        bytes memory declineSig = _sign(keyPk, vault.declineDigest(giftId));
        vm.expectRevert(GiftVault.NotPersonalGift.selector);
        vault.decline(giftId, declineSig);
    }

    function test_decline_needsTheClaimKeysDeclineSignature() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        bytes memory claimSig = _keySig(keyPk, giftId, sender);
        bytes memory keyProof = _sign(keyPk, vault.keyProofDigest(sender));
        bytes memory strangerSig = _sign(STRANGER_PK, vault.declineDigest(giftId));
        bytes[3] memory bad = [claimSig, keyProof, strangerSig];
        for (uint256 i = 0; i < bad.length; ++i) {
            vm.expectRevert(GiftVault.BadKeySignature.selector);
            vault.decline(giftId, bad[i]);
        }
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
    }

    function test_decline_afterAClaimIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        _claim(giftId, keyPk, friend);
        bytes memory declineSig = _sign(keyPk, vault.declineDigest(giftId));
        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vault.decline(giftId, declineSig);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
    }

    // ---------------------------------------------------------------- close

    function test_close_returnsOnlyTheUnclaimedSlots() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        _claim(giftId, keyPk, friend);

        vm.expectEmit(address(vault));
        emit GiftVault.DropClosed(giftId, sender, 2 * AMOUNT, 2);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), sender, 2 * AMOUNT);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(sender);
        vault.close(giftId);

        assertEq(IB20(stock).balanceOf(sender), FUNDING - AMOUNT);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
        assertEq(IB20(stock).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(stock), 0);
        assertEq(vault.slotsLeft(giftId), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Closed));
        _expectClaimRevert(abi.encodePacked(GiftVault.GiftNotOpen.selector), APPROVER_PK, giftId, keyPk, stranger);
        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vm.prank(sender);
        vault.close(giftId);
    }

    function test_close_byAStrangerOrTheOwnerIsRefused() public {
        (uint256 giftId,) = _drop(3);
        vm.expectRevert(GiftVault.NotSender.selector);
        vm.prank(stranger);
        vault.close(giftId);
        vm.expectRevert(GiftVault.NotSender.selector);
        vm.prank(owner);
        vault.close(giftId);
        vm.expectRevert(GiftVault.NotSender.selector);
        vm.prank(sender);
        vault.close(99);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Open));
    }

    function test_close_onAPersonalGiftIsRefused() public {
        (uint256 giftId,) = _personal();
        vm.expectRevert(GiftVault.NotADrop.selector);
        vm.prank(sender);
        vault.close(giftId);
    }

    function test_close_afterEverySlotIsClaimedIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _drop(2);
        _claim(giftId, keyPk, friend);
        _claim(giftId, keyPk, stranger);
        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vm.prank(sender);
        vault.close(giftId);
    }

    // ---------------------------------------------------------------- refund

    function test_refund_afterAPartialDropReturnsTheRestToTheSender() public {
        (uint256 giftId, uint256 keyPk) = _drop(3);
        _claim(giftId, keyPk, friend);
        vm.warp(vault.getGift(giftId).expiry);

        vm.expectEmit(address(vault));
        emit GiftVault.GiftRefunded(giftId, sender, 2 * AMOUNT, 2);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), sender, 2 * AMOUNT);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(stranger);
        vault.refund(giftId);

        assertEq(IB20(stock).balanceOf(sender), FUNDING - AMOUNT);
        assertEq(IB20(stock).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(stock), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftVault.State.Refunded));
        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vault.refund(giftId);
    }

    function test_refund_beforeExpiryIsRefused() public {
        (uint256 giftId,) = _personal();
        vm.warp(vault.getGift(giftId).expiry - 1);
        vm.expectRevert(GiftVault.GiftNotExpired.selector);
        vault.refund(giftId);
        vm.warp(block.timestamp + 1);
        vault.refund(giftId);
        assertEq(IB20(stock).balanceOf(sender), FUNDING);
    }

    function test_refund_ofAClaimedOrUnknownGiftIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        _claim(giftId, keyPk, friend);
        vm.warp(vault.getGift(giftId).expiry);
        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vault.refund(giftId);
        vm.expectRevert(GiftVault.GiftNotOpen.selector);
        vault.refund(42);
    }

    // ---------------------------------------------------------------- pause and delisting (C5)

    function test_pause_blocksCreateAndClaimButNotDeclineCloseOrRefund() public {
        (uint256 personal, uint256 personalKey) = _personal();
        (uint256 drop, uint256 dropKey) = _drop(3);
        (uint256 expiring,) = _drop(2);

        vm.expectEmit(address(vault));
        emit Pausable.Paused(owner);
        vm.prank(owner);
        vault.pause();

        uint256 keyPk = _nextKey();
        _expectCreateRevert(_params(1, AMOUNT, vm.addr(keyPk)), keyPk, Pausable.EnforcedPause.selector);
        _expectClaimRevert(abi.encodePacked(Pausable.EnforcedPause.selector), APPROVER_PK, drop, dropKey, friend);

        bytes memory declineSig = _sign(personalKey, vault.declineDigest(personal));
        vault.decline(personal, declineSig);
        vm.prank(sender);
        vault.close(drop);
        vm.warp(vault.getGift(expiring).expiry);
        vault.refund(expiring);
        assertEq(IB20(stock).balanceOf(sender), FUNDING);

        vm.expectEmit(address(vault));
        emit Pausable.Unpaused(owner);
        vm.prank(owner);
        vault.unpause();
        (uint256 later, uint256 laterKey) = _personal();
        _claim(later, laterKey, friend);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
    }

    function test_pause_refusesRepeatsInEitherDirection() public {
        vm.expectRevert(Pausable.ExpectedPause.selector);
        vm.prank(owner);
        vault.unpause();
        vm.prank(owner);
        vault.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vm.prank(owner);
        vault.pause();
    }

    function test_delisting_blocksOnlyNewGifts() public {
        (uint256 personal, uint256 personalKey) = _personal();
        (uint256 drop, uint256 dropKey) = _drop(3);
        (uint256 expiring,) = _drop(2);
        vm.prank(owner);
        vault.setTokenListed(stock, false);

        uint256 keyPk = _nextKey();
        _expectCreateRevert(_params(1, AMOUNT, vm.addr(keyPk)), keyPk, GiftVault.TokenNotListed.selector);
        _claim(drop, dropKey, friend);
        bytes memory declineSig = _sign(personalKey, vault.declineDigest(personal));
        vault.decline(personal, declineSig);
        vm.prank(sender);
        vault.close(drop);
        vm.warp(vault.getGift(expiring).expiry);
        vault.refund(expiring);
        assertEq(IB20(stock).balanceOf(sender), FUNDING - AMOUNT);
        assertEq(vault.liabilities(stock), 0);
    }

    // ---------------------------------------------------------------- approver (C6, C17)

    function test_scheduleApprover_takesEffectOnlyAfter48Hours() public {
        (uint256 giftId, uint256 keyPk) = _drop(5);
        uint64 effectiveAt = uint64(block.timestamp) + vault.APPROVER_DELAY();

        vm.expectEmit(address(vault));
        emit GiftVault.ApproverScheduled(approverAddr, nextApprover, effectiveAt);
        vm.prank(owner);
        vault.scheduleApprover(nextApprover);
        (address pending, uint64 at) = vault.pendingApprover();
        assertEq(pending, nextApprover);
        assertEq(at, effectiveAt);
        assertEq(vault.approver(), approverAddr);

        _claimWith(APPROVER_PK, giftId, keyPk, friend);
        _expectClaimRevert(abi.encodePacked(GiftVault.BadApproval.selector), NEXT_APPROVER_PK, giftId, keyPk, stranger);

        vm.warp(effectiveAt - 5 minutes);
        address early = makeAddr("early");
        uint64 deadline = effectiveAt + 4 minutes;
        bytes memory earlyKeySig = _keySig(keyPk, giftId, early);
        bytes memory outstanding = _approval(APPROVER_PK, giftId, early, deadline);
        vm.warp(effectiveAt - 1);
        _claimWith(APPROVER_PK, giftId, keyPk, makeAddr("just in time"));

        vm.warp(effectiveAt);
        assertEq(vault.approver(), nextApprover);
        (pending, at) = vault.pendingApprover();
        assertEq(pending, address(0));
        assertEq(at, 0);
        vm.expectRevert(GiftVault.BadApproval.selector);
        vault.claim(giftId, early, earlyKeySig, deadline, outstanding);
        _expectClaimRevert(abi.encodePacked(GiftVault.BadApproval.selector), APPROVER_PK, giftId, keyPk, stranger);
        _claimWith(NEXT_APPROVER_PK, giftId, keyPk, stranger);
        assertEq(IB20(stock).balanceOf(stranger), AMOUNT);
    }

    function test_scheduleApprover_againReplacesTheWaitingOneAndRestartsTheClock() public {
        address third = makeAddr("third approver");
        vm.prank(owner);
        vault.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + 24 hours);
        uint64 restarted = uint64(block.timestamp) + vault.APPROVER_DELAY();

        vm.expectEmit(address(vault));
        emit GiftVault.ApproverScheduled(approverAddr, third, restarted);
        vm.prank(owner);
        vault.scheduleApprover(third);
        (address pending, uint64 at) = vault.pendingApprover();
        assertEq(pending, third);
        assertEq(at, restarted);

        vm.warp(block.timestamp + 24 hours);
        assertEq(vault.approver(), approverAddr);
        vm.warp(restarted);
        assertEq(vault.approver(), third);
    }

    function test_scheduleApprover_afterAChangeTookEffectStartsFromIt() public {
        address third = makeAddr("third approver");
        vm.prank(owner);
        vault.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + vault.APPROVER_DELAY());
        uint64 thirdAt = uint64(block.timestamp) + vault.APPROVER_DELAY();

        vm.expectEmit(address(vault));
        emit GiftVault.ApproverScheduled(nextApprover, third, thirdAt);
        vm.prank(owner);
        vault.scheduleApprover(third);
        assertEq(vault.approver(), nextApprover);
    }

    function test_cancelApproverChange_keepsTheCurrentApprover() public {
        (uint256 giftId, uint256 keyPk) = _drop(2);
        vm.prank(owner);
        vault.scheduleApprover(nextApprover);

        vm.expectEmit(address(vault));
        emit GiftVault.ApproverChangeCancelled(nextApprover);
        vm.prank(owner);
        vault.cancelApproverChange();
        (address pending, uint64 at) = vault.pendingApprover();
        assertEq(pending, address(0));
        assertEq(at, 0);

        vm.warp(block.timestamp + vault.APPROVER_DELAY());
        assertEq(vault.approver(), approverAddr);
        _claimWith(APPROVER_PK, giftId, keyPk, friend);
        _expectClaimRevert(abi.encodePacked(GiftVault.BadApproval.selector), NEXT_APPROVER_PK, giftId, keyPk, stranger);
    }

    function test_cancelApproverChange_refusesWhenNothingIsWaiting() public {
        vm.expectRevert(GiftVault.NoApproverChange.selector);
        vm.prank(owner);
        vault.cancelApproverChange();

        vm.prank(owner);
        vault.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + vault.APPROVER_DELAY());
        vm.expectRevert(GiftVault.NoApproverChange.selector);
        vm.prank(owner);
        vault.cancelApproverChange();
        assertEq(vault.approver(), nextApprover);
    }

    function test_scheduleApprover_refusesZero() public {
        vm.expectRevert(GiftVault.ZeroAddress.selector);
        vm.prank(owner);
        vault.scheduleApprover(address(0));
        (address pending,) = vault.pendingApprover();
        assertEq(pending, address(0));
    }

    // ---------------------------------------------------------------- listing (C13)

    function test_setTokenListed_listsDelistsAndIgnoresNoOps() public {
        vm.expectEmit(address(vault));
        emit GiftVault.TokenListed(otherStock, true);
        vm.prank(owner);
        vault.setTokenListed(otherStock, true);
        assertTrue(vault.isListed(otherStock));
        assertEq(vault.listedTokens().length, 2);

        vm.recordLogs();
        vm.prank(owner);
        vault.setTokenListed(otherStock, true);
        vm.prank(owner);
        vault.setTokenListed(makeAddr("never listed"), false);
        assertEq(vm.getRecordedLogs().length, 0);

        vm.expectEmit(address(vault));
        emit GiftVault.TokenListed(stock, false);
        vm.prank(owner);
        vault.setTokenListed(stock, false);
        address[] memory listed = vault.listedTokens();
        assertEq(listed.length, 1);
        assertEq(listed[0], otherStock);
        assertFalse(vault.isListed(stock));
    }

    function test_setTokenListed_refusesAnythingButACreatedAssetB20() public {
        bytes memory params = B20FactoryLib.encodeStablecoinCreateParams("Stand-in Dollar", "TUSD", issuer, "USD");
        vm.prank(issuer);
        address dollar = StdPrecompiles.B20_FACTORY.createB20(
            IB20Factory.B20Variant.STABLECOIN, "moi-unit-dollar", params, new bytes[](0)
        );
        assertTrue(StdPrecompiles.B20_FACTORY.isB20Initialized(dollar));
        address uncreated = address((uint160(0xB2) << 152) | uint160(0xCAFE));

        address[4] memory refused = [address(0), makeAddr("plain account"), dollar, uncreated];
        for (uint256 i = 0; i < refused.length; ++i) {
            vm.expectRevert(GiftVault.NotAssetB20.selector);
            vm.prank(owner);
            vault.setTokenListed(refused[i], true);
            assertFalse(vault.isListed(refused[i]));
        }
    }

    function test_setTokenListed_refusesPastMaxTokens() public {
        uint256 room = vault.MAX_TOKENS() - vault.listedTokens().length;
        vm.startPrank(owner);
        for (uint256 i = 0; i < room; ++i) {
            vault.setTokenListed(_createStockAs(bytes32(i + 1)), true);
        }
        address oneTooMany = _createStockAs(bytes32(room + 1));
        vm.expectRevert(GiftVault.TooManyTokens.selector);
        vault.setTokenListed(oneTooMany, true);
        vm.stopPrank();
        assertEq(vault.listedTokens().length, vault.MAX_TOKENS());
    }

    /// @dev Creates a token while an owner prank is active, restoring the prank afterwards.
    function _createStockAs(bytes32 salt) internal returns (address token) {
        vm.stopPrank();
        token = _createStock(salt);
        vm.startPrank(owner);
    }

    // ---------------------------------------------------------------- rescue (C1)

    function test_rescueSurplus_paysOnlyWhatIsAboveLiabilities() public {
        (uint256 giftId, uint256 keyPk) = _personal();
        vm.expectRevert(GiftVault.NothingToRescue.selector);
        vm.prank(owner);
        vault.rescueSurplus(stock, owner);

        uint256 stray = 0.25e8;
        vm.prank(sender);
        assertTrue(IB20(stock).transfer(address(vault), stray));

        vm.expectEmit(address(vault));
        emit GiftVault.SurplusRescued(stock, owner, stray);
        vm.prank(owner);
        vault.rescueSurplus(stock, owner);
        assertEq(IB20(stock).balanceOf(owner), stray);
        assertEq(IB20(stock).balanceOf(address(vault)), AMOUNT);

        vm.expectRevert(GiftVault.NothingToRescue.selector);
        vm.prank(owner);
        vault.rescueSurplus(stock, owner);
        _claim(giftId, keyPk, friend);
        assertEq(IB20(stock).balanceOf(friend), AMOUNT);
    }

    function test_rescueSurplus_whenShortPaysNothing() public {
        _personal();
        address[] memory accounts = new address[](1);
        accounts[0] = address(vault);
        vm.startPrank(issuer);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(seizeList, true, accounts);
        IB20(stock).seizeWithMemo(address(vault), issuer, AMOUNT / 2, bytes32("seized"));
        vm.stopPrank();
        assertLt(IB20(stock).balanceOf(address(vault)), vault.liabilities(stock));

        vm.expectRevert(GiftVault.NothingToRescue.selector);
        vm.prank(owner);
        vault.rescueSurplus(stock, owner);
        assertEq(IB20(stock).balanceOf(owner), 0);
        assertEq(IB20(stock).balanceOf(address(vault)), AMOUNT / 2);
    }

    function test_rescueSurplus_refusesZeroAddresses() public {
        vm.startPrank(owner);
        vm.expectRevert(GiftVault.ZeroAddress.selector);
        vault.rescueSurplus(address(0), owner);
        vm.expectRevert(GiftVault.ZeroAddress.selector);
        vault.rescueSurplus(stock, address(0));
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- owner powers (C5, C11)

    function test_ownerFunctions_refuseEveryoneElse() public {
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger);
        vm.startPrank(stranger);
        vm.expectRevert(unauthorized);
        vault.setTokenListed(otherStock, true);
        vm.expectRevert(unauthorized);
        vault.scheduleApprover(stranger);
        vm.expectRevert(unauthorized);
        vault.cancelApproverChange();
        vm.expectRevert(unauthorized);
        vault.pause();
        vm.expectRevert(unauthorized);
        vault.unpause();
        vm.expectRevert(unauthorized);
        vault.rescueSurplus(stock, stranger);
        vm.expectRevert(unauthorized);
        vault.transferOwnership(stranger);
        vm.stopPrank();

        vm.prank(approverAddr);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, approverAddr));
        vault.pause();
    }

    function test_renounceOwnership_alwaysReverts() public {
        vm.expectRevert(GiftVault.RenounceDisabled.selector);
        vm.prank(owner);
        vault.renounceOwnership();
        assertEq(vault.owner(), owner);
    }

    function test_ownership_movesOnlyInTwoSteps() public {
        address heir = makeAddr("heir");
        vm.prank(owner);
        vault.transferOwnership(heir);
        assertEq(vault.owner(), owner);
        assertEq(vault.pendingOwner(), heir);
        vm.prank(heir);
        vault.acceptOwnership();
        assertEq(vault.owner(), heir);
    }

    // ---------------------------------------------------------------- views and signatures (C15)

    function test_views_unknownGiftReadsEmpty() public view {
        GiftVault.Gift memory gift = vault.getGift(123);
        assertEq(uint8(gift.state), uint8(GiftVault.State.None));
        assertEq(gift.sender, address(0));
        assertEq(vault.slotsLeft(123), 0);
        assertEq(vault.giftSharesPerSlot(123), 0);
        assertFalse(vault.senderAllowed(123));
        assertFalse(vault.hasClaimed(123, friend));
    }

    function test_giftSharesPerSlot_followsTheTokensMultiplierWhileRawAmountsStay() public {
        (uint256 giftId,) = _drop(2);
        assertEq(vault.giftSharesPerSlot(giftId), AMOUNT);
        vm.prank(issuer);
        IB20Asset(stock).updateUIMultiplier(2e18, block.timestamp + 60);
        vm.warp(block.timestamp + 60);
        assertEq(vault.giftSharesPerSlot(giftId), 2 * AMOUNT);
        assertEq(vault.getGift(giftId).amountPerSlot, AMOUNT);
        assertEq(vault.liabilities(stock), 2 * AMOUNT);
    }

    function test_digests_areEip712UnderTheMoiVersion2DomainAndNeverCollide() public view {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Moi"),
                keccak256("2"),
                block.chainid,
                address(vault)
            )
        );
        uint256 giftId = uint256(uint160(friend));
        uint64 deadline = 1;
        bytes32[4] memory structs = [
            keccak256(abi.encode(keccak256("KeyProof(address sender)"), friend)),
            keccak256(abi.encode(keccak256("Claim(uint256 giftId,address recipient)"), giftId, friend)),
            keccak256(abi.encode(keccak256("Decline(uint256 giftId)"), giftId)),
            keccak256(
                abi.encode(
                    keccak256("Approval(uint256 giftId,address recipient,uint64 deadline)"), giftId, friend, deadline
                )
            )
        ];
        bytes32[4] memory digests = [
            vault.keyProofDigest(friend),
            vault.claimDigest(giftId, friend),
            vault.declineDigest(giftId),
            vault.approvalDigest(giftId, friend, deadline)
        ];
        for (uint256 i = 0; i < 4; ++i) {
            assertEq(digests[i], keccak256(abi.encodePacked("\x19\x01", domain, structs[i])));
            for (uint256 j = i + 1; j < 4; ++j) {
                assertTrue(digests[i] != digests[j]);
            }
        }
        assertEq(vault.KEY_PROOF_TYPEHASH(), keccak256("KeyProof(address sender)"));
        assertEq(vault.CLAIM_TYPEHASH(), keccak256("Claim(uint256 giftId,address recipient)"));
        assertEq(vault.DECLINE_TYPEHASH(), keccak256("Decline(uint256 giftId)"));
        assertEq(vault.APPROVAL_TYPEHASH(), keccak256("Approval(uint256 giftId,address recipient,uint64 deadline)"));
    }

    // ---------------------------------------------------------------- conservation (C1)

    /// @dev Any gift, any number of claims, then whichever ending applies: what left the vault equals what came
    ///      in, every unit went to the sender or a signed recipient, and the vault ends owing and holding nothing.
    function testFuzz_everyGiftPaysOutExactlyWhatCameIn(
        uint256 amountPerSlot,
        uint256 slotSeed,
        uint256 claimSeed,
        bool endEarly
    ) public {
        amountPerSlot = bound(amountPerSlot, 1, 1e12);
        uint32 slots = uint32(bound(slotSeed, 1, vault.MAX_SLOTS()));
        uint256 claims = bound(claimSeed, 0, slots < 6 ? slots : 6);
        address funder = makeAddr("fuzz funder");
        uint256 total = amountPerSlot * slots;
        vm.prank(issuer);
        IB20(stock).mint(funder, total);
        vm.prank(funder);
        IB20(stock).approve(address(vault), total);
        uint256 keyPk = _nextKey();
        uint256 giftId = _create(funder, _params(slots, amountPerSlot, vm.addr(keyPk)), keyPk);

        uint256 paidOut;
        for (uint256 i = 0; i < claims; ++i) {
            address recipient = address(uint160(0x10000 + i));
            _claim(giftId, keyPk, recipient);
            paidOut += IB20(stock).balanceOf(recipient);
            assertEq(vault.liabilities(stock), IB20(stock).balanceOf(address(vault)));
        }
        if (claims < slots) {
            if (endEarly && slots > 1) {
                vm.prank(funder);
                vault.close(giftId);
            } else if (endEarly) {
                vault.decline(giftId, _sign(keyPk, vault.declineDigest(giftId)));
            } else {
                vm.warp(vault.getGift(giftId).expiry);
                vault.refund(giftId);
            }
        }
        paidOut += IB20(stock).balanceOf(funder);

        assertEq(paidOut, total);
        assertEq(IB20(stock).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(stock), 0);
        assertEq(vault.slotsLeft(giftId), 0);
        assertTrue(_state(giftId) != GiftVault.State.Open);
    }
}

/// @dev A gate token whose balanceOf always reverts.
contract RevertingGate {
    error NoBalanceForYou();

    function balanceOf(address) external pure returns (uint256) {
        revert NoBalanceForYou();
    }
}

/// @dev A gate token that answers with two words, the first a huge balance.
contract LongAnswerGate {
    function balanceOf(address) external pure returns (uint256, uint256) {
        return (type(uint256).max, type(uint256).max);
    }
}

/// @dev A gate token that spins until it runs out of gas.
contract BurnerGate {
    function balanceOf(address) external view returns (uint256 spins) {
        while (gasleft() > 0) {
            ++spins;
        }
    }
}

/// @dev An honest gate token that burns a set amount of gas before it answers, so starving it shows.
contract GreedyGate {
    uint256 internal immutable work;

    constructor(uint256 work_) {
        work = work_;
    }

    function balanceOf(address) external view returns (uint256) {
        uint256 start = gasleft();
        while (start - gasleft() < work) {}
        return type(uint256).max;
    }
}

/// @dev A gate token that tries to claim a second slot from inside the vault's gate check.
contract ReenteringGate {
    error ReentryFailed();

    address public target;
    bytes public payload;

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
    }

    function balanceOf(address) external returns (uint256) {
        (bool ok,) = target.call(payload);
        if (!ok) revert ReentryFailed();
        return type(uint256).max;
    }
}

/// @dev Planted at an ASSET-shaped address. In short-change mode transferFrom moves one unit less than asked;
///      in refuse mode transferWithMemo returns false. Policy reads say everyone is allowed.
contract MisbehavingStock {
    mapping(address => uint256) public balanceOf;
    bool public shortChange;
    bool public refuseMemo;

    function setModes(bool shortChange_, bool refuseMemo_) external {
        shortChange = shortChange_;
        refuseMemo = refuseMemo_;
    }

    function credit(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function policyId(bytes32) external pure returns (uint64) {
        return 0;
    }

    function isPaused(uint8) external pure returns (bool) {
        return false;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 moved = shortChange ? amount - 1 : amount;
        balanceOf[from] -= moved;
        balanceOf[to] += moved;
        return true;
    }

    function transferWithMemo(address to, uint256 amount, bytes32) external returns (bool) {
        if (refuseMemo) return false;
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}
