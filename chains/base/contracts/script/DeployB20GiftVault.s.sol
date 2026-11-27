// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Deploys B20GiftVault, Moi's version 3 gift vault on Base, in one transaction. The owner, the approver and the
// service end date go straight into the constructor, so the deploying key holds no power once it is sent, and the
// stock tokens are listed, each with the tick spacing of its Aero USDC pool, in the same transaction. Every check
// runs, and the deployed vault is read back, while forge simulates, before anything is sent: one failed check aborts
// the run with nothing broadcast.
//
// Environment, read by name (nothing else is read, and no key ever is):
//   BASE_VAULT_OWNER          the owner wallet. Not zero and not the approver.
//   BASE_VAULT_APPROVER       the approver's address (Moi's server signs with its key). Not zero.
//   BASE_VAULT_SERVICE_END    unix time in seconds no gift may expire after (V3-C74): later than now, at most ten
//                             years out.
//   BASE_VAULT_TOKENS         the Coinbase stock tokens to list, comma separated. Each must be a launch stock.
//   BASE_VAULT_TICK_SPACINGS  the tick spacing of each token's Aero USDC pool, comma separated, in the same order.
//                             Each must be the spacing of the pool Moi pins for that token, and Aero's factory must
//                             name that same pool at it.
// The deploying key comes from forge's own flags, so this script never sees it and cannot log it.
//
// The pinned pools come from deployments/base-launch-stocks.json, which chains/base/core writes from LAUNCH_STOCKS
// in src/stocks.ts (npm run gen:launch there, held by its drift test): the same list the server prices and buys
// from. A spacing typed wrong (Aero has thin NVDAc pools at 1 and 50 beside the pinned one at 10) is refused.
//
// Run from chains/base/contracts with base-anvil v1.5.1's forge, the build with Denim token rules. Simulation
// against live Base mainnet, sends nothing:
//   BASE_VAULT_OWNER=<owner address> BASE_VAULT_APPROVER=<approver address> BASE_VAULT_SERVICE_END=<unix seconds> \
//   BASE_VAULT_TOKENS=<token,token,...> BASE_VAULT_TICK_SPACINGS=<spacing,spacing,...> FOUNDRY_PROFILE=denim \
//   ~/.foundry/bin/base-forge script script/DeployB20GiftVault.s.sol:DeployB20GiftVault --rpc-url base
// Broadcast, the real mainnet deploy: the same line with --broadcast --slow --private-key <DEPLOYER_KEY> added.
// Swap --private-key <DEPLOYER_KEY> for --interactives 1 to type the key at a hidden prompt instead, which keeps it
// out of the shell history. test/fork/v3/DeployB20GiftVault.t.sol prints the full line with the ten launch stocks
// filled in.
//
// The rehearsal is test/fork/v3/DeployB20GiftVault.t.sol: this script's run() on a copy of Base mainnet.

import {Script, console} from "forge-std/Script.sol";
import {B20GiftVault, IAeroCLFactory} from "../src/B20GiftVault.sol";

/// @dev Aero's Slipstream CLPool. tickSpacing is fixed when the pool is created.
interface IAeroCLPool {
    function tickSpacing() external view returns (int24);
}

/// @title DeployB20GiftVault
/// @notice Checks the configuration from the environment, deploys B20GiftVault with the given owner, approver,
///         service end, tokens and tick spacings, and reads the result back.
contract DeployB20GiftVault is Script {
    /// @notice What the vault is deployed with.
    struct Config {
        address owner;
        address approver;
        uint64 serviceEnd;
        address[] tokens;
        int24[] tickSpacings;
    }

    /// @notice Base mainnet, the only chain whose USDC, Aero router and factory the vault's fixed addresses name.
    uint256 public constant BASE_MAINNET = 8453;
    /// @notice Circle's USDC on Base, as fixed in the vault.
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    /// @notice Aero's Slipstream SwapRouter on Base, as fixed in the vault.
    address public constant ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    /// @notice Aero's Slipstream CLFactory on Base, as fixed in the vault.
    address public constant CL_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    /// @notice Furthest past the current block SERVICE_END may be.
    /// @dev A time typed in milliseconds lands about 55,000 years out, so this refuses it; ten years is far beyond
    ///      any date Moi would commit to keep its domain (V3-C74).
    uint256 public constant MAX_SERVICE_HORIZON = 3650 days;
    /// @notice The launch list, relative to the project root, that pins each stock's Aero pool.
    string public constant LAUNCH_LIST = "/deployments/base-launch-stocks.json";

    error UnsupportedChain(uint256 chainId);
    error OwnerIsZero();
    error ApproverIsZero();
    error ApproverIsOwner();
    error ServiceEndNotInFuture(uint256 serviceEnd);
    error ServiceEndTooFar(uint256 serviceEnd);
    error NoTokens();
    error LengthMismatch(uint256 tokens, uint256 tickSpacings);
    error TickSpacingOutOfRange(int256 tickSpacing);
    error LaunchListWrongChain(uint256 chainId);
    error NotLaunchStock(address token);
    error TickSpacingNotPinned(address token, int24 tickSpacing, int24 pinnedTickSpacing);
    error PoolNotPinned(address token, address pool, address pinnedPool);
    error DeployedVaultMismatch(string field);

    /// @notice Reads BASE_VAULT_OWNER, BASE_VAULT_APPROVER, BASE_VAULT_SERVICE_END, BASE_VAULT_TOKENS and
    ///         BASE_VAULT_TICK_SPACINGS from the environment.
    /// @return c The configuration as read, unchecked except that every value fits its type.
    /// @dev Reverts inside forge's env cheatcodes when a name is missing or malformed, ServiceEndTooFar when
    ///      BASE_VAULT_SERVICE_END does not fit in 64 bits, and TickSpacingOutOfRange for a spacing outside 1 to
    ///      type(int24).max.
    function readConfig() public view returns (Config memory c) {
        c.owner = vm.envAddress("BASE_VAULT_OWNER");
        c.approver = vm.envAddress("BASE_VAULT_APPROVER");
        uint256 serviceEnd = vm.envUint("BASE_VAULT_SERVICE_END");
        if (serviceEnd > type(uint64).max) revert ServiceEndTooFar(serviceEnd);
        // The cast cannot truncate: checked against type(uint64).max just above.
        // forge-lint: disable-next-line(unsafe-typecast)
        c.serviceEnd = uint64(serviceEnd);
        c.tokens = vm.envAddress("BASE_VAULT_TOKENS", ",");
        int256[] memory spacings = vm.envInt("BASE_VAULT_TICK_SPACINGS", ",");
        c.tickSpacings = new int24[](spacings.length);
        // Runs once per TICK_SPACINGS entry inside forge's local simulation, never on chain.
        for (uint256 i = 0; i < spacings.length; ++i) {
            if (spacings[i] <= 0 || spacings[i] > type(int24).max) revert TickSpacingOutOfRange(spacings[i]);
            // The cast cannot truncate: checked against the int24 range just above.
            // forge-lint: disable-next-line(unsafe-typecast)
            c.tickSpacings[i] = int24(spacings[i]);
        }
    }

    /// @notice Reverts unless the configuration is safe to deploy on this chain.
    /// @param c The configuration to check.
    /// @dev Reverts UnsupportedChain off Base mainnet; OwnerIsZero; ApproverIsZero; ApproverIsOwner, because the
    ///      approver key lives on Moi's server and must never hold the owner's powers; ServiceEndNotInFuture;
    ///      ServiceEndTooFar; NoTokens; LengthMismatch; LaunchListWrongChain when the launch list is not for Base
    ///      mainnet; NotLaunchStock for a token the launch list does not pin; TickSpacingNotPinned when a token's
    ///      spacing is not that of its pinned pool; or PoolNotPinned when Aero's factory names any other pool at
    ///      that spacing, zero included. The vault's constructor still refuses duplicates and more than 32 tokens
    ///      itself, which also aborts the run before broadcast.
    function checkConfig(Config memory c) public view {
        if (block.chainid != BASE_MAINNET) revert UnsupportedChain(block.chainid);
        if (c.owner == address(0)) revert OwnerIsZero();
        if (c.approver == address(0)) revert ApproverIsZero();
        if (c.approver == c.owner) revert ApproverIsOwner();
        if (c.serviceEnd <= block.timestamp) revert ServiceEndNotInFuture(c.serviceEnd);
        if (c.serviceEnd > block.timestamp + MAX_SERVICE_HORIZON) revert ServiceEndTooFar(c.serviceEnd);
        if (c.tokens.length == 0) revert NoTokens();
        if (c.tokens.length != c.tickSpacings.length) revert LengthMismatch(c.tokens.length, c.tickSpacings.length);
        (address[] memory launchTokens, address[] memory launchPools) = launchList();
        // Runs once per BASE_VAULT_TOKENS entry inside forge's local simulation, never on chain, so its length
        // costs no gas.
        for (uint256 i = 0; i < c.tokens.length; ++i) {
            _checkPinnedPool(c.tokens[i], c.tickSpacings[i], launchTokens, launchPools);
        }
    }

    /// @notice The launch stocks and the Aero USDC pool Moi pins for each, in the launch list's order.
    /// @return tokens The launch stock tokens.
    /// @return pools The pinned pool of each, at the same index.
    /// @dev Reverts LaunchListWrongChain unless the list is for Base mainnet, and inside forge's file and JSON
    ///      cheatcodes when the file is missing or malformed.
    function launchList() public view returns (address[] memory tokens, address[] memory pools) {
        string memory list = vm.readFile(string.concat(vm.projectRoot(), LAUNCH_LIST));
        uint256 listChain = vm.parseJsonUint(list, ".chainId");
        if (listChain != BASE_MAINNET) revert LaunchListWrongChain(listChain);
        tokens = vm.parseJsonAddressArray(list, ".tokens");
        pools = vm.parseJsonAddressArray(list, ".pools");
        if (tokens.length != pools.length) revert LengthMismatch(tokens.length, pools.length);
    }

    /// @notice Checks the environment's configuration, deploys the vault, and reads it back.
    /// @return vault The deployed vault.
    /// @dev Reverts with any readConfig, checkConfig or checkDeployed error, or the vault constructor's own.
    function run() external returns (B20GiftVault vault) {
        Config memory c = readConfig();
        checkConfig(c);

        vm.startBroadcast();
        vault = new B20GiftVault(c.owner, c.approver, c.serviceEnd, c.tokens, c.tickSpacings);
        vm.stopBroadcast();

        checkDeployed(vault, c);
        console.log("chain id:", block.chainid);
        console.log("B20GiftVault:", address(vault));
        console.log("owner:", vault.owner());
        console.log("approver:", vault.approver());
        console.log("serviceEnd:", uint256(vault.serviceEnd()));
        address[] memory listed = vault.listedTokens();
        console.log("listedTokens:", listed.length);
        for (uint256 i = 0; i < listed.length; ++i) {
            int24 spacing = vault.tickSpacingOf(listed[i]);
            console.log("  %s tick spacing %s pool %s", listed[i], vm.toString(spacing), poolOf(listed[i], spacing));
        }
    }

    /// @notice Reverts DeployedVaultMismatch(field) unless `vault` holds exactly the configuration it was given and
    ///         names Base mainnet's USDC, router and factory.
    /// @param vault The vault just deployed.
    /// @param c The configuration it was deployed with.
    function checkDeployed(B20GiftVault vault, Config memory c) public view {
        if (vault.USDC() != USDC) revert DeployedVaultMismatch("USDC");
        if (vault.ROUTER() != ROUTER) revert DeployedVaultMismatch("ROUTER");
        if (vault.CL_FACTORY() != CL_FACTORY) revert DeployedVaultMismatch("CL_FACTORY");
        if (vault.owner() != c.owner) revert DeployedVaultMismatch("owner");
        if (vault.pendingOwner() != address(0)) revert DeployedVaultMismatch("pendingOwner");
        if (vault.approver() != c.approver) revert DeployedVaultMismatch("approver");
        (address next, uint64 effectiveAt) = vault.pendingApprover();
        if (next != address(0) || effectiveAt != 0) revert DeployedVaultMismatch("pendingApprover");
        if (vault.approverStopped()) revert DeployedVaultMismatch("approverStopped");
        if (vault.serviceEnd() != c.serviceEnd) revert DeployedVaultMismatch("serviceEnd");
        if (vault.paused()) revert DeployedVaultMismatch("paused");
        if (vault.nextGiftId() != 1) revert DeployedVaultMismatch("nextGiftId");
        address[] memory listed = vault.listedTokens();
        if (listed.length != c.tokens.length) revert DeployedVaultMismatch("listedTokens");
        for (uint256 i = 0; i < listed.length; ++i) {
            if (listed[i] != c.tokens[i]) revert DeployedVaultMismatch("listedTokens");
            if (vault.tickSpacingOf(listed[i]) != c.tickSpacings[i]) revert DeployedVaultMismatch("tickSpacingOf");
        }
    }

    /// @notice The pool Aero's factory reports for USDC and `token` at `tickSpacing`, zero when there is none.
    /// @param token The stock token.
    /// @param tickSpacing The tick spacing that names the pool.
    /// @return The pool address, or zero.
    function poolOf(address token, int24 tickSpacing) public view returns (address) {
        return IAeroCLFactory(CL_FACTORY).getPool(USDC, token, tickSpacing);
    }

    /// @dev Aero keeps one pool per (pair, spacing), so a token with thin pools at other spacings passes only at
    ///      the spacing of the pool Moi pins, and only while the factory still names that pool there. Addresses are
    ///      compared as parsed 20-byte values, never as text.
    function _checkPinnedPool(
        address token,
        int24 tickSpacing,
        address[] memory launchTokens,
        address[] memory launchPools
    ) private view {
        address pinned;
        // The launch list holds ten stocks; this runs only inside forge's local simulation.
        for (uint256 j = 0; j < launchTokens.length; ++j) {
            if (launchTokens[j] == token) {
                pinned = launchPools[j];
                break;
            }
        }
        if (pinned == address(0)) revert NotLaunchStock(token);
        int24 pinnedSpacing = IAeroCLPool(pinned).tickSpacing();
        if (tickSpacing != pinnedSpacing) revert TickSpacingNotPinned(token, tickSpacing, pinnedSpacing);
        address reported = poolOf(token, tickSpacing);
        if (reported != pinned) revert PoolNotPinned(token, reported, pinned);
    }
}
