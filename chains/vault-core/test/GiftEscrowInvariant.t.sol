// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// GiftEscrow invariants. EscrowHandler runs random sequences of createGift, claim, decline, takeBack, close,
// refund, rescueSurplus (with stray tokens and native coin arriving first), pause, unpause, stopApprover (often
// while a routine approver change is waiting), scheduleApprover and time warps, from three senders on two tokens.
// After every call each invariant below is checked against the escrow's storage, the real balances and the
// handler's own ledger.
// Does NOT cover: hostile tokens and gate tokens, re-entry, malformed or replayed signatures, the token list and
// ownership (unit and edge suites); a token issuer taking tokens from the vault, so the vault's balance must equal
// what it owes plus strays exactly; either chain's real token rules; buyAndGift; gas.

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {Test} from "forge-std/Test.sol";
import {GiftEscrow} from "../src/GiftEscrow.sol";
import {TestEscrow} from "./support/TestEscrow.sol";
import {PlainToken} from "./support/Tokens.sol";

contract EscrowHandler is CommonBase, StdCheats, StdUtils {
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

    uint256 internal constant FIRST_APPROVER_PK = 0xA770;
    address internal constant SINK = address(0x5151);

    TestEscrow public immutable escrow;
    address public immutable owner;
    PlainToken[2] internal _tokens;
    address[3] internal _senders;
    address[6] internal _recipients;

    mapping(uint256 giftId => Ghost) internal _ghosts;
    mapping(uint256 giftId => mapping(address recipient => bool)) internal _ghostClaimed;
    uint256[] internal _giftIds;
    mapping(address approver => uint256 pk) internal _pkOf;
    uint256 internal _approverCount = 1;
    uint256 internal _nextKeyPk = 0xC1A10000;
    uint256 internal _stopCalls;
    /// @notice When the latest stop landed, zero before the first.
    uint256 public stoppedAt;
    /// @notice Stops that landed while an approver change was still waiting.
    uint256 public stopsWhilePending;

    mapping(address token => uint256) public arrived;
    mapping(address token => uint256) public paidOut;
    mapping(address token => uint256) public stray;
    mapping(address token => uint256) public rescued;
    uint256 public nativeIn;
    uint256 public nativeRescued;

    bool public claimPaidWhileStopped;
    bool public claimPaidWithinTheDelayOfAStop;
    bool public createdWhilePaused;
    bool public paidTwiceToOneRecipient;
    bool public paidTheWrongParty;
    bool public endedGiftChanged;

    constructor(TestEscrow escrow_, PlainToken[2] memory tokens_, address owner_) {
        escrow = escrow_;
        owner = owner_;
        _tokens = tokens_;
        _pkOf[vm.addr(FIRST_APPROVER_PK)] = FIRST_APPROVER_PK;
        for (uint256 i = 0; i < 3; ++i) {
            _senders[i] = address(uint160(0xA11CE0 + i));
            for (uint256 t = 0; t < 2; ++t) {
                vm.prank(_senders[i]);
                tokens_[t].approve(address(escrow_), type(uint256).max);
            }
        }
        for (uint256 i = 0; i < 6; ++i) {
            _recipients[i] = address(uint160(0xF00D0 + i));
        }
    }

    function createGift(
        uint256 senderSeed,
        uint256 tokenSeed,
        uint256 slotsSeed,
        uint256 amountSeed,
        uint256 lifeSeed,
        uint256 opensSeed
    ) external {
        address from = _senders[senderSeed % 3];
        PlainToken token = _tokens[tokenSeed % 2];
        uint32 slots = slotsSeed % 3 == 0 ? 1 : uint32(bound(slotsSeed, 1, 6));
        uint256 amount = bound(amountSeed, 1, 1e24);
        uint64 opensAt = opensSeed % 3 == 0 ? uint64(block.timestamp + bound(opensSeed, 0, 2 days)) : 0;
        uint256 start = opensAt > block.timestamp ? opensAt : block.timestamp;
        uint64 expiry = uint64(start + bound(lifeSeed, 1 hours, 20 days));

        uint256 keyPk = _nextKeyPk++;
        GiftEscrow.GiftTerms memory t = GiftEscrow.GiftTerms({
            token: address(token),
            slots: slots,
            opensAt: opensAt,
            expiry: expiry,
            gateToken: address(0),
            gateMin: 0,
            claimKey: vm.addr(keyPk)
        });
        uint256 total = uint256(slots) * amount;
        token.mint(from, total);
        bytes memory proof = _sign(keyPk, escrow.keyProofDigest(from));
        bool pausedBefore = escrow.paused();

        uint256 before = token.balanceOf(address(escrow));
        vm.prank(from);
        uint256 giftId = escrow.createGift(t, hex"6e6f7465", proof, amount);

        if (pausedBefore) createdWhilePaused = true;
        arrived[address(token)] += token.balanceOf(address(escrow)) - before;
        _ghosts[giftId] = Ghost({
            keyPk: keyPk,
            token: address(token),
            sender: from,
            slots: slots,
            claims: 0,
            amountPerSlot: amount,
            paid: 0,
            endState: GiftEscrow.State.None
        });
        _giftIds.push(giftId);
    }

    function claim(uint256 giftSeed, uint256 recipientSeed, uint256 deadlineSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        Ghost storage g = _ghosts[giftId];
        address recipient = _recipients[recipientSeed % 6];
        uint64 deadline = uint64(block.timestamp + bound(deadlineSeed, 0, 10 minutes));
        bytes memory keySig = _sign(g.keyPk, escrow.claimDigest(giftId, recipient));
        bytes memory approval = _sign(
            _pkOf[escrow.approver()], escrow.approvalDigest(giftId, recipient, deadline, escrow.approvalEpoch())
        );
        bool stoppedBefore = escrow.approverStopped();
        PlainToken token = PlainToken(g.token);
        uint256 vaultBefore = token.balanceOf(address(escrow));
        uint256 recipientBefore = token.balanceOf(recipient);

        escrow.claim(giftId, recipient, keySig, approval, deadline);

        uint256 paid = vaultBefore - token.balanceOf(address(escrow));
        if (token.balanceOf(recipient) - recipientBefore != paid) paidTheWrongParty = true;
        if (stoppedBefore) claimPaidWhileStopped = true;
        if (stoppedAt != 0 && block.timestamp < stoppedAt + escrow.APPROVER_DELAY()) {
            claimPaidWithinTheDelayOfAStop = true;
        }
        if (_ghostClaimed[giftId][recipient]) paidTwiceToOneRecipient = true;
        _ghostClaimed[giftId][recipient] = true;
        g.claims += 1;
        g.paid += paid;
        paidOut[address(token)] += paid;
        _noteEnding(giftId);
    }

    function decline(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        bytes memory sig = _sign(_ghosts[giftId].keyPk, escrow.declineDigest(giftId));
        _exitAndRecord(giftId, address(this), abi.encodeCall(escrow.decline, (giftId, sig)));
    }

    function takeBack(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, _ghosts[giftId].sender, abi.encodeCall(escrow.takeBack, (giftId)));
    }

    function close(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, _ghosts[giftId].sender, abi.encodeCall(escrow.close, (giftId)));
    }

    function refund(uint256 giftSeed) external {
        (uint256 giftId, bool found) = _pick(giftSeed);
        if (!found) return;
        _exitAndRecord(giftId, address(this), abi.encodeCall(escrow.refund, (giftId)));
    }

    /// @dev Strays land first, on any token or as native coin, so rescues sometimes find surplus and sometimes
    ///      find a token that has none.
    function rescueSurplus(uint256 straySeed, uint256 whichSeed, uint256 rescueSeed) external {
        uint256 amount = bound(straySeed, 0, 1e21);
        uint256 which = whichSeed % 3;
        if (which < 2) {
            address token = address(_tokens[which]);
            _tokens[which].mint(address(escrow), amount);
            stray[token] += amount;
        } else {
            vm.deal(address(escrow), address(escrow).balance + amount);
            nativeIn += amount;
        }

        uint256 pick = rescueSeed % 3;
        address target = pick < 2 ? address(_tokens[pick]) : address(0);
        uint256 before = target == address(0) ? SINK.balance : PlainToken(target).balanceOf(SINK);
        vm.prank(owner);
        escrow.rescueSurplus(target, SINK);
        if (target == address(0)) {
            nativeRescued += SINK.balance - before;
        } else {
            rescued[target] += PlainToken(target).balanceOf(SINK) - before;
        }
    }

    function pause() external {
        vm.prank(owner);
        escrow.pause();
    }

    function unpause() external {
        vm.prank(owner);
        escrow.unpause();
    }

    /// @dev The owner's response to a stolen approver key: stop now and, when `scheduleNow`, schedule a fresh key
    ///      at once; otherwise a later scheduleApprover call brings one. A routine change is often still waiting
    ///      when the stop lands, and the stop must withdraw it. Only every fourth call while running stops, counted
    ///      here rather than from a fuzzed seed, so claims are not shut most of the time.
    function stopApprover(bool scheduleNow) external {
        if (escrow.approverStopped() || ++_stopCalls % 4 != 0) return;
        (address waiting,) = escrow.pendingApprover();
        vm.prank(owner);
        escrow.stopApprover();
        stoppedAt = block.timestamp;
        if (waiting != address(0)) ++stopsWhilePending;
        if (scheduleNow) _scheduleFreshApprover();
    }

    /// @dev A routine rotation with no stop. It leaves a waiting change alone instead of restarting its clock, so
    ///      rotations land, and so a stop sometimes finds one still waiting.
    function scheduleApprover() external {
        (address waiting,) = escrow.pendingApprover();
        if (waiting != address(0)) return;
        _scheduleFreshApprover();
    }

    /// @dev Half short steps, half jumps of one to three days. A plain bound would turn the fuzzer's favourite
    ///      small inputs into warps of a few seconds, and a 48 hour approver change would almost never land.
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
        return address(_tokens[i]);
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
            if (escrow.getGift(_giftIds[i]).state == GiftEscrow.State.Open) open[n++] = _giftIds[i];
        }
        if (n == 0) return (0, false);
        return (open[(seed / 2) % n], true);
    }

    /// @dev Every exit pays only the stored sender, so the vault's loss must be exactly the sender's gain.
    function _exitAndRecord(uint256 giftId, address caller, bytes memory data) internal {
        Ghost storage g = _ghosts[giftId];
        PlainToken token_ = PlainToken(g.token);
        uint256 vaultBefore = token_.balanceOf(address(escrow));
        uint256 senderBefore = token_.balanceOf(g.sender);
        vm.prank(caller);
        (bool ok, bytes memory reason) = address(escrow).call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(reason, 0x20), mload(reason))
            }
        }
        uint256 paid = vaultBefore - token_.balanceOf(address(escrow));
        if (token_.balanceOf(g.sender) - senderBefore != paid) paidTheWrongParty = true;
        g.paid += paid;
        paidOut[g.token] += paid;
        _noteEnding(giftId);
    }

    function _noteEnding(uint256 giftId) internal {
        GiftEscrow.State state = escrow.getGift(giftId).state;
        if (state == GiftEscrow.State.Open) return;
        Ghost storage g = _ghosts[giftId];
        if (g.endState == GiftEscrow.State.None) {
            g.endState = state;
        } else if (g.endState != state) {
            endedGiftChanged = true;
        }
    }

    function _scheduleFreshApprover() internal {
        uint256 pk = FIRST_APPROVER_PK + _approverCount++;
        _pkOf[vm.addr(pk)] = pk;
        vm.prank(owner);
        escrow.scheduleApprover(vm.addr(pk));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}

contract GiftEscrowInvariantTest is Test {
    /// @dev 15 Nov 2026, as in the unit suites.
    uint256 internal constant START = 1_794_700_000;
    /// @dev Far enough out that a run of 256 warps of up to three days never reaches it.
    uint64 internal constant SERVICE_END = 2_100_000_000;

    TestEscrow internal escrow;
    EscrowHandler internal handler;
    address internal owner = makeAddr("owner");

    function setUp() public {
        vm.warp(START);
        PlainToken[2] memory tokens = [new PlainToken("Stock A", "A"), new PlainToken("Stock B", "B")];
        address[] memory listed = new address[](2);
        listed[0] = address(tokens[0]);
        listed[1] = address(tokens[1]);
        escrow = new TestEscrow(owner, vm.addr(0xA770), SERVICE_END, listed);
        handler = new EscrowHandler(escrow, tokens, owner);

        bytes4[] memory selectors = new bytes4[](12);
        selectors[0] = EscrowHandler.createGift.selector;
        selectors[1] = EscrowHandler.claim.selector;
        selectors[2] = EscrowHandler.decline.selector;
        selectors[3] = EscrowHandler.takeBack.selector;
        selectors[4] = EscrowHandler.close.selector;
        selectors[5] = EscrowHandler.refund.selector;
        selectors[6] = EscrowHandler.rescueSurplus.selector;
        selectors[7] = EscrowHandler.pause.selector;
        selectors[8] = EscrowHandler.unpause.selector;
        selectors[9] = EscrowHandler.stopApprover.selector;
        selectors[10] = EscrowHandler.scheduleApprover.selector;
        selectors[11] = EscrowHandler.warp.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// @notice V3-C1. For every token, the vault holds at least what open gifts are owed.
    function invariant_solvencyForEveryToken() public view {
        for (uint256 i = 0; i < 2; ++i) {
            address token = handler.tokenAt(i);
            assertGe(PlainToken(token).balanceOf(address(escrow)), escrow.liabilities(token), "vault holds less than it owes");
        }
    }

    /// @notice V3-C2. A gift pays out at most slots * amountPerSlot, exactly that once it has ended, and never
    ///         the same recipient twice.
    function invariant_eachGiftPaysOutAtMostItsTotal_andExactlyItOnceEnded() public view {
        uint256 count = handler.giftCount();
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            EscrowHandler.Ghost memory g = handler.ghost(giftId);
            GiftEscrow.Gift memory gift = escrow.getGift(giftId);
            uint256 total = uint256(g.slots) * g.amountPerSlot;
            assertLe(g.paid, total, "a gift paid out more than its total");
            assertEq(gift.claimed, g.claims, "claimed slots disagree with the claims that paid");
            if (gift.state != GiftEscrow.State.Open) assertEq(g.paid, total, "an ended gift did not pay out its total");
        }
        assertFalse(handler.paidTwiceToOneRecipient(), "one recipient was paid twice for one gift");
        assertFalse(handler.paidTheWrongParty(), "a payout went somewhere other than its named party");
    }

    /// @notice V3-C5. Once a gift has ended it never changes state again.
    function invariant_noGiftLeavesAnEndedState() public view {
        uint256 count = handler.giftCount();
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            GiftEscrow.State ended = handler.ghost(giftId).endState;
            if (ended != GiftEscrow.State.None) {
                assertEq(uint8(escrow.getGift(giftId).state), uint8(ended), "an ended gift changed state");
            }
        }
        assertFalse(handler.endedGiftChanged(), "an ended gift changed state between calls");
    }

    /// @notice Nothing paid to all parties exceeds what arrived, and the vault's balance is exactly the ledger:
    ///         arrived minus paid out, plus strays minus rescues. Native coin likewise.
    function invariant_paidNeverExceedsArrived() public view {
        for (uint256 i = 0; i < 2; ++i) {
            address token = handler.tokenAt(i);
            uint256 arrived = handler.arrived(token);
            uint256 paid = handler.paidOut(token);
            assertLe(paid, arrived, "gifts paid out more than arrived");
            assertLe(handler.rescued(token), handler.stray(token), "a rescue took more than the strays");
            assertEq(
                PlainToken(token).balanceOf(address(escrow)),
                arrived - paid + handler.stray(token) - handler.rescued(token),
                "the vault's balance left the ledger"
            );
        }
        assertEq(address(escrow).balance, handler.nativeIn() - handler.nativeRescued(), "native coin left the ledger");
    }

    /// @notice Liabilities equal the sum over open gifts of (slots - claimed) * amountPerSlot, read from the
    ///         vault's own records and from the handler's ledger.
    function invariant_liabilitiesEqualWhatOpenGiftsAreOwed() public view {
        uint256 count = handler.giftCount();
        assertEq(escrow.nextGiftId(), count + 1, "a gift exists that no handler call created");
        uint256[2] memory fromVault;
        uint256[2] memory fromLedger;
        for (uint256 i = 0; i < count; ++i) {
            uint256 giftId = handler.giftIdAt(i);
            GiftEscrow.Gift memory gift = escrow.getGift(giftId);
            EscrowHandler.Ghost memory g = handler.ghost(giftId);
            uint256 t = gift.token == handler.tokenAt(0) ? 0 : 1;
            if (gift.state == GiftEscrow.State.Open) {
                fromVault[t] += uint256(gift.slots - gift.claimed) * gift.amountPerSlot;
                fromLedger[t] += uint256(g.slots) * g.amountPerSlot - g.paid;
            }
        }
        for (uint256 t = 0; t < 2; ++t) {
            assertEq(escrow.liabilities(handler.tokenAt(t)), fromVault[t], "liabilities disagree with open gifts");
            assertEq(fromVault[t], fromLedger[t], "open gifts disagree with the ledger");
        }
    }

    /// @notice V3-C80 and pause. No claim paid while the approver was stopped; no gift was created while paused.
    function invariant_theStopAndThePauseHold() public view {
        assertFalse(handler.claimPaidWhileStopped(), "a claim paid while the approver was stopped");
        assertFalse(handler.createdWhilePaused(), "a gift was created while paused");
    }

    /// @notice V3-C80. A stop holds for at least APPROVER_DELAY from the moment it landed, whatever change was
    ///         waiting then, and no claim paid inside that window.
    function invariant_aStopHoldsForTheFullDelay() public view {
        uint256 stoppedAt = handler.stoppedAt();
        if (stoppedAt != 0 && block.timestamp < stoppedAt + escrow.APPROVER_DELAY()) {
            assertTrue(escrow.approverStopped(), "a stop lifted sooner than APPROVER_DELAY after it landed");
        }
        assertFalse(handler.claimPaidWithinTheDelayOfAStop(), "a claim paid within APPROVER_DELAY of a stop");
    }
}
