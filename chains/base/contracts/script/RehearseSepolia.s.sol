// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Rehearses Moi's first slice on live Base Sepolia: a stand-in stock token made through Base's real B20
// factory, a GiftVault, one gift claimed end to end, a second gift left open to be refunded later, and two
// issuer actions on the token (block an address, schedule a 2-for-1 split).
//
// Run every command from the project root. Forge loads .env from the working directory, so the keys come
// from the project's .env through vm.env cheatcodes, and --root points forge at this package.
//
// Dry run. Sends nothing; simulates on a copy of Sepolia and writes deployments/base-sepolia.dry-run.json.
// While the deployer holds no Sepolia ETH it records no transactions, so forge prints no gas estimate:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/RehearseSepolia.s.sol --root chains/base/contracts \
//     --fork-url https://sepolia.base.org --hardfork base:Cobalt -vvv
//
// Broadcast, once SEPOLIA_DEPLOYER_ADDRESS holds Sepolia ETH. Writes deployments/base-sepolia.json:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/RehearseSepolia.s.sol --root chains/base/contracts \
//     --rpc-url base_sepolia --hardfork base:Cobalt --broadcast --slow --non-interactive \
//     --verify --verifier sourcify -vvv
//
// Forge builds every transaction during its simulation, so the broadcast must land within two minutes of
// it: the split is scheduled two minutes out, and the token refuses a split time that is already past.
//
// Seize and pause rehearsal. Only on purpose, after the broadcast above, because it reads base-sepolia.json:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/RehearseSepolia.s.sol --root chains/base/contracts \
//     --rpc-url base_sepolia --hardfork base:Cobalt --sig "rehearseSeizeAndPause()" \
//     --broadcast --slow --non-interactive -vvv

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {Vm, VmSafe} from "forge-std/Vm.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
// The Sepolia rehearsal deployed this exact source (Sourcify exact match at 0xE92e18cfd4fFAf8AE121c07bcfcF47af4D319Fcf); the product vault is src/GiftVault.sol.
import {GiftVault} from "./legacy/GiftVaultM1.sol";
import {StandInToken} from "./StandInToken.sol";

contract RehearseSepolia is Script {
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84532;
    /// @dev Token amounts are raw units at 8 decimals: 1e8 is one token.
    uint256 internal constant DEPLOYER_MINT = 1_000e8;
    uint256 internal constant BAD_MINT = 10e8;
    uint256 internal constant CLAIM_GIFT_AMOUNT = 1.5e8;
    uint256 internal constant REFUND_GIFT_AMOUNT = 0.5e8;
    /// @dev The vault's one-hour minimum plus five minutes for the broadcast to land after the simulation.
    uint64 internal constant GIFT_LIFETIME = 1 hours + 5 minutes;
    /// @dev Inside the vault's 15-minute cap on approval deadlines, with room for the broadcast to land.
    uint64 internal constant APPROVAL_WINDOW = 10 minutes;
    uint256 internal constant SPLIT_MULTIPLIER = 2e18;
    uint256 internal constant SPLIT_DELAY = 120;
    bytes32 internal constant SEIZE_MEMO = "moi seize rehearsal";
    string internal constant DEPLOYMENT_FILE = "/deployments/base-sepolia.json";
    string internal constant DRY_RUN_FILE = "/deployments/base-sepolia.dry-run.json";

    /// @dev Everything one run creates. Private keys stay in memory; the record writer never reads them.
    struct Rehearsal {
        uint256 deployerKey;
        address deployer;
        bool recordsTransactions;
        uint256 approverKey;
        address approver;
        uint256 startBlock;
        uint256 startTime;
        uint64 blockList;
        uint64 seizeExempt;
        bytes32 salt;
        address bad;
        address token;
        GiftVault vault;
        Vm.Wallet claimKey;
        uint256 claimGiftId;
        uint64 claimGiftExpiry;
        address recipient;
        uint64 approvalDeadline;
        bytes keySignature;
        bytes approval;
        uint256 refundGiftId;
        uint64 refundGiftExpiry;
        uint256 splitAt;
    }

    /// @notice Runs the whole rehearsal, steps a to i, and logs each step with its result.
    /// @dev Reverts on any network other than Base Sepolia, on keys that do not match their addresses in
    ///      .env, and on any step whose on-chain result differs from what the step expects.
    function run() external {
        _rehearse();
    }

    /// @notice Rehearses the issuer powers run() leaves alone: pause transfers, make the bad address seizable,
    ///         seize its whole balance to the deployer while transfers are paused, then unpause.
    /// @dev Not part of run(). Run it only on purpose, after run() was broadcast, with the --sig command at
    ///      the top of this file. Follows the pause and seize steps in Base's B20 documentation. It unpauses
    ///      before it ends, because the open refund gift needs transfers to work. Reverts if
    ///      deployments/base-sepolia.json is missing, on the wrong network, if SEPOLIA_DEPLOYER_KEY is not the
    ///      key that ran the rehearsal, or if the bad address holds nothing.
    function rehearseSeizeAndPause() external {
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "Refusing to run: this is not Base Sepolia (84532)");
        string memory path = string.concat(vm.projectRoot(), DEPLOYMENT_FILE);
        require(vm.exists(path), "No deployments/base-sepolia.json yet: broadcast run() first");
        string memory json = vm.readFile(path);
        Rehearsal memory r;
        r.deployerKey = vm.envUint("SEPOLIA_DEPLOYER_KEY");
        r.deployer = vm.addr(r.deployerKey);
        require(r.deployer == vm.parseJsonAddress(json, ".owner"), "SEPOLIA_DEPLOYER_KEY did not run the rehearsal");
        r.recordsTransactions = _recordsTransactions(r.deployer);
        r.token = vm.parseJsonAddress(json, ".standInToken");
        r.seizeExempt = uint64(vm.parseJsonUint(json, ".seizeExemptPolicyId"));
        r.bad = vm.parseJsonAddress(json, ".blockedAddress");
        _seizeAndPause(r);
    }

    function _rehearse() internal returns (Rehearsal memory r) {
        r = _checkNetworkAndKeys();
        _createPolicies(r);
        _createStandInToken(r);
        _deployVault(r);
        _createClaimGift(r);
        _claim(r);
        _createRefundGift(r);
        _issuerActions(r);
        _writeDeployment(r);
    }

    function _checkNetworkAndKeys() internal view returns (Rehearsal memory r) {
        console2.log("a. Network and keys");
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "Refusing to run: this is not Base Sepolia (84532)");
        r.deployerKey = vm.envUint("SEPOLIA_DEPLOYER_KEY");
        r.deployer = vm.addr(r.deployerKey);
        require(
            r.deployer == vm.envAddress("SEPOLIA_DEPLOYER_ADDRESS"),
            "SEPOLIA_DEPLOYER_KEY does not belong to SEPOLIA_DEPLOYER_ADDRESS"
        );
        // The vault is deployed with the address and claims are signed with the key, so they must agree.
        r.approverKey = vm.envUint("SEPOLIA_APPROVER_KEY");
        r.approver = vm.addr(r.approverKey);
        require(
            r.approver == vm.envAddress("SEPOLIA_APPROVER_ADDRESS"),
            "SEPOLIA_APPROVER_KEY does not belong to SEPOLIA_APPROVER_ADDRESS"
        );
        r.startBlock = block.number;
        r.startTime = block.timestamp;
        r.recordsTransactions = _recordsTransactions(r.deployer);
        console2.log("   chain id is Base Sepolia:", block.chainid);
        console2.log("   simulation block:", r.startBlock);
        console2.log("   simulation timestamp:", r.startTime);
        console2.log("   deployer key matches SEPOLIA_DEPLOYER_ADDRESS:", r.deployer);
        console2.log("   deployer ETH balance in wei:", r.deployer.balance);
        console2.log("   approver key matches SEPOLIA_APPROVER_ADDRESS:", r.approver);
        if (!r.recordsTransactions) {
            console2.log("   the deployer has no Sepolia ETH, so this dry run acts as the deployer and records no");
            console2.log("   transactions; forge's gas estimate appears once the deployer is funded");
        }
    }

    function _createPolicies(Rehearsal memory r) internal {
        console2.log("b. Two block lists in Base's Policy Registry");
        _begin(r);
        r.blockList = StdPrecompiles.POLICY_REGISTRY.createPolicy(r.deployer, IPolicyRegistry.PolicyType.BLOCKLIST);
        r.seizeExempt = StdPrecompiles.POLICY_REGISTRY.createPolicy(r.deployer, IPolicyRegistry.PolicyType.BLOCKLIST);
        _end(r);
        require(
            StdPrecompiles.POLICY_REGISTRY.policyAdmin(r.blockList) == r.deployer
                && StdPrecompiles.POLICY_REGISTRY.policyAdmin(r.seizeExempt) == r.deployer,
            "The deployer is not the admin of both new lists"
        );
        console2.log("   list B, for transfers and mints, has policy id:", r.blockList);
        console2.log("   list S, for seize-exempt holders, has policy id:", r.seizeExempt);
        console2.log("   admin of both lists:", r.deployer);
    }

    function _createStandInToken(Rehearsal memory r) internal {
        console2.log("c. Stand-in stock token from Base's B20 factory");
        r.bad = _freshWallet(r, "moi-rehearsal-bad").addr;
        r.salt = keccak256(abi.encode("moi-stand-in-stock", r.startTime));
        address predicted =
            StdPrecompiles.B20_FACTORY.getB20Address(IB20Factory.B20Variant.ASSET, r.deployer, r.salt);
        bytes[] memory calls = StandInToken.initCalls(
            r.deployer, r.blockList, r.seizeExempt, r.deployer, DEPLOYER_MINT, r.bad, BAD_MINT
        );
        _begin(r);
        r.token = StdPrecompiles.B20_FACTORY.createB20(
            IB20Factory.B20Variant.ASSET, r.salt, StandInToken.createParams(r.deployer), calls
        );
        _end(r);

        IB20Asset token = IB20Asset(r.token);
        require(r.token == predicted, "The token is not at the factory's predicted address");
        require(StdPrecompiles.B20_FACTORY.isB20Initialized(r.token), "The factory does not report the token live");
        require(token.decimals() == StandInToken.DECIMALS, "The token does not have 8 decimals");
        require(
            token.policyId(B20Constants.TRANSFER_SENDER_POLICY) == r.blockList
                && token.policyId(B20Constants.TRANSFER_RECEIVER_POLICY) == r.blockList
                && token.policyId(B20Constants.TRANSFER_EXECUTOR_POLICY) == r.blockList
                && token.policyId(B20Constants.MINT_RECEIVER_POLICY) == r.blockList
                && token.policyId(B20Constants.SEIZE_EXEMPT_POLICY) == r.seizeExempt,
            "The token's policy scopes are not bound to lists B and S"
        );
        require(
            token.hasRole(B20Constants.DEFAULT_ADMIN_ROLE, r.deployer) && token.hasRole(B20Constants.MINT_ROLE, r.deployer)
                && token.hasRole(B20Constants.PAUSE_ROLE, r.deployer)
                && token.hasRole(B20Constants.UNPAUSE_ROLE, r.deployer)
                && token.hasRole(B20Constants.OPERATOR_ROLE, r.deployer)
                && token.hasRole(B20Constants.SEIZE_ROLE, r.deployer),
            "The deployer is missing a token role"
        );
        require(
            token.balanceOf(r.deployer) == DEPLOYER_MINT && token.balanceOf(r.bad) == BAD_MINT,
            "The creation mints did not land"
        );
        console2.log("   token address, at the factory's predicted address:", r.token);
        console2.log(string.concat("   ", token.name(), " (", token.symbol(), "), decimals:"), token.decimals());
        console2.log("   sender, receiver, executor and mint-receiver scopes use list B:", r.blockList);
        console2.log("   seize-exempt scope uses list S:", r.seizeExempt);
        console2.log("   deployer holds admin, mint, pause, unpause, operator and seize roles");
        console2.log("   minted to the deployer, raw units:", token.balanceOf(r.deployer));
        console2.log("   fresh bad address for this run:", r.bad);
        console2.log("   minted to the bad address, raw units:", token.balanceOf(r.bad));
    }

    function _deployVault(Rehearsal memory r) internal {
        console2.log("d. GiftVault");
        address[] memory tokens = new address[](1);
        tokens[0] = r.token;
        _begin(r);
        r.vault = new GiftVault(r.deployer, r.approver, tokens);
        _end(r);
        require(
            r.vault.owner() == r.deployer && r.vault.approver() == r.approver && r.vault.isListed(r.token),
            "The vault's owner, approver or token list is wrong"
        );
        console2.log("   vault address:", address(r.vault));
        console2.log("   owner:", r.vault.owner());
        console2.log("   approver:", r.vault.approver());
        console2.log("   stand-in token listed:", r.vault.isListed(r.token));
    }

    function _createClaimGift(Rehearsal memory r) internal {
        console2.log("e. Gift 1: 1.5 tokens, to be claimed now");
        r.claimKey = _freshWallet(r, "moi-claim-key-1");
        bytes memory keyProof = _sign(r.claimKey.privateKey, r.vault.registerDigest(r.deployer));
        r.claimGiftExpiry = uint64(block.timestamp) + GIFT_LIFETIME;
        _begin(r);
        require(IB20(r.token).approve(address(r.vault), CLAIM_GIFT_AMOUNT), "approve returned false");
        r.claimGiftId =
            r.vault.createGift(r.token, CLAIM_GIFT_AMOUNT, r.claimKey.addr, r.claimGiftExpiry, keyProof);
        _end(r);
        GiftVault.Gift memory gift = r.vault.getGift(r.claimGiftId);
        require(gift.state == GiftVault.State.Open && gift.amount == CLAIM_GIFT_AMOUNT, "Gift 1 is not Open");
        require(IB20(r.token).balanceOf(address(r.vault)) == CLAIM_GIFT_AMOUNT, "The vault did not receive gift 1");
        console2.log("   gift id:", r.claimGiftId);
        console2.log("   amount in raw units:", gift.amount);
        console2.log("   expiry timestamp:", gift.expiry);
        console2.log("   fresh claim key address:", gift.claimKey);
        console2.log("   vault balance in raw units:", IB20(r.token).balanceOf(address(r.vault)));
    }

    function _claim(Rehearsal memory r) internal {
        console2.log("f. Claim gift 1 to a fresh recipient, submitted by the deployer");
        r.recipient = _freshWallet(r, "moi-rehearsal-recipient").addr;
        r.approvalDeadline = uint64(block.timestamp) + APPROVAL_WINDOW;
        r.keySignature = _sign(r.claimKey.privateKey, r.vault.claimDigest(r.claimGiftId, r.recipient));
        r.approval = _sign(r.approverKey, r.vault.approvalDigest(r.claimGiftId, r.recipient, r.approvalDeadline));
        uint256 balanceBefore = IB20(r.token).balanceOf(r.recipient);
        _begin(r);
        r.vault.claim(r.claimGiftId, r.recipient, r.keySignature, r.approvalDeadline, r.approval);
        _end(r);
        uint256 received = IB20(r.token).balanceOf(r.recipient) - balanceBefore;
        require(received == CLAIM_GIFT_AMOUNT, "The recipient did not receive exactly 150000000 raw units");
        require(r.vault.getGift(r.claimGiftId).state == GiftVault.State.Claimed, "Gift 1 is not Claimed");
        console2.log("   fresh recipient:", r.recipient);
        console2.log("   approval deadline timestamp:", r.approvalDeadline);
        console2.log("   recipient balance rose by exactly, raw units:", received);
        console2.log("   gift 1 state is Claimed:", r.vault.getGift(r.claimGiftId).state == GiftVault.State.Claimed);
        console2.log("   vault still owes for this token, raw units:", r.vault.liabilities(r.token));
    }

    function _createRefundGift(Rehearsal memory r) internal {
        console2.log("g. Gift 2: 0.5 tokens, left open to be refunded after expiry");
        Vm.Wallet memory claimKey = _freshWallet(r, "moi-claim-key-2");
        bytes memory keyProof = _sign(claimKey.privateKey, r.vault.registerDigest(r.deployer));
        r.refundGiftExpiry = uint64(block.timestamp) + GIFT_LIFETIME;
        _begin(r);
        require(IB20(r.token).approve(address(r.vault), REFUND_GIFT_AMOUNT), "approve returned false");
        r.refundGiftId =
            r.vault.createGift(r.token, REFUND_GIFT_AMOUNT, claimKey.addr, r.refundGiftExpiry, keyProof);
        _end(r);
        GiftVault.Gift memory gift = r.vault.getGift(r.refundGiftId);
        require(gift.state == GiftVault.State.Open && gift.amount == REFUND_GIFT_AMOUNT, "Gift 2 is not Open");
        console2.log("   gift id:", r.refundGiftId);
        console2.log("   amount in raw units:", gift.amount);
        console2.log("   expiry timestamp, refundable by anyone from then on:", gift.expiry);
    }

    function _issuerActions(Rehearsal memory r) internal {
        console2.log("h. Issuer actions on the stand-in token");
        address[] memory accounts = new address[](1);
        accounts[0] = r.bad;
        r.splitAt = block.timestamp + SPLIT_DELAY;
        IB20Asset token = IB20Asset(r.token);
        _begin(r);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(r.blockList, true, accounts);
        token.updateUIMultiplier(SPLIT_MULTIPLIER, r.splitAt);
        _end(r);
        require(!StdPrecompiles.POLICY_REGISTRY.isAuthorized(r.blockList, r.bad), "The bad address is not blocked");
        require(
            token.newUIMultiplier() == SPLIT_MULTIPLIER && token.effectiveAt() == r.splitAt,
            "The split is not scheduled"
        );
        console2.log("   list B now blocks the bad address:", !StdPrecompiles.POLICY_REGISTRY.isAuthorized(r.blockList, r.bad));
        console2.log("   newUIMultiplier (2e18 is a 2-for-1 split):", token.newUIMultiplier());
        console2.log("   effectiveAt timestamp:", token.effectiveAt());
        console2.log("   uiMultiplier until then:", token.uiMultiplier());
        console2.log("   no pause and no seize here; see rehearseSeizeAndPause()");
    }

    function _writeDeployment(Rehearsal memory r) internal {
        console2.log("i. Deployment record");
        // Forge runs this during its simulation, before any transaction is sent. Only a broadcast run may
        // write the file prove-sepolia.sh trusts, so a dry run can never pose as a deployment.
        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        string memory path = string.concat(vm.projectRoot(), broadcasting ? DEPLOYMENT_FILE : DRY_RUN_FILE);

        string memory o = "deployment";
        vm.serializeString(o, "network", "base-sepolia");
        vm.serializeBool(o, "simulationOnly", !broadcasting);
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeUint(o, "startBlock", r.startBlock);
        vm.serializeUint(o, "startTimestamp", r.startTime);
        vm.serializeAddress(o, "standInToken", r.token);
        vm.serializeString(o, "standInSymbol", StandInToken.SYMBOL);
        vm.serializeBytes32(o, "standInSalt", r.salt);
        vm.serializeUint(o, "blockListPolicyId", r.blockList);
        vm.serializeUint(o, "seizeExemptPolicyId", r.seizeExempt);
        vm.serializeAddress(o, "vault", address(r.vault));
        vm.serializeAddress(o, "owner", r.deployer);
        vm.serializeAddress(o, "approver", r.approver);
        vm.serializeAddress(o, "recipient", r.recipient);
        vm.serializeAddress(o, "blockedAddress", r.bad);
        vm.serializeUint(o, "claimedGiftId", r.claimGiftId);
        vm.serializeUint(o, "claimedGiftAmount", CLAIM_GIFT_AMOUNT);
        vm.serializeUint(o, "claimedGiftExpiry", r.claimGiftExpiry);
        // The two signatures the claim transaction already published in its calldata. The gift is Claimed,
        // so they can never pay again; prove-sepolia.sh replays them to show that.
        vm.serializeUint(o, "claimApprovalDeadline", r.approvalDeadline);
        vm.serializeBytes(o, "claimReplayKeySignature", r.keySignature);
        vm.serializeBytes(o, "claimReplayApproval", r.approval);
        vm.serializeUint(o, "refundGiftId", r.refundGiftId);
        vm.serializeUint(o, "refundGiftAmount", REFUND_GIFT_AMOUNT);
        vm.serializeUint(o, "refundGiftExpiry", r.refundGiftExpiry);
        vm.serializeUint(o, "splitMultiplier", SPLIT_MULTIPLIER);
        vm.serializeUint(o, "splitEffectiveAt", r.splitAt);
        string memory json = vm.serializeString(o, "txSteps", _txSteps());

        vm.createDir(string.concat(vm.projectRoot(), "/deployments"), true);
        vm.writeJson(json, path);
        console2.log(broadcasting ? "   broadcast run, record written to:" : "   dry run, record written to:", path);
    }

    /// @dev One label per transaction, in the order forge sends them.
    function _txSteps() internal pure returns (string[] memory steps) {
        steps = new string[](11);
        steps[0] = "b1 createPolicy: list B, transfers and mints";
        steps[1] = "b2 createPolicy: list S, seize-exempt";
        steps[2] = "c createB20: stand-in token";
        steps[3] = "d deploy GiftVault";
        steps[4] = "e1 approve the vault for gift 1";
        steps[5] = "e2 createGift: gift 1";
        steps[6] = "f claim: gift 1 to the recipient";
        steps[7] = "g1 approve the vault for gift 2";
        steps[8] = "g2 createGift: gift 2";
        steps[9] = "h1 updateBlocklist: list B blocks the bad address";
        steps[10] = "h2 updateUIMultiplier: 2-for-1 split scheduled";
    }

    /// @dev Seizes to the deployer, which stands in for the issuer's treasury.
    function _seizeAndPause(Rehearsal memory r) internal {
        IB20 token = IB20(r.token);
        uint256 amount = token.balanceOf(r.bad);
        require(amount > 0, "The bad address holds nothing to seize");
        uint256 treasuryBefore = token.balanceOf(r.deployer);
        IB20.PausableFeature[] memory transfers = new IB20.PausableFeature[](1);
        transfers[0] = IB20.PausableFeature.TRANSFER;
        address[] memory accounts = new address[](1);
        accounts[0] = r.bad;

        console2.log("7. Pause transfers on the stand-in token");
        _begin(r);
        token.pause(transfers);
        _end(r);
        require(token.isPaused(IB20.PausableFeature.TRANSFER), "Transfers are not paused");
        console2.log("   transfers paused:", token.isPaused(IB20.PausableFeature.TRANSFER));

        console2.log("9a. Add the bad address to list S, so it is no longer seize-exempt");
        _begin(r);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(r.seizeExempt, true, accounts);
        _end(r);
        require(!StdPrecompiles.POLICY_REGISTRY.isAuthorized(r.seizeExempt, r.bad), "The bad address is still exempt");
        console2.log("   bad address seize-exempt:", StdPrecompiles.POLICY_REGISTRY.isAuthorized(r.seizeExempt, r.bad));

        console2.log("9b. Seize the bad address's whole balance to the deployer while transfers are paused");
        _begin(r);
        token.seizeWithMemo(r.bad, r.deployer, amount, SEIZE_MEMO);
        _end(r);
        require(token.balanceOf(r.bad) == 0, "The bad address still holds tokens");
        require(
            token.balanceOf(r.deployer) - treasuryBefore == amount, "The deployer did not receive the seized tokens"
        );
        console2.log("   seized, raw units:", amount);
        console2.log("   bad address balance now:", token.balanceOf(r.bad));

        console2.log("   Unpause transfers so the open refund gift can still go back to its sender");
        _begin(r);
        token.unpause(transfers);
        _end(r);
        require(!token.isPaused(IB20.PausableFeature.TRANSFER), "Transfers are still paused");
        console2.log("   transfers paused:", token.isPaused(IB20.PausableFeature.TRANSFER));
    }

    /// @dev After the script, forge re-runs every recorded transaction against the network to estimate gas,
    ///      and that pass refuses a sender that cannot pay. A dry run with an unfunded deployer therefore acts
    ///      as the deployer without recording, so the same steps still run on the fork. A broadcast always
    ///      records, so an unfunded broadcast stops at that pass before anything is sent.
    function _recordsTransactions(address deployer) internal view returns (bool) {
        return !vm.isContext(VmSafe.ForgeContext.ScriptDryRun) || deployer.balance > 0;
    }

    function _begin(Rehearsal memory r) internal {
        if (r.recordsTransactions) vm.startBroadcast(r.deployerKey);
        else vm.startPrank(r.deployer, r.deployer);
    }

    function _end(Rehearsal memory r) internal {
        if (r.recordsTransactions) vm.stopBroadcast();
        else vm.stopPrank();
    }

    /// @dev The seed mixes in the deployer key, so nobody who reads this file and the public start time can
    ///      rebuild these keys. They exist only in memory for this run and are never written anywhere.
    function _freshWallet(Rehearsal memory r, string memory label) internal returns (Vm.Wallet memory) {
        string memory runLabel = string.concat(label, "-", vm.toString(r.startTime));
        return vm.createWallet(uint256(keccak256(abi.encode(r.deployerKey, runLabel))), runLabel);
    }

    function _sign(uint256 privateKey, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 sigR, bytes32 sigS) = vm.sign(privateKey, digest);
        return abi.encodePacked(sigR, sigS, v);
    }
}
