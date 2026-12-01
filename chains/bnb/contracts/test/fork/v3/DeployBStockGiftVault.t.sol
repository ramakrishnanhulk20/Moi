// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// The rehearsal of the BNB Chain deploy of BStockGiftVault. It runs script/DeployBStockGiftVault.s.sol's own run()
// on a fresh fork of the latest BNB Chain block, with the nine gift bStocks, Moi's owner wallet and a stand-in
// approver passed through the same environment names the real deploy reads, then checks what it made, and reads it
// back with readBack(address) as the post-broadcast check does. Every test writes the same environment values, so
// tests running side by side cannot disturb each other; a configuration a test changes is built in memory.
// Run from chains/bnb/contracts (it forks the foundry.toml "bsc" node itself unless already on chain 56):
//   ~/.foundry/bin/forge test --match-path test/fork/v3/DeployBStockGiftVault.t.sol -vv
// Does NOT cover: the real deploying key, which no test holds; forge's own sending of the transaction and its fee;
// explorer verification; gifts, purchases and claims on the deployed vault (BStockGiftVaultFork.t.sol covers those,
// and a separate live check outside this suite deploys the vault, buys a gift through real Permit2 and claims it in
// one simulation against live BNB Chain state, sending nothing); anything on the chain after the fork block.

import {Test, console} from "forge-std/Test.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {BStockGiftVault, IBStock} from "../../../src/BStockGiftVault.sol";
import {DeployBStockGiftVault} from "../../../script/DeployBStockGiftVault.s.sol";
import {LookalikeStock} from "../../v3/StandIns.sol";

contract DeployBStockGiftVaultForkTest is Test {
    address internal constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant TRADER = 0xB44446b0c8E56988c34f7Ff73Ae904982b5FdDA5;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    bytes4 internal constant TRADE_SELECTOR = 0xad43f73d;
    /// @dev 30 June 2027 23:59:59 UTC, the service end the live vault was deployed with. The script refuses it from
    ///      about 2 January 2027 on, when it falls less than 180 days after the block.
    uint64 internal constant SERVICE_END = 1_814_399_999;
    /// @dev Moi's owner wallet, the one EXPECTED_OWNER pins and the README lists as owner of every vault.
    address internal constant OWNER_WALLET = 0x96E854aBDdc5C618ca843956d1303017b586aB75;
    bytes32 internal constant BSTOCK_PROXY_CODEHASH =
        0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9;

    DeployBStockGiftVault internal script;
    BStockGiftVault internal vault;
    address internal owner = OWNER_WALLET;
    address internal approver = makeAddr("moi v3 deploy approver");

    function setUp() public {
        if (block.chainid != 56) vm.createSelectFork("bsc");
        assertEq(block.chainid, 56);
        vm.setEnv("BNB_VAULT_OWNER", vm.toString(owner));
        vm.setEnv("BNB_VAULT_APPROVER", vm.toString(approver));
        vm.setEnv("BNB_VAULT_SERVICE_END", vm.toString(uint256(SERVICE_END)));
        vm.setEnv("BNB_VAULT_TOKENS", _joined(_nine()));
        script = new DeployBStockGiftVault();
        vault = script.run();
    }

    /// @dev The nine gift bStocks, in the order the old vault and the v3 fork suite list them.
    function _nine() internal pure returns (address[] memory list) {
        list = new address[](9);
        list[0] = 0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A; // AAPLB
        list[1] = 0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436; // NVDAB
        list[2] = 0x5b1910eAaD6450E50f816082Aa078C41F10C292f; // TSLAB
        list[3] = 0x80106cb3EAD06659A5ad19DF39D9b4733863B9b0; // MSFTB
        list[4] = 0x1a4b499833A79A09ad7Cf1D42D7DacF71e92eb00; // AMZNB
        list[5] = 0x3F53De71c126BdaBAe20f9cD64848d317f6C3238; // GOOGLB
        list[6] = 0x7425889FE94F9d693E8daefE88BCCed6AcFEf4c0; // METAB
        list[7] = 0x7138b48df7D98D7e3cc221BfE7192D0a178182D8; // SPYB
        list[8] = 0x205812CdBed920aFf76C6580abD681a46D11efc7; // QQQB
    }

    function _joined(address[] memory list) internal pure returns (string memory joined) {
        for (uint256 i = 0; i < list.length; ++i) {
            joined = string.concat(joined, i == 0 ? "" : ",", vm.toString(list[i]));
        }
    }

    function _config() internal view returns (DeployBStockGiftVault.Config memory) {
        return script.readConfig();
    }

    function test_constantsAreTheMainnetAddresses() public view {
        assertEq(vault.USDT(), USDT, "BSC-USD");
        assertEq(vault.TRADER(), TRADER, "Binance's trading contract");
        assertEq(vault.PERMIT2(), PERMIT2, "Permit2");
        assertEq(vault.TRADE_SELECTOR(), TRADE_SELECTOR, "the one trading function");
        assertGt(USDT.code.length, 0, "BSC-USD is live");
        assertGt(TRADER.code.length, 0, "the trading contract is live");
        assertGt(PERMIT2.code.length, 0, "Permit2 is live");
    }

    function test_allNineBStocksList_eachPinnedWithTheProxyCodehash() public view {
        address[] memory nine = _nine();
        address[9] memory pinned = script.pinnedBStocks();
        address[] memory listed = vault.listedTokens();
        assertEq(listed.length, 9);
        assertEq(script.BSTOCK_PROXY_CODEHASH(), BSTOCK_PROXY_CODEHASH);
        assertEq(vault.stockCodehash(), BSTOCK_PROXY_CODEHASH, "the vault pins the bStock proxy code for every listing");
        for (uint256 i = 0; i < 9; ++i) {
            assertEq(listed[i], nine[i], "listed in the order given");
            assertEq(pinned[i], nine[i], "the script pins the nine this file proves");
            assertTrue(vault.isListed(nine[i]));
            assertEq(nine[i].codehash, BSTOCK_PROXY_CODEHASH, "every bStock is the one beacon proxy");
            assertEq(IBStock(nine[i]).compliance(), script.BSTOCK_COMPLIANCE(), "the script's compliance is live");
            assertEq(IBStock(nine[i]).pauseManager(), script.BSTOCK_PAUSE_MANAGER(), "the script's pause is live");
        }
        assertFalse(vault.isListed(USDT));
    }

    function test_ownerAndApproverAsGiven() public view {
        assertEq(script.EXPECTED_OWNER(), OWNER_WALLET, "the script pins Moi's owner wallet");
        assertEq(vault.owner(), owner);
        assertEq(vault.pendingOwner(), address(0), "no ownership transfer waiting");
        assertEq(vault.approver(), approver);
        (address next, uint64 effectiveAt) = vault.pendingApprover();
        assertEq(next, address(0), "no approver change waiting");
        assertEq(effectiveAt, 0);
        assertFalse(vault.approverStopped());
        assertEq(vault.approvalEpoch(), 0);
        assertFalse(vault.paused());
        assertEq(vault.nextGiftId(), 1);
    }

    function test_serviceEndAsGiven_andOwnershipNotRenounceable() public {
        assertEq(vault.serviceEnd(), SERVICE_END);
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.RenounceDisabled.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), owner, "still owned");
    }

    /// @dev Each refusal comes from checkConfig or checkDeployed, which run inside forge's simulation, before
    ///      anything is broadcast. The configurations are built in memory, so no test changes the environment.
    function test_scriptRefusesABadConfigBeforeBroadcast() public {
        DeployBStockGiftVault.Config memory c = _config();
        c.approver = owner;
        vm.expectRevert(DeployBStockGiftVault.ApproverIsOwner.selector);
        script.checkConfig(c);

        c = _config();
        c.owner = address(0);
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.OwnerNotExpected.selector, address(0)));
        script.checkConfig(c);

        address someoneElse = makeAddr("moi v3 deploy someone else");
        c.owner = someoneElse;
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.OwnerNotExpected.selector, someoneElse));
        script.checkConfig(c);

        c = _config();
        c.approver = address(0);
        vm.expectRevert(DeployBStockGiftVault.ApproverIsZero.selector);
        script.checkConfig(c);

        c = _config();
        c.serviceEnd = SERVICE_END * 1000;
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.ServiceEndTooFar.selector, c.serviceEnd));
        script.checkConfig(c);

        c = _config();
        c.serviceEnd = uint64(block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.ServiceEndTooSoon.selector, c.serviceEnd));
        script.checkConfig(c);

        c.serviceEnd = uint64(block.timestamp + script.MIN_SERVICE_SPAN() - 1);
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.ServiceEndTooSoon.selector, c.serviceEnd));
        script.checkConfig(c);

        c.serviceEnd = uint64(block.timestamp + script.MIN_SERVICE_SPAN());
        script.checkConfig(c);

        bytes32[2] memory otherHashes = [bytes32(0), WBNB.codehash];
        for (uint256 i = 0; i < otherHashes.length; ++i) {
            c = _config();
            assertEq(c.stockCodehash, BSTOCK_PROXY_CODEHASH, "readConfig always sets the pinned hash");
            c.stockCodehash = otherHashes[i];
            vm.expectRevert(
                abi.encodeWithSelector(DeployBStockGiftVault.StockCodehashNotPinned.selector, otherHashes[i])
            );
            script.checkConfig(c);
        }

        c = _config();
        c.tokens = new address[](0);
        vm.expectRevert(DeployBStockGiftVault.NoTokens.selector);
        script.checkConfig(c);

        c = _config();
        address[3] memory unpinned = [USDT, WBNB, owner];
        for (uint256 i = 0; i < unpinned.length; ++i) {
            c.tokens[4] = unpinned[i];
            vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.TokenNotPinned.selector, unpinned[i]));
            script.checkConfig(c);
        }

        c = _config();
        c.approver = makeAddr("moi v3 deploy someone else");
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.DeployedVaultMismatch.selector, "approver"));
        script.checkDeployed(vault, c);
    }

    /// @dev A pinned address whose code is not the bStock proxy, or whose getters no longer name Binance's rule
    ///      contracts, is refused too. Both are faked in this fork only.
    function test_scriptRefusesAPinnedTokenWithOtherCodeOrOtherRules() public {
        DeployBStockGiftVault.Config memory c = _config();
        address nvdab = c.tokens[1];
        vm.mockCall(nvdab, abi.encodeWithSelector(IBStock.compliance.selector), abi.encode(WBNB));
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.TokenRulesMismatch.selector, nvdab));
        script.checkConfig(c);
        vm.clearMockedCalls();

        vm.mockCall(nvdab, abi.encodeWithSelector(IBStock.pauseManager.selector), abi.encode(WBNB));
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.TokenRulesMismatch.selector, nvdab));
        script.checkConfig(c);
        vm.clearMockedCalls();

        vm.etch(nvdab, WBNB.code);
        vm.expectRevert(
            abi.encodeWithSelector(DeployBStockGiftVault.TokenCodehashMismatch.selector, nvdab, WBNB.codehash)
        );
        script.checkConfig(c);
    }

    /// @dev V3-C37: a lookalike is refused twice. Anyone can deploy a token that names Binance's real compliance and
    ///      pause contracts and has a bStock's name and symbol. The script lists only the nine pinned bStocks, so it
    ///      refuses the lookalike before anything is broadcast, and the deployed vault refuses it too, because its code
    ///      is not the bStock proxy's.
    function test_scriptAndDeployedVaultRefuseALookalike() public {
        LookalikeStock fake =
            new LookalikeStock("NVIDIA xStock", "NVDAB", script.BSTOCK_COMPLIANCE(), script.BSTOCK_PAUSE_MANAGER());
        DeployBStockGiftVault.Config memory c = _config();
        c.tokens = new address[](2);
        c.tokens[0] = _nine()[1];
        c.tokens[1] = address(fake);
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.TokenNotPinned.selector, address(fake)));
        script.checkConfig(c);

        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(address(fake));
        assertFalse(vault.isListed(address(fake)), "the deployed vault refuses the lookalike by its code hash");
    }

    /// @dev readBack reads a vault from the chain, as after the broadcast: the one run() made passes, and one that
    ///      differs from the environment, an address with no code, or a vault in some other state is refused.
    function test_readBackChecksTheMinedVault() public {
        script.readBack(address(vault));

        address someoneElse = makeAddr("moi v3 deploy someone else");
        BStockGiftVault other = new BStockGiftVault(owner, someoneElse, SERVICE_END, BSTOCK_PROXY_CODEHASH, _nine());
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.DeployedVaultMismatch.selector, "approver"));
        script.readBack(address(other));

        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.NoVaultCode.selector, someoneElse));
        script.readBack(someoneElse);

        vm.prank(owner);
        vault.stopApprover();
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.DeployedVaultMismatch.selector, "approverStopped"));
        script.readBack(address(vault));
    }

    /// @dev readBack holds the mined owner to EXPECTED_OWNER itself. A vault owned by someone else is
    ///      refused with OwnerNotExpected before the environment is compared, so a BNB_VAULT_OWNER edited to match
    ///      it could not pass it either.
    function test_readBackRefusesAVaultNotOwnedByTheExpectedOwner() public {
        address someoneElse = makeAddr("moi v3 deploy someone else");
        BStockGiftVault other = new BStockGiftVault(someoneElse, approver, SERVICE_END, BSTOCK_PROXY_CODEHASH, _nine());
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.OwnerNotExpected.selector, someoneElse));
        script.readBack(address(other));
    }

    /// @dev V3-C37 after the broadcast: readBack refuses a vault pinned to any other code hash, and one whose EIP-712
    ///      domain is not name "Moi", version "3", chain 56 and the vault itself. The other-hash vault lists nothing, since
    ///      it could not list the nine; the hash is checked before the list. The domain is faked with vm.mockCall
    ///      and vm.chainId in this fork only.
    function test_readBackRefusesAnotherCodehashOrAnotherDomain() public {
        DeployBStockGiftVault.Config memory c = _config();
        BStockGiftVault otherPin =
            new BStockGiftVault(owner, approver, SERVICE_END, WBNB.codehash, new address[](0));
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.DeployedVaultMismatch.selector, "stockCodehash"));
        script.readBack(address(otherPin));

        (bytes1 fields,,, uint256 chainId, address verifying, bytes32 salt, uint256[] memory ext) =
            vault.eip712Domain();
        bytes[3] memory wrongDomains = [
            abi.encode(fields, "Mo", "3", chainId, verifying, salt, ext),
            abi.encode(fields, "Moi", "2", chainId, verifying, salt, ext),
            abi.encode(fields, "Moi", "3", chainId, address(otherPin), salt, ext)
        ];
        for (uint256 i = 0; i < wrongDomains.length; ++i) {
            vm.mockCall(address(vault), abi.encodeWithSignature("eip712Domain()"), wrongDomains[i]);
            vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.DeployedVaultMismatch.selector, "eip712Domain"));
            script.readBack(address(vault));
            vm.clearMockedCalls();
        }
        script.readBack(address(vault));

        vm.chainId(97);
        vm.expectRevert(abi.encodeWithSelector(DeployBStockGiftVault.DeployedVaultMismatch.selector, "eip712Domain"));
        script.checkDeployed(vault, c);
    }

    /// @dev The broadcast command to deploy with: the nine bStocks this file proves and Moi's owner wallet, with
    ///      placeholders for the rest, then the read-back line for after the broadcast.
    function test_printsTheBroadcastCommand() public view {
        string memory line = string.concat(
            "BNB_VAULT_OWNER=",
            vm.toString(OWNER_WALLET),
            " BNB_VAULT_APPROVER=<APPROVER_ADDRESS> BNB_VAULT_SERVICE_END=<UNIX_SECONDS> BNB_VAULT_TOKENS=",
            _joined(_nine()),
            " ~/.foundry/bin/forge script script/DeployBStockGiftVault.s.sol:DeployBStockGiftVault",
            " --rpc-url bsc --broadcast --slow --legacy --private-key <DEPLOYER_KEY>"
        );
        console.log("broadcast, run from chains/bnb/contracts:");
        console.log(line);
        console.log("then, with the same environment, read the mined vault back:");
        console.log(
            "~/.foundry/bin/forge script script/DeployBStockGiftVault.s.sol:DeployBStockGiftVault --sig \"readBack(address)\" <VAULT_ADDRESS> --rpc-url bsc"
        );
        assertEq(vault.listedTokens().length, 9);
    }
}
