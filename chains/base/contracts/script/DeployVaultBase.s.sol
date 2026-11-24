// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Deploys the product GiftVault (src/GiftVault.sol) on Base mainnet with the ten launch stocks listed, and offers
// its ownership to the owner wallet. The source is the one already deployed and verified on Base Sepolia. The
// token list is read from deployments/base-launch-stocks.json, which chains/base/core writes from the same
// LAUNCH_STOCKS the server prices and buys from (npm run gen:launch there, held by a test).
//
// The deployer owns the vault only until the owner wallet accepts: the script ends by offering ownership, and
// the owner wallet takes it with one call to acceptOwnership(). Until then the deployer can pause, list and
// re-offer, which is what makes a mistyped owner address recoverable.
//
// It needs, in the project's .env: BASE_MAINNET_DEPLOYER_KEY and BASE_MAINNET_DEPLOYER_ADDRESS,
// BASE_MAINNET_APPROVER_KEY and BASE_MAINNET_APPROVER_ADDRESS, BASE_MAINNET_RELAYER_ADDRESS and
// BASE_MAINNET_OWNER_ADDRESS. Four different addresses. The deployer needs a little ETH on Base.
//
// Run every command from the project root, so forge loads the project's .env.
//
// Simulation only. Runs against live Base mainnet state, sends nothing and writes no file:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/DeployVaultBase.s.sol --root chains/base/contracts \
//     --rpc-url base --hardfork base:Cobalt -vvv
//
// Broadcast. Writes deployments/base-mainnet-vault.json during forge's simulation, then sends two transactions:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/DeployVaultBase.s.sol --root chains/base/contracts \
//     --rpc-url base --hardfork base:Cobalt --broadcast --slow --non-interactive -vvv
//
// Record the transaction hashes. Forge learns them only while sending, and foundry.toml lets scripts read only
// ./deployments, so the hashes come out of forge's broadcast log here and go in as an argument:
//   HASHES=$(grep -o '"hash": *"0x[0-9a-fA-F]\{64\}"' \
//     chains/base/contracts/broadcast/DeployVaultBase.s.sol/8453/run-latest.json \
//     | grep -o '0x[0-9a-fA-F]\{64\}' | paste -sd, -)
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/DeployVaultBase.s.sol --root chains/base/contracts \
//     --rpc-url base --sig "recordTransactions(bytes32[])" "[$HASHES]"
//
// Verify on Sourcify from chains/base/contracts, with the ten tokens in the record's order:
//   ~/.foundry/bin/forge.exe verify-contract <vault> src/GiftVault.sol:GiftVault --chain 8453 \
//     --verifier sourcify --constructor-args $(~/.foundry/bin/cast.exe abi-encode \
//     "constructor(address,address,uint64,address[])" <deployer> <approver> 1814399999 "[<token>,...]")
//
// The rehearsal is test/fork/DeployVaultBase.t.sol: this same script on a copy of Base mainnet, then the owner
// wallet accepting and a gift made and opened in each of the ten stocks.

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {GiftVault} from "../src/GiftVault.sol";

contract DeployVaultBase is Script {
    uint256 internal constant BASE_MAINNET_CHAIN_ID = 8453;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end (C7), as on Base Sepolia.
    uint64 internal constant SERVICE_END = 1_814_399_999;
    string internal constant LAUNCH_LIST = "/deployments/base-launch-stocks.json";
    string internal constant RECORD = "/deployments/base-mainnet-vault.json";
    uint256 internal constant LAUNCH_COUNT = 10;
    uint256 internal constant DEPLOY_TX_COUNT = 2;
    /// @dev The deploy and the ownership offer together cost a small part of this at Base's usual fees. Asked
    ///      for up front so a short wallet fails here, before the first transaction, and not between the two.
    uint256 internal constant MIN_DEPLOYER_BALANCE = 0.0005 ether;

    struct Deployment {
        uint256 deployerKey;
        address deployer;
        address approver;
        address relayer;
        address owner;
        uint256 startBlock;
        uint256 startTime;
        address[] tokens;
        GiftVault vault;
    }

    /// @notice Deploys the vault, checks it, offers its ownership to the owner wallet and, when broadcasting,
    ///         writes the deployment record.
    /// @return vault The deployed vault, for the rehearsal to exercise.
    function run() external returns (GiftVault vault) {
        Deployment memory d = _checkNetworkAndKeys();
        _readLaunchList(d);
        _checkNoEarlierDeploy();
        _deployVault(d);
        _offerOwnership(d);
        _writeRecord(d);
        return d.vault;
    }

    /// @notice Adds the deploy's transaction hashes to the record, in the order forge sent them.
    /// @param hashes The hashes from forge's broadcast log: the vault deploy, then the ownership offer.
    function recordTransactions(bytes32[] calldata hashes) external {
        require(block.chainid == BASE_MAINNET_CHAIN_ID, "Refusing to run: this is not Base mainnet (8453)");
        string memory path = string.concat(vm.projectRoot(), RECORD);
        string memory record = vm.readFile(path);
        require(
            vm.parseJsonBool(record, ".deployed"), "The record says the vault is not deployed: broadcast run() first"
        );
        string[] memory steps = vm.parseJsonStringArray(record, ".deploySteps");
        require(hashes.length == steps.length, "The hash count does not match the record's deploySteps");
        string memory list = "[";
        for (uint256 i = 0; i < hashes.length; ++i) {
            require(hashes[i] != bytes32(0), "A hash is zero");
            for (uint256 j = 0; j < i; ++j) {
                require(hashes[j] != hashes[i], "A hash appears twice");
            }
            list = string.concat(list, i == 0 ? "\"" : ",\"", vm.toString(hashes[i]), "\"");
            console2.log(string.concat("   ", steps[i], ": ", vm.toString(hashes[i])));
        }
        vm.writeJson(string.concat(list, "]"), path, ".deployTxHashes");
        console2.log("   written to:", path);
    }

    function _checkNetworkAndKeys() internal view returns (Deployment memory d) {
        console2.log("1. Network and keys");
        require(block.chainid == BASE_MAINNET_CHAIN_ID, "Refusing to run: this is not Base mainnet (8453)");
        d.deployerKey = vm.envUint("BASE_MAINNET_DEPLOYER_KEY");
        d.deployer = vm.addr(d.deployerKey);
        require(
            d.deployer == vm.envAddress("BASE_MAINNET_DEPLOYER_ADDRESS"),
            "BASE_MAINNET_DEPLOYER_KEY does not belong to BASE_MAINNET_DEPLOYER_ADDRESS"
        );
        // The approver's key signs every claim from the first day, so the deploy proves the server holds it.
        d.approver = vm.envAddress("BASE_MAINNET_APPROVER_ADDRESS");
        require(
            vm.addr(vm.envUint("BASE_MAINNET_APPROVER_KEY")) == d.approver,
            "BASE_MAINNET_APPROVER_KEY does not belong to BASE_MAINNET_APPROVER_ADDRESS"
        );
        d.relayer = vm.envAddress("BASE_MAINNET_RELAYER_ADDRESS");
        d.owner = vm.envAddress("BASE_MAINNET_OWNER_ADDRESS");
        _requireFourRoles(d.deployer, d.approver, d.relayer, d.owner);
        require(
            d.deployer.balance >= MIN_DEPLOYER_BALANCE, "The deployer needs at least 0.0005 ETH on Base for the fees"
        );
        d.startBlock = block.number;
        d.startTime = block.timestamp;
        console2.log("   chain id is Base mainnet:", block.chainid);
        console2.log("   simulation block:", d.startBlock);
        console2.log("   deployer:", d.deployer);
        console2.log("   approver:", d.approver);
        console2.log("   relayer:", d.relayer);
        console2.log("   owner wallet, to be offered ownership:", d.owner);
    }

    /// @dev One key, one job (C42): a server key that is also the owner would put the admin powers on the
    ///      server, and a deployer that is also the owner would leave nothing for the owner wallet to accept.
    function _requireFourRoles(address deployer, address approver, address relayer, address owner) internal pure {
        require(owner != address(0) && relayer != address(0), "The owner and the relayer must be set");
        require(
            deployer != approver && deployer != relayer && deployer != owner && approver != relayer && approver != owner
                && relayer != owner,
            "The deployer, the approver, the relayer and the owner must be four different addresses"
        );
    }

    function _readLaunchList(Deployment memory d) internal view {
        console2.log("2. Launch stocks");
        string memory list = vm.readFile(string.concat(vm.projectRoot(), LAUNCH_LIST));
        require(vm.parseJsonUint(list, ".chainId") == BASE_MAINNET_CHAIN_ID, "The launch list is not for Base mainnet");
        d.tokens = vm.parseJsonAddressArray(list, ".tokens");
        string[] memory tickers = vm.parseJsonStringArray(list, ".tickers");
        require(d.tokens.length == LAUNCH_COUNT && tickers.length == LAUNCH_COUNT, "The launch list is not ten stocks");
        for (uint256 i = 0; i < LAUNCH_COUNT; ++i) {
            require(d.tokens[i] != address(0), "A launch token is the zero address");
            for (uint256 j = 0; j < i; ++j) {
                require(d.tokens[j] != d.tokens[i], "A launch token appears twice");
            }
            console2.log(string.concat("   ", tickers[i], ":"), d.tokens[i]);
        }
    }

    /// @dev A second deploy would orphan the vault the first record describes, and every gift in it.
    function _checkNoEarlierDeploy() internal view {
        string memory record = vm.readFile(string.concat(vm.projectRoot(), RECORD));
        require(
            !vm.parseJsonBool(record, ".deployed"),
            "deployments/base-mainnet-vault.json already records a deployed vault: this script runs once"
        );
    }

    function _deployVault(Deployment memory d) internal {
        console2.log("3. GiftVault");
        vm.startBroadcast(d.deployerKey);
        d.vault = new GiftVault(d.deployer, d.approver, SERVICE_END, d.tokens);
        vm.stopBroadcast();

        GiftVault vault = d.vault;
        (address pending, uint64 effectiveAt) = vault.pendingApprover();
        address[] memory listed = vault.listedTokens();
        require(vault.owner() == d.deployer && vault.pendingOwner() == address(0), "The vault's owner is wrong");
        require(vault.approver() == d.approver && pending == address(0) && effectiveAt == 0, "The approver is wrong");
        require(vault.serviceEnd() == SERVICE_END, "The service end is wrong");
        require(listed.length == LAUNCH_COUNT, "The vault did not list ten tokens");
        for (uint256 i = 0; i < LAUNCH_COUNT; ++i) {
            require(
                listed[i] == d.tokens[i] && vault.isListed(d.tokens[i]), "The vault's token list is not the launch list"
            );
            require(vault.liabilities(d.tokens[i]) == 0, "The vault starts owing");
        }
        require(vault.nextGiftId() == 1 && !vault.paused(), "The vault does not start empty and unpaused");
        console2.log("   vault address:", address(vault));
        console2.log("   approver, in effect now:", vault.approver());
        console2.log("   serviceEnd (2027-06-30 23:59:59 UTC):", vault.serviceEnd());
        console2.log("   listed tokens:", listed.length);
        console2.log("   next gift id:", vault.nextGiftId());
    }

    function _offerOwnership(Deployment memory d) internal {
        console2.log("4. Ownership");
        vm.startBroadcast(d.deployerKey);
        d.vault.transferOwnership(d.owner);
        vm.stopBroadcast();
        require(d.vault.owner() == d.deployer, "The deployer should own the vault until the owner wallet accepts");
        require(d.vault.pendingOwner() == d.owner, "Ownership was not offered to the owner wallet");
        console2.log("   owner for now, the deployer:", d.vault.owner());
        console2.log("   offered to, and waiting on acceptOwnership():", d.vault.pendingOwner());
    }

    function _writeRecord(Deployment memory d) internal {
        console2.log("5. Deployment record");
        // Forge runs this during its simulation, before any transaction is sent. Only a broadcast may write the
        // file the server and the site trust, so a simulation can never pose as a deployment.
        string memory path = string.concat(vm.projectRoot(), RECORD);
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            console2.log("   simulation only, so no record was written");
            return;
        }

        string memory o = "vaultDeployment";
        vm.serializeString(o, "network", "base");
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeBool(o, "deployed", true);
        vm.serializeUint(o, "deployBlock", d.startBlock);
        vm.serializeUint(o, "deployTimestamp", d.startTime);
        vm.serializeAddress(o, "vault", address(d.vault));
        vm.serializeAddress(o, "deployer", d.deployer);
        vm.serializeAddress(o, "offeredOwner", d.owner);
        vm.serializeAddress(o, "approver", d.approver);
        vm.serializeAddress(o, "relayer", d.relayer);
        vm.serializeUint(o, "serviceEnd", SERVICE_END);
        vm.serializeAddress(o, "tokens", d.tokens);
        string[] memory steps = new string[](DEPLOY_TX_COUNT);
        steps[0] = "d1 deploy GiftVault";
        steps[1] = "d2 transferOwnership: offer the vault to the owner wallet";
        address[] memory targets = new address[](DEPLOY_TX_COUNT);
        targets[0] = address(d.vault);
        targets[1] = address(d.vault);
        vm.serializeString(o, "deploySteps", steps);
        string memory json = vm.serializeAddress(o, "deployTargets", targets);

        vm.writeJson(json, path);
        console2.log("   broadcast run, record written to:", path);
    }
}
