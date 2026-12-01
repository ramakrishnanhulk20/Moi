// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Unit tests for BStockGiftVault: deployment, listing, both purchase paths and the arguments they pass, serverOk,
// the split into slots, and the shared gift flows (drops, decline, takeBack, close, refund, the open time and the
// holder gate) running on the BNB hooks.
// Not covered here: the real trading contract, the real Permit2 signature check and real bStocks (fork suite); a
// hostile trading contract, token rules that answer badly, call targets, trailing bytes and gas (the edges file);
// GiftEscrow's own state machine in depth (vault-core's suites).

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {BStockGiftVault, IPermit2} from "../../src/BStockGiftVault.sol";
import {
    BStockCompliance, BStockPause, BStockStandIn, LookalikeStock, PlainToken, SmartWallet
} from "./StandIns.sol";
import {BStockVaultSetup} from "./BStockVaultSetup.sol";

contract BStockGiftVaultTest is BStockVaultSetup {
    string internal constant MOI_BUY_TYPE = "MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)";
    string internal constant WITNESS_TYPE =
        "MoiBuy witness)MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)TokenPermissions(address token,uint256 amount)";

    // Deployment and listing

    function test_constructor_fixesAddressesAndListsTokens() public view {
        assertEq(vault.USDT(), USDT);
        assertEq(vault.TRADER(), TRADER);
        assertEq(vault.PERMIT2(), PERMIT2);
        assertEq(vault.TRADE_SELECTOR(), TRADE_SELECTOR);
        assertEq(vault.MOI_BUY_TYPEHASH(), keccak256(bytes(MOI_BUY_TYPE)));
        assertEq(vault.WITNESS_TYPE_STRING(), WITNESS_TYPE);
        assertEq(vault.owner(), owner);
        assertEq(vault.approver(), approverAddr);
        assertEq(vault.serviceEnd(), SERVICE_END);
        assertEq(vault.stockCodehash(), _stockCodehash());
        address[] memory listed = vault.listedTokens();
        assertEq(listed.length, 2);
        assertEq(listed[0], address(stock));
        assertEq(listed[1], address(otherStock));
    }

    function test_constructor_emitsOneListingPerToken() public {
        vm.expectEmit(true, false, false, false);
        emit GiftEscrow.TokenListed(address(stock));
        vm.expectEmit(true, false, false, false);
        emit GiftEscrow.TokenListed(address(otherStock));
        new BStockGiftVault(
            owner, approverAddr, SERVICE_END, _stockCodehash(), _pair(address(stock), address(otherStock))
        );
    }

    /// @dev An external call, so vm.expectRevert covers this deploy alone. Forge's dynamic test linking runs a bare
    ///      `new` in a test as a cheatcode, and an expected revert there ends the whole test at the first refusal.
    function deployVault(bytes32 codehash, address[] calldata tokens) external returns (BStockGiftVault) {
        return new BStockGiftVault(owner, approverAddr, SERVICE_END, codehash, tokens);
    }

    /// @dev V3-C37 at deployment: the pay-in coin, a plain wallet and a lookalike that names the stocks' own rule
    ///      contracts are each refused, so one wrong address fails the whole deploy. The same list with a real
    ///      stand-in in the last place deploys.
    function test_constructor_refusesAnythingNotAStock() public {
        LookalikeStock fake = new LookalikeStock("NVIDIA xStock", "NVDAB", address(compliance), address(pause));
        address[3] memory notStocks = [USDT, makeAddr("wallet"), address(fake)];
        for (uint256 i = 0; i < notStocks.length; ++i) {
            vm.expectRevert(GiftEscrow.NotStockToken.selector);
            this.deployVault(_stockCodehash(), _pair(address(stock), notStocks[i]));
        }
        BStockGiftVault fresh = this.deployVault(_stockCodehash(), _pair(address(stock), address(otherStock)));
        assertEq(fresh.listedTokens().length, 2, "every refusal above was checked, and real stocks deploy");
    }

    /// @dev A zero pin would match no token's code, leaving a vault that can never list a stock.
    function test_constructor_refusesAZeroCodehash() public {
        vm.expectRevert(BStockGiftVault.ZeroCodehash.selector);
        this.deployVault(bytes32(0), new address[](0));
    }

    /// @dev Written only by the last line of runTwoDeployRefusals. A refusal that cut that call short rolls the
    ///      write back with the rest of the call, so the probe reads zero.
    uint256 internal deployRefusalsPassed;

    /// @dev Two deployment refusals in a row through deployVault, then the sentinel. It runs as its own call because
    ///      an expected revert that ends a call early still lets that call pass: only a check in the caller sees it.
    function runTwoDeployRefusals() external {
        vm.expectRevert(BStockGiftVault.ZeroCodehash.selector);
        this.deployVault(bytes32(0), new address[](0));
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        this.deployVault(_stockCodehash(), _pair(address(stock), USDT));
        deployRefusalsPassed = 2;
    }

    /// @dev Guards the deployVault pattern the constructor tests rely on. If either refusal ended the run early, as a
    ///      bare `new` of a src contract does under dynamic test linking, the sentinel was never written.
    function test_probe_twoDeployRefusalsInARowLetTheLinesAfterThemRun() public {
        this.runTwoDeployRefusals();
        assertEq(deployRefusalsPassed, 2, "a deployment refusal ended the run before the lines after it");
    }

    /// @dev V3-C37: the pay-in coin is refused by address, even if it ever answered like a bStock.
    function test_listToken_refusesUsdtEvenIfItAnswersLikeAStock() public {
        vm.etch(USDT, address(stock).code);
        // BStockStandIn keeps complianceTarget in slot 5, after ERC20's five slots.
        vm.store(USDT, bytes32(uint256(5)), bytes32(uint256(uint160(address(compliance)))));
        assertEq(BStockStandIn(USDT).compliance(), address(compliance));
        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(USDT);
    }

    function test_listToken_ownerOnlyAndEmits() public {
        BStockStandIn third = new BStockStandIn("Tesla bStock", "TSLAB", address(compliance), address(pause));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.listToken(address(third));

        vm.expectEmit(true, false, false, false, address(vault));
        emit GiftEscrow.TokenListed(address(third));
        vm.prank(owner);
        vault.listToken(address(third));
        assertTrue(vault.isListed(address(third)));
        assertEq(vault.listedTokens().length, 3);
    }

    /// @dev V3-C37 and V3-C8: the zero address, USDT, an address without code, a token with no compliance getter and
    ///      one with the stand-in's own code whose getter names a wallet are refused, and so is listing a token
    ///      twice. A token with other code is refused before any of its getters is read
    ///      (test_listToken_refusesATokenWithOtherCodeAfterDeploy).
    function test_listToken_refusesZeroUsdtAndTokensNamingNoRulesContract_andListingTwice() public {
        PlainToken plain = new PlainToken("Plain", "PLN");
        BStockStandIn walletRules = new BStockStandIn("Odd", "ODD", makeAddr("rules wallet"), address(pause));
        vm.startPrank(owner);
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        vault.listToken(address(0));
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(USDT);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(makeAddr("not a contract"));
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(address(plain));
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(address(walletRules));
        vm.expectRevert(GiftEscrow.AlreadyListed.selector);
        vault.listToken(address(stock));
        vm.stopPrank();
    }

    /// @dev V3-C37, the code hash pin: after deployment the owner cannot list a lookalike either, even one that names
    ///      the listed stocks' own compliance and pause contracts and so passes every check but the code hash. A
    ///      stand-in with the pinned code and the same rules lists.
    function test_listToken_refusesATokenWithOtherCodeAfterDeploy() public {
        LookalikeStock fake = new LookalikeStock("NVIDIA xStock", "NVDAB", address(compliance), address(pause));
        assertEq(fake.compliance(), address(compliance), "the lookalike names the real stocks' rules");
        assertTrue(address(fake).codehash != vault.stockCodehash(), "but its code is not the pinned code");

        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(address(fake));
        assertFalse(vault.isListed(address(fake)));

        BStockStandIn twin = new BStockStandIn("NVIDIA xStock", "NVDAB", address(compliance), address(pause));
        vm.prank(owner);
        vault.listToken(address(twin));
        assertTrue(vault.isListed(address(twin)), "the same rules with the pinned code list");
    }

    function test_delistToken_stopsNewGiftsButNotOldClaims() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.delistToken(address(stock));

        vm.expectEmit(true, false, false, false, address(vault));
        emit GiftEscrow.TokenDelisted(address(stock));
        vm.prank(owner);
        vault.delistToken(address(stock));
        assertFalse(vault.isListed(address(stock)));

        Purchase memory p = _purchase(1, STOCK_OUT);
        vm.expectRevert(GiftEscrow.TokenNotListed.selector);
        _send(p, payer);

        _claim(heldGift, heldGiftKey, friend);
        assertEq(stock.balanceOf(friend), HELD, "a gift made before delisting still claims");

        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NotListed.selector);
        vault.delistToken(address(stock));
    }

    // Purchase by allowance

    function test_buy_allowancePath_recordsGiftAndEmits() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 payerBefore = usdt.balanceOf(payer);
        uint256 expectedId = vault.nextGiftId();

        vm.expectEmit(true, true, true, true, address(vault));
        emit GiftEscrow.GiftCreated(
            expectedId, address(stock), payer, p.t.claimKey, STOCK_OUT, 1, 0, p.t.expiry, address(0), 0
        );
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftBought(expectedId, payer, AMOUNT_IN, STOCK_OUT, 0);
        uint256 giftId = _send(p, payer);

        assertEq(giftId, expectedId);
        GiftEscrow.Gift memory g = vault.getGift(giftId);
        assertEq(g.sender, payer);
        assertEq(g.token, address(stock));
        assertEq(g.amountPerSlot, STOCK_OUT);
        assertEq(g.slots, 1);
        assertEq(g.note, p.note);
        assertTrue(vault.keyUsed(p.t.claimKey));
        assertEq(vault.liabilities(address(stock)), HELD + STOCK_OUT);
        assertEq(stock.balanceOf(address(vault)), HELD + STOCK_OUT);
        assertEq(usdt.balanceOf(payer), payerBefore - AMOUNT_IN, "the payer paid exactly amountIn");
        assertEq(trader.allowanceSeen(), AMOUNT_IN, "the trading contract was approved for exactly amountIn");
        assertEq(permit2.calls(), 0, "the allowance path never asks Permit2");
        _assertOthersSafe();
    }

    /// @dev V3-C14: without a payment signature the vault pulls only from the caller.
    function test_buy_payerMustBeTheCallerWithoutAPaymentSignature() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 payerBefore = usdt.balanceOf(payer);
        vm.expectRevert(BStockGiftVault.PayerNotCaller.selector);
        _send(p, stranger);
        assertEq(usdt.balanceOf(payer), payerBefore);
    }

    function test_buy_refusesZeroPayerAmountOrMinimum() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.b.payer = address(0);
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.b.amountIn = 0;
        vm.expectRevert(GiftEscrow.ZeroAmount.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.b.minStockOut = 0;
        vm.expectRevert(BStockGiftVault.ZeroMinimum.selector);
        _send(p, payer);
    }

    /// @dev V3-C21: only TRADE_SELECTOR reaches the trading contract, and only with at least the 4 selector bytes.
    function test_buy_refusesShortOrForeignCallData() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.route = "";
        vm.expectRevert(BStockGiftVault.BadTradeCall.selector);
        _send(p, payer);

        p.route = hex"ad43f7";
        vm.expectRevert(BStockGiftVault.BadTradeCall.selector);
        _send(p, payer);

        p.route = abi.encodeWithSelector(bytes4(0xcbacb34e), address(stock), AMOUNT_IN, STOCK_OUT);
        vm.expectRevert(BStockGiftVault.BadTradeCall.selector);
        _send(p, payer);

        // The bare selector passes the vault's own check; the stand-in cannot read it and reverts.
        p.route = hex"ad43f73d";
        _seal(p);
        vm.expectRevert(BStockGiftVault.TradeFailed.selector);
        _send(p, payer);
        _assertOthersSafe();
    }

    /// @dev V3-C1: the remainder goes back through _payExact, so a stock that takes more from the vault than it sends
    ///      fails the purchase instead of paying the payer out of stock other gifts are owed.
    function test_buy_remainderThatTakesMoreThanItSendsRevertsTheBuy() public {
        stock.setExtraDebit(1);
        Purchase memory p = _purchase(3, 10);
        uint256 payerBefore = usdt.balanceOf(payer);
        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, address(stock)));
        _send(p, payer);
        assertEq(usdt.balanceOf(payer), payerBefore, "the payer keeps all their USDT");
        assertEq(stock.balanceOf(address(vault)), HELD, "the vault holds only what it held before");
    }

    /// @dev V3-C35 and V3-C36: a purchase asks the compliance contract about the payer once. checkIsCompliant is
    ///      one rule for sending and receiving, so the vault does not ask it a second time whether the payer can be
    ///      paid back.
    function test_buy_judgesThePayerOnce() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        vm.expectCall(
            address(compliance), abi.encodeCall(BStockCompliance.checkIsCompliant, (address(stock), payer)), 1
        );
        _send(p, payer);
    }

    /// @dev V3-C3: three slots from 10 units pay 3 each, and the 1 left over goes to the payer.
    function test_buy_splitsEvenlyAndSendsTheRemainderToThePayer() public {
        Purchase memory p = _purchase(3, 10);
        uint256 expectedId = vault.nextGiftId();
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftBought(expectedId, payer, AMOUNT_IN, 10, 1);
        uint256 giftId = _send(p, payer);

        assertEq(vault.getGift(giftId).amountPerSlot, 3);
        assertEq(stock.balanceOf(payer), 1);
        assertEq(vault.liabilities(address(stock)), HELD + 9);
        assertEq(stock.balanceOf(address(vault)), HELD + 9);
        _assertOthersSafe();
    }

    function testFuzz_buy_splitKeepsEveryUnitThatArrived(uint256 deliver, uint32 slots) public {
        slots = uint32(bound(slots, 1, vault.MAX_SLOTS()));
        deliver = bound(deliver, slots, 1e24);
        Purchase memory p = _purchase(slots, deliver);
        uint256 giftId = _send(p, payer);

        uint256 perSlot = vault.getGift(giftId).amountPerSlot;
        uint256 remainder = stock.balanceOf(payer);
        assertEq(perSlot, deliver / slots);
        assertLt(remainder, slots);
        assertEq(perSlot * slots + remainder, deliver, "every unit is owed to a slot or back with the payer");
        assertEq(stock.balanceOf(address(vault)), vault.liabilities(address(stock)));
    }

    function test_buy_refusesLessThanOneUnitPerSlot() public {
        Purchase memory p = _purchase(3, 2);
        vm.expectRevert(GiftEscrow.ZeroAmount.selector);
        _send(p, payer);
    }

    /// @dev V3-C3: the gift is what the vault measured, not the minimum or any figure in the call data.
    function test_buy_creditsWhatArrivedNotTheMinimum() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.b.minStockOut = STOCK_OUT / 2;
        _seal(p);
        uint256 giftId = _send(p, payer);
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT);
    }

    function test_buy_refusedWhilePaused() public {
        vm.prank(owner);
        vault.pause();
        Purchase memory p = _purchase(1, STOCK_OUT);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        _send(p, payer);

        vm.prank(owner);
        vault.unpause();
        _send(p, payer);
    }

    // Purchase by Permit2 signature

    /// @dev V3-C16 and V3-C85: anyone may submit, and Permit2 is asked for exactly what the payer signed.
    function test_buy_permit2_passesExactlyWhatThePayerSigned() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        bytes memory signature = abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(2)), uint8(27));
        p.payment = abi.encode(uint256(77), signature);
        uint256 payerBefore = usdt.balanceOf(payer);
        uint256 relayerBefore = usdt.balanceOf(relayer);

        uint256 giftId = _send(p, relayer);

        assertEq(permit2.calls(), 1);
        assertEq(permit2.caller(), address(vault), "the vault is the spender");
        assertEq(permit2.token(), USDT);
        assertEq(permit2.amount(), AMOUNT_IN);
        assertEq(permit2.nonce(), 77);
        assertEq(permit2.deadline(), p.b.deadline);
        assertEq(permit2.to(), address(vault));
        assertEq(permit2.requestedAmount(), AMOUNT_IN);
        assertEq(permit2.owner(), payer);
        bytes32 expectedWitness = keccak256(
            abi.encode(
                keccak256(bytes(MOI_BUY_TYPE)),
                vault.termsHash(p.t, p.note),
                p.b.minStockOut,
                keccak256(p.route),
                p.b.deadline
            )
        );
        assertEq(permit2.witness(), expectedWitness);
        assertEq(permit2.witnessTypeString(), WITNESS_TYPE);
        assertEq(permit2.signature(), signature);

        assertEq(vault.getGift(giftId).sender, payer, "the payer, not the relayer, is the sender");
        assertEq(usdt.balanceOf(payer), payerBefore - AMOUNT_IN);
        assertEq(usdt.balanceOf(relayer), relayerBefore);
        _assertOthersSafe();
    }

    function test_buy_permit2_interfaceIsPermit2s() public pure {
        bytes4 canonical = bytes4(
            keccak256(
                "permitWitnessTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes32,string,bytes)"
            )
        );
        assertEq(IPermit2.permitWitnessTransferFrom.selector, canonical);
        assertEq(canonical, bytes4(0x137c29fe));
    }

    function test_buy_permit2_malformedPaymentRefused() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.payment = hex"01";
        vm.expectRevert();
        _send(p, relayer);
        assertEq(permit2.calls(), 0);
    }

    /// @dev V3-C85: a relayed purchase still needs serverOk and a key proof over the payer, not the submitter.
    function test_buy_permit2_relayedNeedsServerOkAndAProofOverThePayer() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.payment = abi.encode(uint256(1), new bytes(65));
        p.serverOk = "";
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, relayer);

        p = _purchase(1, STOCK_OUT);
        p.payment = abi.encode(uint256(1), new bytes(65));
        p.keyProof = _sign(p.keyPk, vault.keyProofDigest(relayer));
        vm.expectRevert(GiftEscrow.BadKeyProof.selector);
        _send(p, relayer);
    }

    // serverOk

    /// @dev V3-C17: the router bytes Moi checked are the bytes the vault runs.
    function test_serverOk_bindsTheRouterBytes() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.route[p.route.length - 1] = 0x01;
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, payer);
    }

    function test_serverOk_bindsAmountMinimumDeadlineAndTerms() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.b.amountIn = AMOUNT_IN + 1;
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.b.minStockOut = 1;
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.b.deadline += 1;
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.note = "a different note";
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, payer);
    }

    function test_serverOk_refusedWhenMissingExpiredTooLongOrWrongSigner() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.serverOk = "";
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.b.deadline = uint64(block.timestamp) - 1;
        _seal(p);
        vm.expectRevert(GiftEscrow.ServerOkExpired.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.b.deadline = uint64(block.timestamp) + vault.MAX_BUY_WINDOW() + 1;
        _seal(p);
        vm.expectRevert(GiftEscrow.ServerOkWindowTooLong.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.serverOk = _serverOk(STRANGER_PK, p);
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, payer);

        p = _purchase(1, STOCK_OUT);
        p.b.deadline = uint64(block.timestamp) + vault.MAX_BUY_WINDOW();
        _seal(p);
        _send(p, payer);
    }

    /// @dev V3-C80: stopping the approver shuts claims only; purchases with its serverOk still go through.
    function test_serverOk_stillAcceptedWhileTheApproverIsStopped() public {
        vm.prank(owner);
        vault.stopApprover();
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 giftId = _send(p, payer);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Open));

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, friend);
        vm.expectRevert(GiftEscrow.ApproverStopped.selector);
        vault.claim(giftId, friend, keySig, approval, deadline);
    }

    // The shared gift flows on the BNB hooks

    function test_drop_boughtThenClaimedOneSlotPerRecipient() public {
        Purchase memory p = _purchase(3, 3 * STOCK_OUT);
        uint256 giftId = _send(p, payer);
        address[3] memory recipients = [makeAddr("r1"), makeAddr("r2"), makeAddr("r3")];
        for (uint256 i = 0; i < 3; ++i) {
            _claim(giftId, p.keyPk, recipients[i]);
            assertEq(stock.balanceOf(recipients[i]), STOCK_OUT);
        }
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Claimed));
        assertEq(vault.liabilities(address(stock)), HELD);

        address late = makeAddr("r4");
        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, late);
        vm.expectRevert(GiftEscrow.GiftNotOpen.selector);
        vault.claim(giftId, late, keySig, approval, deadline);
    }

    function test_decline_sendsThePersonalGiftBackToThePayer() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 giftId = _send(p, payer);
        bytes memory sig = _sign(p.keyPk, vault.declineDigest(giftId));
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftDeclined(giftId, payer, STOCK_OUT);
        vm.prank(stranger);
        vault.decline(giftId, sig);
        assertEq(stock.balanceOf(payer), STOCK_OUT);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Declined));
    }

    function test_takeBack_onlyByThePayer() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 giftId = _send(p, payer);
        vm.prank(stranger);
        vm.expectRevert(GiftEscrow.NotSender.selector);
        vault.takeBack(giftId);

        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftTakenBack(giftId, payer, STOCK_OUT);
        vm.prank(payer);
        vault.takeBack(giftId);
        assertEq(stock.balanceOf(payer), STOCK_OUT);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.TakenBack));
    }

    function test_close_returnsTheUnclaimedSlotsOfADrop() public {
        Purchase memory p = _purchase(3, 3 * STOCK_OUT);
        uint256 giftId = _send(p, payer);
        _claim(giftId, p.keyPk, friend);
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.DropClosed(giftId, payer, 2 * STOCK_OUT, 2);
        vm.prank(payer);
        vault.close(giftId);
        assertEq(stock.balanceOf(payer), 2 * STOCK_OUT);
        assertEq(vault.liabilities(address(stock)), HELD);
    }

    function test_refund_afterExpiryAnyonePaysThePayer() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        uint256 giftId = _send(p, payer);
        vm.expectRevert(GiftEscrow.GiftNotExpired.selector);
        vault.refund(giftId);

        vm.warp(p.t.expiry);
        vm.prank(stranger);
        vault.refund(giftId);
        assertEq(stock.balanceOf(payer), STOCK_OUT);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Refunded));
    }

    function test_opensAt_holdsTheClaimUntilTheOpenTime() public {
        Purchase memory p = _purchase(1, STOCK_OUT);
        p.t.opensAt = uint64(block.timestamp) + 1 days;
        _seal(p);
        uint256 giftId = _send(p, payer);

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, friend);
        vm.expectRevert(GiftEscrow.NotOpenYet.selector);
        vault.claim(giftId, friend, keySig, approval, deadline);

        vm.warp(p.t.opensAt);
        _claim(giftId, p.keyPk, friend);
        assertEq(stock.balanceOf(friend), STOCK_OUT);
    }

    function test_gate_claimNeedsTheGateToken() public {
        PlainToken gate = new PlainToken("Club", "CLUB");
        Purchase memory p = _purchase(2, 2 * STOCK_OUT);
        p.t.gateToken = address(gate);
        p.t.gateMin = 1e18;
        _seal(p);
        uint256 giftId = _send(p, payer);

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, friend);
        vm.expectRevert(GiftEscrow.GateNotMet.selector);
        vault.claim(giftId, friend, keySig, approval, deadline);

        gate.mint(friend, 1e18);
        vault.claim(giftId, friend, keySig, approval, deadline);
        assertEq(stock.balanceOf(friend), STOCK_OUT);
    }

    /// @dev V3-C24, chain part: every address that would strand a slot for good.
    function test_claim_refusesRecipientsThatWouldStrandTheStock() public {
        Purchase memory p = _purchase(3, 3 * STOCK_OUT);
        uint256 giftId = _send(p, payer);
        address[5] memory refused = [USDT, TRADER, PERMIT2, address(stock), address(otherStock)];
        for (uint256 i = 0; i < 5; ++i) {
            (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, refused[i]);
            vm.expectRevert(GiftEscrow.BadRecipient.selector);
            vault.claim(giftId, refused[i], keySig, approval, deadline);
        }
        _claim(giftId, p.keyPk, friend);
        assertEq(stock.balanceOf(friend), STOCK_OUT);
    }

    /// @dev V3-C24, chain part: the compliance and pause contracts a stock names accept the stock and can never send
    ///      it on, so a slot paid to either is stranded for good. Those of the listed stocks are refused, and so are
    ///      those of a delisted stock open gifts still owe, which has rule contracts of its own here. A contract
    ///      wallet that is none of these still claims.
    function test_claim_refusesTheRuleContractsOfListedAndOwedStocks() public {
        BStockCompliance ownCompliance = new BStockCompliance();
        BStockPause ownPause = new BStockPause();
        BStockStandIn delisted = new BStockStandIn("Tesla bStock", "TSLAB", address(ownCompliance), address(ownPause));
        vm.prank(owner);
        vault.listToken(address(delisted));
        delisted.mint(holder, 1e18);
        vm.prank(holder);
        delisted.approve(address(vault), 1e18);
        _createFrom(holder, address(delisted), 1, 1e18, _nextKey());
        vm.prank(owner);
        vault.delistToken(address(delisted));
        assertGt(vault.liabilities(address(delisted)), 0, "gifts still owe the delisted stock");

        Purchase memory p = _purchase(2, 2 * STOCK_OUT);
        uint256 giftId = _send(p, payer);
        address[4] memory sinks = [address(compliance), address(pause), address(ownCompliance), address(ownPause)];
        for (uint256 i = 0; i < sinks.length; ++i) {
            (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, sinks[i]);
            vm.expectRevert(GiftEscrow.BadRecipient.selector);
            vault.claim(giftId, sinks[i], keySig, approval, deadline);
        }

        address wallet = address(new SmartWallet());
        _claim(giftId, p.keyPk, wallet);
        assertEq(stock.balanceOf(wallet), STOCK_OUT, "a contract wallet that is neither still claims");
        _claim(giftId, p.keyPk, friend);
        assertEq(stock.balanceOf(friend), STOCK_OUT, "a plain wallet still claims");
    }

    /// @dev V3-C24, chain part: stocks are refused by the chain's own test, not by the list, so a delisted bStock
    ///      that gifts still owe and a bStock never listed here cannot hold a slot either.
    function test_claim_refusesDelistedAndUnlistedStocksByTheStockTest() public {
        Purchase memory p = _purchase(2, 2 * STOCK_OUT);
        uint256 giftId = _send(p, payer);
        BStockStandIn unlisted = new BStockStandIn("Tesla bStock", "TSLAB", address(compliance), address(pause));
        vm.prank(owner);
        vault.delistToken(address(otherStock));
        assertGt(vault.liabilities(address(otherStock)), 0, "gifts still owe the delisted stock");
        assertFalse(vault.isListed(address(otherStock)) || vault.isListed(address(unlisted)), "neither is listed");

        address[2] memory refused = [address(otherStock), address(unlisted)];
        for (uint256 i = 0; i < 2; ++i) {
            (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, p.keyPk, refused[i]);
            vm.expectRevert(GiftEscrow.BadRecipient.selector);
            vault.claim(giftId, refused[i], keySig, approval, deadline);
        }
        _claim(giftId, p.keyPk, friend);
        assertEq(stock.balanceOf(friend), STOCK_OUT, "a plain wallet still claims");
    }
}
