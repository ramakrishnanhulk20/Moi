// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Deploys the product GiftVault (src/GiftVault.sol) on live Base Sepolia with two listed stand-in stock tokens:
// MOISTc, made by the first Sepolia rehearsal and read from deployments/base-sepolia.json, and MOISTBc, made here the same
// way. MOISTBc is the holder gate for the holders-only drop in RehearseVaultSepolia.s.sol.
//
// Run every command from the project root, so forge loads the project's .env.
//
// Simulation only. Sends nothing and writes no file:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/DeployVaultSepolia.s.sol --root chains/base/contracts \
//     --rpc-url base_sepolia --hardfork base:Cobalt -vvv
//
// Broadcast. Writes deployments/base-sepolia-vault.json during forge's simulation, then sends four transactions:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/DeployVaultSepolia.s.sol --root chains/base/contracts \
//     --rpc-url base_sepolia --hardfork base:Cobalt --broadcast --slow --non-interactive -vvv
//
// Record the transaction hashes. Forge learns them only while sending, and foundry.toml lets scripts read only
// ./deployments, so the hashes come out of forge's broadcast log here and go in as an argument:
//   HASHES=$(grep -o '"hash": *"0x[0-9a-fA-F]\{64\}"' \
//     chains/base/contracts/broadcast/DeployVaultSepolia.s.sol/84532/run-latest.json \
//     | grep -o '0x[0-9a-fA-F]\{64\}' | paste -sd, -)
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/DeployVaultSepolia.s.sol --root chains/base/contracts \
//     --rpc-url base_sepolia --sig "recordTransactions(bytes32[])" "[$HASHES]"
//
// Verify on Sourcify from chains/base/contracts. In the first rehearsal the in-script --verify failed on paths under --root:
//   ~/.foundry/bin/forge.exe verify-contract <vault> src/GiftVault.sol:GiftVault --chain 84532 \
//     --verifier sourcify --constructor-args $(~/.foundry/bin/cast.exe abi-encode \
//     "constructor(address,address,uint64,address[])" <owner> <approver> 1814399999 "[<MOISTc>,<MOISTBc>]")

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftVault} from "../src/GiftVault.sol";
import {StandInToken} from "./StandInToken.sol";

contract DeployVaultSepolia is Script {
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84532;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end (threat model C7).
    uint64 internal constant SERVICE_END = 1_814_399_999;
    string internal constant M1B_RECORD = "/deployments/base-sepolia.json";
    string internal constant RECORD = "/deployments/base-sepolia-vault.json";
    string internal constant MOISTBC_NAME = "Moi Stand-in Stock B";
    string internal constant MOISTBC_SYMBOL = "MOISTBc";
    /// @dev The same creation mints MOISTc got in the first rehearsal, at 8 decimals: 1,000 tokens to the deployer and 10 to a
    ///      second fresh holder, because StandInToken.initCalls always mints to two holders.
    uint256 internal constant DEPLOYER_MINT = 1_000e8;
    uint256 internal constant SECOND_HOLDER_MINT = 10e8;
    uint256 internal constant DEPLOY_TX_COUNT = 4;

    /// @dev Everything one deploy creates. The deployer key stays in memory; the record writer never reads it.
    struct Deployment {
        uint256 deployerKey;
        address deployer;
        address approver;
        uint256 startBlock;
        uint256 startTime;
        address moistc;
        uint64 moistcBlockList;
        address blocked;
        uint64 blockList;
        uint64 seizeExempt;
        bytes32 salt;
        address secondHolder;
        address moistbc;
        GiftVault vault;
    }

    /// @notice Makes MOISTBc, deploys the vault listing MOISTc and MOISTBc, and writes the deployment record.
    /// @dev Reverts on any network other than Base Sepolia, on keys that do not match their addresses in .env,
    ///      when the rehearsal's record or MOISTc's live setup is not what the rehearsal relies on, when a broadcast would
    ///      overwrite an existing record, and on any result that differs from what each step expects.
    function run() external {
        Deployment memory d = _checkNetworkAndKeys();
        _checkMoistc(d);
        _createMoistbc(d);
        _deployVault(d);
        _writeRecord(d);
    }

    /// @notice Adds the four deploy transaction hashes, in sending order, to the record as deployTxHashes.
    /// @param hashes The hashes from broadcast/DeployVaultSepolia.s.sol/84532/run-latest.json, in file order.
    /// @dev Sends nothing. Reverts off Base Sepolia, without a record, on a count that differs from the record's
    ///      deploySteps, and on a zero or repeated hash. prove-vault-sepolia.sh checks each receipt live.
    function recordTransactions(bytes32[] calldata hashes) external {
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "Refusing to run: this is not Base Sepolia (84532)");
        string memory path = string.concat(vm.projectRoot(), RECORD);
        require(vm.exists(path), "No deployments/base-sepolia-vault.json yet: broadcast run() first");
        string[] memory steps = vm.parseJsonStringArray(vm.readFile(path), ".deploySteps");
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
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "Refusing to run: this is not Base Sepolia (84532)");
        d.deployerKey = vm.envUint("SEPOLIA_DEPLOYER_KEY");
        d.deployer = vm.addr(d.deployerKey);
        require(
            d.deployer == vm.envAddress("SEPOLIA_DEPLOYER_ADDRESS"),
            "SEPOLIA_DEPLOYER_KEY does not belong to SEPOLIA_DEPLOYER_ADDRESS"
        );
        d.approver = vm.envAddress("SEPOLIA_APPROVER_ADDRESS");
        // The rehearsal signs approvals with the key, so the vault must be deployed with that key's address.
        require(
            vm.addr(vm.envUint("SEPOLIA_APPROVER_KEY")) == d.approver,
            "SEPOLIA_APPROVER_KEY does not belong to SEPOLIA_APPROVER_ADDRESS"
        );
        // C42: the owner and the approver are separate keys.
        require(d.approver != d.deployer, "The approver must not be the deployer");
        d.startBlock = block.number;
        d.startTime = block.timestamp;
        console2.log("   chain id is Base Sepolia:", block.chainid);
        console2.log("   simulation block:", d.startBlock);
        console2.log("   simulation timestamp:", d.startTime);
        console2.log("   deployer key matches SEPOLIA_DEPLOYER_ADDRESS:", d.deployer);
        console2.log("   deployer ETH balance in wei:", d.deployer.balance);
        console2.log("   approver key matches SEPOLIA_APPROVER_ADDRESS:", d.approver);
    }

    function _checkMoistc(Deployment memory d) internal view {
        console2.log("2. MOISTc, the first stand-in token, read live");
        string memory m1b = vm.readFile(string.concat(vm.projectRoot(), M1B_RECORD));
        require(
            vm.parseJsonUint(m1b, ".chainId") == BASE_SEPOLIA_CHAIN_ID && !vm.parseJsonBool(m1b, ".simulationOnly"),
            "deployments/base-sepolia.json is not a Base Sepolia broadcast record"
        );
        d.moistc = vm.parseJsonAddress(m1b, ".standInToken");
        // forge-lint: disable-next-line(unsafe-typecast)
        d.moistcBlockList = uint64(vm.parseJsonUint(m1b, ".blockListPolicyId"));
        d.blocked = vm.parseJsonAddress(m1b, ".blockedAddress");

        IB20Asset token = IB20Asset(d.moistc);
        require(StdPrecompiles.B20_FACTORY.isB20Initialized(d.moistc), "MOISTc is not a live B20 token");
        require(
            token.decimals() == StandInToken.DECIMALS
                && keccak256(bytes(token.symbol())) == keccak256(bytes(StandInToken.SYMBOL)),
            "MOISTc's decimals or symbol changed"
        );
        _requireScopes(token, d.moistcBlockList, "MOISTc");
        require(
            !StdPrecompiles.POLICY_REGISTRY.isAuthorized(d.moistcBlockList, d.blocked),
            "The rehearsal's blocked address is no longer on MOISTc's block list"
        );
        require(
            StdPrecompiles.POLICY_REGISTRY.isAuthorized(d.moistcBlockList, d.deployer),
            "MOISTc's block list refuses the deployer"
        );
        console2.log("   MOISTc address:", d.moistc);
        console2.log("   sender, receiver, executor and mint-receiver scopes use list:", d.moistcBlockList);
        console2.log("   still blocked by that list:", d.blocked);
        console2.log("   deployer MOISTc balance, raw units:", token.balanceOf(d.deployer));
        console2.log("   uiMultiplier (2e18 is the 2-for-1 split):", token.uiMultiplier());
    }

    function _createMoistbc(Deployment memory d) internal {
        console2.log("3. MOISTBc, the second stand-in token, made like MOISTc");
        vm.startBroadcast(d.deployerKey);
        d.blockList = StdPrecompiles.POLICY_REGISTRY.createPolicy(d.deployer, IPolicyRegistry.PolicyType.BLOCKLIST);
        d.seizeExempt = StdPrecompiles.POLICY_REGISTRY.createPolicy(d.deployer, IPolicyRegistry.PolicyType.BLOCKLIST);
        vm.stopBroadcast();
        require(
            StdPrecompiles.POLICY_REGISTRY.policyAdmin(d.blockList) == d.deployer
                && StdPrecompiles.POLICY_REGISTRY.policyAdmin(d.seizeExempt) == d.deployer,
            "The deployer is not the admin of both new lists"
        );

        d.secondHolder = _freshAddress(d, "moi-vault-moistbc-second-holder");
        d.salt = keccak256(abi.encode("moi-stand-in-stock-b", d.startTime));
        address predicted =
            StdPrecompiles.B20_FACTORY.getB20Address(IB20Factory.B20Variant.ASSET, d.deployer, d.salt);
        bytes[] memory calls = StandInToken.initCalls(
            d.deployer, d.blockList, d.seizeExempt, d.deployer, DEPLOYER_MINT, d.secondHolder, SECOND_HOLDER_MINT
        );
        bytes memory params =
            B20FactoryLib.encodeAssetCreateParams(MOISTBC_NAME, MOISTBC_SYMBOL, d.deployer, StandInToken.DECIMALS);
        vm.startBroadcast(d.deployerKey);
        d.moistbc = StdPrecompiles.B20_FACTORY.createB20(IB20Factory.B20Variant.ASSET, d.salt, params, calls);
        vm.stopBroadcast();

        IB20Asset token = IB20Asset(d.moistbc);
        require(d.moistbc == predicted, "MOISTBc is not at the factory's predicted address");
        require(StdPrecompiles.B20_FACTORY.isB20Initialized(d.moistbc), "The factory does not report MOISTBc live");
        require(
            token.decimals() == StandInToken.DECIMALS
                && keccak256(bytes(token.symbol())) == keccak256(bytes(MOISTBC_SYMBOL)),
            "MOISTBc's decimals or symbol are wrong"
        );
        _requireScopes(token, d.blockList, "MOISTBc");
        require(
            token.policyId(B20Constants.SEIZE_EXEMPT_POLICY) == d.seizeExempt,
            "MOISTBc's seize-exempt scope is not its list S"
        );
        require(
            token.hasRole(B20Constants.DEFAULT_ADMIN_ROLE, d.deployer) && token.hasRole(B20Constants.MINT_ROLE, d.deployer)
                && token.hasRole(B20Constants.PAUSE_ROLE, d.deployer)
                && token.hasRole(B20Constants.UNPAUSE_ROLE, d.deployer)
                && token.hasRole(B20Constants.OPERATOR_ROLE, d.deployer)
                && token.hasRole(B20Constants.SEIZE_ROLE, d.deployer),
            "The deployer is missing a MOISTBc role"
        );
        require(
            token.balanceOf(d.deployer) == DEPLOYER_MINT && token.balanceOf(d.secondHolder) == SECOND_HOLDER_MINT,
            "The MOISTBc creation mints did not land"
        );
        console2.log("   list B, for transfers and mints, has policy id:", d.blockList);
        console2.log("   list S, for seize-exempt holders, has policy id:", d.seizeExempt);
        console2.log("   MOISTBc address, at the factory's predicted address:", d.moistbc);
        console2.log(string.concat("   ", token.name(), " (", token.symbol(), "), decimals:"), token.decimals());
        console2.log("   deployer holds admin, mint, pause, unpause, operator and seize roles");
        console2.log("   minted to the deployer, raw units:", token.balanceOf(d.deployer));
        console2.log("   minted to a fresh second holder, raw units:", token.balanceOf(d.secondHolder));
    }

    function _deployVault(Deployment memory d) internal {
        console2.log("4. GiftVault");
        address[] memory tokens = new address[](2);
        tokens[0] = d.moistc;
        tokens[1] = d.moistbc;
        vm.startBroadcast(d.deployerKey);
        d.vault = new GiftVault(d.deployer, d.approver, SERVICE_END, tokens);
        vm.stopBroadcast();

        GiftVault vault = d.vault;
        (address pending, uint64 effectiveAt) = vault.pendingApprover();
        address[] memory listed = vault.listedTokens();
        require(vault.owner() == d.deployer && vault.pendingOwner() == address(0), "The vault's owner is wrong");
        require(vault.approver() == d.approver && pending == address(0) && effectiveAt == 0, "The approver is wrong");
        require(vault.serviceEnd() == SERVICE_END, "The service end is wrong");
        require(
            listed.length == 2 && listed[0] == d.moistc && listed[1] == d.moistbc && vault.isListed(d.moistc)
                && vault.isListed(d.moistbc),
            "The vault's token list is not MOISTc then MOISTBc"
        );
        require(vault.nextGiftId() == 1 && !vault.paused(), "The vault does not start empty and unpaused");
        require(vault.liabilities(d.moistc) == 0 && vault.liabilities(d.moistbc) == 0, "The vault starts owing");
        console2.log("   vault address:", address(vault));
        console2.log("   owner:", vault.owner());
        console2.log("   approver, in effect now:", vault.approver());
        console2.log("   serviceEnd (2027-06-30 23:59:59 UTC):", vault.serviceEnd());
        console2.log("   listed tokens:", listed[0], listed[1]);
        console2.log("   next gift id:", vault.nextGiftId());
    }

    function _writeRecord(Deployment memory d) internal {
        console2.log("5. Deployment record");
        // Forge runs this during its simulation, before any transaction is sent. Only a broadcast may write the
        // file the rehearsal and prove-vault-sepolia.sh trust, so a simulation can never pose as a deployment.
        string memory path = string.concat(vm.projectRoot(), RECORD);
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            console2.log("   simulation only, so no record was written");
            return;
        }
        // A second deploy would orphan the vault the first record describes.
        require(!vm.exists(path), "deployments/base-sepolia-vault.json already exists: move it away to redeploy");

        string memory o = "vaultDeployment";
        vm.serializeString(o, "network", "base-sepolia");
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeUint(o, "deployBlock", d.startBlock);
        vm.serializeUint(o, "deployTimestamp", d.startTime);
        vm.serializeAddress(o, "vault", address(d.vault));
        vm.serializeAddress(o, "owner", d.deployer);
        vm.serializeAddress(o, "approver", d.approver);
        vm.serializeUint(o, "serviceEnd", SERVICE_END);
        vm.serializeAddress(o, "tokenMOISTc", d.moistc);
        vm.serializeUint(o, "moistcBlockListPolicyId", d.moistcBlockList);
        vm.serializeAddress(o, "blockedAddress", d.blocked);
        vm.serializeAddress(o, "tokenMOISTBc", d.moistbc);
        vm.serializeBytes32(o, "moistbcSalt", d.salt);
        vm.serializeUint(o, "moistbcBlockListPolicyId", d.blockList);
        vm.serializeUint(o, "moistbcSeizeExemptPolicyId", d.seizeExempt);
        vm.serializeAddress(o, "moistbcSecondHolder", d.secondHolder);
        (string[] memory steps, address[] memory targets) = _deploySteps(d);
        vm.serializeString(o, "deploySteps", steps);
        string memory json = vm.serializeAddress(o, "deployTargets", targets);

        vm.createDir(string.concat(vm.projectRoot(), "/deployments"), true);
        vm.writeJson(json, path);
        console2.log("   broadcast run, record written to:", path);
    }

    /// @dev One label and one target per transaction, in the order forge sends them. The vault deploy's target
    ///      is the address it creates.
    function _deploySteps(Deployment memory d)
        internal
        pure
        returns (string[] memory steps, address[] memory targets)
    {
        steps = new string[](DEPLOY_TX_COUNT);
        targets = new address[](DEPLOY_TX_COUNT);
        steps[0] = "d1 createPolicy: MOISTBc list B, transfers and mints";
        steps[1] = "d2 createPolicy: MOISTBc list S, seize-exempt";
        steps[2] = "d3 createB20: MOISTBc";
        steps[3] = "d4 deploy GiftVault";
        targets[0] = StdPrecompiles.POLICY_REGISTRY_ADDRESS;
        targets[1] = StdPrecompiles.POLICY_REGISTRY_ADDRESS;
        targets[2] = StdPrecompiles.B20_FACTORY_ADDRESS;
        targets[3] = address(d.vault);
    }

    function _requireScopes(IB20Asset token, uint64 blockList, string memory symbol) internal view {
        require(
            token.policyId(B20Constants.TRANSFER_SENDER_POLICY) == blockList
                && token.policyId(B20Constants.TRANSFER_RECEIVER_POLICY) == blockList
                && token.policyId(B20Constants.TRANSFER_EXECUTOR_POLICY) == blockList
                && token.policyId(B20Constants.MINT_RECEIVER_POLICY) == blockList,
            string.concat(symbol, "'s sender, receiver, executor and mint-receiver scopes are not one block list")
        );
    }

    /// @dev The seed mixes in the deployer key, so nobody who reads this file and the public start time can
    ///      rebuild the key. It exists only in memory for this run and is never written anywhere.
    function _freshAddress(Deployment memory d, string memory label) internal returns (address) {
        string memory runLabel = string.concat(label, "-", vm.toString(d.startTime));
        return vm.createWallet(uint256(keccak256(abi.encode(d.deployerKey, runLabel))), runLabel).addr;
    }
}
