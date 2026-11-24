// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// The rehearsal of the Base mainnet deploy. It runs script/DeployVaultBase.s.sol itself on a copy of Base
// mainnet at the latest block, with stand-in keys, and then uses the vault it made: the owner wallet accepts,
// and a gift is made and opened in every one of the ten launch stocks, funded with real tokens moved out of
// each stock's Aerodrome pool. Run from chains/base/contracts:
//   forge test --fork-url https://mainnet.base.org --hardfork base:Cobalt --match-path "test/fork/DeployVaultBase.t.sol"
// Does NOT cover: the real keys, which no test may hold; forge's own sending of the two transactions, their
// fees and the L1 data fee; the record file, which only a broadcast writes; Sourcify verification; Denim-only
// token rules, which Foundry 1.8.6 does not run on a fork (see GiftVaultFork.t.sol); anything off chain.

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {DeployVaultBase} from "../../script/DeployVaultBase.s.sol";
import {GiftVault} from "../../src/GiftVault.sol";

/// @dev Opens the script's role check, so its refusals can be tried without touching the process environment.
contract DeployRoles is DeployVaultBase {
    function requireFourRoles(address deployer, address approver, address relayer, address owner) external pure {
        _requireFourRoles(deployer, approver, relayer, owner);
    }
}

contract DeployVaultBaseForkTest is Test {
    uint256 internal constant DEPLOYER_PK = 0xD3910;
    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant FIRST_CLAIM_KEY_PK = 0xC1A1;
    uint64 internal constant SERVICE_END = 1_814_399_999;
    /// @dev A hundredth of a share. Stock tokens have 8 decimals.
    uint256 internal constant AMOUNT = 0.01e8;
    uint64 internal constant LIFETIME = 7 days;

    DeployVaultBase internal script;
    GiftVault internal vault;
    address internal deployer;
    address internal approver;
    address internal relayer;
    address internal ownerWallet;
    address internal sender;
    address internal friend;
    address[] internal tokens;
    address[] internal pools;

    function setUp() public {
        assertEq(block.chainid, 8453, "run with --fork-url pointing at Base mainnet");
        deployer = vm.addr(DEPLOYER_PK);
        approver = vm.addr(APPROVER_PK);
        relayer = makeAddr("relayer");
        ownerWallet = makeAddr("ownerWallet");
        sender = makeAddr("sender");
        friend = makeAddr("friend");

        // The same names the real deploy reads, with keys that exist only in this test. Every test writes the
        // same values, so tests running side by side cannot disturb each other.
        vm.setEnv("BASE_MAINNET_DEPLOYER_KEY", vm.toString(bytes32(DEPLOYER_PK)));
        vm.setEnv("BASE_MAINNET_DEPLOYER_ADDRESS", vm.toString(deployer));
        vm.setEnv("BASE_MAINNET_APPROVER_KEY", vm.toString(bytes32(APPROVER_PK)));
        vm.setEnv("BASE_MAINNET_APPROVER_ADDRESS", vm.toString(approver));
        vm.setEnv("BASE_MAINNET_RELAYER_ADDRESS", vm.toString(relayer));
        vm.setEnv("BASE_MAINNET_OWNER_ADDRESS", vm.toString(ownerWallet));
        vm.deal(deployer, 0.01 ether);

        string memory list = vm.readFile(string.concat(vm.projectRoot(), "/deployments/base-launch-stocks.json"));
        tokens = vm.parseJsonAddressArray(list, ".tokens");
        pools = vm.parseJsonAddressArray(list, ".pools");

        script = new DeployVaultBase();
        vault = script.run();
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_deploysTheVaultWithTheTenLaunchStocksAndOffersOwnership() public view {
        assertEq(tokens.length, 10);
        address[] memory listed = vault.listedTokens();
        assertEq(listed.length, 10);
        for (uint256 i = 0; i < 10; ++i) {
            assertEq(listed[i], tokens[i]);
            assertTrue(vault.isListed(tokens[i]));
            assertEq(IB20Asset(tokens[i]).decimals(), 8);
            assertEq(vault.liabilities(tokens[i]), 0);
        }
        assertEq(vault.owner(), deployer);
        assertEq(vault.pendingOwner(), ownerWallet);
        assertEq(vault.approver(), approver);
        assertEq(vault.serviceEnd(), SERVICE_END);
        assertEq(vault.nextGiftId(), 1);
        assertFalse(vault.paused());
        // The vault's signing domain names this chain and this address, as the browser and server expect.
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = vault.eip712Domain();
        assertEq(name, "Moi");
        assertEq(version, "2");
        assertEq(chainId, 8453);
        assertEq(verifying, address(vault));
    }

    function test_theOwnerWalletAcceptsAndTheDeployerIsLeftWithNothing() public {
        vm.prank(ownerWallet);
        vault.acceptOwnership();
        assertEq(vault.owner(), ownerWallet);
        assertEq(vault.pendingOwner(), address(0));

        vm.prank(deployer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, deployer));
        vault.pause();
        vm.prank(deployer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, deployer));
        vault.setTokenListed(tokens[0], false);

        vm.prank(ownerWallet);
        vault.pause();
        assertTrue(vault.paused());
    }

    function test_nobodyButTheOfferedWalletCanTakeTheVault() public {
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        vault.acceptOwnership();
        // A mistyped owner address is recoverable: until someone accepts, the deployer can offer again.
        address corrected = makeAddr("corrected");
        vm.prank(deployer);
        vault.transferOwnership(corrected);
        vm.prank(ownerWallet);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, ownerWallet));
        vault.acceptOwnership();
        vm.prank(corrected);
        vault.acceptOwnership();
        assertEq(vault.owner(), corrected);
    }

    function test_aGiftIsMadeAndOpenedInEveryLaunchStock() public {
        for (uint256 i = 0; i < tokens.length; ++i) {
            IB20Asset token = IB20Asset(tokens[i]);
            assertGe(token.balanceOf(pools[i]), AMOUNT, "the stock's pool holds less than the test gift");
            // Stock tokens keep balances inside the precompile, so the sender is funded by a real transfer.
            vm.prank(pools[i]);
            assertTrue(token.transfer(sender, AMOUNT));

            uint256 keyPk = FIRST_CLAIM_KEY_PK + i;
            GiftVault.CreateParams memory p;
            p.token = tokens[i];
            p.amountPerSlot = AMOUNT;
            p.slots = 1;
            p.claimKey = vm.addr(keyPk);
            p.expiry = uint64(block.timestamp) + LIFETIME;
            bytes memory proof = _sign(keyPk, vault.keyProofDigest(sender));
            vm.startPrank(sender);
            token.approve(address(vault), AMOUNT);
            uint256 giftId = vault.createGift(p, proof);
            vm.stopPrank();
            assertEq(giftId, i + 1);
            assertEq(token.balanceOf(address(vault)), AMOUNT);
            assertEq(vault.liabilities(tokens[i]), AMOUNT);
            assertTrue(vault.senderAllowed(giftId));
            assertGt(vault.giftSharesPerSlot(giftId), 0);

            uint64 deadline = uint64(block.timestamp) + 5 minutes;
            bytes memory keySig = _sign(keyPk, vault.claimDigest(giftId, friend));
            bytes memory approval = _sign(APPROVER_PK, vault.approvalDigest(giftId, friend, deadline));
            uint256 before = token.balanceOf(friend);
            // The relayer sends it, as Moi's server will, and the stock still goes to the friend.
            vm.prank(relayer);
            vault.claim(giftId, friend, keySig, deadline, approval);
            assertEq(token.balanceOf(friend) - before, AMOUNT);
            assertEq(token.balanceOf(address(vault)), 0);
            assertEq(vault.liabilities(tokens[i]), 0);
            assertEq(uint8(vault.getGift(giftId).state), uint8(GiftVault.State.Claimed));
        }
    }

    function test_refusesToRunOnAnyOtherChain() public {
        vm.chainId(84532);
        vm.expectRevert(bytes("Refusing to run: this is not Base mainnet (8453)"));
        script.run();
    }

    function test_refusesADeployerTooShortForTheFees() public {
        vm.deal(deployer, 0.0004 ether);
        vm.expectRevert(bytes("The deployer needs at least 0.0005 ETH on Base for the fees"));
        script.run();
    }

    function test_refusesRolesThatShareAnAddress() public {
        DeployRoles roles = new DeployRoles();
        address a = makeAddr("a");
        address b = makeAddr("b");
        address c = makeAddr("c");
        address d = makeAddr("d");
        roles.requireFourRoles(a, b, c, d);
        bytes memory shared =
            bytes("The deployer, the approver, the relayer and the owner must be four different addresses");
        address[4][6] memory pairs =
            [[a, a, c, d], [a, b, a, d], [a, b, c, a], [a, b, b, d], [a, b, c, b], [a, b, c, c]];
        for (uint256 i = 0; i < pairs.length; ++i) {
            vm.expectRevert(shared);
            roles.requireFourRoles(pairs[i][0], pairs[i][1], pairs[i][2], pairs[i][3]);
        }
        vm.expectRevert(bytes("The owner and the relayer must be set"));
        roles.requireFourRoles(a, b, address(0), d);
        vm.expectRevert(bytes("The owner and the relayer must be set"));
        roles.requireFourRoles(a, b, c, address(0));
    }
}
