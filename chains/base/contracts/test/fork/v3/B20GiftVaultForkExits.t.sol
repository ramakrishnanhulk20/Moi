// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Every way out of a bought gift on a copy of Base mainnet at the latest block (B20GiftVaultForkSetup), each paid
// by a real stock token's memo transfer: a three-slot drop claimed twice then closed, a personal gift taken back,
// one declined by its key and one refunded at expiry. Then the real block list 5, changed by its real admin: a
// recipient it refuses, a sender it blocks after buying, and the vault itself blocked.
// Does NOT cover: live wallet apps; Moi's server and relayer; the live chain after the fork block (an issuer
// pause, seizure or multiplier change while a gift is open, which the unit suite runs on base-std's mocks);
// gated drops; a 500-slot drop; mainnet gas prices and the L1 data fee; fuzz runs.

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVaultForkSetup, IUSDCState} from "./B20GiftVaultForkSetup.sol";

contract B20GiftVaultForkExitsTest is B20GiftVaultForkSetup {
    // (e)
    function test_dropOfThreeSlots_twoClaimsThenClosePaysTheThirdSlotBack() public {
        uint256 received = _poolOut(TSLA, AMOUNT_IN);
        uint256 perSlot = received / 3;
        uint256 remainder = received % 3;
        Order memory o = _order(TSLA, 3, payer, AMOUNT_IN, 1);
        _signPayment(o, payerPk);

        if (remainder != 0) _expectPayout(TSLA, payer, remainder, 1);
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, payer, AMOUNT_IN, received, remainder);
        uint256 giftId = _submit(o, relayer);
        _assertBought(o, giftId, received, FUNDING);
        assertEq(IERC20(TSLA).balanceOf(payer), remainder);

        address second = makeAddr("moi-v3-fork-second");
        address[2] memory recipients = [friend, second];
        for (uint32 i = 0; i < 2; ++i) {
            vm.expectEmit(address(vault));
            emit GiftEscrow.GiftClaimed(giftId, recipients[i], relayer, perSlot, i + 1);
            _expectPayout(TSLA, recipients[i], perSlot, giftId);
            _claim(giftId, o.keyPk, recipients[i]);
            assertEq(IERC20(TSLA).balanceOf(recipients[i]), perSlot);
        }

        vm.expectEmit(address(vault));
        emit GiftEscrow.DropClosed(giftId, payer, perSlot, 1);
        _expectPayout(TSLA, payer, perSlot, giftId);
        vm.prank(payer);
        vault.close(giftId);

        assertEq(IERC20(TSLA).balanceOf(payer), remainder + perSlot);
        assertEq(IERC20(TSLA).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(TSLA), 0);
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftEscrow.State.Closed));
    }

    // (e)
    function test_personalGiftTakenBackByItsSender() public {
        (uint256 giftId,) = _buyRelayed(AAPL, 1);
        uint256 amount = vault.getGift(giftId).amountPerSlot;

        // V3-C14: only the stored sender may take a gift back.
        vm.expectRevert(GiftEscrow.NotSender.selector);
        vm.prank(relayer);
        vault.takeBack(giftId);

        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftTakenBack(giftId, payer, amount);
        _expectPayout(AAPL, payer, amount, giftId);
        vm.prank(payer);
        vault.takeBack(giftId);

        assertEq(IERC20(AAPL).balanceOf(payer), amount);
        assertEq(IERC20(AAPL).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(AAPL), 0);
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftEscrow.State.TakenBack));
    }

    // (e)
    function test_personalGiftDeclinedByItsKeyGoesBackToTheSender() public {
        (uint256 giftId, uint256 keyPk) = _buyRelayed(NVDA, 1);
        uint256 amount = vault.getGift(giftId).amountPerSlot;
        bytes memory declineSig = _sign(keyPk, vault.declineDigest(giftId));

        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftDeclined(giftId, payer, amount);
        _expectPayout(NVDA, payer, amount, giftId);
        vm.prank(friend);
        vault.decline(giftId, declineSig);

        assertEq(IERC20(NVDA).balanceOf(payer), amount);
        assertEq(IERC20(NVDA).balanceOf(friend), 0);
        assertEq(IERC20(NVDA).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(NVDA), 0);
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftEscrow.State.Declined));
    }

    // (e)
    function test_giftRefundedAtExpiryByAnyone() public {
        (uint256 giftId,) = _buyRelayed(TSLA, 1);
        GiftEscrow.Gift memory gift = vault.getGift(giftId);

        vm.warp(gift.expiry - 1);
        vm.expectRevert(GiftEscrow.GiftNotExpired.selector);
        vault.refund(giftId);

        vm.warp(gift.expiry);
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftRefunded(giftId, payer, gift.amountPerSlot, 1);
        _expectPayout(TSLA, payer, gift.amountPerSlot, giftId);
        vm.prank(stranger);
        vault.refund(giftId);

        assertEq(IERC20(TSLA).balanceOf(payer), gift.amountPerSlot);
        assertEq(IERC20(TSLA).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(TSLA), 0);
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftEscrow.State.Refunded));
    }

    // (f)
    function test_claimToARecipientList5RefusesRevertsAndTakeBackStillPays() public {
        (uint256 giftId, uint256 keyPk) = _buyRelayed(AAPL, 1);
        uint256 amount = vault.getGift(giftId).amountPerSlot;
        address refused = makeAddr("moi-v3-fork-refused-recipient");
        _setBlocked(refused, true);

        uint64 deadline = uint64(block.timestamp) + 5 minutes;
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, refused, deadline);
        vm.expectRevert(
            abi.encodeWithSelector(IB20.PolicyForbids.selector, B20Constants.TRANSFER_RECEIVER_POLICY, BLOCKLIST)
        );
        vm.prank(relayer, relayer);
        vault.claim(giftId, refused, keySig, approval, deadline);

        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftEscrow.State.Open));
        assertFalse(vault.hasClaimed(giftId, refused));
        assertEq(vault.liabilities(AAPL), amount);
        assertEq(IERC20(AAPL).balanceOf(address(vault)), amount);
        assertEq(IERC20(AAPL).balanceOf(refused), 0);

        _expectPayout(AAPL, payer, amount, giftId);
        vm.prank(payer);
        vault.takeBack(giftId);
        assertEq(IERC20(AAPL).balanceOf(payer), amount);
        assertEq(vault.liabilities(AAPL), 0);
    }

    // V3-C35
    function test_aSenderList5BlocksAfterBuyingIsRefusedAtClaimAndAtPurchase() public {
        (uint256 giftId, uint256 keyPk) = _buyRelayed(NVDA, 1);
        uint256 amount = vault.getGift(giftId).amountPerSlot;
        _setBlocked(payer, true);

        uint64 deadline = uint64(block.timestamp) + 5 minutes;
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, friend, deadline);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        vault.claim(giftId, friend, keySig, approval, deadline);

        Order memory again = _order(NVDA, 1, payer, AMOUNT_IN, 1);
        _signPayment(again, payerPk);
        _expectBuyRevert(again, relayer, abi.encodePacked(GiftEscrow.SenderNotAllowed.selector));
        assertFalse(IUSDCState(USDC).authorizationState(payer, _buyNonce(again)));
        assertEq(usdc.balanceOf(payer), FUNDING - AMOUNT_IN);
        assertEq(vault.liabilities(NVDA), amount);

        // The check reads the live rule, so lifting the block lets the same claim pay.
        _setBlocked(payer, false);
        _expectPayout(NVDA, friend, amount, giftId);
        vm.prank(relayer, relayer);
        vault.claim(giftId, friend, keySig, approval, deadline);
        assertEq(IERC20(NVDA).balanceOf(friend), amount);
    }

    // V3-C36
    function test_aVaultList5BlocksCannotTakeNewGiftsUntilTheBlockIsLifted() public {
        Order memory o = _order(TSLA, 1, payer, AMOUNT_IN, 1);
        _signPayment(o, payerPk);
        _setBlocked(address(vault), true);

        _expectBuyRevert(o, relayer, abi.encodePacked(GiftEscrow.VaultCannotHoldAndSend.selector));
        assertEq(usdc.balanceOf(payer), FUNDING);
        assertFalse(vault.keyUsed(o.t.claimKey));
        assertEq(vault.nextGiftId(), 1);

        _setBlocked(address(vault), false);
        uint256 giftId = _submit(o, relayer);
        assertEq(vault.getGift(giftId).sender, payer);
        assertGt(IERC20(TSLA).balanceOf(address(vault)), 0);
    }
}
