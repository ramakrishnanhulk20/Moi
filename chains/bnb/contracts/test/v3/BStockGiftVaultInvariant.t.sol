// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// BStockGiftVault invariants with the purchase in the mix. BuyHandler runs random sequences of buyAndGift on the
// allowance path and on the Permit2 path, with the trading contract stand-in set at random on every buy to its honest
// mode half the time and to any of its modes otherwise, then createGift, claim, decline, takeBack, close, refund,
// rescueSurplus (with stray stock, stray USDT and native coin arriving first), pause, unpause, stopApprover,
// scheduleApprover and time warps, from three payers on two listed stocks. After every call each invariant below is
// checked against the vault's storage, the real balances and the handler's own ledger. A purchase that reverts is
// discarded whole, so the metrics table forge prints counts the purchases that landed as calls minus reverts.
// Does NOT cover: the real trading contract, real Permit2 and real bStocks (fork suite); the Permit2 signature
// check, because the recording stand-in checks none; token rules that refuse or answer badly, delisting, the gas
// floors and re-entry into exits (unit and edge suites); a token issuer taking owed tokens from the vault, so each
// balance must match the ledger exactly; gas.

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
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

contract BuyHandler is CommonBase, StdCheats, StdUtils {
    struct Ghost {
        uint256 keyPk;
        address token;
        address sender;
        uint32 slots;
        uint32 claims;
        uint256 amountPerSlot;
        uint256 paid;
        GiftEscrow.State endState;
    }

    struct Order {
        address payer;
        BStockStandIn token;
        BStockStandIn other;
        uint32 slots;
        uint256 deliver;
        uint256 minOut;
        uint256 amountIn;
        uint256 keyPk;
        HostileTrader.Mode mode;
    }

    struct Before {
        uint256 vaultStock;
        uint256 vaultOther;
        uint256 otherOwed;
        uint256 vaultNative;
        uint256 payerUsdt;
    }

    address internal constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant TRADER = 0xB44446b0c8E56988c34f7Ff73Ae904982b5FdDA5;
    bytes4 internal constant TRADE_SELECTOR = 0xad43f73d;
    uint256 internal constant FIRST_APPROVER_PK = 0xA770;
    address internal constant SINK = address(0x5151);
    address internal constant RELAYER = address(0x7E1A7);
    bytes internal constant NOTE = hex"6e6f7465";

    BStockGiftVault public immutable vault;
    address public immutable owner;
    UsdtStandIn internal constant _usdt = UsdtStandIn(USDT);
    HostileTrader internal constant _trader = HostileTrader(TRADER);
    BStockStandIn[2] internal _stocks;
    address[3] internal _payers;
    address[6] internal _recipients;

    mapping(uint256 giftId => Ghost) internal _ghosts;
    mapping(uint256 giftId => mapping(address recipient => bool)) internal _ghostClaimed;
    uint256[] internal _giftIds;
    mapping(address approver => uint256 pk) internal _pkOf;
    uint256 internal _approverCount = 1;
    uint256 internal _nextKeyPk = 0xC1A10000;
    uint256 internal _permitNonce;
    uint256 internal _stopCalls;

    mapping(address token => uint256) public arrived;
    mapping(address token => uint256) public paidOut;
    mapping(address token => uint256) public stray;
    mapping(address token => uint256) public rescued;
    /// @notice Stock a hostile trade took from the vault in a purchase that still landed. Only a token no open gift
    ///         was owed can lose any, and that is surplus by design.
    mapping(address token => uint256) public seized;
    uint256 public usdtByHand;
    uint256 public usdtRescued;
    uint256 public nativeIn;
    uint256 public nativeRescued;

    bool public creditNotWhatArrived;
    bool public owedTokenFellInABuy;
    bool public payerOverCharged;
    bool public paidTwiceToOneRecipient;
    bool public paidTheWrongParty;
    bool public endedGiftChanged;

    constructor(BStockGiftVault vault_, BStockStandIn[2] memory stocks_, address owner_) {
        vault = vault_;
        owner = owner_;
        _stocks = stocks_;
        _pkOf[vm.addr(FIRST_APPROVER_PK)] = FIRST_APPROVER_PK;
        for (uint256 i = 0; i < 3; ++i) {
            address payer = address(uint160(0xA11CE0 + i));
            _payers[i] = payer;
            vm.startPrank(payer);
            _usdt.approve(address(vault_), type(uint256).max);
            _usdt.approve(vault_.PERMIT2(), type(uint256).max);
            stocks_[0].approve(address(vault_), type(uint256).max);
            stocks_[1].approve(address(vault_), type(uint256).max);
            vm.stopPrank();
        }
        for (uint256 i = 0; i < 6; ++i) {
            _recipients[i] = address(uint160(0xF00D0 + i));
        }
    }

    /// @dev The payer calls and pays by its approval to the vault.
    function buyByAllowance(uint256 shapeSeed, uint256 sizeSeed, uint256 modeSeed, uint256 lifeSeed) external {
        _buy(false, shapeSeed, sizeSeed, modeSeed, lifeSeed);
    }

    /// @dev A relayer calls and the payer pays through Permit2. The recording stand-in checks no signature, so this
    ///      exercises the vault's side of the path only.
    function buyByPermit2(uint256 shapeSeed, uint256 sizeSeed, uint256 modeSeed, uint256 lifeSeed) external {
        _buy(true, shapeSeed, sizeSeed, modeSeed, lifeSeed);
    }

    function createGift(uint256 senderSeed, uint256 shapeSeed, uint256 amountSeed, uint256 lifeSeed) external {
        address from = _payers[senderSeed % 3];
        BStockStandIn token = _stocks[shapeSeed % 2];
        uint32 slots = (shapeSeed / 2) % 3 == 0 ? 1 : uint32(bound(shapeSeed / 6, 1, 6));
        uint256 amount = bound(amountSeed, 1, 1e24);
        uint256 keyPk = _nextKeyPk++;
        GiftEscrow.GiftTerms memory t = _terms(address(token), slots, keyPk, lifeSeed);
        token.mint(from, uint256(slots) * amount);
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(from));

        uint256 before = token.balanceOf(address(vault));
        vm.prank(from);
        uint256 giftId = vault.createGift(t, NOTE, proof, amount);

        arrived[address(token)] += token.balanceOf(address(vault)) - before;
        _newGhost(giftId, keyPk, address(token), from, slots, amount);
    }

    function claim(uint256 giftSeed, uint256 recipientSeed, uint256 deadlineSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        Ghost storage g = _ghosts[giftId];
        address recipient = _recipients[recipientSeed % 6];
        uint64 deadline = uint64(block.timestamp + bound(deadlineSeed, 0, 10 minutes));
        bytes memory keySig = _sign(g.keyPk, vault.claimDigest(giftId, recipient));
        bytes memory approval =
            _sign(_pkOf[vault.approver()], vault.approvalDigest(giftId, recipient, deadline, vault.approvalEpoch()));
        IERC20 token = IERC20(g.token);
        uint256 vaultBefore = token.balanceOf(address(vault));
        uint256 recipientBefore = token.balanceOf(recipient);

        vault.claim(giftId, recipient, keySig, approval, deadline);

        uint256 paid = vaultBefore - token.balanceOf(address(vault));
        if (token.balanceOf(recipient) - recipientBefore != paid) paidTheWrongParty = true;
        if (_ghostClaimed[giftId][recipient]) paidTwiceToOneRecipient = true;
        _ghostClaimed[giftId][recipient] = true;
        g.claims += 1;
        g.paid += paid;
        paidOut[g.token] += paid;
        _noteEnding(giftId);
    }

    function decline(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        bytes memory sig = _sign(_ghosts[giftId].keyPk, vault.declineDigest(giftId));
        _exitAndRecord(giftId, address(this), abi.encodeCall(vault.decline, (giftId, sig)));
    }

    function takeBack(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, _ghosts[giftId].sender, abi.encodeCall(vault.takeBack, (giftId)));
    }

    function close(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, _ghosts[giftId].sender, abi.encodeCall(vault.close, (giftId)));
    }

    function refund(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, address(this), abi.encodeCall(vault.refund, (giftId)));
    }

    /// @dev Strays land first, on either stock, on USDT or as native coin, so rescues sometimes find surplus and
    ///      sometimes find a token that has none.
    function rescueSurplus(uint256 straySeed, uint256 whichSeed, uint256 rescueSeed) external {
        uint256 amount = bound(straySeed, 0, 1e21);
        uint256 which = whichSeed % 4;
        if (which < 2) {
            _stocks[which].mint(address(vault), amount);
            stray[address(_stocks[which])] += amount;
        } else if (which == 2) {
            _usdt.mint(address(vault), amount);
            usdtByHand += amount;
        } else {
            vm.deal(address(vault), address(vault).balance + amount);
            nativeIn += amount;
        }

        uint256 pick = rescueSeed % 4;
        address target = pick < 2 ? address(_stocks[pick]) : pick == 2 ? USDT : address(0);
        uint256 before = _held(target, SINK);
        vm.prank(owner);
        vault.rescueSurplus(target, SINK);
        uint256 got = _held(target, SINK) - before;
        if (target == address(0)) nativeRescued += got;
        else if (target == USDT) usdtRescued += got;
        else rescued[target] += got;
    }

    function pause() external {
        vm.prank(owner);
        vault.pause();
    }

    function unpause() external {
        vm.prank(owner);
        vault.unpause();
    }

    /// @dev Only every fourth call while running stops, counted here rather than from a fuzzed seed, so claims are
    ///      not shut most of the time. Purchases carry on through a stop by design (V3-C80).
    function stopApprover(bool scheduleNow) external {
        if (vault.approverStopped() || ++_stopCalls % 4 != 0) return;
        vm.prank(owner);
        vault.stopApprover();
        if (scheduleNow) _scheduleFreshApprover();
    }

    /// @dev Leaves a waiting change alone instead of restarting its clock, so rotations land.
    function scheduleApprover() external {
        (address waiting,) = vault.pendingApprover();
        if (waiting != address(0)) return;
        _scheduleFreshApprover();
    }

    /// @dev Half short steps, half jumps of one to three days, so 48 hour approver changes and expiries both land.
    function warp(uint256 seconds_) external {
        uint256 step = seconds_ % 2 == 0 ? bound(seconds_, 1, 1 hours) : bound(seconds_, 1 days, 3 days);
        vm.warp(block.timestamp + step);
    }

    function giftCount() external view returns (uint256) {
        return _giftIds.length;
    }

    function giftIdAt(uint256 i) external view returns (uint256) {
        return _giftIds[i];
    }

    function ghost(uint256 giftId) external view returns (Ghost memory) {
        return _ghosts[giftId];
    }

    function stockAt(uint256 i) external view returns (address) {
        return address(_stocks[i]);
    }

    function _buy(bool viaPermit2, uint256 shapeSeed, uint256 sizeSeed, uint256 modeSeed, uint256 lifeSeed) internal {
        Order memory o = _order(shapeSeed, sizeSeed, modeSeed);
        bytes memory data = _buyCall(o, viaPermit2, lifeSeed);
        _setUpTrade(o, data);
        Before memory b = Before({
            vaultStock: o.token.balanceOf(address(vault)),
            vaultOther: o.other.balanceOf(address(vault)),
            otherOwed: vault.liabilities(address(o.other)),
            vaultNative: address(vault).balance,
            payerUsdt: _usdt.balanceOf(o.payer)
        });

        vm.prank(viaPermit2 ? RELAYER : o.payer);
        (bool ok, bytes memory answer) = address(vault).call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(answer, 0x20), mload(answer))
            }
        }
        _recordBuy(o, b, abi.decode(answer, (uint256)));
    }

    /// @dev Half the buys meet an honest trade. The rest meet any of the stand-in's modes, honest included, some of
    ///      which must revert the buy and some of which must let it land.
    function _order(uint256 shapeSeed, uint256 sizeSeed, uint256 modeSeed) internal returns (Order memory o) {
        o.payer = _payers[shapeSeed % 3];
        uint256 pick = (shapeSeed / 3) % 2;
        o.token = _stocks[pick];
        o.other = _stocks[1 - pick];
        o.slots = (shapeSeed / 6) % 3 == 0 ? 1 : uint32(bound(shapeSeed / 18, 1, 6));
        o.deliver = bound(sizeSeed, o.slots, 1e24);
        o.minOut = bound(uint256(keccak256(abi.encode(sizeSeed))), 1, o.deliver);
        o.amountIn = bound(sizeSeed / 7, 1, 1e21);
        o.keyPk = _nextKeyPk++;
        uint256 modeCount = uint256(type(HostileTrader.Mode).max) + 1;
        o.mode = modeSeed % 2 == 0 ? HostileTrader.Mode.Honest : HostileTrader.Mode((modeSeed / 2) % modeCount);
    }

    function _buyCall(Order memory o, bool viaPermit2, uint256 lifeSeed) internal returns (bytes memory) {
        GiftEscrow.GiftTerms memory t = _terms(address(o.token), o.slots, o.keyPk, lifeSeed);
        BStockGiftVault.Buy memory b = BStockGiftVault.Buy({
            payer: o.payer, amountIn: o.amountIn, minStockOut: o.minOut, deadline: uint64(block.timestamp + 5 minutes)
        });
        bytes memory route = abi.encodeWithSelector(TRADE_SELECTOR, address(o.token), o.amountIn, o.deliver);
        bytes memory payment = viaPermit2 ? abi.encode(_permitNonce++, new bytes(65)) : bytes("");
        bytes memory keyProof = _sign(o.keyPk, vault.keyProofDigest(o.payer));
        return abi.encodeCall(vault.buyAndGift, (t, NOTE, keyProof, b, route, payment, _serverOk(t, b, route)));
    }

    function _serverOk(GiftEscrow.GiftTerms memory t, BStockGiftVault.Buy memory b, bytes memory route)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = vault.serverOkDigest(
            b.payer, vault.termsHash(t, NOTE), b.amountIn, b.minStockOut, keccak256(route), b.deadline
        );
        return _sign(_pkOf[vault.approver()], digest);
    }

    /// @dev Funds the payer with exactly amountIn and gives each mode what it needs to act: re-entry is armed with
    ///      this same purchase, the over-return gets one USDT of its own, and the native push gets coin to push.
    function _setUpTrade(Order memory o, bytes memory data) internal {
        _trader.setMode(o.mode);
        _trader.setOther(address(o.other));
        if (o.mode == HostileTrader.Mode.Reenter) {
            bytes[] memory doors = new bytes[](1);
            doors[0] = data;
            _trader.arm(doors);
        }
        if (o.mode == HostileTrader.Mode.ReturnExtra) _usdt.mint(TRADER, 1);
        if (o.mode == HostileTrader.Mode.PushNative) vm.deal(TRADER, TRADER.balance + 1 ether);
        _usdt.mint(o.payer, o.amountIn);
    }

    /// @dev Checks what the landed purchase did against what it was given, then books it. A token that rose without
    ///      a gift owing it, or fell in a way the checks below do not book, breaks the ledger invariant instead.
    function _recordBuy(Order memory o, Before memory b, uint256 giftId) internal {
        uint256 stockAfter = o.token.balanceOf(address(vault));
        uint256 otherAfter = o.other.balanceOf(address(vault));
        uint256 amountPerSlot = vault.getGift(giftId).amountPerSlot;
        uint256 total = uint256(o.slots) * amountPerSlot;
        if (stockAfter < b.vaultStock || stockAfter - b.vaultStock != total) creditNotWhatArrived = true;
        if (otherAfter < b.vaultOther) {
            if (b.otherOwed != 0) owedTokenFellInABuy = true;
            seized[address(o.other)] += b.vaultOther - otherAfter;
        }
        uint256 payerUsdt = _usdt.balanceOf(o.payer);
        if (payerUsdt > b.payerUsdt || b.payerUsdt - payerUsdt > o.amountIn) payerOverCharged = true;

        arrived[address(o.token)] += total;
        if (address(vault).balance > b.vaultNative) nativeIn += address(vault).balance - b.vaultNative;
        _newGhost(giftId, o.keyPk, address(o.token), o.payer, o.slots, amountPerSlot);
    }

    function _terms(address token, uint32 slots, uint256 keyPk, uint256 lifeSeed)
        internal
        view
        returns (GiftEscrow.GiftTerms memory t)
    {
        t.token = token;
        t.slots = slots;
        t.opensAt = lifeSeed % 3 == 0 ? uint64(block.timestamp + bound(lifeSeed, 0, 2 days)) : 0;
        uint256 start = t.opensAt > block.timestamp ? t.opensAt : block.timestamp;
        t.expiry = uint64(start + bound(lifeSeed / 3, 1 hours, 20 days));
        t.claimKey = vm.addr(keyPk);
    }

    function _newGhost(uint256 giftId, uint256 keyPk, address token, address sender, uint32 slots, uint256 amount)
        internal
    {
        _ghosts[giftId] = Ghost({
            keyPk: keyPk,
            token: token,
            sender: sender,
            slots: slots,
            claims: 0,
            amountPerSlot: amount,
            paid: 0,
            endState: GiftEscrow.State.None
        });
        _giftIds.push(giftId);
    }

    /// @dev Half the time any gift ever made, ended ones included, and half the time only an open one, so both
    ///      the refusals and the payouts get exercised.
    function _pick(uint256 seed) internal view returns (uint256 giftId, bool found) {
        uint256 count = _giftIds.length;
        if (count == 0) return (0, false);
        if (seed % 2 == 0) return (_giftIds[(seed / 2) % count], true);
        uint256[] memory open = new uint256[](count);
        uint256 n;
        for (uint256 i = 0; i < count; ++i) {
            if (vault.getGift(_giftIds[i]).state == GiftEscrow.State.Open) open[n++] = _giftIds[i];
        }
        if (n == 0) return (0, false);
        return (open[(seed / 2) % n], true);
    }

    /// @dev Every exit pays only the stored sender, so the vault's loss must be exactly the sender's gain.
    function _exitAndRecord(uint256 giftId, address caller, bytes memory data) internal {
        Ghost storage g = _ghosts[giftId];
        IERC20 token = IERC20(g.token);
        uint256 vaultBefore = token.balanceOf(address(vault));
        uint256 senderBefore = token.balanceOf(g.sender);
        vm.prank(caller);
        (bool ok, bytes memory reason) = address(vault).call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(reason, 0x20), mload(reason))
            }
        }
        uint256 paid = vaultBefore - token.balanceOf(address(vault));
        if (token.balanceOf(g.sender) - senderBefore != paid) paidTheWrongParty = true;
        g.paid += paid;
        paidOut[g.token] += paid;
        _noteEnding(giftId);
    }

    function _noteEnding(uint256 giftId) internal {
        GiftEscrow.State state = vault.getGift(giftId).state;
        if (state == GiftEscrow.State.Open) return;
        Ghost storage g = _ghosts[giftId];
        if (g.endState == GiftEscrow.State.None) {
            g.endState = state;
        } else if (g.endState != state) {
            endedGiftChanged = true;
        }
    }

    function _held(address token, address who) internal view returns (uint256) {
        return token == address(0) ? who.balance : IERC20(token).balanceOf(who);
    }

    function _scheduleFreshApprover() internal {
        uint256 pk = FIRST_APPROVER_PK + _approverCount++;
        _pkOf[vm.addr(pk)] = pk;
        vm.prank(owner);
        vault.scheduleApprover(vm.addr(pk));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}

contract BStockGiftVaultInvariantTest is Test {
    address internal constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant TRADER = 0xB44446b0c8E56988c34f7Ff73Ae904982b5FdDA5;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    /// @dev 15 Nov 2026, as in the unit suites.
    uint256 internal constant START = 1_794_700_000;
    /// @dev Far enough out that a run of 256 warps of up to three days never reaches it.
    uint64 internal constant SERVICE_END = 2_100_000_000;

    BStockGiftVault internal vault;
    BuyHandler internal handler;
    address internal owner = makeAddr("owner");

    function setUp() public {
        vm.warp(START);
        vm.etch(USDT, address(new UsdtStandIn()).code);
        vm.etch(TRADER, address(new HostileTrader()).code);
        vm.etch(PERMIT2, address(new RecordingPermit2()).code);
        BStockCompliance compliance = new BStockCompliance();
        BStockPause pauseRules = new BStockPause();
        BStockStandIn[2] memory stocks = [
            new BStockStandIn("NVIDIA bStock", "NVDAB", address(compliance), address(pauseRules)),
            new BStockStandIn("Apple bStock", "AAPLB", address(compliance), address(pauseRules))
        ];
        address[] memory listed = new address[](2);
        listed[0] = address(stocks[0]);
        listed[1] = address(stocks[1]);
        vault = new BStockGiftVault(owner, vm.addr(0xA770), SERVICE_END, address(stocks[0]).codehash, listed);
        stocks[0].mint(TRADER, 1e30);
        stocks[1].mint(TRADER, 1e30);
        handler = new BuyHandler(vault, stocks, owner);

        bytes4[] memory selectors = new bytes4[](14);
        selectors[0] = BuyHandler.buyByAllowance.selector;
        selectors[1] = BuyHandler.buyByPermit2.selector;
        selectors[2] = BuyHandler.createGift.selector;
        selectors[3] = BuyHandler.claim.selector;
        selectors[4] = BuyHandler.decline.selector;
        selectors[5] = BuyHandler.takeBack.selector;
        selectors[6] = BuyHandler.close.selector;
        selectors[7] = BuyHandler.refund.selector;
        selectors[8] = BuyHandler.rescueSurplus.selector;
        selectors[9] = BuyHandler.pause.selector;
        selectors[10] = BuyHandler.unpause.selector;
        selectors[11] = BuyHandler.stopApprover.selector;
        selectors[12] = BuyHandler.scheduleApprover.selector;
        selectors[13] = BuyHandler.warp.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 256
    /// forge-config: default.invariant.show-metrics = true
    /// @notice V3-C1 and V3-C21. For both stocks the vault holds at least what open gifts are owed, and no purchase
    ///         that landed lowered the balance of a token gifts were owed, other than the one it bought.
    function invariant_everyOwedTokenCoversItsLiabilities() public view {
        for (uint256 i = 0; i < 2; ++i) {
            address token = handler.stockAt(i);
            uint256 held = IERC20(token).balanceOf(address(vault));
            assertGe(held, vault.liabilities(token), "vault holds less than it owes");
        }
        assertFalse(handler.owedTokenFellInABuy(), "a purchase lowered another owed token");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 256
    /// forge-config: default.invariant.show-metrics = true
    /// @notice V3-C19. The vault's USDT is only what was sent to it by hand, less what was rescued: no purchase left
    ///         USDT behind or paid with USDT the vault already held, and no payer paid more than amountIn.
    function invariant_vaultUsdtIsOnlyWhatWasSentByHand() public view {
        assertEq(
            IERC20(USDT).balanceOf(address(vault)),
            handler.usdtByHand() - handler.usdtRescued(),
            "the vault's USDT is not what was sent by hand"
        );
        assertFalse(handler.payerOverCharged(), "a payer paid more than amountIn");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 256
    /// forge-config: default.invariant.show-metrics = true
    /// @notice V3-C18. Between calls the vault's allowance to the trading contract is zero, in USDT and in both
    ///         stocks, and it never approves Permit2.
    function invariant_traderAllowanceIsZero() public view {
        assertEq(IERC20(USDT).allowance(address(vault), TRADER), 0, "USDT allowance left to the trading contract");
        assertEq(IERC20(USDT).allowance(address(vault), PERMIT2), 0, "USDT allowance given to Permit2");
        for (uint256 i = 0; i < 2; ++i) {
            assertEq(IERC20(handler.stockAt(i)).allowance(address(vault), TRADER), 0, "stock allowance to the trader");
        }
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 256
    /// forge-config: default.invariant.show-metrics = true
    /// @notice V3-C2. A gift, bought or made from held stock, pays out at most slots * amountPerSlot, exactly that
    ///         once it has ended, never the same recipient twice and never anyone but its named party.
    function invariant_eachGiftPaysOutAtMostItsTotal_andExactlyItOnceEnded() public view {
        uint256 count = handler.giftCount();
        assertEq(vault.nextGiftId(), count + 1, "a gift exists that no handler call created");
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            BuyHandler.Ghost memory g = handler.ghost(giftId);
            GiftEscrow.Gift memory gift = vault.getGift(giftId);
            uint256 total = uint256(g.slots) * g.amountPerSlot;
            assertLe(g.paid, total, "a gift paid out more than its total");
            assertEq(gift.claimed, g.claims, "claimed slots disagree with the claims that paid");
            if (gift.state != GiftEscrow.State.Open) {
                assertEq(g.paid, total, "an ended gift did not pay out its total");
            }
        }
        assertFalse(handler.paidTwiceToOneRecipient(), "one recipient was paid twice for one gift");
        assertFalse(handler.paidTheWrongParty(), "a payout went somewhere other than its named party");
        assertFalse(handler.endedGiftChanged(), "an ended gift changed state");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 256
    /// forge-config: default.invariant.show-metrics = true
    /// @notice V3-C3 and V3-C34. Nothing paid out exceeds what arrived for gifts, every purchase credited exactly what
    ///         it kept, and each balance is exactly the ledger: what arrived for gifts plus strays, less payouts,
    ///         rescues and any surplus a hostile trade took. Native coin is only what arrived less what was rescued.
    function invariant_paidOutNeverExceedsWhatArrived() public view {
        assertFalse(handler.creditNotWhatArrived(), "a purchase credited more or less than the vault kept");
        for (uint256 i = 0; i < 2; ++i) {
            address token = handler.stockAt(i);
            uint256 arrived = handler.arrived(token);
            uint256 paid = handler.paidOut(token);
            assertLe(paid, arrived, "gifts paid out more than arrived");
            assertEq(
                IERC20(token).balanceOf(address(vault)) + paid + handler.rescued(token) + handler.seized(token),
                arrived + handler.stray(token),
                "the vault's balance left the ledger"
            );
        }
        assertEq(address(vault).balance, handler.nativeIn() - handler.nativeRescued(), "native coin left the ledger");
    }
}
