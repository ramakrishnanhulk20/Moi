// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// The audit talks to the deployed vault through this interface, written from the verified source, so every
// attack runs against the bytecode that is live and never against a local rebuild of src/GiftVault.sol.

interface IGiftVault {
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
        uint8 state;
        bytes sealedNote;
    }

    error ZeroAddress();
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
    error OwnableUnauthorizedAccount(address account);
    error EnforcedPause();
    error ExpectedPause();
    error ReentrancyGuardReentrantCall();

    function createGift(CreateParams calldata p, bytes calldata keyProof) external returns (uint256 giftId);
    function claim(
        uint256 giftId,
        address recipient,
        bytes calldata keySignature,
        uint64 approvalDeadline,
        bytes calldata approval
    ) external;
    function decline(uint256 giftId, bytes calldata keySignature) external;
    function close(uint256 giftId) external;
    function refund(uint256 giftId) external;

    function keyProofDigest(address sender) external view returns (bytes32);
    function claimDigest(uint256 giftId, address recipient) external view returns (bytes32);
    function declineDigest(uint256 giftId) external view returns (bytes32);
    function approvalDigest(uint256 giftId, address recipient, uint64 deadline) external view returns (bytes32);

    function getGift(uint256 giftId) external view returns (Gift memory);
    function slotsLeft(uint256 giftId) external view returns (uint32);
    function hasClaimed(uint256 giftId, address recipient) external view returns (bool);
    function senderAllowed(uint256 giftId) external view returns (bool);
    function giftSharesPerSlot(uint256 giftId) external view returns (uint256);
    function approver() external view returns (address);
    function pendingApprover() external view returns (address, uint64);
    function listedTokens() external view returns (address[] memory);
    function nextGiftId() external view returns (uint256);
    function claimKeyUsed(address key) external view returns (bool);
    function isListed(address token) external view returns (bool);
    function liabilities(address token) external view returns (uint256);
    function serviceEnd() external view returns (uint64);
    function owner() external view returns (address);
    function pendingOwner() external view returns (address);
    function paused() external view returns (bool);

    function setTokenListed(address token, bool listed) external;
    function scheduleApprover(address newApprover) external;
    function cancelApproverChange() external;
    function pause() external;
    function unpause() external;
    function rescueSurplus(address token, address to) external;
    function renounceOwnership() external;
    function transferOwnership(address newOwner) external;
    function acceptOwnership() external;
}

/// @dev The part of Base's stock token interface the audit uses. Feature 0 in pause calls is TRANSFER.
interface IStandInToken {
    error ContractPaused(uint8 feature);
    error InsufficientAllowance(address spender, uint256 allowance, uint256 needed);
    error InsufficientBalance(address sender, uint256 balance, uint256 needed);
    error InvalidReceiver(address receiver);
    error PolicyForbids(bytes32 policyScope, uint64 policyId);

    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
    function symbol() external view returns (string memory);
    function hasRole(bytes32 role, address account) external view returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function mint(address to, uint256 amount) external;
    function isPaused(uint8 feature) external view returns (bool);
    function pause(uint8[] calldata features) external;
    function unpause(uint8[] calldata features) external;
    function policyId(bytes32 policyScope) external view returns (uint64);
    function uiMultiplier() external view returns (uint256);
    function toUIAmount(uint256 rawAmount) external view returns (uint256);
    function updateMultiplier(uint256 newMultiplier) external;
    function seizeWithMemo(address from, address to, uint256 amount, bytes32 memo) external;
}

/// @dev Base's Policy Registry precompile. The fork tests impersonate the issuer through it; the live role phases
///      call it with the deployer's key, and only for lists the deployer administers.
interface IPolicyLists {
    function isAuthorized(uint64 policyId, address account) external view returns (bool);
    function policyAdmin(uint64 policyId) external view returns (address);
    function policyExists(uint64 policyId) external view returns (bool);
    function createPolicy(address admin, uint8 policyType) external returns (uint64 newPolicyId);
    function updateBlocklist(uint64 policyId, bool blocked, address[] calldata accounts) external;
}

/// @dev The one call a vault would make to an ERC-1271 contract wallet, if it ever consulted one.
interface IContractWallet {
    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4);
}

/// @dev What every script and test reads from chains/base/contracts/deployments/base-sepolia-vault.json.
struct Deployment {
    uint256 chainId;
    address vault;
    address moistc;
    address moistbc;
    address owner;
    address approver;
    uint64 moistcBlockList;
    uint256 giftE;
    uint256 giftB;
    uint256 giftG;
    address recipientE;
    bytes claimEKeySignature;
    uint64 claimEDeadline;
    bytes claimEApproval;
    address recipientB1;
    bytes claimB1KeySignature;
    uint64 claimB1Deadline;
    bytes claimB1Approval;
}
