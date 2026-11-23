// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Drives GiftVault for GiftVaultInvariant.t.sol. Each action first predicts the vault's answer from the rules in
// docs/security/threat-model.md section C and from its own ledger of what has happened so far, then compares.
// An expected refusal is raised again, so the run summary's revert column counts it; an answer the rules did not
// predict is recorded instead, and the suite fails on it. Token movements are measured as balance changes on both
// sides of every transfer, never read from the vault's events or return values.

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {GiftVault} from "../../src/GiftVault.sol";

contract GiftVaultHandler is CommonBase, StdCheats, StdUtils {
    struct Ghost {
        address token;
        address sender;
        uint256 keyPk;
        uint256 amountPerSlot;
        uint32 slots;
        uint32 claimed;
        uint64 opensAt;
        uint64 expiry;
        GiftVault.State state;
        uint256 tokensIn;
        uint256 paidToRecipients;
        uint256 returnedToSender;
    }

    struct Payout {
        uint256 giftId;
        address recipient;
        uint256 amount;
    }

    bytes4 internal constant PAID = bytes4(0);
    /// @dev Stands for a revert with no reason, which must never be mistaken for PAID.
    bytes4 internal constant EMPTY_REVERT = 0xffffffff;
    uint256 internal constant FIRST_KEY_PK = 0xC1A1_0000;
    uint256 internal constant STRANGER_PK = 0xBAD;
    uint256 internal constant MAX_AMOUNT = 1e12;
    uint256 public constant FIXED_RECIPIENTS = 8;

    GiftVault public immutable vault;
    address public immutable issuer;
    address public immutable owner;
    address public immutable stranger;
    address public immutable donor;
    address public immutable rescueSink;
    uint64 internal immutable _serviceEnd;
    uint64 internal immutable _minClaimWindow;
    uint64 internal immutable _maxLifetime;
    uint64 internal immutable _maxApprovalWindow;
    uint64 internal immutable _approverDelay;
    /// @dev A day past the service end leaves room to refund the last gift, and keeps every run inside the window
    ///      in which gifts can still be created.
    uint256 internal immutable _timeCap;

    address[2] internal _tokens;
    address[3] internal _senders;
    address[FIXED_RECIPIENTS] internal _fixedRecipients;
    uint256[4] internal _approverPks;
    mapping(address signer => uint256) internal _pkOf;

    uint256 public currentTime;
    bool public modelPaused;
    address public modelApprover;
    address public modelPending;
    uint64 public modelPendingAt;
    address public modelReplaced;

    uint256[] internal _giftIds;
    mapping(uint256 giftId => Ghost) internal _ghosts;
    Payout[] internal _payouts;
    mapping(uint256 giftId => uint256) public payoutsOf;
    mapping(uint256 giftId => mapping(address recipient => uint256)) public timesPaid;
    mapping(address token => uint256) public strayIn;
    mapping(address token => uint256) public rescuedOut;

    uint256 public unexpectedOutcomes;
    string public firstUnexpected;
    uint256 public measurementFaults;
    string public firstMeasurementFault;
    uint256 public paymentsAfterEnd;
    uint256 public approverMismatches;
    string public firstApproverMismatch;
    uint256 public earlyOrReplacedApprovalsPaid;
    uint256 public rescueFaults;
    string public firstRescueFault;
    uint256 internal _keyCount;
    uint256 internal _freshCount;

    /// @dev The invariant fuzzer may or may not carry block time from one call to the next, so every action
    ///      starts from the handler's own clock.
    modifier atCurrentTime() {
        vm.warp(currentTime);
        _;
        _observeApprover();
    }

    constructor(GiftVault vault_, address[2] memory tokens_, address issuer_, address owner_, uint256[4] memory approverPks)
    {
        vault = vault_;
        issuer = issuer_;
        owner = owner_;
        stranger = makeAddr("stranger");
        donor = makeAddr("donor");
        rescueSink = makeAddr("rescue sink");
        _tokens = tokens_;
        _approverPks = approverPks;
        _serviceEnd = vault_.serviceEnd();
        _minClaimWindow = vault_.MIN_CLAIM_WINDOW();
        _maxLifetime = vault_.MAX_LIFETIME();
        _maxApprovalWindow = vault_.MAX_APPROVAL_WINDOW();
        _approverDelay = vault_.APPROVER_DELAY();
        _timeCap = uint256(_serviceEnd) + 1 days;
        currentTime = block.timestamp;
        modelApprover = vault_.approver();

        for (uint256 i = 0; i < approverPks.length; ++i) {
            _pkOf[vm.addr(approverPks[i])] = approverPks[i];
        }
        _pkOf[vm.addr(STRANGER_PK)] = STRANGER_PK;

        for (uint256 i = 0; i < _senders.length; ++i) {
            address s = makeAddr(string.concat("sender ", vm.toString(i)));
            _senders[i] = s;
            for (uint256 t = 0; t < 2; ++t) {
                vm.prank(s);
                IB20(tokens_[t]).approve(address(vault_), type(uint256).max);
            }
        }
        // Two senders sit in the recipient pool so that a sender can also claim from someone else's drop.
        for (uint256 i = 0; i < FIXED_RECIPIENTS - 2; ++i) {
            _fixedRecipients[i] = makeAddr(string.concat("recipient ", vm.toString(i)));
        }
        _fixedRecipients[FIXED_RECIPIENTS - 2] = _senders[0];
        _fixedRecipients[FIXED_RECIPIENTS - 1] = _senders[1];
    }

    function createPersonalGift(uint256 senderSeed, uint256 tokenSeed, uint256 amountSeed, uint256 opensSeed, uint256 lifeSeed)
        external
        atCurrentTime
    {
        _create(senderSeed, tokenSeed, 1, amountSeed, opensSeed, lifeSeed);
    }

    function createDrop(
        uint256 senderSeed,
        uint256 tokenSeed,
        uint256 slotSeed,
        uint256 amountSeed,
        uint256 opensSeed,
        uint256 lifeSeed
    ) external atCurrentTime {
        // Half the drops are small, so that a run often sees a drop claimed out completely.
        uint256 most = slotSeed % 2 == 0 ? 4 : 20;
        _create(senderSeed, tokenSeed, uint32(_bound(slotSeed >> 1, 2, most)), amountSeed, opensSeed, lifeSeed);
    }

    /// @notice A claim approved by the approver the rules say is in effect right now.
    function claim(uint256 giftSeed, uint256 recipientSeed, uint256 deadlineSeed) external atCurrentTime {
        _claim(giftSeed, recipientSeed, deadlineSeed, _effectiveApprover(), "claim");
    }

    /// @notice A claim approved by a scheduled approver before its 48 hours are up, or by the approver it replaced
    ///         once they are, or by a stranger when neither exists. C6 and C17 say none of these may pay.
    function claimSignedByWaitingOrReplacedApprover(uint256 giftSeed, uint256 recipientSeed, uint256 deadlineSeed)
        external
        atCurrentTime
    {
        address signer;
        if (modelPending != address(0) && currentTime < modelPendingAt) {
            signer = modelPending;
        } else {
            signer = _replacedApprover();
        }
        if (signer == address(0)) signer = vm.addr(STRANGER_PK);
        _claim(giftSeed, recipientSeed, deadlineSeed, signer, "claimSignedByWaitingOrReplacedApprover");
    }

    function decline(uint256 giftSeed) external atCurrentTime {
        (bool found, uint256 giftId) = _pickGift(giftSeed);
        if (!found) return;
        Ghost storage g = _ghosts[giftId];
        bytes memory keySig = _sign(g.keyPk, vault.declineDigest(giftId));
        bytes4 expected = g.state != GiftVault.State.Open
            ? GiftVault.GiftNotOpen.selector
            : g.slots != 1 ? GiftVault.NotPersonalGift.selector : PAID;

        uint256 vaultBefore = _bal(g.token, address(vault));
        uint256 senderBefore = _bal(g.token, g.sender);
        try vault.decline(giftId, keySig) {
            _expect("decline", expected, PAID, "");
            _recordReturn(g, "decline", vaultBefore, senderBefore, GiftVault.State.Declined);
        } catch (bytes memory reason) {
            _expect("decline", expected, _selector(reason), reason);
        }
    }

    function close(uint256 giftSeed, uint256 callerSeed) external atCurrentTime {
        (bool found, uint256 giftId) = _pickGift(giftSeed);
        if (!found) return;
        Ghost storage g = _ghosts[giftId];
        address caller = g.sender;
        if (callerSeed % 4 == 0) {
            caller = g.sender == _senders[0] ? _senders[1] : _senders[0];
        }
        bytes4 expected;
        if (caller != g.sender) {
            expected = GiftVault.NotSender.selector;
        } else if (g.slots < 2) {
            expected = GiftVault.NotADrop.selector;
        } else if (g.state != GiftVault.State.Open) {
            expected = GiftVault.GiftNotOpen.selector;
        }

        uint256 vaultBefore = _bal(g.token, address(vault));
        uint256 senderBefore = _bal(g.token, g.sender);
        vm.prank(caller);
        try vault.close(giftId) {
            _expect("close", expected, PAID, "");
            _recordReturn(g, "close", vaultBefore, senderBefore, GiftVault.State.Closed);
        } catch (bytes memory reason) {
            _expect("close", expected, _selector(reason), reason);
        }
    }

    /// @param warpToExpiry Jump the clock to the gift's expiry first, so refunds happen often.
    function refund(uint256 giftSeed, bool warpToExpiry) external atCurrentTime {
        (bool found, uint256 giftId) = _pickGift(giftSeed);
        if (!found) return;
        Ghost storage g = _ghosts[giftId];
        if (warpToExpiry && currentTime < g.expiry) _advanceTo(g.expiry);
        bytes4 expected = g.state != GiftVault.State.Open
            ? GiftVault.GiftNotOpen.selector
            : currentTime < g.expiry ? GiftVault.GiftNotExpired.selector : PAID;

        uint256 vaultBefore = _bal(g.token, address(vault));
        uint256 senderBefore = _bal(g.token, g.sender);
        try vault.refund(giftId) {
            _expect("refund", expected, PAID, "");
            _recordReturn(g, "refund", vaultBefore, senderBefore, GiftVault.State.Refunded);
        } catch (bytes memory reason) {
            _expect("refund", expected, _selector(reason), reason);
        }
    }

    function scheduleApprover(uint256 keySeed, uint256 callerSeed) external atCurrentTime {
        address next = vm.addr(_approverPks[keySeed % _approverPks.length]);
        address caller = _ownerOrStranger(callerSeed);
        bytes4 expected = caller != owner ? Ownable.OwnableUnauthorizedAccount.selector : PAID;
        vm.prank(caller);
        try vault.scheduleApprover(next) {
            _expect("scheduleApprover", expected, PAID, "");
            _settleModelApprover();
            modelPending = next;
            modelPendingAt = uint64(currentTime) + _approverDelay;
        } catch (bytes memory reason) {
            _expect("scheduleApprover", expected, _selector(reason), reason);
        }
    }

    function cancelApproverChange(uint256 callerSeed) external atCurrentTime {
        address caller = _ownerOrStranger(callerSeed);
        bool waiting = modelPending != address(0) && currentTime < modelPendingAt;
        bytes4 expected;
        if (caller != owner) {
            expected = Ownable.OwnableUnauthorizedAccount.selector;
        } else if (!waiting) {
            expected = GiftVault.NoApproverChange.selector;
        }
        vm.prank(caller);
        try vault.cancelApproverChange() {
            _expect("cancelApproverChange", expected, PAID, "");
            _settleModelApprover();
            modelPending = address(0);
            modelPendingAt = 0;
        } catch (bytes memory reason) {
            _expect("cancelApproverChange", expected, _selector(reason), reason);
        }
    }

    /// @notice Lands one second before, exactly at, or after a waiting approver's effective time, or 48 hours
    ///         and a second ahead when nothing is waiting.
    function warpAroundApproverChange(uint256 edgeSeed) external atCurrentTime {
        if (modelPending != address(0) && currentTime < modelPendingAt) {
            uint256 edge = edgeSeed % 3;
            if (edge == 0) {
                _advanceTo(uint256(modelPendingAt) - 1);
            } else if (edge == 1) {
                _advanceTo(modelPendingAt);
            } else {
                _advanceTo(uint256(modelPendingAt) + _bound(edgeSeed >> 2, 1, 1 hours));
            }
        } else {
            _advanceTo(currentTime + _approverDelay + 1);
        }
    }

    function warp(uint256 secondsSeed) external atCurrentTime {
        _advanceTo(currentTime + _bound(secondsSeed, 1, 3 days));
    }

    function pause(uint256 callerSeed) external atCurrentTime {
        address caller = _ownerOrStranger(callerSeed);
        bytes4 expected;
        if (caller != owner) {
            expected = Ownable.OwnableUnauthorizedAccount.selector;
        } else if (modelPaused) {
            expected = Pausable.EnforcedPause.selector;
        }
        vm.prank(caller);
        try vault.pause() {
            _expect("pause", expected, PAID, "");
            modelPaused = true;
        } catch (bytes memory reason) {
            _expect("pause", expected, _selector(reason), reason);
        }
    }

    function unpause(uint256 callerSeed) external atCurrentTime {
        address caller = _ownerOrStranger(callerSeed);
        bytes4 expected;
        if (caller != owner) {
            expected = Ownable.OwnableUnauthorizedAccount.selector;
        } else if (!modelPaused) {
            expected = Pausable.ExpectedPause.selector;
        }
        vm.prank(caller);
        try vault.unpause() {
            _expect("unpause", expected, PAID, "");
            modelPaused = false;
        } catch (bytes memory reason) {
            _expect("unpause", expected, _selector(reason), reason);
        }
    }

    /// @notice Tokens sent straight to the vault by mistake, with no gift behind them.
    function sendStrayTokens(uint256 tokenSeed, uint256 amountSeed) external atCurrentTime {
        address token = _tokens[tokenSeed % 2];
        uint256 amount = _bound(amountSeed, 1, MAX_AMOUNT);
        vm.prank(issuer);
        IB20(token).mint(donor, amount);
        uint256 vaultBefore = _bal(token, address(vault));
        vm.prank(donor);
        bool sent = IB20(token).transfer(address(vault), amount);
        uint256 arrived = _increase("sendStrayTokens", vaultBefore, _bal(token, address(vault)));
        if (!sent || arrived != amount) _measurementFault("sendStrayTokens: vault did not receive the amount");
        strayIn[token] += arrived;
    }

    function rescueSurplus(uint256 tokenSeed, uint256 callerSeed) external atCurrentTime {
        address token = _tokens[tokenSeed % 2];
        address caller = _ownerOrStranger(callerSeed);
        // Computed from the handler's own ledger of stray tokens, never from the vault's liabilities figure.
        uint256 surplus = strayIn[token] - rescuedOut[token];
        bytes4 expected;
        if (caller != owner) {
            expected = Ownable.OwnableUnauthorizedAccount.selector;
        } else if (surplus == 0) {
            expected = GiftVault.NothingToRescue.selector;
        }

        uint256 vaultBefore = _bal(token, address(vault));
        uint256 sinkBefore = _bal(token, rescueSink);
        vm.prank(caller);
        try vault.rescueSurplus(token, rescueSink) {
            _expect("rescueSurplus", expected, PAID, "");
            uint256 out = _decrease("rescueSurplus", vaultBefore, _bal(token, address(vault)));
            uint256 received = _increase("rescueSurplus", sinkBefore, _bal(token, rescueSink));
            if (out != surplus || received != out) {
                _rescueFault(string.concat("took ", vm.toString(out), " with ", vm.toString(surplus), " stray"));
            }
            if (_bal(token, address(vault)) != vault.liabilities(token)) {
                _rescueFault("balance after rescue differs from liabilities");
            }
            rescuedOut[token] += out;
        } catch (bytes memory reason) {
            _expect("rescueSurplus", expected, _selector(reason), reason);
        }
    }

    function giftCount() external view returns (uint256) {
        return _giftIds.length;
    }

    function giftIdAt(uint256 index) external view returns (uint256) {
        return _giftIds[index];
    }

    function ghost(uint256 giftId) external view returns (Ghost memory) {
        return _ghosts[giftId];
    }

    function payoutCount() external view returns (uint256) {
        return _payouts.length;
    }

    function payoutAt(uint256 index) external view returns (Payout memory) {
        return _payouts[index];
    }

    function tokenAt(uint256 index) external view returns (address) {
        return _tokens[index];
    }

    function fixedRecipientAt(uint256 index) external view returns (address) {
        return _fixedRecipients[index];
    }

    function _create(
        uint256 senderSeed,
        uint256 tokenSeed,
        uint32 slots,
        uint256 amountSeed,
        uint256 opensSeed,
        uint256 lifeSeed
    ) internal {
        GiftVault.CreateParams memory p;
        p.token = _tokens[tokenSeed % 2];
        p.amountPerSlot = _bound(amountSeed, 1, MAX_AMOUNT);
        p.slots = slots;
        uint256 keyPk = FIRST_KEY_PK + _keyCount++;
        p.claimKey = vm.addr(keyPk);

        uint256 claimStart = currentTime;
        if (opensSeed % 3 == 0) {
            claimStart = currentTime + _bound(opensSeed >> 2, 0, 2 days);
            p.opensAt = uint64(claimStart);
        }
        uint256 earliest = claimStart + _minClaimWindow;
        uint256 latest = currentTime + _maxLifetime;
        if (latest > _serviceEnd) latest = _serviceEnd;
        if (earliest > latest) return;
        if (latest > earliest + 10 days) latest = earliest + 10 days;
        p.expiry = uint64(_bound(lifeSeed, earliest, latest));
        _submitCreate(p, keyPk, _senders[senderSeed % _senders.length]);
    }

    function _submitCreate(GiftVault.CreateParams memory p, uint256 keyPk, address from) internal {
        vm.prank(issuer);
        IB20(p.token).mint(from, p.amountPerSlot * p.slots);
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(from));
        bytes4 expected = modelPaused ? Pausable.EnforcedPause.selector : PAID;

        uint256 vaultBefore = _bal(p.token, address(vault));
        uint256 senderBefore = _bal(p.token, from);
        vm.prank(from);
        try vault.createGift(p, proof) returns (uint256 giftId) {
            _expect("createGift", expected, PAID, "");
            _recordCreate(p, keyPk, from, giftId, vaultBefore, senderBefore);
        } catch (bytes memory reason) {
            _expect("createGift", expected, _selector(reason), reason);
        }
    }

    function _recordCreate(
        GiftVault.CreateParams memory p,
        uint256 keyPk,
        address from,
        uint256 giftId,
        uint256 vaultBefore,
        uint256 senderBefore
    ) internal {
        uint256 total = p.amountPerSlot * p.slots;
        uint256 arrived = _increase("createGift", vaultBefore, _bal(p.token, address(vault)));
        uint256 left = _decrease("createGift", senderBefore, _bal(p.token, from));
        if (arrived != total || left != total) _measurementFault("createGift: pulled amount differs from the total");
        _giftIds.push(giftId);
        Ghost storage g = _ghosts[giftId];
        g.token = p.token;
        g.sender = from;
        g.keyPk = keyPk;
        g.amountPerSlot = p.amountPerSlot;
        g.slots = p.slots;
        g.opensAt = p.opensAt;
        g.expiry = p.expiry;
        g.state = GiftVault.State.Open;
        g.tokensIn = arrived;
    }

    function _claim(uint256 giftSeed, uint256 recipientSeed, uint256 deadlineSeed, address signer, string memory action)
        internal
    {
        (bool found, uint256 giftId) = _pickGift(giftSeed);
        if (!found) return;
        address recipient = _pickRecipient(recipientSeed);
        uint64 deadline = uint64(currentTime + _bound(deadlineSeed, 0, _maxApprovalWindow));
        bytes memory keySig = _sign(_ghosts[giftId].keyPk, vault.claimDigest(giftId, recipient));
        bytes memory approval = _sign(_pkOf[signer], vault.approvalDigest(giftId, recipient, deadline));
        bytes4 expected = _claimExpectation(_ghosts[giftId], giftId, recipient, signer);

        address token = _ghosts[giftId].token;
        uint256 vaultBefore = _bal(token, address(vault));
        uint256 recipientBefore = _bal(token, recipient);
        try vault.claim(giftId, recipient, keySig, deadline, approval) {
            _expect(action, expected, PAID, "");
            if (signer != _effectiveApprover()) ++earlyOrReplacedApprovalsPaid;
            _recordClaim(giftId, recipient, action, vaultBefore, recipientBefore);
        } catch (bytes memory reason) {
            _expect(action, expected, _selector(reason), reason);
        }
    }

    function _recordClaim(
        uint256 giftId,
        address recipient,
        string memory action,
        uint256 vaultBefore,
        uint256 recipientBefore
    ) internal {
        Ghost storage g = _ghosts[giftId];
        uint256 out = _decrease(action, vaultBefore, _bal(g.token, address(vault)));
        uint256 received = _increase(action, recipientBefore, _bal(g.token, recipient));
        if (out != g.amountPerSlot || received != out) _measurementFault(string.concat(action, ": paid other than one slot"));
        g.paidToRecipients += out;
        ++g.claimed;
        ++timesPaid[giftId][recipient];
        ++payoutsOf[giftId];
        _payouts.push(Payout(giftId, recipient, out));
        if (g.state != GiftVault.State.Open) {
            ++paymentsAfterEnd;
        } else if (g.claimed == g.slots) {
            g.state = GiftVault.State.Claimed;
        }
    }

    /// @dev The order matches the vault's checks, so the first rule a call breaks names the expected error.
    function _claimExpectation(Ghost storage g, uint256 giftId, address recipient, address signer)
        internal
        view
        returns (bytes4)
    {
        if (modelPaused) return Pausable.EnforcedPause.selector;
        if (g.state != GiftVault.State.Open || g.claimed >= g.slots) return GiftVault.GiftNotOpen.selector;
        if (currentTime < g.opensAt) return GiftVault.NotOpenYet.selector;
        if (currentTime >= g.expiry) return GiftVault.GiftExpired.selector;
        if (
            recipient == address(0) || recipient == address(vault) || recipient == _tokens[0]
                || recipient == _tokens[1]
        ) {
            return GiftVault.BadRecipient.selector;
        }
        if (timesPaid[giftId][recipient] != 0) return GiftVault.AlreadyClaimed.selector;
        if (signer != _effectiveApprover()) return GiftVault.BadApproval.selector;
        return PAID;
    }

    function _recordReturn(
        Ghost storage g,
        string memory action,
        uint256 vaultBefore,
        uint256 senderBefore,
        GiftVault.State ending
    ) internal {
        uint256 owed = g.claimed >= g.slots ? 0 : uint256(g.slots - g.claimed) * g.amountPerSlot;
        uint256 out = _decrease(action, vaultBefore, _bal(g.token, address(vault)));
        uint256 received = _increase(action, senderBefore, _bal(g.token, g.sender));
        if (out != owed || received != out) _measurementFault(string.concat(action, ": returned other than the unclaimed slots"));
        g.returnedToSender += out;
        if (g.state != GiftVault.State.Open) {
            ++paymentsAfterEnd;
        } else {
            g.state = ending;
        }
    }

    /// @dev Three calls in four look for an open gift first, so most actions reach a gift that can still move.
    function _pickGift(uint256 seed) internal view returns (bool found, uint256 giftId) {
        uint256 count = _giftIds.length;
        if (count == 0) return (false, 0);
        uint256 start = seed % count;
        if ((seed >> 128) % 4 != 0) {
            for (uint256 i = 0; i < count; ++i) {
                uint256 id = _giftIds[(start + i) % count];
                if (_ghosts[id].state == GiftVault.State.Open) return (true, id);
            }
        }
        return (true, _giftIds[start]);
    }

    /// @dev Half the picks come from a small fixed pool, so the same recipient often tries the same drop twice.
    ///      One in eight is an address C9 forbids: zero, the vault, or either live B20 token.
    function _pickRecipient(uint256 seed) internal returns (address) {
        uint256 roll = seed % 32;
        if (roll < 16) return _fixedRecipients[roll % FIXED_RECIPIENTS];
        if (roll < 28) return address(uint160(uint256(keccak256(abi.encode("fresh recipient", _freshCount++)))));
        if (roll == 28) return address(0);
        if (roll == 29) return address(vault);
        return _tokens[roll - 30];
    }

    function _ownerOrStranger(uint256 seed) internal view returns (address) {
        return seed % 4 == 0 ? stranger : owner;
    }

    function _effectiveApprover() internal view returns (address) {
        if (modelPending != address(0) && currentTime >= modelPendingAt) return modelPending;
        return modelApprover;
    }

    function _replacedApprover() internal view returns (address) {
        if (modelPending != address(0) && currentTime >= modelPendingAt) return modelApprover;
        return modelReplaced;
    }

    function _settleModelApprover() internal {
        if (modelPending != address(0) && currentTime >= modelPendingAt) {
            modelReplaced = modelApprover;
            modelApprover = modelPending;
            modelPending = address(0);
            modelPendingAt = 0;
        }
    }

    function _observeApprover() internal {
        address seen = vault.approver();
        address expected = _effectiveApprover();
        if (seen != expected) {
            _approverMismatch(string.concat("approver() is ", vm.toString(seen), ", rules say ", vm.toString(expected)));
        }
        bool waiting = modelPending != address(0) && currentTime < modelPendingAt;
        (address seenPending, uint64 seenAt) = vault.pendingApprover();
        if (seenPending != (waiting ? modelPending : address(0)) || seenAt != (waiting ? modelPendingAt : 0)) {
            _approverMismatch("pendingApprover() differs from the schedule");
        }
    }

    function _advanceTo(uint256 time) internal {
        if (time > _timeCap) time = _timeCap;
        if (time <= currentTime) return;
        currentTime = time;
        vm.warp(time);
    }

    function _expect(string memory action, bytes4 expected, bytes4 actual, bytes memory reason) internal {
        if (expected == actual) {
            if (actual != PAID) {
                assembly ("memory-safe") {
                    revert(add(reason, 0x20), mload(reason))
                }
            }
            return;
        }
        ++unexpectedOutcomes;
        if (bytes(firstUnexpected).length == 0) {
            firstUnexpected = string.concat(action, ": rules expect ", _name(expected), ", vault gave ", _name(actual));
        }
    }

    function _name(bytes4 selector) internal pure returns (string memory) {
        if (selector == PAID) return "success";
        return vm.toString(abi.encodePacked(selector));
    }

    function _selector(bytes memory reason) internal pure returns (bytes4) {
        if (reason.length < 4) return EMPTY_REVERT;
        return bytes4(reason);
    }

    function _increase(string memory action, uint256 before, uint256 afterwards) internal returns (uint256) {
        if (afterwards < before) {
            _measurementFault(string.concat(action, ": a balance that should grow shrank"));
            return 0;
        }
        return afterwards - before;
    }

    function _decrease(string memory action, uint256 before, uint256 afterwards) internal returns (uint256) {
        if (afterwards > before) {
            _measurementFault(string.concat(action, ": a balance that should shrink grew"));
            return 0;
        }
        return before - afterwards;
    }

    function _measurementFault(string memory what) internal {
        ++measurementFaults;
        if (bytes(firstMeasurementFault).length == 0) firstMeasurementFault = what;
    }

    function _approverMismatch(string memory what) internal {
        ++approverMismatches;
        if (bytes(firstApproverMismatch).length == 0) firstApproverMismatch = what;
    }

    function _rescueFault(string memory what) internal {
        ++rescueFaults;
        if (bytes(firstRescueFault).length == 0) firstRescueFault = what;
    }

    function _bal(address token, address account) internal view returns (uint256) {
        return IB20(token).balanceOf(account);
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}
