// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Shared setup for the GiftEscrow unit and edge suites: one TestEscrow listing two plain tokens, a funded sender,
// and the signing shortcuts every test uses. It adds no behaviour of its own.

import {Test} from "forge-std/Test.sol";
import {GiftEscrow} from "../../src/GiftEscrow.sol";
import {TestEscrow} from "./TestEscrow.sol";
import {PlainToken} from "./Tokens.sol";

abstract contract EscrowSetup is Test {
    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant NEXT_APPROVER_PK = 0xA771;
    uint256 internal constant STRANGER_PK = 0xBAD;
    uint256 internal constant FIRST_KEY_PK = 0xC1A1;
    /// @dev 15 Nov 2026. Foundry's default timestamp of 1 would make every time window trivially true.
    uint256 internal constant START = 1_794_700_000;
    /// @dev 30 June 2027 23:59:59 UTC.
    uint64 internal constant SERVICE_END = 1_814_399_999;
    uint256 internal constant FUNDING = 1_000e18;
    uint256 internal constant AMOUNT = 0.5e18;
    uint64 internal constant LIFETIME = 7 days;
    uint256 internal constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    TestEscrow internal escrow;
    PlainToken internal stock;
    PlainToken internal otherStock;
    address internal owner = makeAddr("owner");
    address internal sender = makeAddr("sender");
    address internal friend = makeAddr("friend");
    address internal stranger = makeAddr("stranger");
    address internal approverAddr = vm.addr(APPROVER_PK);
    address internal nextApprover = vm.addr(NEXT_APPROVER_PK);
    uint256 private _keyCount;

    function setUp() public virtual {
        vm.warp(START);
        stock = new PlainToken("Stand-in Stock", "STK");
        otherStock = new PlainToken("Other Stock", "OTH");
        address[] memory tokens = new address[](2);
        tokens[0] = address(stock);
        tokens[1] = address(otherStock);
        escrow = new TestEscrow(owner, approverAddr, SERVICE_END, tokens);

        stock.mint(sender, FUNDING);
        vm.prank(sender);
        stock.approve(address(escrow), type(uint256).max);
    }

    function _nextKey() internal returns (uint256) {
        return FIRST_KEY_PK + _keyCount++;
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev The same signature with s flipped to the upper half, which plain ecrecover would still accept.
    function _highS(bytes memory sig) internal pure returns (bytes memory) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
        return abi.encodePacked(r, bytes32(SECP256K1_N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
    }

    function _terms(uint32 slots, address key) internal view returns (GiftEscrow.GiftTerms memory t) {
        t.token = address(stock);
        t.slots = slots;
        t.claimKey = key;
        t.expiry = uint64(block.timestamp) + LIFETIME;
    }

    function _create(
        address from,
        GiftEscrow.GiftTerms memory t,
        bytes memory note,
        uint256 keyPk,
        uint256 amountPerSlot
    ) internal returns (uint256 giftId) {
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(from));
        vm.prank(from);
        giftId = escrow.createGift(t, note, proof, amountPerSlot);
    }

    function _personal() internal returns (uint256 giftId, uint256 keyPk) {
        keyPk = _nextKey();
        giftId = _create(sender, _terms(1, vm.addr(keyPk)), "", keyPk, AMOUNT);
    }

    function _drop(uint32 slots) internal returns (uint256 giftId, uint256 keyPk) {
        keyPk = _nextKey();
        giftId = _create(sender, _terms(slots, vm.addr(keyPk)), "", keyPk, AMOUNT);
    }

    /// @dev Lists `token` unless it is listed already, funds the sender with exactly the total and gifts it as
    ///      `slots` slots of AMOUNT.
    function _listedGift(PlainToken token, uint32 slots) internal returns (uint256 giftId, uint256 keyPk) {
        if (!escrow.isListed(address(token))) {
            vm.prank(owner);
            escrow.listToken(address(token));
        }
        token.mint(sender, uint256(slots) * AMOUNT);
        vm.prank(sender);
        token.approve(address(escrow), type(uint256).max);
        keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(slots, vm.addr(keyPk));
        t.token = address(token);
        giftId = _create(sender, t, "", keyPk, AMOUNT);
    }

    function _deadline() internal view returns (uint64) {
        return uint64(block.timestamp) + 5 minutes;
    }

    function _keySig(uint256 keyPk, uint256 giftId, address recipient) internal view returns (bytes memory) {
        return _sign(keyPk, escrow.claimDigest(giftId, recipient));
    }

    /// @dev Signed for the epoch in force now, as the server does at signing time.
    function _approval(uint256 approverPk, uint256 giftId, address recipient, uint64 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(approverPk, escrow.approvalDigest(giftId, recipient, deadline, escrow.approvalEpoch()));
    }

    function _claim(uint256 giftId, uint256 keyPk, address recipient) internal {
        uint64 deadline = _deadline();
        escrow.claim(
            giftId, recipient, _keySig(keyPk, giftId, recipient), _approval(APPROVER_PK, giftId, recipient, deadline), deadline
        );
    }

    function _declineSig(uint256 keyPk, uint256 giftId) internal view returns (bytes memory) {
        return _sign(keyPk, escrow.declineDigest(giftId));
    }
}
