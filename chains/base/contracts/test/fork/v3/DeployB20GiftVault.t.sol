// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// The rehearsal of the Base mainnet deploy of B20GiftVault. It runs script/DeployB20GiftVault.s.sol's own run() on
// a copy of Base mainnet at the latest block, with the ten launch stocks from deployments/base-launch-stocks.json at
// tick spacing 10, the pinned owner wallet and a stand-in approver address passed through the same environment
// names the real deploy reads, then checks what it made against the real Aero factory, and runs the script's
// readBack on the vault it made as a person would on the mined one. Run from chains/base/contracts:
//   FOUNDRY_PROFILE=denim base-forge test --fork-url https://mainnet.base.org \
//     --match-path test/fork/v3/DeployB20GiftVault.t.sol -vv
// Does NOT cover: the real deploying key, which no test holds; forge's own sending of the transaction, its fee and
// the L1 data fee; explorer verification; readBack against a vault really mined on Base (it reads the fork's copy
// here); whether the printed cast commands print exactly the expected text on every cast version; gifts, purchases
// and claims on the deployed vault (the other v3 fork suites and the live simulation cover those); anything on the
// chain after the fork block.

import {Test, console} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVault, IAeroCLFactory} from "../../../src/B20GiftVault.sol";
import {DeployB20GiftVault} from "../../../script/DeployB20GiftVault.s.sol";

contract DeployB20GiftVaultForkTest is Test {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    address internal constant CL_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    /// @dev Every launch stock's pool uses 10 (chains/base/core/src/stocks.ts); the tests check the factory agrees.
    int24 internal constant TICK_SPACING = 10;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end. Fixed, so every test writes the same environment
    ///      values and tests running side by side cannot disturb each other.
    uint64 internal constant SERVICE_END = 1_814_399_999;
    string internal constant LAUNCH_LIST = "/deployments/base-launch-stocks.json";

    /// @dev Moi's owner wallet, the one owner the script accepts.
    address internal constant PINNED_OWNER = 0x96E854aBDdc5C618ca843956d1303017b586aB75;

    DeployB20GiftVault internal script;
    B20GiftVault internal vault;
    address internal owner = PINNED_OWNER;
    address internal approver = makeAddr("moi v3 base deploy approver");
    address[] internal tokens;
    address[] internal pools;
    string[] internal tickers;
    mapping(address token => address pool) internal poolListedFor;

    function setUp() public {
        assertEq(block.chainid, 8453, "run with --fork-url pointing at Base mainnet");
        string memory list = vm.readFile(string.concat(vm.projectRoot(), LAUNCH_LIST));
        assertEq(vm.parseJsonUint(list, ".chainId"), 8453);
        tokens = vm.parseJsonAddressArray(list, ".tokens");
        pools = vm.parseJsonAddressArray(list, ".pools");
        tickers = vm.parseJsonStringArray(list, ".tickers");
        assertEq(tokens.length, 10);
        assertEq(pools.length, 10);

        vm.setEnv("BASE_VAULT_OWNER", vm.toString(owner));
        vm.setEnv("BASE_VAULT_APPROVER", vm.toString(approver));
        vm.setEnv("BASE_VAULT_SERVICE_END", vm.toString(uint256(SERVICE_END)));
        vm.setEnv("BASE_VAULT_TOKENS", _joinedTokens());
        vm.setEnv("BASE_VAULT_TICK_SPACINGS", _joinedSpacings());
        script = new DeployB20GiftVault();

        vm.recordLogs();
        vault = script.run();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == B20GiftVault.PoolListed.selector) {
                (, address pool) = abi.decode(logs[i].data, (int24, address));
                poolListedFor[address(uint160(uint256(logs[i].topics[1])))] = pool;
            }
        }
    }

    function _joinedTokens() internal view returns (string memory joined) {
        for (uint256 i = 0; i < tokens.length; ++i) {
            joined = string.concat(joined, i == 0 ? "" : ",", vm.toString(tokens[i]));
        }
    }

    function _joinedSpacings() internal view returns (string memory joined) {
        for (uint256 i = 0; i < tokens.length; ++i) {
            joined = string.concat(joined, i == 0 ? "" : ",", vm.toString(TICK_SPACING));
        }
    }

    function _config() internal view returns (DeployB20GiftVault.Config memory) {
        return script.readConfig();
    }

    function test_immutablesAreTheMainnetAddresses() public view {
        assertEq(vault.USDC(), USDC, "Circle's USDC");
        assertEq(vault.ROUTER(), ROUTER, "Aero's SwapRouter");
        assertEq(vault.CL_FACTORY(), CL_FACTORY, "Aero's CLFactory");
        assertGt(USDC.code.length, 0, "USDC is live");
        assertGt(ROUTER.code.length, 0, "the router is live");
        assertGt(CL_FACTORY.code.length, 0, "the factory is live");
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = vault.eip712Domain();
        assertEq(name, "Moi");
        assertEq(version, "3");
        assertEq(chainId, 8453);
        assertEq(verifying, address(vault));
    }

    function test_everyListedTokenHasThePoolTheFactoryReports() public view {
        address[] memory listed = vault.listedTokens();
        assertEq(listed.length, 10);
        for (uint256 i = 0; i < 10; ++i) {
            address token = tokens[i];
            assertEq(listed[i], token, "listed in the order given");
            assertTrue(vault.isListed(token));
            assertEq(vault.tickSpacingOf(token), TICK_SPACING, tickers[i]);
            address reported = IAeroCLFactory(CL_FACTORY).getPool(USDC, token, vault.tickSpacingOf(token));
            assertEq(reported, pools[i], string.concat(tickers[i], ": the factory reports the launch list's pool"));
            assertEq(poolListedFor[token], reported, string.concat(tickers[i], ": PoolListed named that pool"));
            assertEq(vault.liabilities(token), 0, "the vault starts owing nothing");
        }
        assertFalse(vault.isListed(USDC));
    }

    function test_ownerAndApproverAsGiven() public view {
        assertEq(script.PINNED_OWNER(), PINNED_OWNER);
        assertEq(vault.owner(), owner);
        assertEq(vault.approvalEpoch(), 0, "no stop and no approver change yet, so approvals are signed for epoch 0");
        assertEq(vault.pendingOwner(), address(0), "no ownership transfer waiting");
        assertEq(vault.approver(), approver);
        (address next, uint64 effectiveAt) = vault.pendingApprover();
        assertEq(next, address(0), "no approver change waiting");
        assertEq(effectiveAt, 0);
        assertFalse(vault.approverStopped());
        assertFalse(vault.paused());
        assertEq(vault.nextGiftId(), 1);
    }

    function test_serviceEndAsGiven_andOwnershipNotRenounceable() public {
        assertEq(vault.serviceEnd(), SERVICE_END);
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.RenounceDisabled.selector);
        vault.renounceOwnership();
        address stranger = makeAddr("moi v3 base deploy stranger");
        vm.prank(stranger);
        vm.expectRevert(GiftEscrow.RenounceDisabled.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), owner, "still owned");
    }

    /// @dev Each refusal comes from checkConfig or checkDeployed, which run inside forge's simulation, before
    ///      anything is broadcast. The configurations are built in memory, so no test changes the environment.
    function test_scriptRefusesABadConfigBeforeBroadcast() public {
        DeployB20GiftVault.Config memory c = _config();
        c.approver = owner;
        vm.expectRevert(DeployB20GiftVault.ApproverIsOwner.selector);
        script.checkConfig(c);

        // Threat model section 3d: any owner but the pinned wallet, zero included, is refused.
        address[2] memory wrongOwners = [address(0), makeAddr("moi v3 base deploy someone else's wallet")];
        for (uint256 i = 0; i < wrongOwners.length; ++i) {
            c = _config();
            c.owner = wrongOwners[i];
            vm.expectRevert(
                abi.encodeWithSelector(DeployB20GiftVault.OwnerNotPinned.selector, wrongOwners[i], PINNED_OWNER)
            );
            script.checkConfig(c);
        }

        c = _config();
        c.approver = address(0);
        vm.expectRevert(DeployB20GiftVault.ApproverIsZero.selector);
        script.checkConfig(c);

        c = _config();
        c.serviceEnd = SERVICE_END * 1000;
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.ServiceEndTooFar.selector, c.serviceEnd));
        script.checkConfig(c);

        // Threat model section 3d: the service end must be at least 180 days after the deploy block; a past time
        // is refused too.
        uint256 earliest = block.timestamp + 180 days;
        assertEq(script.MIN_SERVICE_HORIZON(), 180 days);
        uint64[3] memory tooSoon = [uint64(earliest - 1), uint64(block.timestamp), uint64(block.timestamp - 1)];
        for (uint256 i = 0; i < tooSoon.length; ++i) {
            c = _config();
            c.serviceEnd = tooSoon[i];
            vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.ServiceEndTooSoon.selector, tooSoon[i], earliest));
            script.checkConfig(c);
        }
        c = _config();
        c.serviceEnd = uint64(earliest);
        script.checkConfig(c);

        c = _config();
        c.tokens = new address[](0);
        c.tickSpacings = new int24[](0);
        vm.expectRevert(DeployB20GiftVault.NoTokens.selector);
        script.checkConfig(c);

        c = _config();
        c.tickSpacings = new int24[](9);
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.LengthMismatch.selector, 10, 9));
        script.checkConfig(c);

        // NVDAc has real, thin Aero pools at 1 and 50 beside the pinned one at 10, so a spacing mistyped as either
        // names a live pool, and only the pinned pool's own spacing passes. Aero enables no spacing 7 at all.
        assertEq(tickers[6], "NVDA");
        assertTrue(IAeroCLFactory(CL_FACTORY).getPool(USDC, tokens[6], 1) != address(0));
        assertTrue(IAeroCLFactory(CL_FACTORY).getPool(USDC, tokens[6], 50) != address(0));
        assertEq(IAeroCLFactory(CL_FACTORY).getPool(USDC, tokens[6], 7), address(0));
        int24[3] memory mistyped = [int24(1), int24(50), int24(7)];
        for (uint256 i = 0; i < mistyped.length; ++i) {
            c = _config();
            c.tickSpacings[6] = mistyped[i];
            vm.expectRevert(
                abi.encodeWithSelector(
                    DeployB20GiftVault.TickSpacingNotPinned.selector, tokens[6], mistyped[i], TICK_SPACING
                )
            );
            script.checkConfig(c);
        }

        c = _config();
        c.tokens[3] = owner;
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.NotLaunchStock.selector, owner));
        script.checkConfig(c);

        // A factory that names some other pool at the pinned spacing, as a changed factory would, is refused too.
        address elsewhere = makeAddr("moi v3 base deploy other pool");
        vm.mockCall(
            CL_FACTORY, abi.encodeCall(IAeroCLFactory.getPool, (USDC, tokens[0], TICK_SPACING)), abi.encode(elsewhere)
        );
        c = _config();
        vm.expectRevert(
            abi.encodeWithSelector(DeployB20GiftVault.PoolNotPinned.selector, tokens[0], elsewhere, pools[0])
        );
        script.checkConfig(c);
        vm.clearMockedCalls();

        c = _config();
        vm.chainId(84532);
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.UnsupportedChain.selector, 84532));
        script.checkConfig(c);
        vm.chainId(8453);

        c = _config();
        c.approver = makeAddr("moi v3 base deploy someone else");
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.DeployedVaultMismatch.selector, "approver"));
        script.checkDeployed(vault, c);

        c = _config();
        c.tickSpacings[0] = 100;
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.DeployedVaultMismatch.selector, "tickSpacingOf"));
        script.checkDeployed(vault, c);
    }

    /// @dev The mined vault as a person checks it: readBack passes on the vault the script made, and prints the
    ///      fields and the cast commands.
    function test_readBack_passesOnTheVaultTheScriptMade() public view {
        script.readBack(address(vault));
    }

    /// @dev Each refusal readBack makes on a vault that is missing, elsewhere or not as configured.
    function test_readBack_refusesAVaultThatIsMissingOrNotAsConfigured() public {
        address empty = makeAddr("moi v3 base deploy nothing here");
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.NoVaultCode.selector, empty));
        script.readBack(empty);

        vm.chainId(84532);
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.UnsupportedChain.selector, 84532));
        script.readBack(address(vault));
        vm.chainId(8453);

        address[] memory listed = vault.listedTokens();
        int24[] memory spacings = new int24[](listed.length);
        for (uint256 i = 0; i < listed.length; ++i) {
            spacings[i] = TICK_SPACING;
        }
        address elsewhere = makeAddr("moi v3 base deploy someone else's wallet");
        B20GiftVault otherOwner = new B20GiftVault(elsewhere, approver, SERVICE_END, listed, spacings);
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.OwnerNotPinned.selector, elsewhere, PINNED_OWNER));
        script.readBack(address(otherOwner));

        B20GiftVault otherEnd = new B20GiftVault(owner, approver, SERVICE_END - 1, listed, spacings);
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.DeployedVaultMismatch.selector, "serviceEnd"));
        script.readBack(address(otherEnd));

        // A pool the factory now names differently fails the read-back as it would fail the deploy.
        address movedPool = makeAddr("moi v3 base deploy other pool");
        vm.mockCall(
            CL_FACTORY, abi.encodeCall(IAeroCLFactory.getPool, (USDC, tokens[0], TICK_SPACING)), abi.encode(movedPool)
        );
        vm.expectRevert(
            abi.encodeWithSelector(DeployB20GiftVault.PoolNotPinned.selector, tokens[0], movedPool, pools[0])
        );
        script.readBack(address(vault));
        vm.clearMockedCalls();

        // A stop moves the approval epoch for good, and the same approver coming back starts a new term that moves it
        // again, so a vault that looks fresh in every other field is still refused.
        vm.startPrank(owner);
        vault.stopApprover();
        vault.scheduleApprover(approver);
        vm.stopPrank();
        vm.warp(block.timestamp + vault.APPROVER_DELAY());
        assertFalse(vault.approverStopped());
        assertEq(vault.approver(), approver);
        assertEq(vault.approvalEpoch(), 2);
        vm.expectRevert(abi.encodeWithSelector(DeployB20GiftVault.DeployedVaultMismatch.selector, "approvalEpoch"));
        script.readBack(address(vault));
    }

    /// @dev The lines for the deploy packet: the ten launch stocks this file proves and the pinned owner, with
    ///      placeholders for the rest.
    function test_printsTheBroadcastAndReadBackCommands() public view {
        string memory env = string.concat(
            "BASE_VAULT_OWNER=",
            vm.toString(PINNED_OWNER),
            " BASE_VAULT_APPROVER=<APPROVER_ADDRESS> BASE_VAULT_SERVICE_END=",
            vm.toString(uint256(SERVICE_END)),
            " BASE_VAULT_TOKENS=",
            _joinedTokens(),
            " BASE_VAULT_TICK_SPACINGS=",
            _joinedSpacings(),
            " FOUNDRY_PROFILE=denim ~/.foundry/bin/base-forge script script/DeployB20GiftVault.s.sol:DeployB20GiftVault",
            " --rpc-url base"
        );
        console.log("broadcast, run from chains/base/contracts:");
        console.log(string.concat(env, " --broadcast --slow --private-key <DEPLOYER_KEY>"));
        console.log("read back once mined, same folder:");
        console.log(string.concat(env, " --sig \"readBack(address)\" <VAULT_ADDRESS>"));
        assertEq(vault.listedTokens().length, 10);
    }
}
