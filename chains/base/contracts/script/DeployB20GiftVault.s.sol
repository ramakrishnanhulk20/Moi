// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Deploys B20GiftVault, Moi's version 3 gift vault on Base, in one transaction. The owner, the approver and the
// service end date go straight into the constructor, so the deploying key holds no power once it is sent, and the
// stock tokens are listed, each with the tick spacing of its Aero USDC pool, in the same transaction. Every check
// runs, and the deployed vault is read back, while forge simulates, before anything is sent: one failed check aborts
// the run with nothing broadcast.
//
// Environment, read by name (nothing else is read, and no key ever is):
//   BASE_VAULT_OWNER          the owner wallet. It must be Moi's owner wallet, PINNED_OWNER below, because ownership
//                             can never be recovered once it points anywhere else.
//   BASE_VAULT_APPROVER       the approver's address (Moi's server signs with its key). Not zero and not the owner.
//   BASE_VAULT_SERVICE_END    unix time in seconds no gift may expire after (V3-C74): at least 180 days after the
//                             deploy block, so gifts made in the first months keep their full 90-day lifetime, and
//                             at most ten years out.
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
// run() reads back only the vault forge simulated. Once the transaction is mined, check the vault the chain really
// holds: the same environment and line, without --broadcast and the key, ending in
//   --sig "readBack(address)" <VAULT_ADDRESS>
// It reverts unless every field matches the environment and the pinned pools, and prints a cast call command for
// each field, with the value it must show, so a person can check the vault again with a second tool.
//
// The rehearsal is test/fork/v3/DeployB20GiftVault.t.sol: this script's run() and readBack on a copy of Base mainnet.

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
    /// @notice Moi's owner wallet, the only owner this script deploys with (version 3 threat model, section 3d).
    ///         The vault refuses to renounce and ownership moves only by a two-step transfer the owner signs, so a
    ///         mistyped owner could never be corrected.
    address public constant PINNED_OWNER = 0x96E854aBDdc5C618ca843956d1303017b586aB75;
    /// @notice Nearest past the deploy block SERVICE_END may be.
    /// @dev Twice the vault's 90-day MAX_LIFETIME, so a gift made in the first three months is never cut short by
    ///      serviceEnd, and a date typed a year early or a time in the past is refused.
    uint256 public constant MIN_SERVICE_HORIZON = 180 days;
    /// @notice Furthest past the current block SERVICE_END may be.
    /// @dev A time typed in milliseconds lands about 55,000 years out, so this refuses it; ten years is far beyond
    ///      any date Moi would commit to keep its domain (V3-C74).
    uint256 public constant MAX_SERVICE_HORIZON = 3650 days;
    /// @notice The launch list, relative to the project root, that pins each stock's Aero pool.
    string public constant LAUNCH_LIST = "/deployments/base-launch-stocks.json";
    /// @notice The public Base node the printed cast commands read from.
    string public constant PUBLIC_RPC = "https://mainnet.base.org";

    error UnsupportedChain(uint256 chainId);
    error OwnerNotPinned(address owner, address pinned);
    error ApproverIsZero();
    error ApproverIsOwner();
    error ServiceEndTooSoon(uint256 serviceEnd, uint256 earliest);
    error ServiceEndTooFar(uint256 serviceEnd);
    error NoTokens();
    error LengthMismatch(uint256 tokens, uint256 tickSpacings);
    error TickSpacingOutOfRange(int256 tickSpacing);
    error LaunchListWrongChain(uint256 chainId);
    error NotLaunchStock(address token);
    error TickSpacingNotPinned(address token, int24 tickSpacing, int24 pinnedTickSpacing);
    error PoolNotPinned(address token, address pool, address pinnedPool);
    error NoVaultCode(address vault);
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
    /// @dev Reverts UnsupportedChain off Base mainnet; OwnerNotPinned unless the owner is PINNED_OWNER, zero
    ///      included; ApproverIsZero; ApproverIsOwner, because the approver key lives on Moi's server and must never
    ///      hold the owner's powers; ServiceEndTooSoon when the service end is less than MIN_SERVICE_HORIZON after
    ///      this block, a time in the past included; ServiceEndTooFar; NoTokens; LengthMismatch;
    ///      LaunchListWrongChain when the launch list is not for Base mainnet; NotLaunchStock for a token the launch
    ///      list does not pin; TickSpacingNotPinned when a token's spacing is not that of its pinned pool; or
    ///      PoolNotPinned when Aero's factory names any other pool at that spacing, zero included. The vault's
    ///      constructor still refuses duplicates and more than 32 tokens itself, which also aborts the run before
    ///      broadcast.
    function checkConfig(Config memory c) public view {
        if (block.chainid != BASE_MAINNET) revert UnsupportedChain(block.chainid);
        if (c.owner != PINNED_OWNER) revert OwnerNotPinned(c.owner, PINNED_OWNER);
        if (c.approver == address(0)) revert ApproverIsZero();
        if (c.approver == c.owner) revert ApproverIsOwner();
        uint256 earliest = block.timestamp + MIN_SERVICE_HORIZON;
        if (c.serviceEnd < earliest) revert ServiceEndTooSoon(c.serviceEnd, earliest);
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

    /// @notice Checks the environment's configuration, deploys the vault, and reads back the vault forge simulated.
    /// @return vault The deployed vault.
    /// @dev Reverts with any readConfig, checkConfig or checkDeployed error, or the vault constructor's own. Prints
    ///      the readBack line to run once the transaction is mined.
    function run() external returns (B20GiftVault vault) {
        Config memory c = readConfig();
        checkConfig(c);

        vm.startBroadcast();
        vault = new B20GiftVault(c.owner, c.approver, c.serviceEnd, c.tokens, c.tickSpacings);
        vm.stopBroadcast();

        checkDeployed(vault, c);
        _printFields(vault);
        console.log("once mined, check the vault the chain holds with this same line, without --broadcast and the");
        console.log(string.concat("key, ending in: --sig \"readBack(address)\" ", vm.toString(address(vault))));
    }

    /// @notice Checks a vault already mined on Base mainnet against the environment's configuration and the pinned
    ///         pools, then prints its fields and a cast call command for each, with the value it must show.
    /// @param vault The mined vault's address.
    /// @dev Run with the deploy's own environment and `--sig "readBack(address)" <vault>`, never --broadcast.
    ///      Reverts UnsupportedChain off Base mainnet; NoVaultCode when nothing is deployed at `vault`; any readConfig
    ///      error; OwnerNotPinned unless the vault's owner is PINNED_OWNER; any checkDeployed error; or, for a listed
    ///      token, NotLaunchStock, TickSpacingNotPinned or PoolNotPinned.
    function readBack(address vault) external view {
        if (block.chainid != BASE_MAINNET) revert UnsupportedChain(block.chainid);
        if (vault.code.length == 0) revert NoVaultCode(vault);
        Config memory c = readConfig();
        B20GiftVault mined = B20GiftVault(payable(vault));
        if (mined.owner() != PINNED_OWNER) revert OwnerNotPinned(mined.owner(), PINNED_OWNER);
        checkDeployed(mined, c);
        (address[] memory launchTokens, address[] memory launchPools) = launchList();
        address[] memory listed = mined.listedTokens();
        // At most 32 listed tokens, read inside forge's local simulation, never on chain.
        for (uint256 i = 0; i < listed.length; ++i) {
            _checkPinnedPool(listed[i], mined.tickSpacingOf(listed[i]), launchTokens, launchPools);
        }
        _printFields(mined);
        _printCastCalls(mined);
    }

    /// @notice Reverts DeployedVaultMismatch(field) unless `vault` holds exactly the configuration it was given, in
    ///         the state a fresh deploy leaves, and names Base mainnet's USDC, router and factory.
    /// @param vault The vault just deployed.
    /// @param c The configuration it was deployed with.
    function checkDeployed(B20GiftVault vault, Config memory c) public view {
        if (vault.USDC() != USDC) revert DeployedVaultMismatch("USDC");
        if (vault.ROUTER() != ROUTER) revert DeployedVaultMismatch("ROUTER");
        if (vault.CL_FACTORY() != CL_FACTORY) revert DeployedVaultMismatch("CL_FACTORY");
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = vault.eip712Domain();
        if (
            keccak256(bytes(name)) != keccak256("Moi") || keccak256(bytes(version)) != keccak256("3")
                || chainId != BASE_MAINNET || verifying != address(vault)
        ) revert DeployedVaultMismatch("eip712Domain");
        if (vault.owner() != c.owner) revert DeployedVaultMismatch("owner");
        if (vault.pendingOwner() != address(0)) revert DeployedVaultMismatch("pendingOwner");
        if (vault.approver() != c.approver) revert DeployedVaultMismatch("approver");
        (address next, uint64 effectiveAt) = vault.pendingApprover();
        if (next != address(0) || effectiveAt != 0) revert DeployedVaultMismatch("pendingApprover");
        if (vault.approverStopped()) revert DeployedVaultMismatch("approverStopped");
        if (vault.approvalEpoch() != 0) revert DeployedVaultMismatch("approvalEpoch");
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

    /// @dev The fields a person checks, as the vault answers them.
    function _printFields(B20GiftVault vault) private view {
        console.log("chain id:", block.chainid);
        console.log("B20GiftVault:", address(vault));
        console.log("owner:", vault.owner());
        console.log("approver:", vault.approver());
        console.log("approvalEpoch:", uint256(vault.approvalEpoch()));
        console.log("serviceEnd:", uint256(vault.serviceEnd()));
        console.log("USDC:", vault.USDC());
        console.log("ROUTER:", vault.ROUTER());
        console.log("CL_FACTORY:", vault.CL_FACTORY());
        address[] memory listed = vault.listedTokens();
        console.log("listedTokens:", listed.length);
        for (uint256 i = 0; i < listed.length; ++i) {
            int24 spacing = vault.tickSpacingOf(listed[i]);
            console.log("  %s tick spacing %s pool %s", listed[i], vm.toString(spacing), poolOf(listed[i], spacing));
        }
    }

    /// @dev One cast call per field, each followed by the value the vault must show, so a person can check the mined
    ///      vault with a tool other than forge. cast may add a short scientific form after a large number.
    function _printCastCalls(B20GiftVault vault) private view {
        string memory at = vm.toString(address(vault));
        console.log("cast call commands; each must print the value on the line under it:");
        _castLine(at, "owner()(address)", "", vm.toString(vault.owner()));
        _castLine(at, "pendingOwner()(address)", "", vm.toString(vault.pendingOwner()));
        _castLine(at, "approver()(address)", "", vm.toString(vault.approver()));
        _castLine(at, "pendingApprover()(address,uint64)", "", string.concat(vm.toString(address(0)), " then 0"));
        _castLine(at, "approverStopped()(bool)", "", vm.toString(vault.approverStopped()));
        _castLine(at, "approvalEpoch()(uint64)", "", vm.toString(uint256(vault.approvalEpoch())));
        _castLine(at, "serviceEnd()(uint64)", "", vm.toString(uint256(vault.serviceEnd())));
        _castLine(at, "paused()(bool)", "", vm.toString(vault.paused()));
        _castLine(at, "nextGiftId()(uint256)", "", vm.toString(vault.nextGiftId()));
        _castLine(at, "USDC()(address)", "", vm.toString(vault.USDC()));
        _castLine(at, "ROUTER()(address)", "", vm.toString(vault.ROUTER()));
        _castLine(at, "CL_FACTORY()(address)", "", vm.toString(vault.CL_FACTORY()));
        _castLine(
            at,
            "eip712Domain()(bytes1,string,string,uint256,address,bytes32,uint256[])",
            "",
            string.concat(
                "0x0f, \"Moi\", \"3\", ", vm.toString(block.chainid), ", ", at, ", ", vm.toString(bytes32(0)), ", []"
            )
        );
        address[] memory listed = vault.listedTokens();
        string memory list = "[";
        for (uint256 i = 0; i < listed.length; ++i) {
            list = string.concat(list, i == 0 ? "" : ", ", vm.toString(listed[i]));
        }
        _castLine(at, "listedTokens()(address[])", "", string.concat(list, "]"));
        // At most 32 listed tokens, printed inside forge's local simulation, never on chain.
        for (uint256 i = 0; i < listed.length; ++i) {
            string memory token = vm.toString(listed[i]);
            int24 spacing = vault.tickSpacingOf(listed[i]);
            _castLine(at, "tickSpacingOf(address)(int24)", token, vm.toString(spacing));
            _castLine(at, "poolRoute(address)(bytes32)", token, vm.toString(vault.poolRoute(listed[i])));
            _castLine(
                vm.toString(CL_FACTORY),
                "getPool(address,address,int24)(address)",
                string.concat(vm.toString(USDC), " ", token, " ", vm.toString(spacing)),
                vm.toString(poolOf(listed[i], spacing))
            );
        }
    }

    function _castLine(string memory target, string memory sig, string memory args, string memory expected)
        private
        pure
    {
        string memory tail = bytes(args).length == 0 ? args : string.concat(" ", args);
        console.log(string.concat("cast call ", target, " \"", sig, "\"", tail, " --rpc-url ", PUBLIC_RPC));
        console.log(string.concat("  expect ", expected));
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
