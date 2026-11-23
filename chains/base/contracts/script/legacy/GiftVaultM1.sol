// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";

/// @title GiftVault
/// @notice Holds a gifted Coinbase stock token (a B20 ASSET token on Base) until the holder of the gift
///         link claims it with Moi's approval, or anyone returns it to the sender from expiry on.
///         No one else, the owner and the approver included, can move a gift.
/// @dev Threat model references (C1 to C15) point to docs/security/threat-model.md section C.
///      Amounts are raw token units (8 decimals for stock tokens). Shares are read live from the token.
contract GiftVault is Ownable2Step, Pausable, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    enum State {
        None,
        Open,
        Claimed,
        Refunded
    }

    struct Gift {
        address token;
        address sender;
        address claimKey;
        uint64 expiry;
        State state;
        uint256 amount;
    }

    /// @notice EIP-712 type hash of the message a gift's claim key signs to name the recipient.
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(uint256 giftId,address recipient)");
    /// @notice EIP-712 type hash of the message the approver signs to allow one claim before a deadline.
    bytes32 public constant APPROVAL_TYPEHASH = keccak256("Approval(uint256 giftId,address recipient,uint64 deadline)");
    /// @notice EIP-712 type hash of the message a claim key signs to let one sender create a gift with it.
    bytes32 public constant REGISTER_TYPEHASH = keccak256("RegisterGift(address sender)");
    /// @notice Shortest allowed gift lifetime from creation to expiry.
    uint64 public constant MIN_LIFETIME = 1 hours;
    /// @notice Longest allowed gift lifetime from creation to expiry.
    uint64 public constant MAX_LIFETIME = 90 days;
    /// @notice Furthest ahead of the current block an approval deadline may be.
    uint64 public constant MAX_APPROVAL_WINDOW = 15 minutes;
    /// @notice Most tokens the list can hold at once.
    /// @dev Delisting searches the list, so the worst case is 32 cold storage reads, about 70,000 gas.
    ///      That is under 0.2 percent of Base's 40,000,000 gas block limit (read at block 57,645,274),
    ///      so list edits and listedTokens() can never approach a block's capacity.
    uint256 public constant MAX_TOKENS = 32;

    /// @notice The key whose signature every claim needs next to the claim key's.
    address public approver;
    /// @notice The id the next gift will get. Starts at 1, so id 0 never exists.
    uint256 public nextGiftId = 1;
    /// @notice Whether a claim key address has ever been used by a gift.
    mapping(address => bool) public claimKeyUsed;
    /// @notice Whether new gifts may use a token.
    mapping(address => bool) public isListed;
    /// @notice Sum of open gift amounts per token, in raw token units.
    mapping(address => uint256) public liabilities;

    mapping(uint256 => Gift) private _gifts;
    address[] private _listedTokens;

    /// @notice A gift was locked. `amount` is exactly what the vault received, in raw token units.
    event GiftCreated(
        uint256 indexed giftId,
        address indexed token,
        address indexed sender,
        address claimKey,
        uint256 amount,
        uint64 expiry
    );
    /// @notice A gift was paid to the recipient both signatures named. `submitter` sent the transaction.
    event GiftClaimed(uint256 indexed giftId, address indexed recipient, address submitter, uint256 amount);
    /// @notice An expired gift went back to its sender.
    event GiftRefunded(uint256 indexed giftId, address indexed sender, uint256 amount);
    /// @notice A token was added to or removed from the list new gifts may use.
    event TokenListed(address indexed token, bool listed);
    /// @notice The key whose signature claims need changed.
    event ApproverSet(address indexed previousApprover, address indexed newApprover);
    /// @notice Tokens above what open gifts owe were sent out.
    event SurplusRescued(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error TokenNotListed();
    error ZeroAmount();
    error ZeroClaimKey();
    error ClaimKeyAlreadyUsed();
    error ExpiryOutOfRange();
    error BadKeyProof();
    error AmountMismatch();
    error GiftNotOpen();
    error GiftExpired();
    error GiftNotExpired();
    error BadRecipient();
    error BadKeySignature();
    error ApprovalExpired();
    error ApprovalWindowTooLong();
    error BadApproval();
    error SenderNotAllowed();
    error TransferFailed();
    error NotAssetB20();
    error TooManyTokens();
    error NothingToRescue();
    error RenounceDisabled();

    /// @notice Deploys the vault with its owner, approver and starting token list.
    /// @param initialOwner Holder of the admin powers. Reverts OwnableInvalidOwner if zero.
    /// @param initialApprover The key whose signature claims need. Reverts ZeroAddress if zero.
    /// @param initialTokens Tokens to list, under the same rules as setTokenListed (NotAssetB20, TooManyTokens).
    /// @dev Emits OwnershipTransferred, ApproverSet and one TokenListed per newly listed token.
    constructor(address initialOwner, address initialApprover, address[] memory initialTokens)
        Ownable(initialOwner)
        EIP712("Moi", "1")
    {
        if (initialApprover == address(0)) revert ZeroAddress();
        approver = initialApprover;
        emit ApproverSet(address(0), initialApprover);
        for (uint256 i = 0; i < initialTokens.length; ++i) {
            _setTokenListed(initialTokens[i], true);
        }
    }

    /// @notice Locks `amount` of a listed `token` from the caller as a new gift that the holder of `claimKey`
    ///         can claim, with an approval, before `expiry`. From `expiry` on anyone can return it to the caller.
    /// @param token A listed token. The caller must have approved this vault for at least `amount`.
    /// @param amount Raw token units to pull from the caller. Must be above zero.
    /// @param claimKey The address of the one-time key carried in the gift link. Never reused.
    /// @param expiry Unix time in seconds, from now + MIN_LIFETIME to now + MAX_LIFETIME inclusive.
    /// @param keyProof A 65-byte signature by `claimKey` over registerDigest(caller).
    /// @return giftId The new gift's id. Ids start at 1.
    /// @dev Reverts EnforcedPause, TokenNotListed, ZeroAmount, ZeroClaimKey, ClaimKeyAlreadyUsed,
    ///      ExpiryOutOfRange, BadKeyProof, AmountMismatch, or the token's own transfer error.
    ///      C3: no keyless, shared-key, zero-amount or out-of-window gift; the window also rejects
    ///      milliseconds passed as seconds. C4: the vault's balance must grow by exactly `amount`.
    ///      C14: the proof binds the caller, so a copy of a pending createGift sent from another address
    ///      fails BadKeyProof and cannot burn the claim key before the real sender's call lands.
    ///      Emits GiftCreated.
    function createGift(address token, uint256 amount, address claimKey, uint64 expiry, bytes calldata keyProof)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 giftId)
    {
        if (!isListed[token]) revert TokenNotListed();
        if (amount == 0) revert ZeroAmount();
        if (claimKey == address(0)) revert ZeroClaimKey();
        if (claimKeyUsed[claimKey]) revert ClaimKeyAlreadyUsed();
        if (expiry < block.timestamp + MIN_LIFETIME || expiry > block.timestamp + MAX_LIFETIME) {
            revert ExpiryOutOfRange();
        }
        if (!_signedBy(registerDigest(msg.sender), keyProof, claimKey)) revert BadKeyProof();

        claimKeyUsed[claimKey] = true;
        giftId = nextGiftId++;
        Gift storage gift = _gifts[giftId];
        gift.token = token;
        gift.sender = msg.sender;
        gift.claimKey = claimKey;
        gift.expiry = expiry;
        gift.state = State.Open;
        gift.amount = amount;
        liabilities[token] += amount;
        // The only calls before this point are static (signature recovery), which cannot re-enter.
        // forge-lint: disable-next-line(reentrancy-events)
        emit GiftCreated(giftId, token, msg.sender, claimKey, amount, expiry);

        // The record and event come before the pull so nothing changes after the external call. If the
        // balance does not grow by exactly `amount`, the revert undoes the record and the event too.
        uint256 balanceBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 balanceAfter = IERC20(token).balanceOf(address(this));
        if (balanceAfter < balanceBefore || balanceAfter - balanceBefore != amount) revert AmountMismatch();
    }

    /// @notice Pays an open gift to `recipient`. Anyone may submit; the tokens can only go where both
    ///         signatures say.
    /// @param giftId The gift to claim.
    /// @param recipient The address that receives the tokens. Bound into both signatures.
    /// @param keySignature A 65-byte signature by the gift's claim key over claimDigest(giftId, recipient).
    /// @param approvalDeadline Unix time in seconds the approval is good until, inclusive. At most
    ///        MAX_APPROVAL_WINDOW ahead of the current block.
    /// @param approval A 65-byte signature by the current approver over
    ///        approvalDigest(giftId, recipient, approvalDeadline).
    /// @dev Reverts EnforcedPause, GiftNotOpen, GiftExpired, BadRecipient, BadKeySignature, ApprovalExpired,
    ///      ApprovalWindowTooLong, BadApproval, SenderNotAllowed, TransferFailed, or the token's own transfer
    ///      error (for example PolicyForbids for a blocked recipient).
    ///      C1: the gift is marked Claimed before the transfer, under a reentrancy guard, so it pays once.
    ///      C2: both digests bind this vault, the chain id at call time, the gift id and the recipient; the
    ///      approval also binds an unexpired deadline. C6: a failing transfer reverts the whole call, so the
    ///      gift stays Open and liabilities unchanged. C7: the original sender must still pass the token's
    ///      own sender policy. C8: works only strictly before expiry. C15: pays with the gift id as the
    ///      token's memo. Emits GiftClaimed.
    function claim(
        uint256 giftId,
        address recipient,
        bytes calldata keySignature,
        uint64 approvalDeadline,
        bytes calldata approval
    ) external nonReentrant whenNotPaused {
        Gift storage gift = _gifts[giftId];
        if (gift.state != State.Open) revert GiftNotOpen();
        if (block.timestamp >= gift.expiry) revert GiftExpired();
        address token = gift.token;
        if (recipient == address(0) || recipient == address(this) || recipient == token) revert BadRecipient();
        if (!_signedBy(claimDigest(giftId, recipient), keySignature, gift.claimKey)) revert BadKeySignature();
        if (approvalDeadline < block.timestamp) revert ApprovalExpired();
        if (approvalDeadline > block.timestamp + MAX_APPROVAL_WINDOW) revert ApprovalWindowTooLong();
        if (!_signedBy(approvalDigest(giftId, recipient, approvalDeadline), approval, approver)) {
            revert BadApproval();
        }
        if (!_senderAllowed(token, gift.sender)) revert SenderNotAllowed();

        uint256 amount = gift.amount;
        gift.state = State.Claimed;
        liabilities[token] -= amount;
        // The only calls before this point are static (signature recovery and the policy reads),
        // which cannot re-enter.
        // forge-lint: disable-next-line(reentrancy-events)
        emit GiftClaimed(giftId, recipient, msg.sender, amount);
        if (!IB20(token).transferWithMemo(recipient, amount, bytes32(giftId))) revert TransferFailed();
    }

    /// @notice Returns an expired, unclaimed gift to its stored sender. Anyone may call.
    /// @param giftId The gift to refund.
    /// @dev Not pausable and never reads the token list (C5, C12), so the owner can never hold a sender's
    ///      tokens hostage. Reverts GiftNotOpen, GiftNotExpired, or the token's own transfer error.
    ///      C1: the gift is marked Refunded before the transfer, under a reentrancy guard.
    ///      C6: a failing transfer reverts the whole call and the gift stays Open.
    ///      C8: works only at or after expiry. Emits GiftRefunded.
    function refund(uint256 giftId) external nonReentrant {
        Gift storage gift = _gifts[giftId];
        if (gift.state != State.Open) revert GiftNotOpen();
        if (block.timestamp < gift.expiry) revert GiftNotExpired();

        address token = gift.token;
        address sender = gift.sender;
        uint256 amount = gift.amount;
        gift.state = State.Refunded;
        liabilities[token] -= amount;
        emit GiftRefunded(giftId, sender, amount);
        IERC20(token).safeTransfer(sender, amount);
    }

    /// @notice The EIP-712 digest a claim key signs to release `giftId` to `recipient`.
    /// @param giftId The gift being claimed.
    /// @param recipient The address that will receive the tokens.
    /// @return The digest to sign with the gift's claim key.
    /// @dev Domain is name "Moi", version "1", the current chain id and this vault's address (C2).
    ///      The domain is rebuilt if the chain id changes, so a signature never crosses chains.
    function claimDigest(uint256 giftId, address recipient) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, giftId, recipient)));
    }

    /// @notice The EIP-712 digest the approver signs to allow `recipient` to claim `giftId` until `deadline`.
    /// @param giftId The gift being claimed.
    /// @param recipient The address that will receive the tokens.
    /// @param deadline Unix time in seconds the approval is good until, inclusive.
    /// @return The digest to sign with the approver key.
    /// @dev Same domain as claimDigest (C2).
    function approvalDigest(uint256 giftId, address recipient, uint64 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(APPROVAL_TYPEHASH, giftId, recipient, deadline)));
    }

    /// @notice The EIP-712 digest a claim key signs so that `sender` may create a gift with that key.
    /// @param sender The address that will call createGift.
    /// @return The digest to sign with the claim key, passed to createGift as keyProof.
    /// @dev Same domain as claimDigest, so a proof never crosses vaults or chains. Binding the sender is
    ///      what makes a proof copied out of a pending transaction useless to any other address (C14).
    function registerDigest(address sender) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(REGISTER_TYPEHASH, sender)));
    }

    /// @notice Returns a gift record. An id that was never created returns an empty record with state None.
    /// @param giftId The gift to read.
    /// @return The stored gift.
    function getGift(uint256 giftId) external view returns (Gift memory) {
        return _gifts[giftId];
    }

    /// @notice The share count a gift stands for today, from the token's own multiplier after splits and
    ///         dividends. Raw amounts never change; this number can.
    /// @param giftId The gift to read.
    /// @return The token's toUIAmount(amount), in the token's decimals. Zero for an id that was never created.
    /// @dev Reverts only if the token's own toUIAmount reverts.
    function giftShares(uint256 giftId) external view returns (uint256) {
        Gift storage gift = _gifts[giftId];
        if (gift.state == State.None) return 0;
        return IB20Asset(gift.token).toUIAmount(gift.amount);
    }

    /// @notice Whether the token's own sender policy accepts the gift's original sender right now, the same
    ///         check claim runs (C7).
    /// @param giftId The gift whose sender to check.
    /// @return True only if claim's sender check would pass at this moment. False for an id that was never
    ///         created.
    function senderAllowed(uint256 giftId) external view returns (bool) {
        Gift storage gift = _gifts[giftId];
        if (gift.state == State.None) return false;
        return _senderAllowed(gift.token, gift.sender);
    }

    /// @notice Returns every listed token.
    /// @return The listed token addresses, in list order.
    function listedTokens() external view returns (address[] memory) {
        return _listedTokens;
    }

    /// @notice Adds `token` to or removes it from the list of tokens new gifts may use.
    /// @param token The token to list or delist.
    /// @param listed True to list, false to delist.
    /// @dev Only the owner. Listing reverts NotAssetB20 unless Base's B20 factory recognises the token and
    ///      its address byte 10 marks the ASSET variant, and TooManyTokens past MAX_TOKENS (C12).
    ///      Setting a token to the state it already has is a no-op with no event. Claim and refund never
    ///      read the list, so delisting cannot block an existing gift. Emits TokenListed when the list changes.
    function setTokenListed(address token, bool listed) external onlyOwner {
        _setTokenListed(token, listed);
    }

    /// @notice Replaces the approver, the key whose signature every claim needs.
    /// @param newApprover The new approver address.
    /// @dev Only the owner. Reverts ZeroAddress. Without a claim-key signature the approver cannot claim
    ///      anything, and it has no other power. Emits ApproverSet.
    function setApprover(address newApprover) external onlyOwner {
        if (newApprover == address(0)) revert ZeroAddress();
        address previousApprover = approver;
        approver = newApprover;
        emit ApproverSet(previousApprover, newApprover);
    }

    /// @notice Stops new gifts and claims. Refunds keep working (C5).
    /// @dev Only the owner. Reverts EnforcedPause if already paused. Emits Paused.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resumes new gifts and claims.
    /// @dev Only the owner. Reverts ExpectedPause if not paused. Emits Unpaused.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Sends `to` only the tokens held above what open gifts owe, such as tokens sent here by mistake.
    /// @param token The token to rescue.
    /// @param to Where the surplus goes.
    /// @dev Only the owner. Reverts ZeroAddress for a zero token or recipient, NothingToRescue when the
    ///      balance does not exceed liabilities, or the token's own transfer error. C5: the amount is
    ///      balanceOf(vault) minus liabilities[token], so no open gift can be touched. Emits SurplusRescued.
    function rescueSurplus(address token, address to) external nonReentrant onlyOwner {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 owed = liabilities[token];
        if (balance <= owed) revert NothingToRescue();
        uint256 surplus = balance - owed;
        emit SurplusRescued(token, to, surplus);
        IERC20(token).safeTransfer(to, surplus);
    }

    /// @notice Always reverts RenounceDisabled. Ownership moves only through the two-step transfer.
    /// @dev C5: an owner-less vault left paused could never unpause, which would freeze every claim.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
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
        emit TokenListed(token, listed);
    }

    /// @dev The factory's isB20 reads the address prefix, and the docs put the variant in address byte 10
    ///      (token-types section 3). Both come from Base's own rules, not from a list we keep. It does not
    ///      check that the token was ever initialised, or which company issued it: the owner chooses that.
    ///      The constructor reaches this in its listing loop, at most MAX_TOKENS times.
    function _isAssetB20(address token) private view returns (bool) {
        // forge-lint: disable-next-line(calls-loop)
        return StdPrecompiles.B20_FACTORY.isB20(token)
            && bytes20(token)[10] == bytes1(uint8(IB20Factory.B20Variant.ASSET));
    }

    /// @dev C7, fail closed. True only when the token names its sender policy and the Policy Registry
    ///      authorises the sender under it. A revert at either step returns false. A return that cannot be
    ///      decoded reverts the caller instead, which still refuses the release.
    ///      It does not check the recipient or the submitter: the token checks those itself on transfer.
    function _senderAllowed(address token, address sender) private view returns (bool) {
        try IB20(token).policyId(B20Constants.TRANSFER_SENDER_POLICY) returns (uint64 policy) {
            try StdPrecompiles.POLICY_REGISTRY.isAuthorized(policy, sender) returns (bool authorized) {
                return authorized;
            } catch {
                return false;
            }
        } catch {
            return false;
        }
    }

    /// @dev Malformed, wrong-length and high-s signatures all count as "not signed by `expected`".
    function _signedBy(bytes32 digest, bytes calldata signature, address expected) private pure returns (bool) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        return err == ECDSA.RecoverError.NoError && signer == expected;
    }
}
