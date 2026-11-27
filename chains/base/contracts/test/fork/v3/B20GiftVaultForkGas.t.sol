// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Gas for B20GiftVault's main actions on a copy of Base mainnet at the latest block (B20GiftVaultForkSetup). The
// gifts are bought in setUp, which forge runs as its own transaction, so every measured call below starts with
// cold accounts and committed storage, the way a separate transaction would. A purchase measured in the fork's
// own block comes after setUp's purchases in the same pool and block; one measured after rolling to a new block
// and second is the pool's first swap there. Figures are execution gas from the vault call on, so a real
// transaction adds the 21,000 base cost and its call data.
// Does NOT cover: mainnet gas prices, the L1 data fee or the priority fee; a pool whose fee hook or MEV tax
// changes after the fork block; drops larger than 3 slots; gated claims; anything off chain.

import {console} from "forge-std/Test.sol";
import {B20GiftVaultForkSetup} from "./B20GiftVaultForkSetup.sol";

contract B20GiftVaultForkGasTest is B20GiftVaultForkSetup {
    uint256 internal claimGift;
    uint256 internal claimKey;
    uint256 internal declineGift;
    uint256 internal declineKey;
    uint256 internal takeBackGift;
    uint256 internal closeGift;
    uint256 internal refundGift;
    uint64 internal refundExpiry;

    /// @dev Reading a gift or approving USDC inside a measured test would warm what the measured call then reads,
    ///      so both happen here.
    function setUp() public override {
        super.setUp();
        (claimGift, claimKey) = _buyRelayed(NVDA, 1);
        (declineGift, declineKey) = _buyRelayed(NVDA, 1);
        (takeBackGift,) = _buyRelayed(NVDA, 1);
        (closeGift,) = _buyRelayed(NVDA, 3);
        (refundGift,) = _buyRelayed(NVDA, 1);
        refundExpiry = vault.getGift(refundGift).expiry;
        vm.prank(payer);
        assertTrue(usdc.approve(address(vault), AMOUNT_IN));
    }

    function _relayedBuyGas() internal returns (uint256 used) {
        Order memory o = _order(NVDA, 1, payer, AMOUNT_IN, 1);
        _signPayment(o, payerPk);
        bytes memory tagged = bytes.concat(_buyCall(o), BUILDER_SUFFIX);
        vm.prank(relayer, relayer);
        uint256 start = gasleft();
        (bool ok,) = address(vault).call(tagged);
        used = start - gasleft();
        assertTrue(ok);
    }

    function _newBlock() internal {
        vm.roll(block.number + 1);
        vm.warp(block.timestamp + 1);
    }

    // (i)
    function test_gas_relayedBuyAndGiftAsTheFirstSwapInABlock() public {
        _newBlock();
        console.log("gas: relayed buyAndGift, first swap in a block", _relayedBuyGas());
    }

    // (i)
    function test_gas_relayedBuyAndGiftAfterAnotherSwapInTheSameBlock() public {
        console.log("gas: relayed buyAndGift, later swap in a block", _relayedBuyGas());
    }

    // (i) The approve is setUp's earlier transaction, as a wallet that cannot batch would send it.
    function test_gas_allowanceBuyAndGiftAsTheFirstSwapInABlock() public {
        _newBlock();
        Order memory o = _order(NVDA, 1, payer, AMOUNT_IN, 1);
        vm.prank(payer, payer);
        uint256 start = gasleft();
        vault.buyAndGift(o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk);
        console.log("gas: allowance buyAndGift, first swap in a block", start - gasleft());
    }

    // (i)
    function test_gas_claim() public {
        uint64 deadline = uint64(block.timestamp) + 5 minutes;
        (bytes memory keySig, bytes memory approval) = _claimSigs(claimKey, claimGift, friend, deadline);
        vm.prank(relayer, relayer);
        uint256 start = gasleft();
        vault.claim(claimGift, friend, keySig, approval, deadline);
        console.log("gas: claim", start - gasleft());
    }

    // (i)
    function test_gas_decline() public {
        bytes memory declineSig = _sign(declineKey, vault.declineDigest(declineGift));
        vm.prank(relayer, relayer);
        uint256 start = gasleft();
        vault.decline(declineGift, declineSig);
        console.log("gas: decline", start - gasleft());
    }

    // (i)
    function test_gas_takeBack() public {
        vm.prank(payer, payer);
        uint256 start = gasleft();
        vault.takeBack(takeBackGift);
        console.log("gas: takeBack", start - gasleft());
    }

    // (i)
    function test_gas_closeOfAThreeSlotDrop() public {
        vm.prank(payer, payer);
        uint256 start = gasleft();
        vault.close(closeGift);
        console.log("gas: close, 3 unclaimed slots", start - gasleft());
    }

    // (i)
    function test_gas_refundAtExpiry() public {
        vm.warp(refundExpiry);
        vm.prank(stranger, stranger);
        uint256 start = gasleft();
        vault.refund(refundGift);
        console.log("gas: refund", start - gasleft());
    }
}
