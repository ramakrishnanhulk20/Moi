// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// A concrete GiftEscrow for tests. Its hooks answer from switches any test can flip, standing in for a chain's
// token rules, and it exposes the internal listing and purchase-approval checks the chain vaults will wrap. The
// receive hook adds its own switch on top of GiftEscrow's default, so receiving can be refused apart from sending
// and the default still runs. It is not a model of either chain: Base's policy registry and BNB's compliance
// contracts are tested in their own projects.

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {GiftEscrow} from "../../src/GiftEscrow.sol";

contract TestEscrow is GiftEscrow {
    using SafeERC20 for IERC20;

    mapping(address token => mapping(address sender => bool)) public senderBlocked;
    mapping(address token => mapping(address sender => bool)) public senderCannotReceive;
    mapping(address token => bool) public vaultRefused;
    mapping(address account => bool) public recipientRefused;
    mapping(address token => bool) public notStock;
    bool public payReverts;

    error PayRefused();

    constructor(address initialOwner, address initialApprover, uint64 serviceEnd_, address[] memory tokens)
        GiftEscrow(initialOwner, initialApprover, serviceEnd_)
    {
        for (uint256 i = 0; i < tokens.length; ++i) {
            _list(tokens[i]);
        }
    }

    function listToken(address token) external nonReentrant onlyOwner {
        _list(token);
    }

    function delistToken(address token) external nonReentrant onlyOwner {
        _delist(token);
    }

    /// @dev Stands in for the purchase check a chain vault's buyAndGift runs.
    function checkServerOk(
        address sender,
        bytes32 terms,
        uint256 amountIn,
        uint256 minStockOut,
        bytes32 route,
        uint64 deadline,
        bytes calldata signature
    ) external nonReentrant {
        _checkServerOk(sender, terms, amountIn, minStockOut, route, deadline, signature);
    }

    function owedTokens() external view returns (address[] memory) {
        return _owedTokens();
    }

    function giftSenderAt(uint256 giftId) external view returns (address) {
        return _giftAt(giftId).sender;
    }

    function setSenderBlocked(address token, address sender, bool blocked) external {
        senderBlocked[token][sender] = blocked;
    }

    function setSenderCannotReceive(address token, address sender, bool refused) external {
        senderCannotReceive[token][sender] = refused;
    }

    function setVaultRefused(address token, bool refused) external {
        vaultRefused[token] = refused;
    }

    function setRecipientRefused(address account, bool refused) external {
        recipientRefused[account] = refused;
    }

    function setNotStock(address token, bool refused) external {
        notStock[token] = refused;
    }

    function setPayReverts(bool reverts) external {
        payReverts = reverts;
    }

    function _pay(address token, address to, uint256 amount, uint256) internal override {
        if (payReverts) revert PayRefused();
        IERC20(token).safeTransfer(to, amount);
    }

    function _senderAllowed(address token, address sender) internal view override returns (bool) {
        return !senderBlocked[token][sender];
    }

    function _senderCanReceive(address token, address sender) internal view override returns (bool) {
        return !senderCannotReceive[token][sender] && super._senderCanReceive(token, sender);
    }

    function _vaultCanHoldAndSend(address token) internal view override returns (bool) {
        return !vaultRefused[token];
    }

    function _refusedRecipient(address account) internal view override returns (bool) {
        return recipientRefused[account];
    }

    function _isStockToken(address token) internal view override returns (bool) {
        return !notStock[token];
    }
}
