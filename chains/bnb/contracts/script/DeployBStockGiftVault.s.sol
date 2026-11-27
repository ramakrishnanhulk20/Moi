// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Deploys BStockGiftVault, Moi's version 3 gift vault on BNB Chain, in one transaction. The owner, the approver and
// the service end date go straight into the constructor, so the deploying key holds no power once it is sent, and
// the tokens are listed in the same transaction. Every check runs, and the deployed vault is read back, while forge
// simulates, before anything is sent: one failed check aborts the run with nothing broadcast.
//
// Environment, read by name (nothing else is read, and no key ever is):
//   BNB_VAULT_OWNER        the owner wallet. Not zero and not the approver.
//   BNB_VAULT_APPROVER     the approver's address (Moi's server signs with its key). Not zero.
//   BNB_VAULT_SERVICE_END  unix time in seconds no gift may expire after (V3-C74): later than now, at most
//                          ten years out.
//   BNB_VAULT_TOKENS       the bStocks to list, comma separated. Each must name Binance's bStock compliance
//                          and pause contracts and have a symbol ending in "B".
// The prefix keeps these from colliding with another deploy's names in a shared shell or .env file.
// The deploying key comes from forge's own flags, so this script never sees it and cannot log it.
//
// Run from chains/bnb/contracts. Simulation against live BNB Chain, sends nothing:
//   BNB_VAULT_OWNER=<owner address> BNB_VAULT_APPROVER=<approver address> \
//   BNB_VAULT_SERVICE_END=<unix seconds> BNB_VAULT_TOKENS=<token,token,...> \
//   ~/.foundry/bin/forge script script/DeployBStockGiftVault.s.sol:DeployBStockGiftVault --rpc-url bsc
// Broadcast, the real mainnet deploy: the same line with --broadcast --slow --legacy --private-key <DEPLOYER_KEY>
// added. Swap --private-key <DEPLOYER_KEY> for --interactives 1 to type the key at a hidden prompt instead, which
// keeps it out of the shell history. test/fork/v3/DeployBStockGiftVault.t.sol prints the full line with the nine
// bStocks filled in.
//
// The rehearsal is test/fork/v3/DeployBStockGiftVault.t.sol: this script's run() on a fresh fork of BNB Chain.

import {Script, console} from "forge-std/Script.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {BStockGiftVault, IBStock} from "../src/BStockGiftVault.sol";

/// @title DeployBStockGiftVault
/// @notice Checks the configuration from the environment, deploys BStockGiftVault with the given owner, approver,
///         service end and tokens, and reads the result back.
contract DeployBStockGiftVault is Script {
    /// @notice What the vault is deployed with.
    struct Config {
        address owner;
        address approver;
        uint64 serviceEnd;
        address[] tokens;
    }

    /// @notice The compliance contract every bStock names, read on BNB Chain on 2026-11-28.
    address public constant BSTOCK_COMPLIANCE = 0x53dBa7AaBDe774787A1F57236B235567dA8e14F4;
    /// @notice The pause contract every bStock names, read on BNB Chain on 2026-11-28.
    address public constant BSTOCK_PAUSE_MANAGER = 0x9fc74Be63f3589485B2423984a7a0557e0CF700a;
    /// @notice Furthest past the current block BNB_VAULT_SERVICE_END may be.
    /// @dev A time typed in milliseconds lands about 55,000 years out, so this refuses it; ten years is far beyond
    ///      any date Moi would commit to keep its domain (V3-C74).
    uint256 public constant MAX_SERVICE_HORIZON = 3650 days;

    error UnsupportedChain(uint256 chainId);
    error OwnerIsZero();
    error ApproverIsZero();
    error ApproverIsOwner();
    error ServiceEndNotInFuture(uint256 serviceEnd);
    error ServiceEndTooFar(uint256 serviceEnd);
    error NoTokens();
    error TokenHasNoCode(address token);
    error TokenSymbolNotB(address token, string symbol);
    error TokenRulesMismatch(address token);
    error DeployedVaultMismatch(string field);

    /// @notice Reads BNB_VAULT_OWNER, BNB_VAULT_APPROVER, BNB_VAULT_SERVICE_END and BNB_VAULT_TOKENS from the
    ///         environment.
    /// @return c The configuration as read, unchecked.
    /// @dev Reverts inside forge's env cheatcodes when a name is missing or malformed, and ServiceEndTooFar when
    ///      BNB_VAULT_SERVICE_END does not fit in 64 bits.
    function readConfig() public view returns (Config memory c) {
        c.owner = vm.envAddress("BNB_VAULT_OWNER");
        c.approver = vm.envAddress("BNB_VAULT_APPROVER");
        uint256 serviceEnd = vm.envUint("BNB_VAULT_SERVICE_END");
        if (serviceEnd > type(uint64).max) revert ServiceEndTooFar(serviceEnd);
        // The cast cannot truncate: checked against type(uint64).max just above.
        // forge-lint: disable-next-line(unsafe-typecast)
        c.serviceEnd = uint64(serviceEnd);
        c.tokens = vm.envAddress("BNB_VAULT_TOKENS", ",");
    }

    /// @notice Reverts unless the configuration is safe to deploy on this chain.
    /// @param c The configuration to check.
    /// @dev Reverts UnsupportedChain off BSC mainnet (56) and a local anvil chain (31337); OwnerIsZero;
    ///      ApproverIsZero; ApproverIsOwner, because the approver key lives on Moi's server and must never hold the
    ///      owner's powers; ServiceEndNotInFuture; ServiceEndTooFar; NoTokens; or any checkToken error. The vault's
    ///      constructor still refuses duplicates and more than 32 tokens itself.
    function checkConfig(Config memory c) public view {
        if (block.chainid != 56 && block.chainid != 31337) revert UnsupportedChain(block.chainid);
        if (c.owner == address(0)) revert OwnerIsZero();
        if (c.approver == address(0)) revert ApproverIsZero();
        if (c.approver == c.owner) revert ApproverIsOwner();
        if (c.serviceEnd <= block.timestamp) revert ServiceEndNotInFuture(c.serviceEnd);
        if (c.serviceEnd > block.timestamp + MAX_SERVICE_HORIZON) revert ServiceEndTooFar(c.serviceEnd);
        if (c.tokens.length == 0) revert NoTokens();
        // Runs once per BNB_VAULT_TOKENS entry inside forge's local simulation, never on chain, so its length
        // costs no gas.
        for (uint256 i = 0; i < c.tokens.length; ++i) {
            checkToken(c.tokens[i]);
        }
    }

    /// @notice Reverts unless `token` has code, a symbol ending in "B", and names exactly BSTOCK_COMPLIANCE and
    ///         BSTOCK_PAUSE_MANAGER.
    /// @param token The token to check.
    /// @dev Fails closed: a getter that reverts or answers anything but exactly 32 bytes reads as a mismatch.
    function checkToken(address token) public view {
        if (token.code.length == 0) revert TokenHasNoCode(token);
        // forge-lint: disable-next-line(calls-loop)
        string memory symbol = IERC20Metadata(token).symbol();
        bytes memory symbolBytes = bytes(symbol);
        if (symbolBytes.length == 0 || symbolBytes[symbolBytes.length - 1] != "B") {
            revert TokenSymbolNotB(token, symbol);
        }
        if (
            _namedContract(token, IBStock.compliance.selector) != BSTOCK_COMPLIANCE
                || _namedContract(token, IBStock.pauseManager.selector) != BSTOCK_PAUSE_MANAGER
        ) revert TokenRulesMismatch(token);
    }

    /// @notice Checks the environment's configuration, deploys the vault, and reads it back.
    /// @return vault The deployed vault.
    /// @dev Reverts with any readConfig, checkConfig or checkDeployed error, or the vault constructor's own.
    function run() external returns (BStockGiftVault vault) {
        Config memory c = readConfig();
        checkConfig(c);

        vm.startBroadcast();
        vault = new BStockGiftVault(c.owner, c.approver, c.serviceEnd, c.tokens);
        vm.stopBroadcast();

        checkDeployed(vault, c);
        console.log("chain id:", block.chainid);
        console.log("BStockGiftVault:", address(vault));
        console.log("owner:", vault.owner());
        console.log("approver:", vault.approver());
        console.log("serviceEnd:", uint256(vault.serviceEnd()));
        address[] memory listed = vault.listedTokens();
        console.log("listedTokens:", listed.length);
        for (uint256 i = 0; i < listed.length; ++i) {
            // forge-lint: disable-next-line(calls-loop)
            console.log("  %s %s", IERC20Metadata(listed[i]).symbol(), listed[i]);
        }
    }

    /// @notice Reverts DeployedVaultMismatch(field) unless `vault` holds exactly the configuration it was given.
    /// @param vault The vault just deployed.
    /// @param c The configuration it was deployed with.
    function checkDeployed(BStockGiftVault vault, Config memory c) public view {
        if (vault.owner() != c.owner) revert DeployedVaultMismatch("owner");
        if (vault.pendingOwner() != address(0)) revert DeployedVaultMismatch("pendingOwner");
        if (vault.approver() != c.approver) revert DeployedVaultMismatch("approver");
        if (vault.serviceEnd() != c.serviceEnd) revert DeployedVaultMismatch("serviceEnd");
        if (vault.paused()) revert DeployedVaultMismatch("paused");
        address[] memory listed = vault.listedTokens();
        if (listed.length != c.tokens.length) revert DeployedVaultMismatch("listedTokens");
        for (uint256 i = 0; i < listed.length; ++i) {
            if (listed[i] != c.tokens[i]) revert DeployedVaultMismatch("listedTokens");
        }
    }

    /// @dev The address a no-argument getter returns, or zero unless the call succeeded with exactly 32 bytes that
    ///      hold a clean address. Capped at 100,000 gas, the vault's own RULE_READ_GAS, so a token that answers
    ///      here also answers the vault.
    function _namedContract(address token, bytes4 getter) private view returns (address) {
        // forge-lint: disable-next-line(low-level-calls, calls-loop)
        (bool ok, bytes memory answer) = token.staticcall{gas: 100_000}(abi.encodeWithSelector(getter));
        if (!ok || answer.length != 32) return address(0);
        uint256 word = abi.decode(answer, (uint256));
        if (word > type(uint160).max) return address(0);
        // The cast cannot truncate: word was checked against type(uint160).max just above.
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(word));
    }
}
