// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// B20GiftVault invariants. BuyHandler runs random sequences of buyAndGift on both pay paths, with the stand-in
// router switching between Fill, PartialFill, UnderDeliver, PushEth, Reenter and Kickback, and createGift, claim,
// decline, takeBack, close, refund, rescueSurplus (with stock, USDC or native coin sent by hand first), pause,
// unpause, stopApprover, scheduleApprover and time warps, from three payers on two listed stocks. After every call
// each invariant below is checked against the vault's storage, the real balances and the handler's own ledger. A
// call the vault refuses reverts the handler call, so forge's metrics table shows, for buyByAllowance and
// buyBySignature, how many purchases were tried and how many the vault or the router refused.
// Same stand-ins as the unit suites (B20GiftVaultSetup and Mocks.sol).
// Does NOT cover: the real USDC, Aero router and pool or Base's precompiles (the fork suites run those); token rule
// changes, issuer pauses and seizures while gifts are open; malformed, foreign or replayed signatures and starved
// gas (unit and edge suites); listing, delisting and ownership; gated drops; gas.

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVault} from "../../../src/B20GiftVault.sol";
import {MockAeroRouter, MockUSDC} from "./Mocks.sol";
import {B20GiftVaultSetup} from "./B20GiftVaultSetup.sol";

contract BuyHandler is CommonBase, StdCheats, StdUtils {
    /// @dev `total` is what the vault's balance grew by when the gift was made, measured here, not read back.
    struct Ghost {
        uint256 keyPk;
        address token;
        address sender;
        uint256 total;
        uint256 paid;
    }

    /// @dev Kept in memory, so one purchase's many fields stay clear of the stack limit.
    struct Purchase {
        GiftEscrow.GiftTerms t;
        B20GiftVault.Buy b;
        bytes keyProof;
        bytes payment;
        bytes serverOk;
        uint256 keyPk;
        uint256 payerPk;
        address submitter;
    }

    struct Before {
        uint256 pool;
        uint256 vault;
        uint256 payer;
        uint256 native;
    }

    uint256 internal constant FIRST_APPROVER_PK = 0xA770;
    uint256 internal constant FIRST_PAYER_PK = 0xB0B0;
    address internal constant SINK = address(0x5151);
    uint256 internal constant PAYER_USDC = 1e15;
    bytes internal constant NOTE = hex"6e6f7465";
    bytes32 internal constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    B20GiftVault public immutable vault;
    MockUSDC public immutable usdc;
    MockAeroRouter internal immutable _router;
    address public immutable owner;
    address internal immutable _issuer;
    address internal immutable _pool;
    address internal immutable _relayer;
    address[2] internal _tokens;
    address[3] internal _payers;
    uint256[3] internal _payerPks;
    address[6] internal _recipients;

    mapping(uint256 giftId => Ghost) internal _ghosts;
    uint256[] internal _giftIds;
    mapping(address approver => uint256 pk) internal _pkOf;
    uint256 internal _approverCount = 1;
    uint256 internal _nextKeyPk = 0xC1A10000;
    uint256 internal _stopCalls;

    mapping(address token => uint256) public arrived;
    mapping(address token => uint256) public paidOut;
    mapping(address token => uint256) public stray;
    mapping(address token => uint256) public rescued;
    /// @notice USDC sent to the vault by hand and not yet rescued.
    uint256 public usdcByHand;
    uint256 public nativeIn;
    uint256 public nativeRescued;
    bool public paidTheWrongParty;

    constructor(
        B20GiftVault vault_,
        MockUSDC usdc_,
        MockAeroRouter router_,
        address[2] memory tokens_,
        address owner_,
        address issuer_,
        address pool_,
        address relayer_
    ) {
        vault = vault_;
        usdc = usdc_;
        _router = router_;
        _tokens = tokens_;
        owner = owner_;
        _issuer = issuer_;
        _pool = pool_;
        _relayer = relayer_;
        _pkOf[vm.addr(FIRST_APPROVER_PK)] = FIRST_APPROVER_PK;
        for (uint256 i = 0; i < 3; ++i) {
            uint256 pk = FIRST_PAYER_PK + i;
            address payer = vm.addr(pk);
            _payerPks[i] = pk;
            _payers[i] = payer;
            usdc_.mint(payer, PAYER_USDC);
            vm.startPrank(payer);
            usdc_.approve(address(vault_), type(uint256).max);
            IB20(tokens_[0]).approve(address(vault_), type(uint256).max);
            IB20(tokens_[1]).approve(address(vault_), type(uint256).max);
            vm.stopPrank();
        }
        for (uint256 i = 0; i < 6; ++i) {
            _recipients[i] = address(uint160(0xF00D0 + i));
        }
    }

    function buyByAllowance(uint256 payerSeed, uint256 termsSeed, uint256 amountSeed, uint256 minSeed, uint256 modeSeed)
        external
    {
        _buy(false, payerSeed, termsSeed, amountSeed, minSeed, modeSeed);
    }

    function buyBySignature(uint256 payerSeed, uint256 termsSeed, uint256 amountSeed, uint256 minSeed, uint256 modeSeed)
        external
    {
        _buy(true, payerSeed, termsSeed, amountSeed, minSeed, modeSeed);
    }

    function createGift(uint256 payerSeed, uint256 termsSeed, uint256 amountSeed) external {
        address from = _payers[payerSeed % 3];
        uint256 keyPk = _nextKeyPk++;
        GiftEscrow.GiftTerms memory t = _terms(termsSeed, keyPk, 6);
        uint256 amount = bound(amountSeed, 1, 1e12);
        vm.prank(_issuer);
        IB20(t.token).mint(from, uint256(t.slots) * amount);
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(from));

        uint256 before = IERC20(t.token).balanceOf(address(vault));
        vm.prank(from);
        uint256 giftId = vault.createGift(t, NOTE, proof, amount);
        uint256 kept = IERC20(t.token).balanceOf(address(vault)) - before;
        arrived[t.token] += kept;
        _remember(giftId, keyPk, t.token, from, kept);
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
        g.paid += paid;
        paidOut[g.token] += paid;
    }

    function decline(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        bytes memory sig = _sign(_ghosts[giftId].keyPk, vault.declineDigest(giftId));
        _exitAndRecord(giftId, address(this), abi.encodeCall(GiftEscrow.decline, (giftId, sig)));
    }

    function takeBack(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, _ghosts[giftId].sender, abi.encodeCall(GiftEscrow.takeBack, (giftId)));
    }

    function close(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, _ghosts[giftId].sender, abi.encodeCall(GiftEscrow.close, (giftId)));
    }

    function refund(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, address(this), abi.encodeCall(GiftEscrow.refund, (giftId)));
    }

    /// @dev Something lands by hand first (either stock, USDC or native coin), so a rescue sometimes finds surplus
    ///      and sometimes finds a token that has none.
    function rescueSurplus(uint256 straySeed, uint256 whichSeed, uint256 rescueSeed) external {
        uint256 amount = bound(straySeed, 1, 1e12);
        uint256 which = whichSeed % 4;
        if (which < 2) {
            vm.prank(_issuer);
            IB20(_tokens[which]).mint(address(vault), amount);
            stray[_tokens[which]] += amount;
            arrived[_tokens[which]] += amount;
        } else if (which == 2) {
            usdc.mint(address(vault), amount);
            usdcByHand += amount;
        } else {
            vm.deal(address(vault), address(vault).balance + amount);
            nativeIn += amount;
        }

        uint256 pick = rescueSeed % 4;
        address target = pick < 2 ? _tokens[pick] : pick == 2 ? address(usdc) : address(0);
        uint256 before = target == address(0) ? SINK.balance : IERC20(target).balanceOf(SINK);
        vm.prank(owner);
        vault.rescueSurplus(target, SINK);
        if (target == address(0)) {
            nativeRescued += SINK.balance - before;
        } else if (target == address(usdc)) {
            usdcByHand -= usdc.balanceOf(SINK) - before;
        } else {
            uint256 gained = IERC20(target).balanceOf(SINK) - before;
            rescued[target] += gained;
            paidOut[target] += gained;
        }
    }

    function pause() external {
        vm.prank(owner);
        vault.pause();
    }

    function unpause() external {
        vm.prank(owner);
        vault.unpause();
    }

    /// @dev Only every fourth call stops, counted here rather than from a fuzzed seed, so claims are not shut most
    ///      of the time. Purchases keep working through a stop.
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

    /// @dev Half short steps, half jumps of one to three days, so a 48 hour approver change and gift expiry both
    ///      come round within one run.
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

    function tokenAt(uint256 i) external view returns (address) {
        return _tokens[i];
    }

    function _buy(
        bool relayed,
        uint256 payerSeed,
        uint256 termsSeed,
        uint256 amountSeed,
        uint256 minSeed,
        uint256 modeSeed
    ) internal {
        Purchase memory p = _purchase(relayed, payerSeed, termsSeed, amountSeed);
        p.b.minStockOut = _setRouter(modeSeed, p.b.amountIn, minSeed);
        _signPurchase(p, relayed);
        IERC20 stock = IERC20(p.t.token);
        Before memory was = Before({
            pool: stock.balanceOf(_pool),
            vault: stock.balanceOf(address(vault)),
            payer: stock.balanceOf(p.b.payer),
            native: address(vault).balance
        });

        vm.prank(p.submitter);
        uint256 giftId = vault.buyAndGift(p.t, NOTE, p.keyProof, p.b, p.payment, p.serverOk);

        // The pool's loss is what the swap delivered; whatever the vault did not keep went to the payer.
        uint256 received = was.pool - stock.balanceOf(_pool);
        uint256 kept = stock.balanceOf(address(vault)) - was.vault;
        uint256 remainder = received - kept;
        if (stock.balanceOf(p.b.payer) - was.payer != remainder) paidTheWrongParty = true;
        arrived[p.t.token] += received;
        paidOut[p.t.token] += remainder;
        nativeIn += address(vault).balance - was.native;
        _remember(giftId, p.keyPk, p.t.token, p.b.payer, kept);
    }

    function _purchase(bool relayed, uint256 payerSeed, uint256 termsSeed, uint256 amountSeed)
        internal
        returns (Purchase memory p)
    {
        uint256 i = payerSeed % 3;
        p.payerPk = _payerPks[i];
        p.submitter = relayed ? _relayer : _payers[i];
        p.keyPk = _nextKeyPk++;
        p.t = _terms(termsSeed, p.keyPk, 500);
        // USDC's validBefore is exclusive, so a signed payment needs a deadline at least one second ahead.
        uint256 window = bound(_slice(termsSeed, 4), relayed ? 1 : 0, 10 minutes);
        p.b = B20GiftVault.Buy({
            payer: _payers[i],
            amountIn: bound(amountSeed, 1, 2_000e6),
            minStockOut: 0,
            deadline: uint64(block.timestamp + window)
        });
    }

    /// @dev Sets the router's mode for this purchase and returns a minimum up to one unit above its quote, so the
    ///      router's own check and the vault's measured one each refuse some purchases.
    function _setRouter(uint256 modeSeed, uint256 amountIn, uint256 minSeed) internal returns (uint256) {
        MockAeroRouter.Mode mode = MockAeroRouter.Mode(modeSeed % 6);
        _router.setMode(mode);
        if (mode == MockAeroRouter.Mode.PushEth) {
            vm.deal(address(_router), address(_router).balance + bound(_slice(modeSeed, 0), 1, 1 ether));
        } else if (mode == MockAeroRouter.Mode.Reenter) {
            _router.setReentryCall(_door(modeSeed));
        }
        uint256 taken = mode == MockAeroRouter.Mode.PartialFill ? amountIn / 2 : amountIn;
        uint256 quoted = taken * _router.stockPerUsdcWad() / 1e18;
        return bound(minSeed, 1, quoted + 1);
    }

    function _door(uint256 seed) internal view returns (bytes memory) {
        uint256 which = _slice(seed, 1) % 3;
        if (which == 0) return abi.encodeCall(GiftEscrow.pause, ());
        if (which == 1) return abi.encodeCall(GiftEscrow.rescueSurplus, (address(usdc), SINK));
        return abi.encodeCall(GiftEscrow.refund, (1));
    }

    function _signPurchase(Purchase memory p, bool relayed) internal view {
        bytes32 terms = vault.termsHash(p.t, NOTE);
        bytes32 route = vault.poolRoute(p.t.token);
        p.keyProof = _sign(p.keyPk, vault.keyProofDigest(p.b.payer));
        p.serverOk = _sign(
            _pkOf[vault.approver()],
            vault.serverOkDigest(p.b.payer, terms, p.b.amountIn, p.b.minStockOut, route, p.b.deadline)
        );
        if (!relayed) return;
        bytes32 nonce = vault.buyNonce(terms, p.b.amountIn, p.b.minStockOut, route, p.b.deadline);
        bytes32 structHash = keccak256(
            abi.encode(
                RECEIVE_TYPEHASH, p.b.payer, address(vault), p.b.amountIn, uint256(0), uint256(p.b.deadline), nonce
            )
        );
        p.payment = _sign(p.payerPk, keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash)));
    }

    /// @dev A third of gifts are personal and a third open later, as in the core suite.
    function _terms(uint256 seed, uint256 keyPk, uint256 maxSlots) internal view returns (GiftEscrow.GiftTerms memory) {
        uint256 slotsSeed = _slice(seed, 1);
        uint256 opensSeed = _slice(seed, 2);
        uint32 slots = slotsSeed % 3 == 0 ? 1 : uint32(bound(slotsSeed, 1, maxSlots));
        uint64 opensAt = opensSeed % 3 == 0 ? uint64(block.timestamp + bound(opensSeed, 0, 2 days)) : 0;
        uint256 start = opensAt > block.timestamp ? opensAt : block.timestamp;
        return GiftEscrow.GiftTerms({
            token: _tokens[_slice(seed, 0) % 2],
            slots: slots,
            opensAt: opensAt,
            expiry: uint64(start + bound(_slice(seed, 3), 1 hours, 20 days)),
            gateToken: address(0),
            gateMin: 0,
            claimKey: vm.addr(keyPk)
        });
    }

    function _remember(uint256 giftId, uint256 keyPk, address token, address sender, uint256 total) internal {
        _ghosts[giftId] = Ghost({keyPk: keyPk, token: token, sender: sender, total: total, paid: 0});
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
    }

    function _scheduleFreshApprover() internal {
        uint256 pk = FIRST_APPROVER_PK + _approverCount++;
        _pkOf[vm.addr(pk)] = pk;
        vm.prank(owner);
        vault.scheduleApprover(vm.addr(pk));
    }

    /// @dev Independent draws from one fuzzed seed, so a gift's token, slots, open time and expiry do not move
    ///      together.
    function _slice(uint256 seed, uint256 n) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(seed, n)));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}

/// forge-config: default.invariant.runs = 256
/// forge-config: default.invariant.depth = 256
contract B20GiftVaultInvariantTest is B20GiftVaultSetup {
    /// @dev Far enough out that a run of 256 warps of up to three days never reaches it.
    uint64 internal constant FAR_SERVICE_END = 2_100_000_000;

    BuyHandler internal handler;

    function setUp() public override {
        super.setUp();
        address[] memory tokens = new address[](2);
        (tokens[0], tokens[1]) = (stock, otherStock);
        int24[] memory spacings = new int24[](2);
        (spacings[0], spacings[1]) = (TICK_SPACING, OTHER_TICK_SPACING);
        vault = new B20GiftVault(owner, approverAddr, FAR_SERVICE_END, tokens, spacings);
        handler = new BuyHandler(vault, usdc, router, [stock, otherStock], owner, issuer, pool, relayer);

        bytes4[] memory selectors = new bytes4[](14);
        selectors[0] = BuyHandler.buyByAllowance.selector;
        selectors[1] = BuyHandler.buyBySignature.selector;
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

    /// @notice V3-C1. Every token gifts are owed is held at least in the amount owed.
    function invariant_everyOwedTokenIsHeldAtLeastToItsLiabilities() public view {
        for (uint256 i = 0; i < 2; ++i) {
            address token = handler.tokenAt(i);
            assertGe(IERC20(token).balanceOf(address(vault)), vault.liabilities(token), "vault holds less than it owes");
        }
    }

    /// @notice V3-C19. No purchase leaves the payer's USDC behind or spends USDC already here, so the vault's USDC
    ///         is exactly what was sent to it by hand and not yet rescued: zero if none was.
    function invariant_theVaultsUsdcIsOnlyWhatWasSentByHand() public view {
        assertEq(usdc.balanceOf(address(vault)), handler.usdcByHand(), "the vault's USDC left the by-hand ledger");
    }

    /// @notice V3-C18. Between calls the router may spend none of the vault's USDC, whatever the last swap did.
    function invariant_theRouterAllowanceIsZero() public view {
        assertEq(_routerAllowance(), 0, "the router kept an allowance");
    }

    /// @notice V3-C2, V3-C3. Each gift pays out at most the total that arrived for it, and exactly that once it
    ///         has ended. The vault's record of the total must match what arrived.
    function invariant_eachGiftPaysOutAtMostItsTotal_andExactlyItOnceEnded() public view {
        uint256 count = handler.giftCount();
        assertEq(vault.nextGiftId(), count + 1, "a gift exists that no handler call created");
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            BuyHandler.Ghost memory g = handler.ghost(giftId);
            GiftEscrow.Gift memory gift = vault.getGift(giftId);
            assertEq(uint256(gift.slots) * gift.amountPerSlot, g.total, "the record disagrees with what arrived");
            assertLe(g.paid, g.total, "a gift paid out more than its total");
            if (gift.state != GiftEscrow.State.Open) assertEq(g.paid, g.total, "an ended gift did not pay its total");
        }
        assertFalse(handler.paidTheWrongParty(), "a payout went somewhere other than its named party");
    }

    /// @notice Stock that left the vault (payouts, purchase remainders and rescues) never exceeds what arrived
    ///         (purchases, creations and stock sent by hand), a rescue never takes more than was sent by hand, and
    ///         the balance is exactly the ledger. Native coin likewise.
    function invariant_paidOutNeverExceedsWhatArrived() public view {
        for (uint256 i = 0; i < 2; ++i) {
            address token = handler.tokenAt(i);
            uint256 arrived = handler.arrived(token);
            uint256 paid = handler.paidOut(token);
            assertLe(paid, arrived, "more stock left than arrived");
            assertLe(handler.rescued(token), handler.stray(token), "a rescue took owed stock");
            assertEq(IERC20(token).balanceOf(address(vault)), arrived - paid, "the vault's stock left the ledger");
        }
        assertEq(address(vault).balance, handler.nativeIn() - handler.nativeRescued(), "native coin left the ledger");
    }
}
