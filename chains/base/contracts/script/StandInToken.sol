// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IB20} from "base-std/interfaces/IB20.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";

/// @title StandInToken
/// @notice The createB20 arguments for a Sepolia token shaped like Coinbase's mainnet stock tokens: the ASSET
///         variant, 8 decimals, one block list bound to sender, receiver, executor and mint receiver, and a
///         separate seize-exempt block list. Recipe from Base's B20 documentation.
library StandInToken {
    string internal constant NAME = "Moi Stand-in Stock";
    string internal constant SYMBOL = "MOISTc";
    uint8 internal constant DECIMALS = 8;
    uint256 internal constant INIT_CALL_COUNT = 12;

    /// @notice The `params` blob for createB20 with the ASSET variant.
    /// @param admin Receives DEFAULT_ADMIN_ROLE on the new token.
    /// @return The ABI-encoded B20AssetCreateParams, version 1.
    function createParams(address admin) internal pure returns (bytes memory) {
        return B20FactoryLib.encodeAssetCreateParams(NAME, SYMBOL, admin, DECIMALS);
    }

    /// @notice The bootstrap calls the factory runs on the new token, in the order Base's B20 documentation gives.
    /// @dev Both policies must already exist, because updatePolicy reverts PolicyNotFound otherwise. The mints
    ///      come last: the factory skips role and transfer-policy checks during creation but still enforces the
    ///      mint-receiver policy, so `badHolder` must not be on `blockList` yet.
    /// @param admin Receives MINT, PAUSE, UNPAUSE, OPERATOR and SEIZE roles.
    /// @param blockList Policy bound to the transfer sender, receiver and executor scopes and to mint receiver.
    /// @param seizeExempt Policy bound to the seize-exempt scope. Anyone it does not authorise can be seized.
    /// @param holder Receives `holderAmount` raw units.
    /// @param holderAmount Raw units minted to `holder`.
    /// @param badHolder Receives `badAmount` raw units, so a later seize has something to take.
    /// @param badAmount Raw units minted to `badHolder`.
    /// @return calls The ABI-encoded init calls.
    function initCalls(
        address admin,
        uint64 blockList,
        uint64 seizeExempt,
        address holder,
        uint256 holderAmount,
        address badHolder,
        uint256 badAmount
    ) internal pure returns (bytes[] memory calls) {
        calls = new bytes[](INIT_CALL_COUNT);
        calls[0] = B20FactoryLib.encodeGrantRole(B20Constants.MINT_ROLE, admin);
        calls[1] = B20FactoryLib.encodeGrantRole(B20Constants.PAUSE_ROLE, admin);
        calls[2] = B20FactoryLib.encodeGrantRole(B20Constants.UNPAUSE_ROLE, admin);
        calls[3] = B20FactoryLib.encodeGrantRole(B20Constants.OPERATOR_ROLE, admin);
        calls[4] = B20FactoryLib.encodeGrantRole(B20Constants.SEIZE_ROLE, admin);
        calls[5] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_SENDER_POLICY, blockList);
        calls[6] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_RECEIVER_POLICY, blockList);
        calls[7] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_EXECUTOR_POLICY, blockList);
        calls[8] = B20FactoryLib.encodeUpdatePolicy(B20Constants.MINT_RECEIVER_POLICY, blockList);
        calls[9] = B20FactoryLib.encodeUpdatePolicy(B20Constants.SEIZE_EXEMPT_POLICY, seizeExempt);
        calls[10] = abi.encodeCall(IB20.mint, (holder, holderAmount));
        calls[11] = abi.encodeCall(IB20.mint, (badHolder, badAmount));
    }
}
