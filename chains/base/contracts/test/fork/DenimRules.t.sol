// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Denim's receiver rule on Coinbase's real NVDAc token, on a copy of Base mainnet at the latest block, and the
// vault refusing that receiver itself before the token is ever asked (C9). Runs ONLY under base-anvil v1.5.1's
// forge, the one Foundry build with Denim token logic. From chains/base/contracts:
//   FOUNDRY_PROFILE=denim base-forge test --fork-url https://mainnet.base.org --match-path "test/fork/DenimRules.t.sol"
// Under stock Foundry the token runs Cobalt-era logic and accepts a send to its own address, so setUp fails on
// purpose rather than let a Cobalt run pass for a Denim proof.
// Does NOT cover: the executor policy on every transfer path (Denim's other change; block list 5 lets the vault
// through today, and GiftVaultFork.t.sol run under base-forge exercises every vault payout path with it on); an
// allow list replacing block list 5; live Base Sepolia transactions, which remain the final proof of Denim rules;
// other stock tokens; gas.

import {Test} from "forge-std/Test.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftVault} from "../../src/GiftVault.sol";

contract DenimRulesTest is Test {
    address internal constant NVDA = 0xb20000000000000000000078ee7ce2fE4908108C;
    /// @dev Aerodrome NVDAc pool, the funding source GiftVaultFork.t.sol uses.
    address internal constant POOL = 0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC;
    uint64 internal constant BLOCKLIST = 5;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end (C7).
    uint64 internal constant SERVICE_END = 1_814_399_999;
    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant CLAIM_KEY_PK = 0xC1A1;
    /// @dev Half an NVDAc. Stock tokens have 8 decimals.
    uint256 internal constant AMOUNT = 0.5e8;

    IB20 internal nvda = IB20(NVDA);
    GiftVault internal vault;
    address internal owner = makeAddr("owner");
    address internal sender = makeAddr("sender");

    function setUp() public {
        assertEq(block.chainid, 8453, "run with --fork-url pointing at Base mainnet");
        assertEq(nvda.policyId(B20Constants.TRANSFER_RECEIVER_POLICY), BLOCKLIST);
        assertTrue(StdPrecompiles.B20_FACTORY.isB20Initialized(NVDA));
        assertGe(nvda.balanceOf(POOL), AMOUNT * 2);

        vm.prank(POOL);
        (bool accepted,) = NVDA.call(abi.encodeCall(IB20.transfer, (NVDA, 1)));
        assertFalse(accepted, "the token accepted a send to its own address: Denim rules are off, run with base-forge");

        address[] memory tokens = new address[](1);
        tokens[0] = NVDA;
        vault = new GiftVault(owner, vm.addr(APPROVER_PK), SERVICE_END, tokens);
        vm.prank(POOL);
        assertTrue(nvda.transfer(sender, AMOUNT));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_tokenRefusesEveryTransferToItsOwnAddressWithInvalidReceiver() public {
        bytes memory refusal = abi.encodeWithSelector(IB20.InvalidReceiver.selector, NVDA);
        uint256 poolBefore = nvda.balanceOf(POOL);
        uint256 tokenBefore = nvda.balanceOf(NVDA);

        vm.prank(POOL);
        vm.expectRevert(refusal);
        nvda.transfer(NVDA, AMOUNT);

        // The vault pays every gift with transferWithMemo, so this is the path a bad claim would take.
        vm.prank(POOL);
        vm.expectRevert(refusal);
        nvda.transferWithMemo(NVDA, AMOUNT, bytes32(uint256(1)));

        vm.prank(sender);
        nvda.approve(address(this), AMOUNT);
        vm.expectRevert(refusal);
        nvda.transferFrom(sender, NVDA, AMOUNT);

        assertEq(nvda.balanceOf(POOL), poolBefore);
        assertEq(nvda.balanceOf(NVDA), tokenBefore);
        assertEq(nvda.balanceOf(sender), AMOUNT);
    }

    function test_claimToTheTokensOwnAddressIsRefusedByTheVaultFirst() public {
        GiftVault.CreateParams memory p;
        p.token = NVDA;
        p.amountPerSlot = AMOUNT;
        p.slots = 1;
        p.claimKey = vm.addr(CLAIM_KEY_PK);
        p.expiry = uint64(block.timestamp) + 7 days;
        bytes memory proof = _sign(CLAIM_KEY_PK, vault.keyProofDigest(sender));
        vm.startPrank(sender);
        nvda.approve(address(vault), AMOUNT);
        uint256 giftId = vault.createGift(p, proof);
        vm.stopPrank();

        uint64 deadline = uint64(block.timestamp) + 5 minutes;
        bytes memory keySig = _sign(CLAIM_KEY_PK, vault.claimDigest(giftId, NVDA));
        bytes memory approval = _sign(APPROVER_PK, vault.approvalDigest(giftId, NVDA, deadline));
        // BadRecipient, not the token's InvalidReceiver: the vault stops the claim before it calls the token.
        vm.expectCall(NVDA, abi.encodeWithSelector(IB20.transferWithMemo.selector), 0);
        vm.expectRevert(GiftVault.BadRecipient.selector);
        vault.claim(giftId, NVDA, keySig, deadline, approval);

        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftVault.State.Open));
        assertFalse(vault.hasClaimed(giftId, NVDA));
        assertEq(vault.liabilities(NVDA), AMOUNT);
        assertEq(nvda.balanceOf(address(vault)), AMOUNT);
    }
}
