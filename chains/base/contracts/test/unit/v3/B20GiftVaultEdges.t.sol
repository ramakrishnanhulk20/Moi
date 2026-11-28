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
import {GasGate, MockAeroRouter, OddStock, OversizedAnswer} from "./Mocks.sol";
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

    /// @dev The remainder is a payout like any other: a token that takes more than it delivers fails the purchase
    ///      before the gift is recorded, so the new gift is never owed more than the vault holds (V3-C1).
    function test_buyAndGift_aRemainderThatLeavesMoreThanItPaysReverts() public {
        OddStock odd = _plantOddStock();
        Order memory drop = _oddOrder(odd, 3);
        assertEq(STOCK_OUT % 3, 1);
        odd.setOverdraws(true);

        _expectBuyRevert(drop, payer, abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, address(odd)));
        assertEq(vault.nextGiftId(), 1);
        assertEq(vault.liabilities(address(odd)), 0);
        assertEq(odd.balanceOf(address(vault)), 0);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);

        odd.setOverdraws(false);
        uint256 giftId = _submit(drop, payer);
        assertEq(vault.liabilities(address(odd)), 3 * (STOCK_OUT / 3));
        assertEq(odd.balanceOf(address(vault)), vault.liabilities(address(odd)));
        assertEq(odd.balanceOf(payer), STOCK_OUT + 1);
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT / 3);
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

    /// @dev Every error a rule read that failed for want of gas could be mistaken for.
    function _isRefusal(bytes4 selector) internal pure returns (bool) {
        return selector == GiftEscrow.BadRecipient.selector || selector == GiftEscrow.NotStockToken.selector
            || selector == GiftEscrow.SenderNotAllowed.selector || selector == GiftEscrow.SenderCannotReceive.selector
            || selector == GiftEscrow.VaultCannotHoldAndSend.selector || selector == B20GiftVault.NoPool.selector;
    }

    /// @dev Moves `target`'s own code to a fresh address and plants a GasGate over it, so a `selector` call (every
    ///      call for zero) needs nearly the whole RULE_READ_GAS, while the target keeps its storage and answers.
    function _gate(address target, bytes4 selector) internal {
        address inner = address(uint160(uint256(keccak256(abi.encode("moi gas gate", target)))));
        vm.etch(inner, target.code);
        vm.etch(target, address(new GasGate(inner, selector)).code);
    }

    /// @dev Gates `target`, then sends `data` from `from` with `start` gas and `step` more each time. While any rule
    ///      read is still short of its floor the vault must answer RuleGasTooLow, and no answer may ever be a
    ///      refusal. The sweep ends at the first answer after that which is neither, because from there on every rule
    ///      read gets its full cap; unless that answer was the call landing, the same call with ample gas must then
    ///      land. The steps are far finer than the 1,600-gas band a floor short of the call's own cost would leave,
    ///      and the sweep calibrates itself to whatever the call costs. The state is put back afterwards, gate
    ///      included.
    function _sweepRuleReads(
        address target,
        bytes4 selector,
        address from,
        bytes memory data,
        uint256 start,
        uint256 step
    ) internal {
        uint256 snapshot = vm.snapshotState();
        _gate(target, selector);
        uint256 starvedAnswers;
        bool landed;
        for (uint256 sent = start;; sent += step) {
            assertLt(sent, start + 1_000_000, "the rule reads never all got their cap");
            vm.prank(from);
            (bool ok, bytes memory ret) = address(vault).call{gas: sent}(data);
            bytes4 answer = bytes4(ret);
            assertFalse(_isRefusal(answer), "a starved rule read was taken as a refusal");
            if (ok) {
                assertGt(starvedAnswers, 0, "the call landed before the sweep met a rule read floor");
                landed = true;
                break;
            }
            if (answer == B20GiftVault.RuleGasTooLow.selector) {
                ++starvedAnswers;
            } else if (starvedAnswers != 0) {
                break;
            }
        }
        assertGt(starvedAnswers, 0, "the sweep never met a rule read floor");
        if (!landed) {
            vm.prank(from);
            (landed,) = address(vault).call{gas: 5_000_000}(data);
        }
        assertTrue(landed, "the call did not land behind the gate");
        assertTrue(vm.revertToState(snapshot));
    }

    function test_ruleReads_aCallerWithTooLittleGasForTheFirstReadGetsRuleGasTooLow() public {
        uint256 cap = vault.RULE_READ_GAS();
        Order memory o = _personalOrder(true);
        vm.expectRevert(B20GiftVault.RuleGasTooLow.selector);
        vm.prank(relayer);
        vault.buyAndGift{gas: cap}(o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk);
        vm.expectRevert(B20GiftVault.RuleGasTooLow.selector);
        vm.prank(owner);
        vault.listToken{gas: cap}(otherStock, OTHER_TICK_SPACING);
    }

    function _claimCall() internal returns (bytes memory) {
        (uint256 giftId, uint256 keyPk) = _buyPersonal();
        uint64 deadline = _deadline();
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, friend, deadline);
        return abi.encodeCall(GiftEscrow.claim, (giftId, friend, keySig, approval, deadline));
    }

    function _buyCall() internal returns (bytes memory) {
        Order memory o = _personalOrder(true);
        return abi.encodeCall(B20GiftVault.buyAndGift, (o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk));
    }

    function _listCall() internal view returns (bytes memory) {
        return abi.encodeCall(B20GiftVault.listToken, (otherStock, OTHER_TICK_SPACING));
    }

    // Audit Q9-a. Every rule read kind, gated in turn, at its gas boundary in each entry point that makes it: a
    // claim 50 gas at a time, a relayed purchase 100 at a time, a listing 50 at a time.

    function test_ruleReads_claim_starvedFactoryLivenessReadIsNeverARefusal() public {
        _sweepRuleReads(
            StdPrecompiles.B20_FACTORY_ADDRESS, bytes4(0), relayer, _claimCall(), vault.RULE_READ_GAS() / 2, 50
        );
    }

    function test_ruleReads_claim_starvedTokenPolicyIdReadIsNeverARefusal() public {
        _sweepRuleReads(stock, IB20.policyId.selector, relayer, _claimCall(), vault.RULE_READ_GAS() / 2, 50);
    }

    function test_ruleReads_claim_starvedRegistryReadIsNeverARefusal() public {
        _sweepRuleReads(
            StdPrecompiles.POLICY_REGISTRY_ADDRESS, bytes4(0), relayer, _claimCall(), vault.RULE_READ_GAS() / 2, 50
        );
    }

    function test_ruleReads_purchase_starvedFactoryStockReadsAreNeverARefusal() public {
        _sweepRuleReads(StdPrecompiles.B20_FACTORY_ADDRESS, bytes4(0), relayer, _buyCall(), vault.RULE_READ_GAS(), 100);
    }

    function test_ruleReads_purchase_starvedTokenPolicyIdReadsAreNeverARefusal() public {
        _sweepRuleReads(stock, IB20.policyId.selector, relayer, _buyCall(), vault.RULE_READ_GAS(), 100);
    }

    function test_ruleReads_purchase_starvedTokenPauseReadIsNeverARefusal() public {
        _sweepRuleReads(stock, IB20.isPaused.selector, relayer, _buyCall(), vault.RULE_READ_GAS(), 100);
    }

    function test_ruleReads_purchase_starvedRegistryReadsAreNeverARefusal() public {
        _sweepRuleReads(
            StdPrecompiles.POLICY_REGISTRY_ADDRESS, bytes4(0), relayer, _buyCall(), vault.RULE_READ_GAS(), 100
        );
    }

    function test_ruleReads_listing_starvedPoolLookupIsNeverARefusal() public {
        _sweepRuleReads(CL_FACTORY, bytes4(0), owner, _listCall(), vault.RULE_READ_GAS() / 2, 50);
    }

    function test_ruleReads_listing_starvedFactoryStockReadsAreNeverARefusal() public {
        _sweepRuleReads(
            StdPrecompiles.B20_FACTORY_ADDRESS, bytes4(0), owner, _listCall(), vault.RULE_READ_GAS() / 2, 50
        );
    }
}
