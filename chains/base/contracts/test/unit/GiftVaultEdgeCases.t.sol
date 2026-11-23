// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Two GiftVault paths the main unit suite never reaches: delisting a token that is not first in a list of two or
// more (the search loop has to step past it), and a token whose policyId read reverts or returns more than 64
// bits, which the vault must read as "not authorized" (C8, C10). Same base-std reference mocks and set-up as
// test/unit/GiftVault.t.sol; run with FOUNDRY_PROFILE=unit.
// Does NOT cover: everything GiftVault.t.sol already covers; a Policy Registry that itself reverts or answers
// with the wrong length (the mock registry never does); Coinbase's real tokens (fork suites).

import {BaseTest} from "base-std-test/lib/BaseTest.sol";
import {MockB20Storage} from "base-std-test/lib/mocks/MockB20Storage.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftVault} from "../../src/GiftVault.sol";

contract GiftVaultEdgeCasesTest is BaseTest {
    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant KEY_PK = 0xC1A1;
    /// @dev 15 Nov 2026, as in the main unit suite.
    uint256 internal constant START = 1_794_700_000;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end (C7).
    uint64 internal constant SERVICE_END = 1_814_399_999;
    uint256 internal constant AMOUNT = 0.5e8;

    GiftVault internal vault;
    address internal issuer = makeAddr("issuer");
    address internal owner = makeAddr("owner");
    address internal sender = makeAddr("sender");
    address internal friend = makeAddr("friend");
    uint64 internal blockList;

    function setUp() public override {
        super.setUp();
        assertFalse(livePrecompiles, "run with FOUNDRY_PROFILE=unit so base-std etches its mocks");
        vm.warp(START);
        vm.prank(issuer);
        blockList = StdPrecompiles.POLICY_REGISTRY.createPolicy(issuer, IPolicyRegistry.PolicyType.BLOCKLIST);
        vault = new GiftVault(owner, vm.addr(APPROVER_PK), SERVICE_END, new address[](0));
    }

    function _createStock(bytes32 salt) internal returns (address token) {
        bytes[] memory initCalls = new bytes[](3);
        initCalls[0] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_SENDER_POLICY, blockList);
        initCalls[1] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_RECEIVER_POLICY, blockList);
        initCalls[2] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_EXECUTOR_POLICY, blockList);
        bytes memory params = B20FactoryLib.encodeAssetCreateParams("Stand-in Stock", "TSTc", issuer, 8);
        vm.prank(issuer);
        token = StdPrecompiles.B20_FACTORY.createB20(IB20Factory.B20Variant.ASSET, salt, params, initCalls);
    }

    /// @dev Planted at an ASSET-shaped address the mock factory reports as created, then listed by the owner.
    function _policyReadStock() internal returns (PolicyReadStock fake) {
        address at = address((uint160(0xB2) << 152) | uint160(0x9011C7));
        vm.etch(at, address(new PolicyReadStock()).code);
        vm.store(at, MockB20Storage.initializedSlot(), bytes32(uint256(1)));
        fake = PolicyReadStock(at);
        vm.prank(owner);
        vault.setTokenListed(at, true);
        fake.credit(sender, AMOUNT);
        vm.prank(sender);
        fake.approve(address(vault), AMOUNT);
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _params(address token) internal view returns (GiftVault.CreateParams memory p) {
        p.token = token;
        p.amountPerSlot = AMOUNT;
        p.slots = 1;
        p.claimKey = vm.addr(KEY_PK);
        p.expiry = uint64(block.timestamp) + 7 days;
    }

    function _expectCreateRefused(address token) internal {
        GiftVault.CreateParams memory p = _params(token);
        bytes memory proof = _sign(KEY_PK, vault.keyProofDigest(sender));
        vm.expectRevert(GiftVault.VaultNotAuthorized.selector);
        vm.prank(sender);
        vault.createGift(p, proof);
        assertFalse(vault.claimKeyUsed(p.claimKey));
        assertEq(vault.liabilities(token), 0);
    }

    function _expectClaimRefused(uint256 giftId) internal {
        uint64 deadline = uint64(block.timestamp) + 5 minutes;
        bytes memory keySig = _sign(KEY_PK, vault.claimDigest(giftId, friend));
        bytes memory approval = _sign(APPROVER_PK, vault.approvalDigest(giftId, friend, deadline));
        vm.expectRevert(GiftVault.SenderNotAllowed.selector);
        vault.claim(giftId, friend, keySig, deadline, approval);
    }

    function test_setTokenListed_delistingAMiddleOrLastTokenKeepsTheRest() public {
        address first = _createStock("moi-edge-first");
        address middle = _createStock("moi-edge-middle");
        address last = _createStock("moi-edge-last");
        vm.startPrank(owner);
        vault.setTokenListed(first, true);
        vault.setTokenListed(middle, true);
        vault.setTokenListed(last, true);

        vm.expectEmit(address(vault));
        emit GiftVault.TokenListed(middle, false);
        vault.setTokenListed(middle, false);
        address[] memory listed = vault.listedTokens();
        assertEq(listed.length, 2);
        assertEq(listed[0], first);
        assertEq(listed[1], last);

        vault.setTokenListed(last, false);
        vm.stopPrank();
        listed = vault.listedTokens();
        assertEq(listed.length, 1);
        assertEq(listed[0], first);
        assertTrue(vault.isListed(first));
        assertFalse(vault.isListed(middle));
        assertFalse(vault.isListed(last));
    }

    function test_createGift_refusedWhenTheTokensPolicyReadReverts() public {
        PolicyReadStock fake = _policyReadStock();
        fake.setMode(PolicyReadStock.Mode.Reverts);
        _expectCreateRefused(address(fake));
    }

    function test_createGift_refusedWhenTheTokensPolicyIdIsAbove64Bits() public {
        PolicyReadStock fake = _policyReadStock();
        fake.setMode(PolicyReadStock.Mode.Oversized);
        _expectCreateRefused(address(fake));
    }

    function test_claimAndSenderAllowed_failClosedWhenThePolicyReadBreaksAfterCreation() public {
        PolicyReadStock fake = _policyReadStock();
        bytes memory proof = _sign(KEY_PK, vault.keyProofDigest(sender));
        vm.prank(sender);
        uint256 giftId = vault.createGift(_params(address(fake)), proof);
        assertTrue(vault.senderAllowed(giftId));

        fake.setMode(PolicyReadStock.Mode.Reverts);
        assertFalse(vault.senderAllowed(giftId));
        _expectClaimRefused(giftId);

        fake.setMode(PolicyReadStock.Mode.Oversized);
        assertFalse(vault.senderAllowed(giftId));
        _expectClaimRefused(giftId);
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftVault.State.Open));
        assertEq(vault.liabilities(address(fake)), AMOUNT);

        fake.setMode(PolicyReadStock.Mode.Honest);
        uint64 deadline = uint64(block.timestamp) + 5 minutes;
        bytes memory keySig = _sign(KEY_PK, vault.claimDigest(giftId, friend));
        bytes memory approval = _sign(APPROVER_PK, vault.approvalDigest(giftId, friend, deadline));
        vault.claim(giftId, friend, keySig, deadline, approval);
        assertEq(fake.balanceOf(friend), AMOUNT);
    }
}

/// @dev A token whose policyId read can be honest (0, always allow), revert, or answer with a number wider than a
///      64-bit policy id. Transfers behave normally.
contract PolicyReadStock {
    enum Mode {
        Honest,
        Reverts,
        Oversized
    }

    error PolicyUnreadable();

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    Mode public mode;

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function credit(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function policyId(bytes32) external view returns (uint256) {
        if (mode == Mode.Reverts) revert PolicyUnreadable();
        if (mode == Mode.Oversized) return uint256(type(uint64).max) + 1;
        return 0;
    }

    function isPaused(uint8) external pure returns (bool) {
        return false;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferWithMemo(address to, uint256 amount, bytes32) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}
