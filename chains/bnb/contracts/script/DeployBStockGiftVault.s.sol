// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Deploys BStockGiftVault, Moi's version 3 gift vault on BNB Chain, in one transaction. The owner, the approver and
// the service end date go straight into the constructor, so the deploying key holds no power once it is sent, and
// the tokens are listed in the same transaction. Every check runs, and the deployed vault is read back, while forge
// simulates, before anything is sent: one failed check aborts the run with nothing broadcast. That read-back sees
// the simulated vault only, so after the broadcast readBack(address) reads the mined one from the chain.
//
// Environment, read by name (nothing else is read, and no key ever is):
//   BNB_VAULT_OWNER        the owner wallet. Must be EXPECTED_OWNER, Moi's owner wallet: ownership given to any
//                          other address could never be won back.
//   BNB_VAULT_APPROVER     the approver's address (Moi's server signs with its key). Not zero and not the owner.
//   BNB_VAULT_SERVICE_END  unix time in seconds no gift may expire after (V3-C74): at least MIN_SERVICE_SPAN after
//                          the deploy block, at most ten years out.
//   BNB_VAULT_TOKENS       the bStocks to list, comma separated. Each must be one of the nine in pinnedBStocks(),
//                          carry the bStock proxy's code hash and name Binance's bStock compliance and pause
//                          contracts.
// The prefix keeps these from colliding with another deploy's names in a shared shell or .env file.
// The code hash the vault pins for every listing is BSTOCK_PROXY_CODEHASH below, never read from the environment.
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
// Read-back of the mined vault, with the same environment, sends nothing:
//   ~/.foundry/bin/forge script script/DeployBStockGiftVault.s.sol:DeployBStockGiftVault \
//   --sig "readBack(address)" <VAULT_ADDRESS> --rpc-url bsc
// It also prints one cast call per field, each with the value it must show, to repeat the check by hand.
//
// The rehearsal is test/fork/v3/DeployBStockGiftVault.t.sol: this script's run() on a fresh fork of BNB Chain.

import {Script, console} from "forge-std/Script.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {BStockGiftVault, IBStock} from "../src/BStockGiftVault.sol";

/// @title DeployBStockGiftVault
/// @notice Checks the configuration from the environment, deploys BStockGiftVault with the given owner, approver,
///         service end and tokens, and reads the result back; readBack checks the mined vault after the broadcast.
contract DeployBStockGiftVault is Script {
    /// @notice What the vault is deployed with.
    struct Config {
        address owner;
        address approver;
        uint64 serviceEnd;
        bytes32 stockCodehash;
        address[] tokens;
    }

    /// @notice The compliance contract every bStock names, read on BNB Chain on 2026-11-28.
    address public constant BSTOCK_COMPLIANCE = 0x53dBa7AaBDe774787A1F57236B235567dA8e14F4;
    /// @notice The pause contract every bStock names, read on BNB Chain on 2026-11-28.
    address public constant BSTOCK_PAUSE_MANAGER = 0x9fc74Be63f3589485B2423984a7a0557e0CF700a;
    /// @notice The runtime code hash all nine bStocks share, the one beacon proxy, read on BNB Chain on 2026-11-28.
    /// @dev An upgrade of a bStock changes the code its beacon points at, never this hash, so a token with another
    ///      hash is not one of Binance's bStock proxies, whatever its getters answer.
    bytes32 public constant BSTOCK_PROXY_CODEHASH = 0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9;
    /// @notice The only owner this script deploys with: Moi's owner wallet, listed in the README.
    address public constant EXPECTED_OWNER = 0x96E854aBDdc5C618ca843956d1303017b586aB75;
    /// @notice Least time between the deploy block and BNB_VAULT_SERVICE_END, so the vault serves at least six months
    ///         of gifts, each of which may run up to 90 days.
    uint256 public constant MIN_SERVICE_SPAN = 180 days;
    /// @notice Furthest past the current block BNB_VAULT_SERVICE_END may be.
    /// @dev A time typed in milliseconds lands about 55,000 years out, so this refuses it; ten years is far beyond
    ///      any date Moi would commit to keep its domain (V3-C74).
    uint256 public constant MAX_SERVICE_HORIZON = 3650 days;

    error UnsupportedChain(uint256 chainId);
    error OwnerNotExpected(address owner);
    error ApproverIsZero();
    error ApproverIsOwner();
    error ServiceEndTooSoon(uint256 serviceEnd);
    error ServiceEndTooFar(uint256 serviceEnd);
    error NoTokens();
    error TokenNotPinned(address token);
    error TokenCodehashMismatch(address token, bytes32 codehash);
    error TokenRulesMismatch(address token);
    error StockCodehashNotPinned(bytes32 stockCodehash);
    error NoVaultCode(address vault);
    error DeployedVaultMismatch(string field);

    /// @notice The nine bStocks Moi gifts, the only tokens this script lists. A token anyone can deploy may name
    ///         Binance's real compliance and pause contracts and so pass the vault's own stock test; it cannot sit at
    ///         one of these addresses.
    /// @return The nine addresses: AAPLB, NVDAB, TSLAB, MSFTB, AMZNB, GOOGLB, METAB, SPYB and QQQB.
    function pinnedBStocks() public pure returns (address[9] memory) {
        return [
            0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A,
            0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436,
            0x5b1910eAaD6450E50f816082Aa078C41F10C292f,
            0x80106cb3EAD06659A5ad19DF39D9b4733863B9b0,
            0x1a4b499833A79A09ad7Cf1D42D7DacF71e92eb00,
            0x3F53De71c126BdaBAe20f9cD64848d317f6C3238,
            0x7425889FE94F9d693E8daefE88BCCed6AcFEf4c0,
            0x7138b48df7D98D7e3cc221BfE7192D0a178182D8,
            0x205812CdBed920aFf76C6580abD681a46D11efc7
        ];
    }

    /// @notice Reads BNB_VAULT_OWNER, BNB_VAULT_APPROVER, BNB_VAULT_SERVICE_END and BNB_VAULT_TOKENS from the
    ///         environment, and sets the code hash to BSTOCK_PROXY_CODEHASH.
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
        c.stockCodehash = BSTOCK_PROXY_CODEHASH;
        c.tokens = vm.envAddress("BNB_VAULT_TOKENS", ",");
    }

    /// @notice Reverts unless the configuration is safe to deploy on this chain.
    /// @param c The configuration to check.
    /// @dev Reverts UnsupportedChain off BSC mainnet (56), forks of it included; OwnerNotExpected unless
    ///      the owner is EXPECTED_OWNER; ApproverIsZero; ApproverIsOwner, because the approver key lives on Moi's
    ///      server and must never hold the owner's powers; ServiceEndTooSoon when the service end is less than
    ///      MIN_SERVICE_SPAN after this block; ServiceEndTooFar; StockCodehashNotPinned unless the code hash is
    ///      BSTOCK_PROXY_CODEHASH; NoTokens; or any checkToken error. The vault's constructor still refuses
    ///      duplicates and more than 32 tokens itself.
    function checkConfig(Config memory c) public view {
        _checkChain();
        if (c.owner != EXPECTED_OWNER) revert OwnerNotExpected(c.owner);
        if (c.approver == address(0)) revert ApproverIsZero();
        if (c.approver == c.owner) revert ApproverIsOwner();
        if (c.serviceEnd < block.timestamp + MIN_SERVICE_SPAN) revert ServiceEndTooSoon(c.serviceEnd);
        if (c.serviceEnd > block.timestamp + MAX_SERVICE_HORIZON) revert ServiceEndTooFar(c.serviceEnd);
        if (c.stockCodehash != BSTOCK_PROXY_CODEHASH) revert StockCodehashNotPinned(c.stockCodehash);
        if (c.tokens.length == 0) revert NoTokens();
        // Runs once per BNB_VAULT_TOKENS entry inside forge's local simulation, never on chain, so its length
        // costs no gas.
        for (uint256 i = 0; i < c.tokens.length; ++i) {
            checkToken(c.tokens[i]);
        }
    }

    /// @notice Reverts unless `token` is one of pinnedBStocks(), carries BSTOCK_PROXY_CODEHASH, and names exactly
    ///         BSTOCK_COMPLIANCE and BSTOCK_PAUSE_MANAGER.
    /// @param token The token to check.
    /// @dev Reverts TokenNotPinned, TokenCodehashMismatch or TokenRulesMismatch, in that order. Fails closed: a getter
    ///      that reverts or answers anything but exactly 32 bytes reads as a mismatch.
    function checkToken(address token) public view {
        if (!_isPinned(token)) revert TokenNotPinned(token);
        if (token.codehash != BSTOCK_PROXY_CODEHASH) revert TokenCodehashMismatch(token, token.codehash);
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
        vault = new BStockGiftVault(c.owner, c.approver, c.serviceEnd, c.stockCodehash, c.tokens);
        vm.stopBroadcast();

        checkDeployed(vault, c);
        console.log("chain id:", block.chainid);
        console.log("BStockGiftVault:", address(vault));
        console.log("owner:", vault.owner());
        console.log("approver:", vault.approver());
        console.log("serviceEnd:", uint256(vault.serviceEnd()));
        console.log("stockCodehash:", vm.toString(vault.stockCodehash()));
        address[] memory listed = vault.listedTokens();
        console.log("listedTokens:", listed.length);
        for (uint256 i = 0; i < listed.length; ++i) {
            // forge-lint: disable-next-line(calls-loop)
            console.log("  %s %s", IERC20Metadata(listed[i]).symbol(), listed[i]);
        }
        console.log("after the broadcast, read the mined vault back with the same environment:");
        console.log(
            string.concat(
                "~/.foundry/bin/forge script script/DeployBStockGiftVault.s.sol:DeployBStockGiftVault",
                " --sig \"readBack(address)\" ",
                vm.toString(address(vault)),
                " --rpc-url bsc"
            )
        );
        _printCastCalls(address(vault), c);
    }

    /// @notice Reads the vault mined at `vault` back from the chain and reverts unless it is owned by EXPECTED_OWNER,
    ///         holds exactly the configuration in the environment and lists only pinned bStocks, then prints one
    ///         cast call per field.
    /// @param vault The address forge reported for the broadcast deploy.
    /// @dev Run after the broadcast, without --broadcast. Reverts UnsupportedChain; NoVaultCode when nothing is
    ///      deployed at `vault`; OwnerNotExpected unless its owner is EXPECTED_OWNER, whatever BNB_VAULT_OWNER says;
    ///      any checkDeployed error, the EIP-712 domain and the pinned code hash included; or any checkToken error for
    ///      a listed token. It does not check the service end against the current block, which has moved on since
    ///      the deploy.
    function readBack(address vault) external view {
        _checkChain();
        if (vault.code.length == 0) revert NoVaultCode(vault);
        Config memory c = readConfig();
        BStockGiftVault mined = BStockGiftVault(payable(vault));
        if (mined.owner() != EXPECTED_OWNER) revert OwnerNotExpected(mined.owner());
        checkDeployed(mined, c);
        address[] memory listed = mined.listedTokens();
        for (uint256 i = 0; i < listed.length; ++i) {
            checkToken(listed[i]);
        }
        console.log("read back from the chain: the vault at %s matches the environment", vault);
        _printCastCalls(vault, c);
    }

    /// @notice Reverts DeployedVaultMismatch(field) unless `vault` signs under the EIP-712 domain Moi's server and
    ///         site use and holds exactly the configuration it was given, with no ownership or approver change
    ///         waiting, no stop, epoch zero and no pause.
    /// @param vault The vault to read.
    /// @param c The configuration it was deployed with.
    /// @dev The domain must be name "Moi", version "3", chain 56 and the vault itself, the values every signature
    ///      the server and the site make is bound to (V3-C12).
    function checkDeployed(BStockGiftVault vault, Config memory c) public view {
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = vault.eip712Domain();
        if (
            keccak256(bytes(name)) != keccak256("Moi") || keccak256(bytes(version)) != keccak256("3") || chainId != 56
                || verifying != address(vault)
        ) revert DeployedVaultMismatch("eip712Domain");
        if (vault.owner() != c.owner) revert DeployedVaultMismatch("owner");
        if (vault.pendingOwner() != address(0)) revert DeployedVaultMismatch("pendingOwner");
        if (vault.approver() != c.approver) revert DeployedVaultMismatch("approver");
        (address nextApprover,) = vault.pendingApprover();
        if (nextApprover != address(0)) revert DeployedVaultMismatch("pendingApprover");
        if (vault.approverStopped()) revert DeployedVaultMismatch("approverStopped");
        if (vault.approvalEpoch() != 0) revert DeployedVaultMismatch("approvalEpoch");
        if (vault.serviceEnd() != c.serviceEnd) revert DeployedVaultMismatch("serviceEnd");
        if (vault.paused()) revert DeployedVaultMismatch("paused");
        if (vault.stockCodehash() != c.stockCodehash) revert DeployedVaultMismatch("stockCodehash");
        address[] memory listed = vault.listedTokens();
        if (listed.length != c.tokens.length) revert DeployedVaultMismatch("listedTokens");
        for (uint256 i = 0; i < listed.length; ++i) {
            if (listed[i] != c.tokens[i]) revert DeployedVaultMismatch("listedTokens");
        }
    }

    function _checkChain() private view {
        // checkDeployed pins the EIP-712 domain to chain 56, so any other chain could never finish a run.
        if (block.chainid != 56) revert UnsupportedChain(block.chainid);
    }

    function _isPinned(address token) private pure returns (bool) {
        address[9] memory pinned = pinnedBStocks();
        for (uint256 i = 0; i < pinned.length; ++i) {
            if (pinned[i] == token) return true;
        }
        return false;
    }

    /// @dev One cast call per field checkDeployed reads, each followed by the value it must print, so the mined vault
    ///      can be checked by hand from any machine.
    function _printCastCalls(address vault, Config memory c) private pure {
        string memory head = string.concat("cast call ", vm.toString(vault), " ");
        string memory tail = " --rpc-url bsc   # must print ";
        string memory tokens = "[";
        for (uint256 i = 0; i < c.tokens.length; ++i) {
            tokens = string.concat(tokens, i == 0 ? "" : ", ", vm.toString(c.tokens[i]));
        }
        console.log("check the mined vault by hand:");
        console.log(string.concat(head, "\"owner()(address)\"", tail, vm.toString(c.owner)));
        console.log(string.concat(head, "\"pendingOwner()(address)\"", tail, vm.toString(address(0))));
        console.log(string.concat(head, "\"approver()(address)\"", tail, vm.toString(c.approver)));
        console.log(string.concat(head, "\"pendingApprover()(address,uint64)\"", tail, vm.toString(address(0)), " 0"));
        console.log(string.concat(head, "\"approverStopped()(bool)\"", tail, "false"));
        console.log(string.concat(head, "\"approvalEpoch()(uint64)\"", tail, "0"));
        console.log(string.concat(head, "\"serviceEnd()(uint64)\"", tail, vm.toString(uint256(c.serviceEnd))));
        console.log(string.concat(head, "\"paused()(bool)\"", tail, "false"));
        console.log(string.concat(head, "\"stockCodehash()(bytes32)\"", tail, vm.toString(c.stockCodehash)));
        console.log(
            string.concat(
                head,
                "\"eip712Domain()(bytes1,string,string,uint256,address,bytes32,uint256[])\"",
                tail,
                "0x0f, \"Moi\", \"3\", 56, ",
                vm.toString(vault),
                ", ",
                vm.toString(bytes32(0)),
                ", []"
            )
        );
        console.log(string.concat(head, "\"listedTokens()(address[])\"", tail, tokens, "]"));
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
