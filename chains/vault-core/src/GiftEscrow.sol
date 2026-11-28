// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title GiftEscrow
/// @notice The gift record and its state machine, shared by Moi's version 3 vaults on Base and BNB Chain. A
///         personal gift has one slot and is claimed by whoever holds its link; a drop has up to 500 equal
///         slots, one per recipient. Every claim needs the claim key's signature and a short-lived approval from
///         Moi's approver. A personal gift can be declined by the link holder or taken back by its sender before
///         it is claimed, a drop can be closed by its sender, and from expiry on anyone can send what is left
///         back to the sender. Nobody else, the owner included, can move tokens that gifts are owed.
/// @dev Rule numbers V3-C1 to V3-C80 point to the version 3 threat model, sections C and E. Amounts are raw token
///      units. The chain vault that inherits this lists its tokens, implements the five open hooks at the bottom
///      (and may override _senderCanReceive) and adds buyAndGift on top of _checkTerms, _checkServerOk and
///      _record, paying any stock out through _payExact and reading owed balances that must not block it through
///      _readBalance. Nothing here can be upgraded.
abstract contract GiftEscrow is Ownable2Step, Pausable, ReentrancyGuardTransient, EIP712 {
    using SafeERC20 for IERC20;

    enum State {
        None,
        Open,
        Claimed,
        Declined,
        TakenBack,
        Closed,
        Refunded
    }

    /// @notice What a sender asks for when creating a gift. The amount per slot is passed beside it, because a
    ///         purchase only learns it after the swap. The note travels beside it as raw bytes.
    struct GiftTerms {
        address token;
        uint32 slots;
        uint64 opensAt;
        uint64 expiry;
        address gateToken;
        uint256 gateMin;
        address claimKey;
    }

    struct Gift {
        address sender;
        address token;
        address claimKey;
        address gateToken;
        uint256 amountPerSlot;
        uint256 gateMin;
        uint64 opensAt;
        uint64 expiry;
        uint32 slots;
        uint32 claimed;
        State state;
        bytes note;
    }

    /// @notice EIP-712 type a claim key signs so that one sender may create a gift with it (V3-C15).
    bytes32 public constant KEY_PROOF_TYPEHASH = keccak256("KeyProof(address sender)");
    /// @notice EIP-712 type a claim key signs to name the recipient of one slot (V3-C11).
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(uint256 giftId,address recipient)");
    /// @notice EIP-712 type a claim key signs to send a personal gift back to its sender (V3-C11).
    bytes32 public constant DECLINE_TYPEHASH = keccak256("Decline(uint256 giftId)");
    /// @notice EIP-712 type the approver signs to let one recipient claim before a deadline, within one approval
    ///         epoch (V3-C13, V3-C80).
    bytes32 public constant APPROVAL_TYPEHASH =
        keccak256("Approval(uint256 giftId,address recipient,uint64 deadline,uint64 epoch)");
    /// @notice EIP-712 type of a gift's terms, with the note as its keccak256 hash (V3-C12).
    bytes32 public constant GIFT_TERMS_TYPEHASH = keccak256(
        "GiftTerms(address token,uint32 slots,uint64 opensAt,uint64 expiry,address gateToken,uint256 gateMin,bytes32 noteHash,address claimKey)"
    );
    /// @notice EIP-712 type the approver signs to let one purchase go ahead (V3-C17). `terms` is termsHash.
    bytes32 public constant SERVER_OK_TYPEHASH = keccak256(
        "ServerOk(address sender,bytes32 terms,uint256 amountIn,uint256 minStockOut,bytes32 route,uint64 deadline)"
    );

    /// @notice Most slots a drop may have (V3-C10). Claims and payouts never loop over slots.
    uint32 public constant MAX_SLOTS = 500;
    /// @notice Shortest claim window, from the later of creation and the open time, to expiry (V3-C9).
    uint64 public constant MIN_CLAIM_WINDOW = 1 hours;
    /// @notice Furthest a gift's expiry may be from its creation (V3-C9).
    uint64 public constant MAX_LIFETIME = 90 days;
    /// @notice Furthest past the current block an approval deadline may be (V3-C13).
    uint64 public constant MAX_APPROVAL_WINDOW = 10 minutes;
    /// @notice Time between the owner scheduling a new approver and it taking effect (V3-C13).
    uint64 public constant APPROVER_DELAY = 48 hours;
    /// @notice Longest note, in bytes (V3-C10).
    uint256 public constant MAX_NOTE_BYTES = 512;
    /// @notice Gas given to the holder gate token's balanceOf (V3-C23).
    uint256 public constant GATE_GAS = 50_000;
    /// @notice Most tokens the list can hold at once (V3-C8).
    /// @dev Delisting searches the list, so the worst case is 32 cold storage reads, about 70,000 gas: under
    ///      0.2 percent of a 40,000,000 gas block, so list edits and listedTokens() never near a block's limit.
    uint256 public constant MAX_TOKENS = 32;
    /// @notice Furthest past the current block a purchase approval (ServerOk) deadline may be (V3-C17).
    uint64 public constant MAX_BUY_WINDOW = 10 minutes;
    /// @notice Gas given to each read of another owed token's balance during a rescue (V3-C8).
    uint256 public constant BALANCE_READ_GAS = 100_000;

    /// @dev The EVM forwards at most 63/64 of the gas left (EIP-150), so the gate gets its full GATE_GAS only
    ///      when the caller holds GATE_GAS plus a 64th of it, plus the cost of the call itself (a cold account
    ///      read is 2,600) and the few instructions before it. 5,000 covers that with room to spare.
    uint256 private constant GATE_GAS_FLOOR = GATE_GAS + GATE_GAS / 63 + 5_000;
    /// @dev The same sum for BALANCE_READ_GAS, so a read the caller starved is refused with its own error and is
    ///      never taken for a token that cannot be read.
    uint256 private constant BALANCE_READ_GAS_FLOOR = BALANCE_READ_GAS + BALANCE_READ_GAS / 63 + 5_000;

    /// @notice Unix time in seconds after which no gift may expire (V3-C9, V3-C74). Set once at deployment.
    uint64 public immutable serviceEnd;

    /// @notice The id the next gift will get. Starts at 1, so id 0 never exists.
    uint256 public nextGiftId = 1;
    /// @notice What open gifts are owed per token, in raw token units (V3-C1, V3-C38).
    mapping(address token => uint256) public liabilities;
    /// @notice Whether a claim key address has ever been used by a gift in this vault (V3-C10, V3-C15).
    mapping(address key => bool) public keyUsed;
    /// @notice Whether new gifts may use a token (V3-C37). Only creation reads it.
    mapping(address token => bool) public isListed;

    mapping(uint256 giftId => Gift) private _gifts;
    mapping(uint256 giftId => mapping(address recipient => bool)) private _claimedBy;
    address[] private _listed;
    /// @dev Every token any gift was ever recorded in, so rescueSurplus can watch all of them (V3-C8).
    address[] private _giftedTokens;
    mapping(address token => bool) private _isGiftedToken;
    address private _approver;
    /// @dev Shares a slot with _approver, which every claim reads anyway.
    uint64 private _approvalEpoch;
    address private _pendingApprover;
    uint64 private _approverEffectiveAt;
    bool private _approverStopped;

    /// @notice A gift or drop was recorded and is owed amountPerSlot * slots raw units.
    event GiftCreated(
        uint256 indexed giftId,
        address indexed token,
        address indexed sender,
        address claimKey,
        uint256 amountPerSlot,
        uint32 slots,
        uint64 opensAt,
        uint64 expiry,
        address gateToken,
        uint256 gateMin
    );
    /// @notice A purchase funded gift `giftId`. Emitted by the chain vault's buyAndGift, declared here so both
    ///         chains share one shape. `remainder` is the stock that did not divide evenly, sent back to `payer`.
    event GiftBought(
        uint256 indexed giftId, address indexed payer, uint256 amountIn, uint256 received, uint256 remainder
    );
    /// @notice One slot was paid to the recipient both signatures named. `submitter` sent the transaction.
    event GiftClaimed(
        uint256 indexed giftId, address indexed recipient, address submitter, uint256 amount, uint32 claimedSoFar
    );
    /// @notice A personal gift went back to its sender at the claim key holder's request.
    event GiftDeclined(uint256 indexed giftId, address indexed sender, uint256 amount);
    /// @notice A personal gift's sender took it back before it was claimed.
    event GiftTakenBack(uint256 indexed giftId, address indexed sender, uint256 amount);
    /// @notice A drop's sender took back its unclaimed slots.
    event DropClosed(uint256 indexed giftId, address indexed sender, uint256 amount, uint32 unclaimedSlots);
    /// @notice An expired gift's unclaimed slots went back to its sender.
    event GiftRefunded(uint256 indexed giftId, address indexed sender, uint256 amount, uint32 unclaimedSlots);
    /// @notice New gifts may now use `token`.
    event TokenListed(address indexed token);
    /// @notice New gifts may no longer use `token`. Gifts already made in it are untouched.
    event TokenDelisted(address indexed token);
    /// @notice `next` becomes the approver at `effectiveAt`. At deployment `current` is zero and `next` is the
    ///         first approver, in effect at once.
    event ApproverScheduled(address indexed current, address indexed next, uint64 effectiveAt);
    /// @notice A scheduled approver change was withdrawn before it took effect, by cancelApproverChange or by
    ///         stopApprover.
    event ApproverChangeCancelled(address indexed cancelled);
    /// @notice Claims stopped accepting `approver`'s signatures until a new approver takes effect, and
    ///         approvalEpoch() went up by one, so no approval signed before this can ever pay (V3-C80).
    event ApproverHalted(address indexed approver);
    /// @notice A scheduled approver took over from `previous`, `stopLifted` says whether that ended a stop, and a
    ///         new approval epoch began. Storage catches up in the first call that settles the approver, which may
    ///         come after effectiveAt; approver(), approverStopped() and approvalEpoch() already answer for the new
    ///         term from effectiveAt on. Any claim or purchase the new approver signs settles first, so this always
    ///         comes before its first use.
    event ApproverChanged(address previous, address current, bool stopLifted);
    /// @notice Tokens or native coin above what open gifts are owed were sent out. `token` is zero for native coin.
    event SurplusRescued(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error ServiceEndInPast();
    error BadSender();
    error TokenNotListed();
    error NotStockToken();
    error ZeroAmount();
    error BadSlotCount();
    error AmountTooLarge();
    error ZeroClaimKey();
    error ClaimKeyAlreadyUsed();
    error OpensAtNotBeforeExpiry();
    error ClaimWindowTooShort();
    error LifetimeTooLong();
    error ExpiryAfterServiceEnd();
    error NoteTooLong();
    error BadGate();
    error VaultCannotHoldAndSend();
    error BadKeyProof();
    error AmountMismatch();
    error GiftNotOpen();
    error NotOpenYet();
    error GiftExpired();
    error GiftNotExpired();
    error ApproverStopped();
    error BadRecipient();
    error AlreadyClaimed();
    error BadKeySignature();
    error ApprovalExpired();
    error ApprovalWindowTooLong();
    error BadApproval();
    error GateGasTooLow();
    error GateNotMet();
    error BalanceReadGasTooLow();
    error SenderNotAllowed();
    error SenderCannotReceive();
    error NotSender();
    error NotADrop();
    error NotPersonalGift();
    error ServerOkExpired();
    error ServerOkWindowTooLong();
    error BadServerOk();
    error AlreadyListed();
    error NotListed();
    error TooManyTokens();
    error NoApproverChange();
    error ApproverAlreadyStopped();
    error NothingToRescue();
    error Insolvent(address token);
    error PayoutMismatch(address token);
    error RenounceDisabled();

    /// @notice Sets the owner, the first approver and the service end date. The chain vault lists its tokens.
    /// @param initialOwner Holder of the owner powers. Reverts OwnableInvalidOwner if zero.
    /// @param initialApprover The first key whose signature claims and purchases need. Reverts ZeroAddress if
    ///        zero (V3-C13).
    /// @param serviceEnd_ Unix time in seconds no gift may expire after. Reverts ServiceEndInPast unless it is
    ///        later than the deployment block (V3-C74).
    /// @dev Emits OwnershipTransferred and ApproverScheduled(0, initialApprover, now).
    constructor(address initialOwner, address initialApprover, uint64 serviceEnd_)
        Ownable(initialOwner)
        EIP712("Moi", "3")
    {
        if (initialApprover == address(0)) revert ZeroAddress();
        if (serviceEnd_ <= block.timestamp) revert ServiceEndInPast();
        serviceEnd = serviceEnd_;
        _approver = initialApprover;
        emit ApproverScheduled(address(0), initialApprover, SafeCast.toUint64(block.timestamp));
    }

    /// @notice Funds a personal gift (one slot) or a drop (up to 500 slots) from stock the caller already holds.
    /// @param t The terms: a listed stock token, the slot count, the open time (0 for now), the expiry, an
    ///        optional holder gate (token and minimum, or both zero) and the one-time claim key's address.
    /// @param note At most 512 bytes, kept on chain as given.
    /// @param keyProof A 65-byte signature by t.claimKey over keyProofDigest(caller).
    /// @param amountPerSlot Raw token units each slot pays.
    /// @return giftId The new gift's id. Ids start at 1.
    /// @dev The caller must have approved this vault for slots * amountPerSlot. Reverts EnforcedPause; every
    ///      _checkTerms error; ZeroAmount or AmountTooLarge; AmountMismatch unless the vault's balance grew by
    ///      exactly the total (V3-C3); or the token's own transfer error. The record and event come before the
    ///      pull, and any failure undoes both (V3-C6). Emits GiftCreated.
    function createGift(GiftTerms calldata t, bytes calldata note, bytes calldata keyProof, uint256 amountPerSlot)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 giftId)
    {
        _checkTerms(t, note, keyProof, msg.sender);
        giftId = _record(t, note, msg.sender, amountPerSlot);

        // _record refused any total that overflows, so this product is safe.
        uint256 total = uint256(t.slots) * amountPerSlot;
        IERC20 token = IERC20(t.token);
        uint256 balanceBefore = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), total);
        // A token that takes a fee, or one that reports a balance it never received, fails here (V3-C3).
        // forge-lint: disable-next-line(incorrect-strict-equality)
        if (token.balanceOf(address(this)) != balanceBefore + total) revert AmountMismatch();
    }

    /// @notice Pays one slot of an open gift to `recipient`. Anyone may submit; the tokens go only where both
    ///         signatures say.
    /// @param giftId The gift to claim from.
    /// @param recipient The address that receives one slot. Bound into both signatures.
    /// @param keySignature A 65-byte signature by the gift's claim key over claimDigest(giftId, recipient).
    /// @param approverSignature A 65-byte signature by approver() over approvalDigest(giftId, recipient,
    ///        deadline, approvalEpoch()).
    /// @param deadline Unix time in seconds the approval is good until, inclusive, at most MAX_APPROVAL_WINDOW
    ///        past the current block.
    /// @dev Never checks pause and never reads the token list (V3-C7). Reverts GiftNotOpen once every slot is
    ///      taken, the gift has ended or never existed (V3-C5); NotOpenYet before opensAt; GiftExpired from expiry
    ///      on (V3-C9); ApproverStopped while the approver is stopped (V3-C80); BadRecipient for zero, this vault
    ///      or any address the chain refuses (V3-C24); AlreadyClaimed when this recipient already took a slot
    ///      (V3-C2); BadKeySignature or BadApproval for a signature that is malformed, high-s, of another type, by
    ///      another key or, for the approval, from an earlier epoch (V3-C11, V3-C12, V3-C13, V3-C80);
    ///      ApprovalExpired or ApprovalWindowTooLong (V3-C13);
    ///      GateGasTooLow or GateNotMet for the holder gate (V3-C23); SenderNotAllowed when the token's live rules
    ///      no longer allow the original sender (V3-C35); PayoutMismatch unless the vault's balance, read before and
    ///      after under BALANCE_READ_GAS, fell by exactly one slot (V3-C1); BalanceReadGasTooLow when too little gas
    ///      is left for those reads; or the payout's own error. Any revert undoes the whole claim (V3-C6). Emits
    ///      GiftClaimed.
    function claim(
        uint256 giftId,
        address recipient,
        bytes calldata keySignature,
        bytes calldata approverSignature,
        uint64 deadline
    ) external nonReentrant {
        _settleApprover();
        Gift storage gift = _gifts[giftId];
        _checkClaim(gift, giftId, recipient, keySignature, approverSignature, deadline);

        address token = gift.token;
        uint256 amount = gift.amountPerSlot;
        uint32 claimedSoFar = gift.claimed + 1;
        _claimedBy[giftId][recipient] = true;
        gift.claimed = claimedSoFar;
        if (claimedSoFar == gift.slots) gift.state = State.Claimed;
        liabilities[token] -= amount;
        // The only calls before this point are static (signature recovery, the chain's view hooks and the gate
        // read), which cannot change state.
        // forge-lint: disable-next-line(reentrancy-events)
        emit GiftClaimed(giftId, recipient, msg.sender, amount, claimedSoFar);
        _payExact(token, recipient, amount, giftId);
    }

    /// @notice Sends an open personal gift back to its sender. Anyone may submit it with the claim key's
    ///         signature.
    /// @param giftId The personal gift to decline.
    /// @param keySignature A 65-byte signature by the gift's claim key over declineDigest(giftId).
    /// @dev Never checks pause, the approver, the gate or the token list, because it only returns tokens to the
    ///      sender (V3-C7). Reverts GiftNotOpen (V3-C5), NotPersonalGift for a drop (V3-C14), BadKeySignature
    ///      (V3-C11), PayoutMismatch unless the vault's balance, read before and after under BALANCE_READ_GAS, fell
    ///      by exactly the amount (V3-C1), BalanceReadGasTooLow when too little gas is left for those reads, or the
    ///      payout's own error (V3-C6). Emits GiftDeclined.
    function decline(uint256 giftId, bytes calldata keySignature) external nonReentrant {
        Gift storage gift = _gifts[giftId];
        if (gift.state != State.Open) revert GiftNotOpen();
        if (gift.slots != 1) revert NotPersonalGift();
        if (!_signedBy(declineDigest(giftId), keySignature, gift.claimKey)) revert BadKeySignature();

        address token = gift.token;
        address sender = gift.sender;
        uint256 amount = gift.amountPerSlot;
        gift.state = State.Declined;
        liabilities[token] -= amount;
        // The only call before this point is signature recovery, which is static and cannot change state.
        // forge-lint: disable-next-line(reentrancy-events)
        emit GiftDeclined(giftId, sender, amount);
        _payExact(token, sender, amount, giftId);
    }

    /// @notice Lets a personal gift's sender take it back at any time before it is claimed and before it expires.
    /// @param giftId The personal gift to take back.
    /// @dev Never checks pause, the approver, the gate or the token list (V3-C7). Reverts GiftNotOpen once the
    ///      gift was claimed or ended (V3-C5), NotSender unless the caller is the stored sender, NotPersonalGift
    ///      for a drop (V3-C14), GiftExpired from expiry on, when refund is the way back (V3-C9), PayoutMismatch
    ///      unless the vault's balance, read before and after under BALANCE_READ_GAS, fell by exactly the amount
    ///      (V3-C1), BalanceReadGasTooLow when too little gas is left for those reads, or the payout's own error
    ///      (V3-C6). Emits GiftTakenBack.
    function takeBack(uint256 giftId) external nonReentrant {
        Gift storage gift = _gifts[giftId];
        if (gift.state != State.Open) revert GiftNotOpen();
        if (msg.sender != gift.sender) revert NotSender();
        if (gift.slots != 1) revert NotPersonalGift();
        if (block.timestamp >= gift.expiry) revert GiftExpired();

        address token = gift.token;
        uint256 amount = gift.amountPerSlot;
        gift.state = State.TakenBack;
        liabilities[token] -= amount;
        emit GiftTakenBack(giftId, msg.sender, amount);
        _payExact(token, msg.sender, amount, giftId);
    }

    /// @notice Lets a drop's sender take back every unclaimed slot and end the drop.
    /// @param giftId The drop to close.
    /// @dev Never checks pause, the approver, the gate or the token list (V3-C7). Reverts GiftNotOpen (V3-C5),
    ///      NotSender unless the caller is the stored sender, NotADrop for a personal gift (V3-C14), PayoutMismatch
    ///      unless the vault's balance, read before and after under BALANCE_READ_GAS, fell by exactly the amount
    ///      (V3-C1), BalanceReadGasTooLow when too little gas is left for those reads, or the payout's own error
    ///      (V3-C6). Pays (slots - claimed) * amountPerSlot, so claimed slots are never paid twice (V3-C2). Emits
    ///      DropClosed.
    function close(uint256 giftId) external nonReentrant {
        Gift storage gift = _gifts[giftId];
        if (gift.state != State.Open) revert GiftNotOpen();
        if (msg.sender != gift.sender) revert NotSender();
        if (gift.slots < 2) revert NotADrop();

        address token = gift.token;
        uint32 unclaimed = gift.slots - gift.claimed;
        uint256 amount = uint256(unclaimed) * gift.amountPerSlot;
        gift.state = State.Closed;
        liabilities[token] -= amount;
        emit DropClosed(giftId, msg.sender, amount, unclaimed);
        _payExact(token, msg.sender, amount, giftId);
    }

    /// @notice Returns everything unclaimed in an expired gift to its sender. Anyone may call.
    /// @param giftId The gift to refund.
    /// @dev Needs no server, approver, relayer or owner, and never checks pause or the token list (V3-C7).
    ///      Reverts GiftNotOpen (V3-C5), GiftNotExpired before expiry (V3-C9), PayoutMismatch unless the vault's
    ///      balance, read before and after under BALANCE_READ_GAS, fell by exactly the amount (V3-C1),
    ///      BalanceReadGasTooLow when too little gas is left for those reads, or the payout's own error (V3-C6). Pays
    ///      (slots - claimed) * amountPerSlot (V3-C2). Emits GiftRefunded.
    function refund(uint256 giftId) external nonReentrant {
        Gift storage gift = _gifts[giftId];
        if (gift.state != State.Open) revert GiftNotOpen();
        if (block.timestamp < gift.expiry) revert GiftNotExpired();

        address token = gift.token;
        address sender = gift.sender;
        uint32 unclaimed = gift.slots - gift.claimed;
        uint256 amount = uint256(unclaimed) * gift.amountPerSlot;
        gift.state = State.Refunded;
        liabilities[token] -= amount;
        emit GiftRefunded(giftId, sender, amount, unclaimed);
        _payExact(token, sender, amount, giftId);
    }

    /// @notice Schedules `newApprover` to replace the approver APPROVER_DELAY from now, so drop senders can close
    ///         first if they object (V3-C13).
    /// @param newApprover The next approver. Scheduling the current approver again is how a stop is lifted
    ///        after the delay; approvals it signed before or during the stop stay dead, because the stop and the
    ///        change each move the epoch.
    /// @dev Only the owner. Reverts ZeroAddress (V3-C13). A change already in effect is settled first;
    ///      scheduling again replaces a waiting change and restarts the clock. Once the new approver takes effect,
    ///      approvalEpoch() goes up by one, so every approval signed before then stops working, including any the
    ///      incoming key signed in an earlier term. A stop withdraws any change scheduled before it, so only a
    ///      change scheduled after the stop can lift it, a full APPROVER_DELAY after scheduling (V3-C80). Emits
    ///      ApproverScheduled.
    function scheduleApprover(address newApprover) external nonReentrant onlyOwner {
        if (newApprover == address(0)) revert ZeroAddress();
        _settleApprover();
        uint64 effectiveAt = SafeCast.toUint64(block.timestamp) + APPROVER_DELAY;
        _pendingApprover = newApprover;
        _approverEffectiveAt = effectiveAt;
        emit ApproverScheduled(_approver, newApprover, effectiveAt);
    }

    /// @notice Withdraws the approver change that is still waiting (V3-C13).
    /// @dev Only the owner. Reverts NoApproverChange when nothing is waiting, including when the change has
    ///      already taken effect, so cancelling can never swap the approver back without the delay.
    ///      Emits ApproverChangeCancelled.
    function cancelApproverChange() external nonReentrant onlyOwner {
        _settleApprover();
        address cancelled = _pendingApprover;
        if (cancelled == address(0)) revert NoApproverChange();
        delete _pendingApprover;
        delete _approverEffectiveAt;
        emit ApproverChangeCancelled(cancelled);
    }

    /// @notice Stops every claim at once, for a stolen approver key or an abused signing service (V3-C80), and
    ///         withdraws any approver change still waiting. Every approval signed before the stop is dead for good,
    ///         even if the same key is scheduled again. Moves no token: decline, takeBack, close and refund keep
    ///         working, and purchase approvals still count.
    /// @dev Only the owner. Reverts ApproverAlreadyStopped if already stopped. A change due by now is settled
    ///      first, so the stop holds the approver actually in effect. Adds one to approvalEpoch() as it read just
    ///      before the call (a due change was already counted there), which every approval signs, so lifting the
    ///      stop never revives an approval signed before it. A change still waiting is withdrawn, because it would
    ///      otherwise lift the stop when its time came, possibly a second later; the stop therefore lasts until an
    ///      approver scheduled after it takes effect, at least APPROVER_DELAY later. Emits ApproverHalted, then
    ///      ApproverChangeCancelled when a change was waiting.
    function stopApprover() external nonReentrant onlyOwner {
        _settleApprover();
        if (_approverStopped) revert ApproverAlreadyStopped();
        _approverStopped = true;
        ++_approvalEpoch;
        emit ApproverHalted(_approver);
        address cancelled = _pendingApprover;
        if (cancelled != address(0)) {
            delete _pendingApprover;
            delete _approverEffectiveAt;
            emit ApproverChangeCancelled(cancelled);
        }
    }

    /// @notice Stops new gifts and, in the chain vault, new purchases. Every claim and exit keeps working (V3-C7).
    /// @dev Only the owner. Reverts EnforcedPause if already paused. Emits Paused.
    function pause() external nonReentrant onlyOwner {
        _settleApprover();
        _pause();
    }

    /// @notice Lets new gifts and purchases start again.
    /// @dev Only the owner. Reverts ExpectedPause if not paused. Emits Unpaused.
    function unpause() external nonReentrant onlyOwner {
        _settleApprover();
        _unpause();
    }

    /// @notice Sends `to` only what the vault holds above what open gifts are owed, such as tokens sent here by
    ///         mistake. `token` zero means native coin, which no gift is ever owed (V3-C34).
    /// @param token The token to rescue, listed or not, or zero for the native balance.
    /// @param to Where the surplus goes.
    /// @dev Only the owner. Pays at most balanceOf(token) minus liabilities[token], and may not lower the balance of
    ///      any other token that gifts are owed (V3-C8). A token already short, for example after an issuer seized
    ///      from the vault, blocks only its own rescue, never native coin or another token's. So does an owed token
    ///      whose balance cannot be read before or after the rescue pays: the check skips it at either read, because
    ///      no gift in it can pay out while it stays that way (every payout reads that balance under the same cap)
    ///      and GiftEscrow grants no allowances. Reverts ZeroAddress for a zero `to`; NothingToRescue when the native
    ///      balance is zero, or when the token balance is at or below liabilities; BalanceReadGasTooLow when too
    ///      little gas is left to read another owed token's balance with its full BALANCE_READ_GAS; the transfer's
    ///      own error; or Insolvent(t) when, after paying, `token` is held below its liabilities, or another owed
    ///      token `t` read both before and after is now held below its balance before. That last check is what
    ///      stops a token reachable under two addresses being drained through its alias. Emits SurplusRescued.
    function rescueSurplus(address token, address to) external nonReentrant onlyOwner {
        _settleApprover();
        if (to == address(0)) revert ZeroAddress();
        (uint256[] memory othersBefore, bool[] memory watched) = _otherOwedBalances(token);
        // The only calls before either event are static balance reads, which cannot change state.
        if (token == address(0)) {
            uint256 native = address(this).balance;
            if (native == 0) revert NothingToRescue();
            // forge-lint: disable-next-line(reentrancy-events)
            emit SurplusRescued(address(0), to, native);
            Address.sendValue(payable(to), native);
        } else {
            uint256 balance = IERC20(token).balanceOf(address(this));
            uint256 owed = liabilities[token];
            if (balance <= owed) revert NothingToRescue();
            uint256 surplus = balance - owed;
            // forge-lint: disable-next-line(reentrancy-events)
            emit SurplusRescued(token, to, surplus);
            IERC20(token).safeTransfer(to, surplus);
            if (IERC20(token).balanceOf(address(this)) < owed) revert Insolvent(token);
        }
        _requireOthersNotLowered(othersBefore, watched);
    }

    /// @notice Starts a two-step ownership transfer; `newOwner` must call acceptOwnership (V3-C8).
    /// @param newOwner The proposed owner. Zero cancels a pending transfer.
    /// @dev Only the owner. Emits OwnershipTransferStarted.
    function transferOwnership(address newOwner) public override nonReentrant onlyOwner {
        _settleApprover();
        super.transferOwnership(newOwner);
    }

    /// @notice Completes a two-step ownership transfer.
    /// @dev Reverts OwnableUnauthorizedAccount unless the caller is the pending owner. Emits OwnershipTransferred.
    function acceptOwnership() public override nonReentrant {
        _settleApprover();
        super.acceptOwnership();
    }

    /// @notice Always reverts RenounceDisabled. Ownership moves only through the two-step transfer (V3-C8).
    /// @dev An owner-less vault left paused could never take new gifts again, and a stolen approver could never
    ///      be stopped.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    /// @notice The EIP-712 digest a claim key signs so that `sender` may create a gift with it (V3-C15).
    /// @param sender The address that will be the gift's sender.
    /// @return The digest to sign, passed to creation as keyProof.
    /// @dev Domain: name "Moi", version "3", the chain id at call time and this vault (V3-C12).
    function keyProofDigest(address sender) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(KEY_PROOF_TYPEHASH, sender)));
    }

    /// @notice The EIP-712 digest a claim key signs to release one slot of `giftId` to `recipient` (V3-C11).
    /// @param giftId The gift being claimed.
    /// @param recipient The address that will receive the slot.
    /// @return The digest to sign with the gift's claim key.
    function claimDigest(uint256 giftId, address recipient) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, giftId, recipient)));
    }

    /// @notice The EIP-712 digest a claim key signs to send personal gift `giftId` back to its sender (V3-C11).
    /// @param giftId The gift being declined.
    /// @return The digest to sign with the gift's claim key.
    function declineDigest(uint256 giftId) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(DECLINE_TYPEHASH, giftId)));
    }

    /// @notice The EIP-712 digest the approver signs to let `recipient` claim one slot of `giftId` until
    ///         `deadline`, valid only while approvalEpoch() is `epoch` (V3-C13, V3-C80).
    /// @param giftId The gift being claimed.
    /// @param recipient The address that will receive the slot.
    /// @param deadline Unix time in seconds the approval is good until, inclusive.
    /// @param epoch The approval epoch at signing; claim checks against approvalEpoch() at the claim block.
    /// @return The digest to sign with the approver key.
    function approvalDigest(uint256 giftId, address recipient, uint64 deadline, uint64 epoch)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(APPROVAL_TYPEHASH, giftId, recipient, deadline, epoch)));
    }

    /// @notice The EIP-712 struct hash of a gift's terms, with noteHash = keccak256(note) (V3-C12).
    /// @param t The terms.
    /// @param note The note bytes.
    /// @return The struct hash, used as `terms` in ServerOk and in the Base payment nonce.
    function termsHash(GiftTerms calldata t, bytes calldata note) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                GIFT_TERMS_TYPEHASH,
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
    }

    /// @notice The EIP-712 digest the approver signs to let one purchase go ahead (V3-C17).
    /// @param sender The payer, who becomes the gift's sender.
    /// @param terms termsHash of the gift being bought.
    /// @param amountIn Pay-in coin, in raw units.
    /// @param minStockOut The least stock the purchase must deliver, in raw units.
    /// @param route keccak256 of the router call data on BNB, of the listed pool's tick spacing on Base.
    /// @param deadline Unix time in seconds the approval is good until, inclusive.
    /// @return The digest to sign with the approver key.
    function serverOkDigest(
        address sender,
        bytes32 terms,
        uint256 amountIn,
        uint256 minStockOut,
        bytes32 route,
        uint64 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(SERVER_OK_TYPEHASH, sender, terms, amountIn, minStockOut, route, deadline))
        );
    }

    /// @notice Returns a gift record. An id that was never created returns an empty record with state None.
    /// @param giftId The gift to read.
    /// @return The stored gift, note included.
    function getGift(uint256 giftId) external view returns (Gift memory) {
        return _gifts[giftId];
    }

    /// @notice How many slots can still be claimed.
    /// @param giftId The gift to read.
    /// @return slots - claimed while the gift is open, otherwise zero.
    function slotsLeft(uint256 giftId) external view returns (uint32) {
        Gift storage gift = _gifts[giftId];
        if (gift.state != State.Open) return 0;
        return gift.slots - gift.claimed;
    }

    /// @notice Whether `recipient` has already been paid a slot of `giftId` (V3-C2).
    /// @param giftId The gift to read.
    /// @param recipient The address to check.
    /// @return True once claim paid this recipient for this gift.
    function hasClaimed(uint256 giftId, address recipient) external view returns (bool) {
        return _claimedBy[giftId][recipient];
    }

    /// @notice Returns every listed token.
    /// @return The listed token addresses, in list order.
    function listedTokens() external view returns (address[] memory) {
        return _listedTokens();
    }

    /// @notice The approver whose signature claims and purchases need at this block (V3-C13).
    /// @return The scheduled approver once its effective time has passed, otherwise the current one. Never zero.
    function approver() public view returns (address) {
        if (_changeDue()) return _pendingApprover;
        return _approver;
    }

    /// @notice The approver change waiting to take effect, if any (V3-C13).
    /// @return next The scheduled approver, or zero when none is waiting.
    /// @return effectiveAt When it takes effect, or zero when none is waiting.
    function pendingApprover() external view returns (address next, uint64 effectiveAt) {
        if (_pendingApprover == address(0) || _changeDue()) return (address(0), 0);
        return (_pendingApprover, _approverEffectiveAt);
    }

    /// @notice The approval epoch every claim approval must be signed for at this block (V3-C13, V3-C80).
    /// @return Zero at deployment, plus one for every stopApprover and one for every scheduled approver that has
    ///         taken effect, counted from its effectiveAt even before any call settles it. Nothing else changes it.
    function approvalEpoch() external view returns (uint64) {
        return _approvalEpoch + (_changeDue() ? 1 : 0);
    }

    /// @notice Whether claims are stopped at this block (V3-C80).
    /// @return True from stopApprover until a scheduled approver takes effect.
    function approverStopped() external view returns (bool) {
        if (_changeDue()) return false;
        return _approverStopped;
    }

    /// @dev Every creation check that does not need the amount (V3-C9, V3-C10, V3-C15, V3-C36, V3-C37). Callers
    ///      run it before any external call that moves value, and then _record in the same call with the same
    ///      terms and sender. Reverts BadSender, TokenNotListed, NotStockToken, BadSlotCount, ZeroClaimKey,
    ///      ClaimKeyAlreadyUsed, OpensAtNotBeforeExpiry, ClaimWindowTooShort, LifetimeTooLong (which also catches
    ///      a time in milliseconds), ExpiryAfterServiceEnd, NoteTooLong, BadGate, BadKeyProof,
    ///      VaultCannotHoldAndSend, SenderNotAllowed or SenderCannotReceive. Pause is the caller's whenNotPaused.
    function _checkTerms(GiftTerms calldata t, bytes calldata note, bytes calldata keyProof, address sender)
        internal
        view
    {
        // Every way back pays the sender, and a payout from this vault to itself moves nothing, so such a gift's
        // stock could never go back.
        if (sender == address(this)) revert BadSender();
        if (!isListed[t.token]) revert TokenNotListed();
        if (!_isStockToken(t.token)) revert NotStockToken();
        if (t.slots == 0 || t.slots > MAX_SLOTS) revert BadSlotCount();
        if (t.claimKey == address(0)) revert ZeroClaimKey();
        if (keyUsed[t.claimKey]) revert ClaimKeyAlreadyUsed();
        if (t.opensAt != 0 && t.opensAt >= t.expiry) revert OpensAtNotBeforeExpiry();
        // Widened to uint256 so an open time near type(uint64).max cannot overflow the sum.
        uint256 claimStart = t.opensAt > block.timestamp ? t.opensAt : block.timestamp;
        if (t.expiry < claimStart + MIN_CLAIM_WINDOW) revert ClaimWindowTooShort();
        if (t.expiry > block.timestamp + MAX_LIFETIME) revert LifetimeTooLong();
        if (t.expiry > serviceEnd) revert ExpiryAfterServiceEnd();
        if (note.length > MAX_NOTE_BYTES) revert NoteTooLong();
        if (t.gateToken == address(0) ? t.gateMin != 0 : t.gateMin == 0) revert BadGate();
        // V3-C15: binding the sender makes a proof copied out of a pending transaction useless to anyone else,
        // so nobody can register or burn the key first.
        if (!_signedBy(keyProofDigest(sender), keyProof, t.claimKey)) revert BadKeyProof();
        // V3-C36: a gift created while the token refuses the vault in any role it will play could never pay out.
        if (!_vaultCanHoldAndSend(t.token)) revert VaultCannotHoldAndSend();
        // V3-C35 and C36: a buyer never holds the stock, so the token never judges them on the way in. Every claim
        // re-checks the sender's right to send, so a sender the token already refuses would make a gift no claim
        // could pay.
        if (!_senderAllowed(t.token, sender)) revert SenderNotAllowed();
        // V3-C36: decline, takeBack, close and refund all pay the sender, so a sender the token will not pay would
        // make a gift whose unclaimed stock could never go back.
        if (!_senderCanReceive(t.token, sender)) revert SenderCannotReceive();
    }

    /// @dev The stored gift, for chain vaults that read one field without copying the note out.
    function _giftAt(uint256 giftId) internal view returns (Gift storage) {
        return _gifts[giftId];
    }

    /// @dev The stored token list, at most MAX_TOKENS long, so a chain vault can read it without calling back into
    ///      itself. Change the list only through _list and _delist, which keep isListed in step with it.
    function _listedTokens() internal view returns (address[] storage) {
        return _listed;
    }

    /// @dev Every token open gifts are owed, listed or not: what a chain vault must see unchanged around any call
    ///      into outside code (V3-C21). Bounded as _otherOwedBalances is.
    function _owedTokens() internal view returns (address[] memory owed) {
        uint256 count = _giftedTokens.length;
        owed = new address[](count);
        uint256 n = 0;
        for (uint256 i = 0; i < count; ++i) {
            address token = _giftedTokens[i];
            if (liabilities[token] != 0) owed[n++] = token;
        }
        assembly ("memory-safe") {
            mstore(owed, n)
        }
    }

    /// @dev Writes the gift, marks the key used and adds the gift to liabilities, then emits GiftCreated. Call it
    ///      only after _checkTerms for the same terms and sender, in the same call. The amount is checked here
    ///      because a purchase only learns it after the swap (V3-C3, V3-C10): reverts ZeroAmount or
    ///      AmountTooLarge when slots * amountPerSlot would overflow.
    function _record(GiftTerms calldata t, bytes calldata note, address sender, uint256 amountPerSlot)
        internal
        returns (uint256 giftId)
    {
        if (amountPerSlot == 0) revert ZeroAmount();
        if (amountPerSlot > type(uint256).max / t.slots) revert AmountTooLarge();
        address token = t.token;
        uint256 owed = liabilities[token];
        if (owed == 0 && !_isGiftedToken[token]) {
            _isGiftedToken[token] = true;
            _giftedTokens.push(token);
        }
        keyUsed[t.claimKey] = true;
        giftId = nextGiftId++;
        Gift storage gift = _gifts[giftId];
        gift.sender = sender;
        gift.token = token;
        gift.claimKey = t.claimKey;
        gift.gateToken = t.gateToken;
        gift.amountPerSlot = amountPerSlot;
        gift.gateMin = t.gateMin;
        gift.opensAt = t.opensAt;
        gift.expiry = t.expiry;
        gift.slots = t.slots;
        gift.state = State.Open;
        gift.note = note;
        liabilities[token] = owed + uint256(t.slots) * amountPerSlot;
        _emitCreated(giftId, t, sender, amountPerSlot);
    }

    /// @dev V3-C17. Requires the current approver's signature over ServerOk with now <= deadline <= now +
    ///      MAX_BUY_WINDOW. Deliberately not refused by stopApprover: a stop shuts claims only (V3-C80). Reverts
    ///      ServerOkExpired, ServerOkWindowTooLong or BadServerOk.
    function _checkServerOk(
        address sender,
        bytes32 terms,
        uint256 amountIn,
        uint256 minStockOut,
        bytes32 route,
        uint64 deadline,
        bytes calldata signature
    ) internal {
        _settleApprover();
        if (deadline < block.timestamp) revert ServerOkExpired();
        if (deadline > block.timestamp + MAX_BUY_WINDOW) revert ServerOkWindowTooLong();
        if (!_signedBy(serverOkDigest(sender, terms, amountIn, minStockOut, route, deadline), signature, _approver)) {
            revert BadServerOk();
        }
    }

    /// @dev Adds `token` to the list new gifts may use. The chain vault's own owner-only, guarded listToken calls
    ///      it, as does its constructor. Reverts ZeroAddress, AlreadyListed, NotStockToken (so the pay-in coin is
    ///      refused by the chain's own stock test) or TooManyTokens (V3-C8, V3-C37). Emits TokenListed.
    function _list(address token) internal {
        _settleApprover();
        if (token == address(0)) revert ZeroAddress();
        if (isListed[token]) revert AlreadyListed();
        if (!_isStockToken(token)) revert NotStockToken();
        if (_listed.length >= MAX_TOKENS) revert TooManyTokens();
        isListed[token] = true;
        _listed.push(token);
        emit TokenListed(token);
    }

    /// @dev Removes `token` from the list. Gifts already made in it keep every exit and their claims (V3-C7).
    ///      Reverts NotListed. Emits TokenDelisted.
    function _delist(address token) internal {
        _settleApprover();
        if (!isListed[token]) revert NotListed();
        uint256 lastIndex = _listed.length - 1;
        for (uint256 i = 0; i < lastIndex; ++i) {
            if (_listed[i] == token) {
                _listed[i] = _listed[lastIndex];
                break;
            }
        }
        _listed.pop();
        isListed[token] = false;
        emit TokenDelisted(token);
    }

    /// @dev One static call that copies at most 32 bytes back, so an oversized answer cannot cost the caller
    ///      memory. `ok` is true only when the call succeeded and returned exactly 32 bytes. A target with no code
    ///      returns nothing and so reads as not ok. Never reverts. Chain vaults reuse it for their token rule reads.
    function _readWord(address target, bytes memory data, uint256 gasLimit)
        internal
        view
        returns (bool ok, uint256 word)
    {
        assembly ("memory-safe") {
            let success := staticcall(gasLimit, target, add(data, 0x20), mload(data), 0x00, 0x20)
            ok := and(success, eq(returndatasize(), 0x20))
            word := mload(0x00)
        }
    }

    /// @dev This vault's balance of `token`, read by _readWord under BALANCE_READ_GAS. `ok` is false when the token
    ///      reverts, runs out of that gas or answers anything but 32 bytes. Reverts BalanceReadGasTooLow when the
    ///      caller cannot hand the read its full BALANCE_READ_GAS, so `ok` false always means the token failed, never
    ///      that the caller starved it (V3-C8). _payExact reads through it, and chain vaults reuse it wherever an owed
    ///      balance must not block them, so every check and every payout judges a token by the same read.
    function _readBalance(address token) internal view returns (bool ok, uint256 balance) {
        bytes memory query = abi.encodeCall(IERC20.balanceOf, (address(this)));
        // Stopping the whole caller is the point: inside a loop, a starved read must not be skipped as a failure.
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (gasleft() < BALANCE_READ_GAS_FLOOR) revert BalanceReadGasTooLow();
        (ok, balance) = _readWord(token, query, BALANCE_READ_GAS);
    }

    /// @dev Pays through _pay and reverts PayoutMismatch(token) unless this vault's balance of `token` fell by exactly
    ///      `amount`: the outbound twin of createGift's AmountMismatch (V3-C1, V3-C3). Liabilities fall by what was
    ///      asked, so a token that takes more than it delivers (an issuer upgrade, say) would otherwise let each
    ///      payout spend stock owed to other gifts. A balance that grows also reverts, so a misbehaving token fails
    ///      closed. Both reads go through _readBalance, the same capped read the other-balance checks use, and a read
    ///      that fails either side reverts PayoutMismatch too (BalanceReadGasTooLow when the caller starved it). So a
    ///      token those checks skip as unreadable is one whose gifts cannot pay out either (V3-C8, V3-C39). Every
    ///      exit here pays through it, and chain vaults should too.
    function _payExact(address token, address to, uint256 amount, uint256 giftId) internal {
        (bool readBefore, uint256 balanceBefore) = _readBalance(token);
        if (!readBefore) revert PayoutMismatch(token);
        _pay(token, to, amount, giftId);
        (bool readAfter, uint256 balanceAfter) = _readBalance(token);
        // Ordered so neither side can underflow: a balance that grew reverts before the subtraction.
        if (!readAfter || balanceAfter > balanceBefore || balanceBefore - balanceAfter != amount) {
            revert PayoutMismatch(token);
        }
    }

    /// @dev Pays `amount` of `token` to `to` for gift `giftId`, reverting on any failure (V3-C6, V3-C40). GiftEscrow
    ///      calls it only through _payExact, which checks what actually left the vault.
    function _pay(address token, address to, uint256 amount, uint256 giftId) internal virtual;

    /// @dev Whether the token's live rules still allow `sender` to send. A read that fails is false (V3-C35).
    function _senderAllowed(address token, address sender) internal view virtual returns (bool);

    /// @dev Whether the token's live rules let `sender` receive it, so every way back to them can pay. Read at
    ///      creation only (V3-C36). The default suits a chain whose token judges an account by one rule in both
    ///      directions; a chain with a separate receiver rule overrides it. A read that fails must be false.
    function _senderCanReceive(address token, address sender) internal view virtual returns (bool) {
        return _senderAllowed(token, sender);
    }

    /// @dev Whether the token's live rules let this vault receive it now and send it at payout, with transfers
    ///      not paused. A read that fails is false (V3-C36).
    function _vaultCanHoldAndSend(address token) internal view virtual returns (bool);

    /// @dev The chain's own refusals for a claim recipient. GiftEscrow has already refused zero and this vault
    ///      (V3-C24).
    function _refusedRecipient(address account) internal view virtual returns (bool);

    /// @dev The chain's own test that `token` is a stock token the vault understands. It must be false for the
    ///      pay-in coin (V3-C37).
    function _isStockToken(address token) internal view virtual returns (bool);

    /// @dev Every check claim makes, in order, before any state changes. The approver is already settled, so
    ///      _approver and _approvalEpoch are what approver() and approvalEpoch() answer at this block.
    function _checkClaim(
        Gift storage gift,
        uint256 giftId,
        address recipient,
        bytes calldata keySignature,
        bytes calldata approverSignature,
        uint64 deadline
    ) private view {
        // Open always means claimed < slots; the second test keeps a slot count bug from ever paying extra.
        if (gift.state != State.Open || gift.claimed >= gift.slots) revert GiftNotOpen();
        if (block.timestamp < gift.opensAt) revert NotOpenYet();
        if (block.timestamp >= gift.expiry) revert GiftExpired();
        if (_approverStopped) revert ApproverStopped();
        // A claim to this vault would turn owed stock into surplus the owner could rescue (V3-C24).
        if (recipient == address(0) || recipient == address(this) || _refusedRecipient(recipient)) {
            revert BadRecipient();
        }
        // Replay protection keys on (gift, recipient), never on signature bytes (V3-C2).
        if (_claimedBy[giftId][recipient]) revert AlreadyClaimed();
        if (!_signedBy(claimDigest(giftId, recipient), keySignature, gift.claimKey)) revert BadKeySignature();
        if (deadline < block.timestamp) revert ApprovalExpired();
        if (deadline > block.timestamp + MAX_APPROVAL_WINDOW) revert ApprovalWindowTooLong();
        if (!_signedBy(approvalDigest(giftId, recipient, deadline, _approvalEpoch), approverSignature, _approver)) {
            revert BadApproval();
        }
        address gateToken = gift.gateToken;
        if (gateToken != address(0) && !_holdsGate(gateToken, recipient, gift.gateMin)) revert GateNotMet();
        if (!_senderAllowed(gift.token, gift.sender)) revert SenderNotAllowed();
    }

    /// @dev Its own frame, because the event's ten fields do not fit on the stack beside _record's locals.
    function _emitCreated(uint256 giftId, GiftTerms calldata t, address sender, uint256 amountPerSlot) private {
        // createGift reaches this after static reads only. A purchase reaches it after its swap, but under the
        // one shared guard nothing can re-enter in between to reorder or fake this log.
        // forge-lint: disable-start(reentrancy-events)
        emit GiftCreated(
            giftId, t.token, sender, t.claimKey, amountPerSlot, t.slots, t.opensAt, t.expiry, t.gateToken, t.gateMin
        );
        // forge-lint: disable-end(reentrancy-events)
    }

    /// @dev V3-C23. The gate token is any contract the sender named. It runs under a static call, so it cannot
    ///      change state, re-enter a vault function that writes, or move tokens, and it gets exactly GATE_GAS. Only
    ///      a 32-byte answer counts; a revert, a wrong length or running out of gas reads as "does not hold". A
    ///      caller that leaves too little gas is refused with its own error, so a starved gate is never reported
    ///      as "does not hold".
    function _holdsGate(address gateToken, address account, uint256 minimum) private view returns (bool) {
        bytes memory query = abi.encodeCall(IERC20.balanceOf, (account));
        if (gasleft() < GATE_GAS_FLOOR) revert GateGasTooLow();
        (bool ok, uint256 balance) = _readWord(gateToken, query, GATE_GAS);
        return ok && balance >= minimum;
    }

    /// @dev V3-C8. For every token gifts are owed, other than `token`, the vault's balance read before a rescue pays
    ///      and whether that read worked (`watched`); zero and false for the rest. A token whose read fails here is
    ///      left unwatched, for the reason rescueSurplus gives. Entries come only from _record, which needs a listed
    ///      token, so the list grows only as the owner lists new stocks (at most 32 at once). An honest balanceOf
    ///      keeps the two passes near 11,000 gas per owed token, so even 1,000 tokens over the vault's life stay near
    ///      a quarter of a 40,000,000 gas block. The worst is a token that spends nearly all of BALANCE_READ_GAS on
    ///      both reads and still answers, about 205,000 (one that fails is read once), so 32 such tokens at once
    ///      cost about 6,600,000, a sixth of that block. Only rescueSurplus loops.
    function _otherOwedBalances(address token)
        private
        view
        returns (uint256[] memory balances, bool[] memory watched)
    {
        uint256 count = _giftedTokens.length;
        balances = new uint256[](count);
        watched = new bool[](count);
        for (uint256 i = 0; i < count; ++i) {
            address owedToken = _giftedTokens[i];
            if (owedToken != token && liabilities[owedToken] != 0) {
                (watched[i], balances[i]) = _readBalance(owedToken);
            }
        }
    }

    /// @dev V3-C8. Reverts Insolvent(t) when a rescue lowered the balance of a watched owed token `t`. A watched
    ///      token whose read fails now is skipped, as one that failed before was: a token that can break its own
    ///      reads can also lie in them, so no reading of it is evidence, and no gift in it can pay out while it stays
    ///      broken (every payout reads it the same way). _readBalance refuses a starved read with its own error
    ///      before reading, so the caller's gas limit can never make an honest token look broken and skip it.
    ///      Liabilities cannot change during a rescue, because the shared guard keeps every gift function out, so
    ///      the tokens watched before are exactly the ones that still need checking.
    function _requireOthersNotLowered(uint256[] memory before, bool[] memory watched) private view {
        uint256 count = before.length;
        for (uint256 i = 0; i < count; ++i) {
            if (!watched[i]) continue;
            address owedToken = _giftedTokens[i];
            (bool ok, uint256 balance) = _readBalance(owedToken);
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (ok && balance < before[i]) revert Insolvent(owedToken);
        }
    }

    /// @dev V3-C11. Malformed, wrong-length, high-s and unrecoverable signatures all count as "not signed by
    ///      `expected`". Only plain ECDSA keys can match; contract signatures and ERC-6492 wrappers are never
    ///      consulted.
    function _signedBy(bytes32 digest, bytes calldata signature, address expected) private pure returns (bool) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        return err == ECDSA.RecoverError.NoError && signer == expected;
    }

    /// @dev Whether a scheduled approver's time has come but storage has not caught up yet.
    function _changeDue() private view returns (bool) {
        return _pendingApprover != address(0) && block.timestamp >= _approverEffectiveAt;
    }

    /// @dev Makes a scheduled approver the current one once its time has come, so every later check starts from
    ///      the approver actually in effect, lifts any stop and starts a new approval epoch. The new epoch is what
    ///      keeps an approval inside the approver term it was signed in: without it, a key that comes back (A, then
    ///      B, then A again, or the stopped key rescheduled to lift its own stop) would revive every approval it
    ///      signed in its earlier term or during the stop (V3-C13, V3-C80). approvalEpoch() already counts this
    ///      from effectiveAt, so storage catching up here never changes what a signer was told. stopApprover
    ///      withdraws every change waiting when it lands, so a change found waiting during a stop was scheduled
    ///      after it, and the stop has lasted at least APPROVER_DELAY. Emits ApproverChanged once per change, here
    ///      and nowhere else.
    function _settleApprover() private {
        if (_changeDue()) {
            address previous = _approver;
            address current = _pendingApprover;
            bool stopLifted = _approverStopped;
            _approver = current;
            delete _pendingApprover;
            delete _approverEffectiveAt;
            _approverStopped = false;
            ++_approvalEpoch;
            emit ApproverChanged(previous, current, stopLifted);
        }
    }
}
