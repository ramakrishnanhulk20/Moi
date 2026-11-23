// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";

/// @title GiftVault
/// @notice Holds Coinbase stock tokens (B20 ASSET tokens on Base) for gifts. A personal gift has one slot and
///         is claimed by whoever holds its link; a community drop has up to 500 equal slots, one per approved
///         recipient. Every claim needs the claim key's signature and an approval from Moi's approver. A
///         personal gift can be declined back to its sender, a drop can be closed early by its sender, and
///         anything unclaimed goes back to the sender from expiry on. Nobody else, the owner included, can
///         move tokens that gifts owe.
/// @dev Rule numbers (C1 to C18) point to docs/security/threat-model.md section C. Amounts are raw token units;
///      share counts are read live from the token. The vault cannot be upgraded.
contract GiftVault is Ownable2Step, Pausable, ReentrancyGuardTransient, EIP712 {
    using SafeERC20 for IERC20;

    enum State {
        None,
        Open,
        Claimed,
        Declined,
        Closed,
        Refunded
    }

    struct CreateParams {
        address token;
        uint256 amountPerSlot;
        uint32 slots;
        address claimKey;
        uint64 opensAt;
        uint64 expiry;
        address gateToken;
        uint256 gateMin;
        bytes sealedNote;
    }

    struct Gift {
        address token;
        address sender;
        address claimKey;
        address gateToken;
        uint256 amountPerSlot;
        uint256 gateMin;
        uint64 opensAt;
        uint64 expiry;
        uint32 slots;
        uint32 claimed;
        State state;
        bytes sealedNote;
    }

    /// @notice EIP-712 type a claim key signs so that one sender may create a gift with it (C18).
    bytes32 public constant KEY_PROOF_TYPEHASH = keccak256("KeyProof(address sender)");
    /// @notice EIP-712 type a claim key signs to name the recipient of one slot (C15).
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(uint256 giftId,address recipient)");
    /// @notice EIP-712 type a claim key signs to send a personal gift back to its sender (C15).
    bytes32 public constant DECLINE_TYPEHASH = keccak256("Decline(uint256 giftId)");
    /// @notice EIP-712 type the approver signs to allow one recipient to claim before a deadline (C15, C17).
    bytes32 public constant APPROVAL_TYPEHASH = keccak256("Approval(uint256 giftId,address recipient,uint64 deadline)");

    /// @notice Most slots a drop may have (C7). Claims and payouts never loop over slots.
    uint32 public constant MAX_SLOTS = 500;
    /// @notice Shortest claim window, from the later of creation and the open time, to expiry (C7).
    uint64 public constant MIN_CLAIM_WINDOW = 1 hours;
    /// @notice Furthest a gift's expiry may be from its creation (C7).
    uint64 public constant MAX_LIFETIME = 90 days;
    /// @notice Furthest ahead of the current block an approval deadline may be (C17).
    uint64 public constant MAX_APPROVAL_WINDOW = 10 minutes;
    /// @notice Time between the owner scheduling a new approver and it taking effect (C6).
    uint64 public constant APPROVER_DELAY = 48 hours;
    /// @notice Longest sealed note, in bytes (C7).
    uint256 public constant MAX_NOTE_BYTES = 512;
    /// @notice Gas given to the holder gate token's balanceOf (C12).
    uint256 public constant GATE_GAS = 50_000;
    /// @notice Most tokens the list can hold at once.
    /// @dev Delisting searches the list, so the worst case is 32 cold storage reads, about 70,000 gas.
    ///      That is under 0.2 percent of Base's 40,000,000 gas block limit (read at block 57,660,432),
    ///      so list edits and listedTokens() can never approach a block's capacity.
    uint256 public constant MAX_TOKENS = 32;

    /// @dev The EVM forwards at most 63/64 of the gas left (EIP-150), so the gate gets its full GATE_GAS only
    ///      when the caller holds GATE_GAS plus a 64th of it, plus the cost of the call itself (a cold account
    ///      read is 2,600) and the few instructions before it. 5,000 covers that with room to spare.
    uint256 private constant GATE_GAS_FLOOR = GATE_GAS + GATE_GAS / 63 + 5_000;

    /// @notice Unix time in seconds after which no gift may expire (C7). Set once at deployment.
    uint64 public immutable serviceEnd;

    /// @notice The id the next gift will get. Starts at 1, so id 0 never exists.
    uint256 public nextGiftId = 1;
    /// @notice Whether a claim key address has ever been used by a gift (C7).
    mapping(address key => bool) public claimKeyUsed;
    /// @notice Whether new gifts may use a token (C13). Only createGift reads it.
    mapping(address token => bool) public isListed;
    /// @notice What open gifts owe per token, in raw token units (C1).
    mapping(address token => uint256) public liabilities;

    address private _approver;
    address private _pendingApprover;
    uint64 private _pendingApproverAt;
    mapping(uint256 giftId => Gift) private _gifts;
    mapping(uint256 giftId => mapping(address recipient => bool)) private _claimed;
    address[] private _listedTokens;

    /// @notice A gift or drop was funded. The vault received exactly amountPerSlot * slots raw units.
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
    /// @notice One slot was paid to the recipient both signatures named. `submitter` sent the transaction.
    event GiftClaimed(
        uint256 indexed giftId, address indexed recipient, address submitter, uint256 amount, uint32 claimedSoFar
    );
    /// @notice A personal gift went back to its sender at the claim key holder's request.
    event GiftDeclined(uint256 indexed giftId, address indexed sender, uint256 amount);
    /// @notice A drop's sender took back its unclaimed slots.
    event DropClosed(uint256 indexed giftId, address indexed sender, uint256 amount, uint32 unclaimedSlots);
    /// @notice An expired gift's unclaimed slots went back to its sender.
    event GiftRefunded(uint256 indexed giftId, address indexed sender, uint256 amount, uint32 unclaimedSlots);
    /// @notice A token was added to or removed from the list new gifts may use.
    event TokenListed(address indexed token, bool listed);
    /// @notice `next` becomes the approver at `effectiveAt`. At deployment `current` is zero and `next` is the
    ///         first approver, in effect at once.
    event ApproverScheduled(address indexed current, address indexed next, uint64 effectiveAt);
    /// @notice A scheduled approver change was withdrawn before it took effect.
    event ApproverChangeCancelled(address indexed cancelled);
    /// @notice Tokens above what open gifts owe were sent out.
    event SurplusRescued(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error ServiceEndInPast();
    error TokenNotListed();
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
    error TransfersPaused();
    error VaultNotAuthorized();
    error BadKeyProof();
    error AmountMismatch();
    error GiftNotOpen();
    error NotOpenYet();
    error GiftExpired();
    error GiftNotExpired();
    error BadRecipient();
    error AlreadyClaimed();
    error BadKeySignature();
    error ApprovalExpired();
    error ApprovalWindowTooLong();
    error BadApproval();
    error GateGasTooLow();
    error GateNotMet();
    error SenderNotAllowed();
    error TransferFailed();
    error NotSender();
    error NotADrop();
    error NotPersonalGift();
    error NotAssetB20();
    error TooManyTokens();
    error NoApproverChange();
    error NothingToRescue();
    error RenounceDisabled();

    /// @notice Deploys the vault with its owner, first approver, service end date and starting token list.
    /// @param initialOwner Holder of the admin powers. Reverts OwnableInvalidOwner if zero.
    /// @param initialApprover The first key whose signature claims need. Reverts ZeroAddress if zero (C11).
    /// @param serviceEnd_ Unix time in seconds no gift may expire after. Reverts ServiceEndInPast unless it is
    ///        later than the deployment block (C7).
    /// @param initialTokens Tokens to list, under the same rules as setTokenListed (NotAssetB20, TooManyTokens).
    /// @dev Emits OwnershipTransferred, ApproverScheduled(0, initialApprover, now) and one TokenListed per
    ///      newly listed token.
    constructor(address initialOwner, address initialApprover, uint64 serviceEnd_, address[] memory initialTokens)
        Ownable(initialOwner)
        EIP712("Moi", "2")
    {
        if (initialApprover == address(0)) revert ZeroAddress();
        if (serviceEnd_ <= block.timestamp) revert ServiceEndInPast();
        serviceEnd = serviceEnd_;
        _approver = initialApprover;
        // forge-lint: disable-next-line(unsafe-typecast)
        emit ApproverScheduled(address(0), initialApprover, uint64(block.timestamp));
        for (uint256 i = 0; i < initialTokens.length; ++i) {
            _setTokenListed(initialTokens[i], true);
        }
    }

    /// @notice Funds a personal gift (slots = 1) or a drop (slots up to 500) from the caller's tokens.
    /// @param p The gift: a listed token, raw units per slot, the slot count, the one-time claim key's address,
    ///        the open time (0 for now), the expiry, an optional holder gate (token and minimum balance, or both
    ///        zero) and the sealed note, kept on chain.
    /// @param keyProof A 65-byte signature by p.claimKey over keyProofDigest(caller).
    /// @return giftId The new gift's id. Ids start at 1.
    /// @dev The caller must have approved this vault for amountPerSlot * slots. Reverts EnforcedPause,
    ///      TokenNotListed, ZeroAmount, BadSlotCount, AmountTooLarge, ZeroClaimKey, ClaimKeyAlreadyUsed,
    ///      OpensAtNotBeforeExpiry, ClaimWindowTooShort, LifetimeTooLong, ExpiryAfterServiceEnd, NoteTooLong,
    ///      BadGate (C7); TransfersPaused or VaultNotAuthorized when the token would freeze the gift at birth,
    ///      read live and failing closed (C8); BadKeyProof (C18); AmountMismatch unless the vault's balance grew
    ///      by exactly the total (C4); or the token's own transfer error. A millisecond expiry fails
    ///      LifetimeTooLong. The record and event come before the pull, and any failure undoes both (C3).
    ///      Emits GiftCreated (C14).
    function createGift(CreateParams calldata p, bytes calldata keyProof)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 giftId)
    {
        uint256 total = _checkCreate(p);
        // C18: binding the caller makes a proof copied out of a pending transaction useless to anyone else,
        // so nobody can front-run createGift to burn the sender's claim key.
        if (!_signedBy(keyProofDigest(msg.sender), keyProof, p.claimKey)) revert BadKeyProof();

        giftId = _record(p, total);

        uint256 balanceBefore = IERC20(p.token).balanceOf(address(this));
        IERC20(p.token).safeTransferFrom(msg.sender, address(this), total);
        uint256 balanceAfter = IERC20(p.token).balanceOf(address(this));
        if (balanceAfter < balanceBefore || balanceAfter - balanceBefore != total) revert AmountMismatch();
    }

    /// @notice Pays one slot of an open gift to `recipient`. Anyone may submit; the tokens go only where both
    ///         signatures say.
    /// @param giftId The gift to claim from.
    /// @param recipient The address that receives one slot. Bound into both signatures.
    /// @param keySignature A 65-byte signature by the gift's claim key over claimDigest(giftId, recipient).
    /// @param approvalDeadline Unix time in seconds the approval is good until, inclusive, at most
    ///        MAX_APPROVAL_WINDOW past the current block.
    /// @param approval A 65-byte signature by approver() over approvalDigest(giftId, recipient, approvalDeadline).
    /// @dev Reverts EnforcedPause; GiftNotOpen once every slot is taken or the gift ended (C3); NotOpenYet before
    ///      the open time; GiftExpired from expiry on; BadRecipient for zero, this vault, the token or any live
    ///      B20 token (C9); AlreadyClaimed when this recipient already took a slot (C2); BadKeySignature or
    ///      BadApproval for a signature that is malformed, high-s, of another type or by another key (C15,
    ///      C16); ApprovalExpired or ApprovalWindowTooLong (C17); GateGasTooLow or GateNotMet for the holder gate
    ///      (C12); SenderNotAllowed when the original sender fails the token's live sender policy (C10);
    ///      TransferFailed or the token's own transfer error, which revert the whole claim (C3).
    ///      Replay protection keys on (gift, recipient), never on signature bytes (C2). The record is written
    ///      before the transfer (C3). Emits GiftClaimed and pays with the gift id as the memo (C14).
    function claim(
        uint256 giftId,
        address recipient,
        bytes calldata keySignature,
        uint64 approvalDeadline,
        bytes calldata approval
    ) external nonReentrant whenNotPaused {
        Gift storage gift = _gifts[giftId];
        _checkClaim(gift, giftId, recipient, keySignature, approvalDeadline, approval);

        address token = gift.token;
        uint256 amount = gift.amountPerSlot;
        uint32 claimedSoFar = gift.claimed + 1;
        _claimed[giftId][recipient] = true;
        gift.claimed = claimedSoFar;
        if (claimedSoFar == gift.slots) gift.state = State.Claimed;
        liabilities[token] -= amount;
        // The only calls before this point are static (signature recovery, policy, factory and gate reads),
        // which cannot change any state.
        // forge-lint: disable-next-line(reentrancy-events)
        emit GiftClaimed(giftId, recipient, msg.sender, amount, claimedSoFar);
        _pay(token, recipient, amount, giftId);
    }

    /// @notice Sends an open personal gift back to its sender. Anyone may submit it with the claim key's
    ///         signature.
    /// @param giftId The personal gift to decline.
    /// @param keySignature A 65-byte signature by the gift's claim key over declineDigest(giftId).
    /// @dev Not pausable, needs no approval and never reads the token list, because it only returns tokens to
    ///      the sender (C5). Reverts GiftNotOpen (C3), NotPersonalGift for a drop (C11), BadKeySignature (C15,
    ///      C16), TransferFailed or the token's own transfer error (C3). Emits GiftDeclined and pays with the
    ///      gift id as the memo (C14).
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
        _pay(token, sender, amount, giftId);
    }

    /// @notice Lets a drop's sender take back every unclaimed slot and end the drop.
    /// @param giftId The drop to close.
    /// @dev Not pausable and never reads the token list (C5). Reverts NotSender unless the caller is the stored
    ///      sender, NotADrop for a personal gift (C11), GiftNotOpen (C3), TransferFailed or the token's own
    ///      transfer error (C3). Pays (slots - claimed) * amountPerSlot, so claimed slots are never paid twice
    ///      (C1). Emits DropClosed and pays with the gift id as the memo (C14).
    function close(uint256 giftId) external nonReentrant {
        Gift storage gift = _gifts[giftId];
        if (msg.sender != gift.sender) revert NotSender();
        if (gift.slots < 2) revert NotADrop();
        if (gift.state != State.Open) revert GiftNotOpen();

        address token = gift.token;
        uint32 unclaimed = gift.slots - gift.claimed;
        uint256 amount = uint256(unclaimed) * gift.amountPerSlot;
        gift.state = State.Closed;
        liabilities[token] -= amount;
        emit DropClosed(giftId, msg.sender, amount, unclaimed);
        _pay(token, msg.sender, amount, giftId);
    }

    /// @notice Returns everything unclaimed in an expired gift to its sender. Anyone may call.
    /// @param giftId The gift to refund.
    /// @dev Not pausable and never reads the token list (C5). Reverts GiftNotOpen (C3), GiftNotExpired before
    ///      expiry, TransferFailed or the token's own transfer error (C3). Pays (slots - claimed) * amountPerSlot
    ///      (C1). Emits GiftRefunded and pays with the gift id as the memo (C14).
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
        _pay(token, sender, amount, giftId);
    }

    /// @notice The EIP-712 digest a claim key signs so that `sender` may create a gift with it.
    /// @param sender The address that will call createGift.
    /// @return The digest to sign, passed to createGift as keyProof.
    /// @dev Domain is name "Moi", version "2", the current chain id and this vault (C15, C18).
    function keyProofDigest(address sender) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(KEY_PROOF_TYPEHASH, sender)));
    }

    /// @notice The EIP-712 digest a claim key signs to release one slot of `giftId` to `recipient`.
    /// @param giftId The gift being claimed.
    /// @param recipient The address that will receive the slot.
    /// @return The digest to sign with the gift's claim key.
    /// @dev Same domain as keyProofDigest; the domain is rebuilt if the chain id changes (C15).
    function claimDigest(uint256 giftId, address recipient) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, giftId, recipient)));
    }

    /// @notice The EIP-712 digest a claim key signs to send personal gift `giftId` back to its sender.
    /// @param giftId The gift being declined.
    /// @return The digest to sign with the gift's claim key.
    /// @dev Same domain as keyProofDigest (C15).
    function declineDigest(uint256 giftId) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(DECLINE_TYPEHASH, giftId)));
    }

    /// @notice The EIP-712 digest the approver signs to let `recipient` claim one slot of `giftId` until
    ///         `deadline`.
    /// @param giftId The gift being claimed.
    /// @param recipient The address that will receive the slot.
    /// @param deadline Unix time in seconds the approval is good until, inclusive.
    /// @return The digest to sign with the approver key.
    /// @dev Same domain as keyProofDigest (C15, C17).
    function approvalDigest(uint256 giftId, address recipient, uint64 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(APPROVAL_TYPEHASH, giftId, recipient, deadline)));
    }

    /// @notice Returns a gift record. An id that was never created returns an empty record with state None.
    /// @param giftId The gift to read.
    /// @return The stored gift, sealed note included.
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

    /// @notice Whether `recipient` has already been paid a slot of `giftId` (C2).
    /// @param giftId The gift to read.
    /// @param recipient The address to check.
    /// @return True once claim paid this recipient for this gift.
    function hasClaimed(uint256 giftId, address recipient) external view returns (bool) {
        return _claimed[giftId][recipient];
    }

    /// @notice The share count one slot stands for today, from the token's own multiplier after splits and
    ///         dividends. Raw amounts never change; this number can (C1).
    /// @param giftId The gift to read.
    /// @return The token's toUIAmount(amountPerSlot). Zero for an id that was never created.
    /// @dev Reverts only if the token's own toUIAmount reverts.
    function giftSharesPerSlot(uint256 giftId) external view returns (uint256) {
        Gift storage gift = _gifts[giftId];
        if (gift.state == State.None) return 0;
        return IB20Asset(gift.token).toUIAmount(gift.amountPerSlot);
    }

    /// @notice Whether the token's live sender policy accepts the gift's original sender, the same check claim
    ///         runs (C10).
    /// @param giftId The gift whose sender to check.
    /// @return True only if claim's sender check would pass at this block. False for an id that was never
    ///         created and for any read that fails or returns something other than one 32-byte word.
    /// @dev Never reverts.
    function senderAllowed(uint256 giftId) external view returns (bool) {
        Gift storage gift = _gifts[giftId];
        if (gift.state == State.None) return false;
        return _authorized(gift.token, B20Constants.TRANSFER_SENDER_POLICY, gift.sender);
    }

    /// @notice The approver whose signature claims need at this block (C6, C17).
    /// @return The scheduled approver once its effective time has passed, otherwise the current one. Never zero.
    function approver() public view returns (address) {
        address pending = _pendingApprover;
        if (pending != address(0) && block.timestamp >= _pendingApproverAt) return pending;
        return _approver;
    }

    /// @notice The approver change waiting to take effect, if any (C6).
    /// @return The scheduled approver, or zero when none is waiting.
    /// @return effectiveAt When it takes effect, or zero when none is waiting.
    function pendingApprover() external view returns (address, uint64 effectiveAt) {
        address pending = _pendingApprover;
        if (pending == address(0) || block.timestamp >= _pendingApproverAt) return (address(0), 0);
        return (pending, _pendingApproverAt);
    }

    /// @notice Returns every listed token.
    /// @return The listed token addresses, in list order.
    function listedTokens() external view returns (address[] memory) {
        return _listedTokens;
    }

    /// @notice Adds `token` to or removes it from the list of tokens new gifts may use (C13).
    /// @param token The token to list or delist.
    /// @param listed True to list, false to delist.
    /// @dev Only the owner. Listing reverts NotAssetB20 unless Base's B20 factory says the address has the B20
    ///      shape and has been created, and its address byte 10 marks the ASSET variant; TooManyTokens past
    ///      MAX_TOKENS. Setting a token to the state it already has is a no-op with no event. Claim, decline,
    ///      close and refund never read the list, so delisting cannot block an existing gift (C5). Emits
    ///      TokenListed when the list changes.
    function setTokenListed(address token, bool listed) external nonReentrant onlyOwner {
        _setTokenListed(token, listed);
    }

    /// @notice Schedules `newApprover` to replace the approver APPROVER_DELAY from now, so drop senders can
    ///         close first if they object (C6).
    /// @param newApprover The next approver.
    /// @dev Only the owner. Reverts ZeroAddress (C11). A change already in effect is settled first; scheduling
    ///      again replaces a waiting change and restarts the clock. Every approval signed by the old approver
    ///      stops working once the new one takes effect (C17). Emits ApproverScheduled.
    function scheduleApprover(address newApprover) external nonReentrant onlyOwner {
        if (newApprover == address(0)) revert ZeroAddress();
        _settleApprover();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 effectiveAt = uint64(block.timestamp) + APPROVER_DELAY;
        _pendingApprover = newApprover;
        _pendingApproverAt = effectiveAt;
        emit ApproverScheduled(_approver, newApprover, effectiveAt);
    }

    /// @notice Withdraws the approver change that is still waiting (C6).
    /// @dev Only the owner. Reverts NoApproverChange when nothing is waiting, including when the change has
    ///      already taken effect, so cancelling can never swap the approver back without the delay.
    ///      Emits ApproverChangeCancelled.
    function cancelApproverChange() external nonReentrant onlyOwner {
        _settleApprover();
        address cancelled = _pendingApprover;
        if (cancelled == address(0)) revert NoApproverChange();
        delete _pendingApprover;
        delete _pendingApproverAt;
        emit ApproverChangeCancelled(cancelled);
    }

    /// @notice Stops new gifts and claims at once. Decline, close and refund keep working (C5, C6).
    /// @dev Only the owner. Reverts EnforcedPause if already paused. Emits Paused.
    function pause() external nonReentrant onlyOwner {
        _pause();
    }

    /// @notice Resumes new gifts and claims.
    /// @dev Only the owner. Reverts ExpectedPause if not paused. Emits Unpaused.
    function unpause() external nonReentrant onlyOwner {
        _unpause();
    }

    /// @notice Sends `to` only the tokens held above what open gifts owe, such as tokens sent here by mistake.
    /// @param token The token to rescue. Any ERC-20, listed or not.
    /// @param to Where the surplus goes.
    /// @dev Only the owner. Reverts ZeroAddress for a zero token or recipient, NothingToRescue when the balance
    ///      is at or below liabilities (so a vault left short by a seizure pays nothing), or the token's own
    ///      transfer error. C1, C5: the amount is balanceOf(vault) minus liabilities[token]. Emits SurplusRescued.
    function rescueSurplus(address token, address to) external nonReentrant onlyOwner {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 owed = liabilities[token];
        if (balance <= owed) revert NothingToRescue();
        uint256 surplus = balance - owed;
        emit SurplusRescued(token, to, surplus);
        IERC20(token).safeTransfer(to, surplus);
    }

    /// @notice Always reverts RenounceDisabled. Ownership moves only through the two-step transfer (C5).
    /// @dev An owner-less vault left paused could never unpause, which would freeze every claim.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    /// @dev C7 in full, then C8. Returns amountPerSlot * slots.
    function _checkCreate(CreateParams calldata p) private view returns (uint256 total) {
        if (!isListed[p.token]) revert TokenNotListed();
        if (p.amountPerSlot == 0) revert ZeroAmount();
        if (p.slots == 0 || p.slots > MAX_SLOTS) revert BadSlotCount();
        if (p.amountPerSlot > type(uint256).max / p.slots) revert AmountTooLarge();
        if (p.claimKey == address(0)) revert ZeroClaimKey();
        if (claimKeyUsed[p.claimKey]) revert ClaimKeyAlreadyUsed();
        if (p.opensAt != 0 && p.opensAt >= p.expiry) revert OpensAtNotBeforeExpiry();
        // Widened to uint256 so an open time near type(uint64).max cannot overflow the sum.
        uint256 claimStart = p.opensAt > block.timestamp ? p.opensAt : block.timestamp;
        if (p.expiry < claimStart + MIN_CLAIM_WINDOW) revert ClaimWindowTooShort();
        if (p.expiry > block.timestamp + MAX_LIFETIME) revert LifetimeTooLong();
        if (p.expiry > serviceEnd) revert ExpiryAfterServiceEnd();
        if (p.sealedNote.length > MAX_NOTE_BYTES) revert NoteTooLong();
        if (p.gateToken == address(0) ? p.gateMin != 0 : p.gateMin == 0) revert BadGate();

        // C8: the token checks these same three scopes on every transfer the vault makes. A gift created while
        // any of them refuses the vault could never be claimed, declined, closed or refunded.
        if (!_transfersOpen(p.token)) revert TransfersPaused();
        if (
            !_authorized(p.token, B20Constants.TRANSFER_SENDER_POLICY, address(this))
                || !_authorized(p.token, B20Constants.TRANSFER_RECEIVER_POLICY, address(this))
                || !_authorized(p.token, B20Constants.TRANSFER_EXECUTOR_POLICY, address(this))
        ) {
            revert VaultNotAuthorized();
        }
        return p.amountPerSlot * p.slots;
    }

    /// @dev Writes the gift and adds it to liabilities before the pull, so nothing changes after the external
    ///      call. The only calls before this point are static reads, which cannot change state.
    function _record(CreateParams calldata p, uint256 total) private returns (uint256 giftId) {
        claimKeyUsed[p.claimKey] = true;
        giftId = nextGiftId++;
        Gift storage gift = _gifts[giftId];
        gift.token = p.token;
        gift.sender = msg.sender;
        gift.claimKey = p.claimKey;
        gift.gateToken = p.gateToken;
        gift.amountPerSlot = p.amountPerSlot;
        gift.gateMin = p.gateMin;
        gift.opensAt = p.opensAt;
        gift.expiry = p.expiry;
        gift.slots = p.slots;
        gift.state = State.Open;
        gift.sealedNote = p.sealedNote;
        liabilities[p.token] += total;
        // forge-lint: disable-start(reentrancy-events)
        emit GiftCreated(
            giftId,
            p.token,
            msg.sender,
            p.claimKey,
            p.amountPerSlot,
            p.slots,
            p.opensAt,
            p.expiry,
            p.gateToken,
            p.gateMin
        );
        // forge-lint: disable-end(reentrancy-events)
    }

    /// @dev Every check claim makes, in order, before any state changes.
    function _checkClaim(
        Gift storage gift,
        uint256 giftId,
        address recipient,
        bytes calldata keySignature,
        uint64 approvalDeadline,
        bytes calldata approval
    ) private view {
        // Open always means claimed < slots; the second test keeps a slot count bug from ever paying extra.
        if (gift.state != State.Open || gift.claimed >= gift.slots) revert GiftNotOpen();
        if (block.timestamp < gift.opensAt) revert NotOpenYet();
        if (block.timestamp >= gift.expiry) revert GiftExpired();
        address token = gift.token;
        if (recipient == address(0) || recipient == address(this) || recipient == token || _isLiveB20(recipient)) {
            revert BadRecipient();
        }
        if (_claimed[giftId][recipient]) revert AlreadyClaimed();
        if (!_signedBy(claimDigest(giftId, recipient), keySignature, gift.claimKey)) revert BadKeySignature();
        if (approvalDeadline < block.timestamp) revert ApprovalExpired();
        if (approvalDeadline > block.timestamp + MAX_APPROVAL_WINDOW) revert ApprovalWindowTooLong();
        if (!_signedBy(approvalDigest(giftId, recipient, approvalDeadline), approval, approver())) {
            revert BadApproval();
        }
        address gateToken = gift.gateToken;
        if (gateToken != address(0) && !_holdsGate(gateToken, recipient, gift.gateMin)) revert GateNotMet();
        if (!_authorized(token, B20Constants.TRANSFER_SENDER_POLICY, gift.sender)) revert SenderNotAllowed();
    }

    /// @dev C14: every gift payout carries the gift id as the token's memo. B20 tokens have no receive hooks.
    function _pay(address token, address to, uint256 amount, uint256 giftId) private {
        if (!IB20(token).transferWithMemo(to, amount, bytes32(giftId))) revert TransferFailed();
    }

    function _setTokenListed(address token, bool listed) private {
        if (isListed[token] == listed) return;
        if (listed) {
            // The constructor lists its starting tokens in a loop, and one bad token must fail the deploy.
            // forge-lint: disable-start(require-revert-in-loop)
            if (!_isAssetB20(token)) revert NotAssetB20();
            if (_listedTokens.length >= MAX_TOKENS) revert TooManyTokens();
            // forge-lint: disable-end(require-revert-in-loop)
            _listedTokens.push(token);
        } else {
            uint256 lastIndex = _listedTokens.length - 1;
            for (uint256 i = 0; i < lastIndex; ++i) {
                if (_listedTokens[i] == token) {
                    _listedTokens[i] = _listedTokens[lastIndex];
                    break;
                }
            }
            _listedTokens.pop();
        }
        isListed[token] = listed;
        // The only calls before this point are the factory's static reads, which cannot change state.
        // forge-lint: disable-next-line(reentrancy-events)
        emit TokenListed(token, listed);
    }

    /// @dev C13. isB20 is only an address-shape check, so isB20Initialized confirms the factory created the
    ///      token, and byte 10 of the address names the variant (token-types section 3). All three answers come
    ///      from Base's own factory, not from a list we keep. Which company issued the token is the owner's
    ///      call. The constructor reaches this in its listing loop, at most MAX_TOKENS times.
    function _isAssetB20(address token) private view returns (bool) {
        if (bytes20(token)[10] != bytes1(uint8(IB20Factory.B20Variant.ASSET))) return false;
        (bool ok, uint256 shaped) = _readWord(
            StdPrecompiles.B20_FACTORY_ADDRESS, abi.encodeCall(IB20Factory.isB20, (token)), gasleft()
        );
        if (!ok || shaped != 1) return false;
        uint256 created;
        (ok, created) = _readWord(
            StdPrecompiles.B20_FACTORY_ADDRESS, abi.encodeCall(IB20Factory.isB20Initialized, (token)), gasleft()
        );
        return ok && created == 1;
    }

    /// @dev C9. A send to another live B20 token succeeds on chain and strands the stock there, since a token
    ///      cannot send its own balance. The prefix alone would also catch ordinary accounts, so the factory's
    ///      liveness answer decides. Fails closed: an unreadable answer counts as a live token.
    function _isLiveB20(address account) private view returns (bool) {
        (bool ok, uint256 created) = _readWord(
            StdPrecompiles.B20_FACTORY_ADDRESS, abi.encodeCall(IB20Factory.isB20Initialized, (account)), gasleft()
        );
        return !ok || created != 0;
    }

    /// @dev C8, fail closed: true only when the token answers exactly "not paused" for TRANSFER.
    function _transfersOpen(address token) private view returns (bool) {
        (bool ok, uint256 paused) =
            _readWord(token, abi.encodeCall(IB20.isPaused, (IB20.PausableFeature.TRANSFER)), gasleft());
        return ok && paused == 0;
    }

    /// @dev C8, C10, fail closed. The policy id is read from the token on every call and the Policy Registry
    ///      answers for it, which covers any list type, composites and inverted ids. True only when both reads
    ///      return one well-formed word and the answer is exactly true. It never reverts.
    function _authorized(address token, bytes32 scope, address account) private view returns (bool) {
        (bool ok, uint256 policy) = _readWord(token, abi.encodeCall(IB20.policyId, (scope)), gasleft());
        if (!ok || policy > type(uint64).max) return false;
        uint256 answer;
        (ok, answer) = _readWord(
            StdPrecompiles.POLICY_REGISTRY_ADDRESS,
            // forge-lint: disable-next-line(unsafe-typecast)
            abi.encodeCall(IPolicyRegistry.isAuthorized, (uint64(policy), account)),
            gasleft()
        );
        return ok && answer == 1;
    }

    /// @dev C12. The gate token is any contract the sender named. It runs under a static call, so it cannot
    ///      change state, re-enter a vault function that writes, or move tokens, and it gets exactly GATE_GAS.
    ///      Only a 32-byte answer counts; a revert, a wrong length or running out of gas reads as "does not
    ///      hold". A caller that leaves too little gas is refused with its own error, so a starved gate is never
    ///      reported as "does not hold".
    function _holdsGate(address gateToken, address account, uint256 minimum) private view returns (bool) {
        bytes memory query = abi.encodeCall(IB20.balanceOf, (account));
        if (gasleft() < GATE_GAS_FLOOR) revert GateGasTooLow();
        (bool ok, uint256 balance) = _readWord(gateToken, query, GATE_GAS);
        return ok && balance >= minimum;
    }

    /// @dev One static call that copies at most 32 bytes back, so an oversized answer cannot cost the caller
    ///      memory. `ok` is true only when the call succeeded and returned exactly 32 bytes. A target with no
    ///      code returns nothing and so reads as not ok. Never reverts.
    function _readWord(address target, bytes memory data, uint256 gasLimit)
        private
        view
        returns (bool ok, uint256 word)
    {
        assembly ("memory-safe") {
            let success := staticcall(gasLimit, target, add(data, 0x20), mload(data), 0x00, 0x20)
            ok := and(success, eq(returndatasize(), 0x20))
            word := mload(0x00)
        }
    }

    /// @dev C16. Malformed, wrong-length, high-s and unrecoverable signatures all count as "not signed by
    ///      `expected`". Only plain ECDSA keys can match; contract signatures are never consulted.
    function _signedBy(bytes32 digest, bytes calldata signature, address expected) private pure returns (bool) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        return err == ECDSA.RecoverError.NoError && signer == expected;
    }

    /// @dev Makes a scheduled approver the current one once its time has come, so a later schedule or cancel
    ///      starts from the approver actually in effect.
    function _settleApprover() private {
        address pending = _pendingApprover;
        if (pending != address(0) && block.timestamp >= _pendingApproverAt) {
            _approver = pending;
            delete _pendingApprover;
            delete _pendingApproverAt;
        }
    }
}
