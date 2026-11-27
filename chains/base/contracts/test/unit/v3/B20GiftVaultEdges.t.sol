// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// B20GiftVault edge tests: reads that fail or answer out of range must fail closed, a caller too short of gas for
// a read is told so rather than refused, and the purchase's USDC and split checks must hold even when an outside
// contract misbehaves in ways the honest stand-ins never do. Same setup as the main suite (B20GiftVaultSetup),
// plus OddStock and OversizedAnswer from Mocks.sol.
// Does NOT cover: whether the real USDC, Aero factory or Base's precompiles can ever answer this way (the fork
// tests in the next work order run the real ones); gas; GiftEscrow rules that do not depend on the Base hooks.

import {MockB20Storage} from "base-std-test/lib/mocks/MockB20Storage.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVault} from "../../../src/B20GiftVault.sol";
import {MockAeroRouter, OddStock, OversizedAnswer} from "./Mocks.sol";
import {B20GiftVaultSetup} from "./B20GiftVaultSetup.sol";

contract B20GiftVaultEdgesTest is B20GiftVaultSetup {
    /// @dev An OddStock at an ASSET-shaped address the mock factory reports as created, with a pool, listed by
    ///      the owner, and funded in the pool and the payer's hands.
    function _plantOddStock() internal returns (OddStock odd) {
        address at = address((uint160(0xB2) << 152) | uint160(0x0DD5));
        vm.etch(at, address(new OddStock()).code);
        vm.store(at, MockB20Storage.initializedSlot(), bytes32(uint256(1)));
        clFactory.setPool(USDC, at, TICK_SPACING, pool);
        vm.prank(owner);
        vault.listToken(at, TICK_SPACING);
        odd = OddStock(at);
        odd.credit(pool, POOL_STOCK);
        odd.credit(payer, STOCK_OUT);
    }

    function _oddGift(OddStock odd) internal returns (uint256 giftId, uint256 keyPk) {
        keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        t.token = address(odd);
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(payer));
        vm.prank(payer);
        giftId = vault.createGift(t, "", proof, STOCK_OUT);
    }

    function _oddOrder(OddStock odd, uint32 slots) internal returns (Order memory o) {
        o = _order(slots, AMOUNT_IN, STOCK_OUT, false);
        o.t.token = address(odd);
        _signAll(o, vault, false);
    }

    function test_listToken_aFactoryAnswerWiderThanAnAddressMeansNoPool() public {
        vm.etch(CL_FACTORY, address(new OversizedAnswer()).code);
        vm.expectRevert(B20GiftVault.NoPool.selector);
        vm.prank(owner);
        vault.listToken(otherStock, OTHER_TICK_SPACING);
        assertFalse(vault.isListed(otherStock));
    }

    function test_buyAndGift_moreUsdcBackThanWasPaidInReverts() public {
        uint256 held = 3e6;
        usdc.mint(address(vault), held);
        router.setMode(MockAeroRouter.Mode.Kickback);
        _expectBuyRevert(
            _personalOrder(false),
            payer,
            abi.encodeWithSelector(B20GiftVault.PayInBalanceMoved.selector, held, held + AMOUNT_IN + 1)
        );
        assertEq(usdc.balanceOf(address(vault)), held);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
    }

    function test_buyAndGift_aShortPullCannotSpendTheVaultsOwnUsdc() public {
        uint256 held = 5e6;
        usdc.mint(address(vault), held);
        usdc.setPullShortfall(1);
        _expectBuyRevert(
            _personalOrder(true),
            relayer,
            abi.encodeWithSelector(B20GiftVault.PayInBalanceMoved.selector, held, held - 1)
        );
        assertEq(usdc.balanceOf(address(vault)), held);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
    }

    function test_buyAndGift_lessThanOneUnitPerSlotReverts() public {
        uint256 out = 499;
        router.configure(pool, out * 1e18 / AMOUNT_IN);
        Order memory o = _order(500, AMOUNT_IN, out, false);
        _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.ZeroAmount.selector));
        assertEq(IB20(stock).balanceOf(payer), 0);
        assertEq(vault.nextGiftId(), 1);
    }

    function test_buyAndGift_deadlineAtTheCurrentSecondWorksOnlyByAllowance() public {
        Order memory direct = _personalOrder(false);
        direct.b.deadline = uint64(block.timestamp);
        _signServerOk(direct, vault, APPROVER_PK);
        _submit(direct, payer);

        // USDC's validBefore is exclusive, so a signed payment needs a deadline at least one second ahead.
        Order memory relayed = _personalOrder(false);
        relayed.b.deadline = uint64(block.timestamp);
        _signAll(relayed, vault, true);
        _expectBuyRevert(relayed, relayer, bytes("FiatTokenV2: authorization is expired"));
    }

    function test_tokenRuleReadsThatRevertOrOverflowFailClosed() public {
        OddStock odd = _plantOddStock();
        (uint256 giftId, uint256 keyPk) = _oddGift(odd);
        bytes memory frozen = abi.encodePacked(GiftEscrow.VaultCannotHoldAndSend.selector);
        bytes memory senderRefused = abi.encodePacked(GiftEscrow.SenderNotAllowed.selector);

        odd.setModes(true, false, false, false);
        _expectBuyRevert(_oddOrder(odd, 1), payer, frozen);
        _expectClaimRevert(giftId, keyPk, friend, senderRefused);

        odd.setModes(false, true, false, false);
        _expectBuyRevert(_oddOrder(odd, 1), payer, frozen);
        _expectClaimRevert(giftId, keyPk, friend, senderRefused);

        odd.setModes(false, false, true, false);
        _expectBuyRevert(_oddOrder(odd, 1), payer, frozen);

        // The sender can still take the gift back while the rules are unreadable, as far as the token allows.
        odd.setModes(true, false, true, false);
        vm.prank(payer);
        vault.takeBack(giftId);
        assertEq(odd.balanceOf(payer), STOCK_OUT);
        assertEq(vault.liabilities(address(odd)), 0);
    }

    function test_memoTransferThatAnswersFalseRevertsTheWholeCall() public {
        OddStock odd = _plantOddStock();
        (uint256 giftId,) = _oddGift(odd);
        Order memory drop = _oddOrder(odd, 3);
        odd.setModes(false, false, false, true);

        vm.expectRevert(B20GiftVault.TransferFailed.selector);
        vm.prank(payer);
        vault.takeBack(giftId);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Open));
        assertEq(vault.liabilities(address(odd)), STOCK_OUT);

        _expectBuyRevert(drop, payer, abi.encodePacked(B20GiftVault.TransferFailed.selector));
        assertEq(vault.nextGiftId(), 2);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
    }

    /// @dev INVALID (0xfe) burns all the gas a call is given, so the gas used shows the cap holding.
    function test_claim_aGasBurningB20FactoryRefusesEveryRecipientAtBoundedCost() public {
        (uint256 giftId, uint256 keyPk) = _buyPersonal();
        uint64 deadline = _deadline();
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, friend, deadline);
        vm.etch(StdPrecompiles.B20_FACTORY_ADDRESS, hex"fe");

        uint256 before = gasleft();
        vm.expectRevert(GiftEscrow.BadRecipient.selector);
        vault.claim(giftId, friend, keySig, approval, deadline);
        uint256 used = before - gasleft();
        assertGt(used, vault.RULE_READ_GAS());
        assertLt(used, vault.RULE_READ_GAS() + 100_000);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Open));
    }

    function test_buyAndGift_aGasBurningPolicyRegistryFailsClosedAtBoundedCost() public {
        Order memory o = _personalOrder(true);
        vm.etch(StdPrecompiles.POLICY_REGISTRY_ADDRESS, hex"fe");

        uint256 before = gasleft();
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        vm.prank(relayer);
        vault.buyAndGift(o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk);
        uint256 used = before - gasleft();
        assertGt(used, vault.RULE_READ_GAS());
        assertLt(used, vault.RULE_READ_GAS() + 100_000);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
    }

    function _claimCall(uint256 giftId, uint256 keyPk, address recipient) internal view returns (bytes memory) {
        uint64 deadline = _deadline();
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, recipient, deadline);
        return abi.encodeCall(GiftEscrow.claim, (giftId, recipient, keySig, approval, deadline));
    }

    /// @dev The stand-in factory answers "not created" only when handed at least 99,000 gas and burns everything
    ///      otherwise, as a read that needs its whole cap would. Raising a claim's gas 50 at a time across the point
    ///      where that read starts shows every outcome is RuleGasTooLow or a later step, never a refused recipient,
    ///      until the claim pays. The gas steps calibrate themselves, because isolate mode adds the transaction's
    ///      own intrinsic cost to every call.
    function test_ruleReads_aStarvedCallerGetsRuleGasTooLowNeverARefusal() public {
        uint256 cap = vault.RULE_READ_GAS();
        Order memory o = _personalOrder(true);
        vm.expectRevert(B20GiftVault.RuleGasTooLow.selector);
        vm.prank(relayer);
        vault.buyAndGift{gas: cap}(o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk);
        vm.expectRevert(B20GiftVault.RuleGasTooLow.selector);
        vm.prank(owner);
        vault.listToken{gas: cap}(otherStock, OTHER_TICK_SPACING);

        (uint256 giftId, uint256 keyPk) = _buyPersonal();
        bytes memory claimCall = _claimCall(giftId, keyPk, friend);
        // GAS, PUSH3 99000, GT, PUSH1 14, JUMPI, then return one zero word; at 14, JUMPDEST and INVALID.
        vm.etch(StdPrecompiles.B20_FACTORY_ADDRESS, hex"5a620182b811600e5760206000f35bfe");

        bool starved;
        bool paid;
        for (uint256 sent = cap / 2; !paid; sent += 50) {
            assertLt(sent, 10 * cap, "the claim never paid");
            (bool ok, bytes memory ret) = address(vault).call{gas: sent}(claimCall);
            paid = ok;
            assertTrue(bytes4(ret) != GiftEscrow.BadRecipient.selector, "a starved read was taken as a refusal");
            if (bytes4(ret) == B20GiftVault.RuleGasTooLow.selector) starved = true;
        }
        assertTrue(starved);
        assertEq(IB20(stock).balanceOf(friend), STOCK_OUT);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Claimed));
    }
}
