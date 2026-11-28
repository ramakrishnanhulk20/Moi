// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Shared setup for the BStockGiftVault unit and edge suites. It etches the stand-ins over USDT, the trading contract
// and Permit2, lists two bStock stand-ins that share one compliance and one pause contract, and leaves two gifts
// from another sender plus some stray USDT in the vault, so every purchase test can show those stay untouched. The
// vault pins the stand-in's own code hash, as the real one pins the bStock proxy's. It adds no behaviour of its own.

import {Test} from "forge-std/Test.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {BStockGiftVault} from "../../src/BStockGiftVault.sol";
import {
    BStockCompliance,
    BStockPause,
    BStockStandIn,
    HostileTrader,
    RecordingPermit2,
    UsdtStandIn
} from "./StandIns.sol";

abstract contract BStockVaultSetup is Test {
    address internal constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant TRADER = 0xB44446b0c8E56988c34f7Ff73Ae904982b5FdDA5;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    bytes4 internal constant TRADE_SELECTOR = 0xad43f73d;

    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant STRANGER_PK = 0xBAD;
    uint256 internal constant FIRST_KEY_PK = 0xC1A1;
    /// @dev 15 Nov 2026. Foundry's default timestamp of 1 would make every time window trivially true.
    uint256 internal constant START = 1_794_700_000;
    /// @dev 30 June 2027 23:59:59 UTC.
    uint64 internal constant SERVICE_END = 1_814_399_999;
    uint64 internal constant LIFETIME = 7 days;
    uint256 internal constant AMOUNT_IN = 10e18;
    uint256 internal constant STOCK_OUT = 0.06e18;
    uint256 internal constant HELD = 4e18;
    uint256 internal constant STRAY_USDT = 5e18;

    struct Purchase {
        GiftEscrow.GiftTerms t;
        bytes note;
        bytes keyProof;
        BStockGiftVault.Buy b;
        bytes route;
        bytes payment;
        bytes serverOk;
        uint256 keyPk;
    }

    BStockGiftVault internal vault;
    UsdtStandIn internal usdt = UsdtStandIn(USDT);
    HostileTrader internal trader = HostileTrader(TRADER);
    RecordingPermit2 internal permit2 = RecordingPermit2(PERMIT2);
    BStockCompliance internal compliance;
    BStockPause internal pause;
    BStockStandIn internal stock;
    BStockStandIn internal otherStock;

    address internal owner = makeAddr("owner");
    address internal payer = makeAddr("payer");
    address internal holder = makeAddr("holder");
    address internal friend = makeAddr("friend");
    address internal stranger = makeAddr("stranger");
    address internal relayer = makeAddr("relayer");
    address internal approverAddr = vm.addr(APPROVER_PK);

    uint256 internal heldGift;
    uint256 internal heldOtherGift;
    uint256 internal heldGiftKey;
    uint256 private _keyCount;

    function setUp() public virtual {
        vm.warp(START);
        vm.etch(USDT, address(new UsdtStandIn()).code);
        vm.etch(TRADER, address(new HostileTrader()).code);
        vm.etch(PERMIT2, address(new RecordingPermit2()).code);

        compliance = new BStockCompliance();
        pause = new BStockPause();
        stock = new BStockStandIn("NVIDIA bStock", "NVDAB", address(compliance), address(pause));
        otherStock = new BStockStandIn("Apple bStock", "AAPLB", address(compliance), address(pause));
        vault = new BStockGiftVault(
            owner, approverAddr, SERVICE_END, _stockCodehash(), _pair(address(stock), address(otherStock))
        );

        stock.mint(TRADER, 1_000_000e18);
        otherStock.mint(TRADER, 1_000_000e18);
        usdt.mint(payer, 1_000e18);
        vm.startPrank(payer);
        usdt.approve(address(vault), type(uint256).max);
        usdt.approve(PERMIT2, type(uint256).max);
        vm.stopPrank();
        usdt.mint(address(vault), STRAY_USDT);

        stock.mint(holder, HELD);
        otherStock.mint(holder, HELD);
        vm.startPrank(holder);
        stock.approve(address(vault), HELD);
        otherStock.approve(address(vault), HELD);
        vm.stopPrank();
        heldGiftKey = _nextKey();
        heldGift = _createFrom(holder, address(stock), 1, HELD, heldGiftKey);
        heldOtherGift = _createFrom(holder, address(otherStock), 1, HELD, _nextKey());
    }

    /// @dev Read from the deployed stand-in, because the hash changes with the compiler settings (coverage builds
    ///      differ from plain ones). Every BStockStandIn has the same code, whatever its constructor arguments.
    function _stockCodehash() internal view returns (bytes32) {
        return address(stock).codehash;
    }

    function _pair(address a, address b) internal pure returns (address[] memory list) {
        list = new address[](2);
        list[0] = a;
        list[1] = b;
    }

    function _nextKey() internal returns (uint256) {
        return FIRST_KEY_PK + _keyCount++;
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _termsFor(address token, uint32 slots, uint256 keyPk) internal view returns (GiftEscrow.GiftTerms memory t) {
        t.token = token;
        t.slots = slots;
        t.expiry = uint64(block.timestamp) + LIFETIME;
        t.claimKey = vm.addr(keyPk);
    }

    function _createFrom(address from, address token, uint32 slots, uint256 amountPerSlot, uint256 keyPk)
        internal
        returns (uint256 giftId)
    {
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(from));
        GiftEscrow.GiftTerms memory t = _termsFor(token, slots, keyPk);
        vm.prank(from);
        giftId = vault.createGift(t, "", proof, amountPerSlot);
    }

    /// @dev A signed allowance-path purchase of `deliver` stock for `slots` slots, with the minimum at `deliver`.
    function _purchase(uint32 slots, uint256 deliver) internal returns (Purchase memory p) {
        p.keyPk = _nextKey();
        p.t = _termsFor(address(stock), slots, p.keyPk);
        p.note = "for you";
        p.b = BStockGiftVault.Buy({
            payer: payer,
            amountIn: AMOUNT_IN,
            minStockOut: deliver,
            deadline: uint64(block.timestamp) + 5 minutes
        });
        p.route = _route(address(stock), AMOUNT_IN, deliver);
        _seal(p);
    }

    function _route(address token, uint256 pull, uint256 deliver) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(TRADE_SELECTOR, token, pull, deliver);
    }

    /// @dev Signs the key proof and serverOk again after a test changed the purchase.
    function _seal(Purchase memory p) internal view {
        p.keyProof = _sign(p.keyPk, vault.keyProofDigest(p.b.payer));
        p.serverOk = _serverOk(APPROVER_PK, p);
    }

    function _serverOk(uint256 pk, Purchase memory p) internal view returns (bytes memory) {
        bytes32 terms = vault.termsHash(p.t, p.note);
        return _sign(
            pk,
            vault.serverOkDigest(p.b.payer, terms, p.b.amountIn, p.b.minStockOut, keccak256(p.route), p.b.deadline)
        );
    }

    /// @dev Nothing but the prank comes before the vault call, so a vm.expectRevert placed before this applies to it.
    function _send(Purchase memory p, address caller) internal returns (uint256 giftId) {
        vm.prank(caller);
        giftId = vault.buyAndGift(p.t, p.note, p.keyProof, p.b, p.route, p.payment, p.serverOk);
    }

    function _buyCall(Purchase memory p) internal view returns (bytes memory) {
        return abi.encodeCall(vault.buyAndGift, (p.t, p.note, p.keyProof, p.b, p.route, p.payment, p.serverOk));
    }

    function _claimArgs(uint256 giftId, uint256 keyPk, address recipient)
        internal
        view
        returns (bytes memory keySig, bytes memory approval, uint64 deadline)
    {
        deadline = uint64(block.timestamp) + 5 minutes;
        keySig = _sign(keyPk, vault.claimDigest(giftId, recipient));
        approval = _sign(APPROVER_PK, vault.approvalDigest(giftId, recipient, deadline, vault.approvalEpoch()));
    }

    function _claim(uint256 giftId, uint256 keyPk, address recipient) internal {
        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, keyPk, recipient);
        vault.claim(giftId, recipient, keySig, approval, deadline);
    }

    function _state(uint256 giftId) internal view returns (GiftEscrow.State) {
        return vault.getGift(giftId).state;
    }

    /// @dev The other sender's gifts, the stray USDT and the trading contract's allowance, after any purchase.
    function _assertOthersSafe() internal view {
        assertEq(uint8(_state(heldGift)), uint8(GiftEscrow.State.Open), "other gift still open");
        assertEq(uint8(_state(heldOtherGift)), uint8(GiftEscrow.State.Open), "other gift still open");
        assertGe(stock.balanceOf(address(vault)), vault.liabilities(address(stock)), "stock covers what is owed");
        assertGe(otherStock.balanceOf(address(vault)), vault.liabilities(address(otherStock)), "other stock covered");
        assertEq(otherStock.balanceOf(address(vault)), HELD, "other stock untouched");
        assertEq(usdt.balanceOf(address(vault)), STRAY_USDT, "stray USDT stays put");
        assertEq(usdt.allowance(address(vault), TRADER), 0, "no allowance left to the trading contract");
    }
}
