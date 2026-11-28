// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// B20GiftVault unit tests: listing with a pool, both ways to pay for a purchase, the serverOk and USDC nonce
// bindings (the listed pool included), the swap's money checks, the Base token hooks, every exit of a bought gift
// paying with its memo, and one Base claim under the core's approver term rule.
// Runs with FOUNDRY_PROFILE=unit on base-std's B20 mocks and the stand-ins in Mocks.sol (see B20GiftVaultSetup).
// Does NOT cover: the real USDC, Aero router, pool, fee hook and factory, or Base's B20 precompiles and Denim
// rules (the fork tests in the next work order do); mainnet gas; GiftEscrow rules that do not depend on the Base
// hooks, which chains/vault-core tests; invariant runs over random call sequences; anything off chain.

import {VmSafe} from "forge-std/Vm.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVault, IAeroSwapRouter, IUSDCReceiveWithAuthorization} from "../../../src/B20GiftVault.sol";
import {MockAeroRouter} from "./Mocks.sol";
import {B20GiftVaultSetup} from "./B20GiftVaultSetup.sol";

contract B20GiftVaultTest is B20GiftVaultSetup {
    function _swapParams(address token, int24 spacing, B20GiftVault.Buy memory b)
        internal
        view
        returns (IAeroSwapRouter.ExactInputSingleParams memory)
    {
        return IAeroSwapRouter.ExactInputSingleParams({
            tokenIn: USDC,
            tokenOut: token,
            tickSpacing: spacing,
            recipient: address(vault),
            deadline: b.deadline,
            amountIn: b.amountIn,
            amountOutMinimum: b.minStockOut,
            sqrtPriceLimitX96: 0
        });
    }

    function test_constructor_listsEachTokenWithItsPool() public {
        address[] memory tokens = new address[](2);
        tokens[0] = stock;
        tokens[1] = otherStock;
        int24[] memory spacings = new int24[](2);
        spacings[0] = TICK_SPACING;
        spacings[1] = OTHER_TICK_SPACING;
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));

        vm.expectEmit(predicted);
        emit Ownable.OwnershipTransferred(address(0), owner);
        vm.expectEmit(predicted);
        emit GiftEscrow.ApproverScheduled(address(0), approverAddr, uint64(block.timestamp));
        vm.expectEmit(predicted);
        emit GiftEscrow.TokenListed(stock);
        vm.expectEmit(predicted);
        emit B20GiftVault.PoolListed(stock, TICK_SPACING, pool);
        vm.expectEmit(predicted);
        emit GiftEscrow.TokenListed(otherStock);
        vm.expectEmit(predicted);
        emit B20GiftVault.PoolListed(otherStock, OTHER_TICK_SPACING, pool);
        B20GiftVault fresh = new B20GiftVault(owner, approverAddr, SERVICE_END, tokens, spacings);

        assertEq(address(fresh), predicted);
        assertEq(fresh.owner(), owner);
        assertEq(fresh.approver(), approverAddr);
        assertEq(fresh.serviceEnd(), SERVICE_END);
        assertEq(fresh.nextGiftId(), 1);
        assertEq(fresh.listedTokens().length, 2);
        assertEq(fresh.tickSpacingOf(stock), TICK_SPACING);
        assertEq(fresh.tickSpacingOf(otherStock), OTHER_TICK_SPACING);
        assertEq(fresh.tickSpacingOf(USDC), 0);
        assertEq(fresh.USDC(), USDC);
        assertEq(fresh.ROUTER(), ROUTER);
        assertEq(fresh.CL_FACTORY(), CL_FACTORY);
        assertEq(fresh.BUY_TAG(), keccak256("Moi.buy.v3"));
    }

    /// @dev An external call, so vm.expectRevert covers this deploy alone. Forge's dynamic test linking runs a bare
    ///      `new` of a src contract in a test as a cheatcode, and an expected revert there ends the whole test at the
    ///      first refusal, passing, with every line after it skipped.
    function deployVault(
        address initialOwner,
        address initialApprover,
        uint64 serviceEnd_,
        address[] calldata tokens,
        int24[] calldata spacings
    ) external returns (B20GiftVault) {
        return new B20GiftVault(initialOwner, initialApprover, serviceEnd_, tokens, spacings);
    }

    function test_constructor_refusesMismatchedListsAndBadEntries() public {
        address[] memory one = new address[](1);
        one[0] = stock;
        int24[] memory none = new int24[](0);
        vm.expectRevert(B20GiftVault.LengthMismatch.selector);
        this.deployVault(owner, approverAddr, SERVICE_END, one, none);

        int24[] memory zero = new int24[](1);
        vm.expectRevert(B20GiftVault.BadTickSpacing.selector);
        this.deployVault(owner, approverAddr, SERVICE_END, one, zero);

        int24[] memory unpooled = new int24[](1);
        unpooled[0] = OTHER_TICK_SPACING;
        vm.expectRevert(B20GiftVault.NoPool.selector);
        this.deployVault(owner, approverAddr, SERVICE_END, one, unpooled);

        address[] memory dollar = new address[](1);
        dollar[0] = USDC;
        int24[] memory spacing = new int24[](1);
        spacing[0] = TICK_SPACING;
        clFactory.setPool(USDC, USDC, TICK_SPACING, pool);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        this.deployVault(owner, approverAddr, SERVICE_END, dollar, spacing);

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        this.deployVault(address(0), approverAddr, SERVICE_END, one, spacing);
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        this.deployVault(owner, address(0), SERVICE_END, one, spacing);
        vm.expectRevert(GiftEscrow.ServiceEndInPast.selector);
        this.deployVault(owner, approverAddr, uint64(block.timestamp), one, spacing);

        B20GiftVault fresh = this.deployVault(owner, approverAddr, SERVICE_END, one, spacing);
        assertEq(fresh.listedTokens().length, 1, "every refusal above was checked, and the good entries deploy");
    }

    /// @dev Written only by the last line of runTwoDeployRefusals. A refusal that cut that call short rolls the
    ///      write back with the rest of the call, so the probe reads zero.
    uint256 internal deployRefusalsPassed;

    /// @dev Two deployment refusals in a row through deployVault, then the sentinel. It runs as its own call because
    ///      an expected revert that ends a call early still lets that call pass: only a check in the caller sees it.
    function runTwoDeployRefusals() external {
        address[] memory one = new address[](1);
        one[0] = stock;
        int24[] memory spacing = new int24[](1);
        spacing[0] = TICK_SPACING;
        vm.expectRevert(B20GiftVault.LengthMismatch.selector);
        this.deployVault(owner, approverAddr, SERVICE_END, one, new int24[](0));
        vm.expectRevert(GiftEscrow.ServiceEndInPast.selector);
        this.deployVault(owner, approverAddr, uint64(block.timestamp), one, spacing);
        deployRefusalsPassed = 2;
    }

    /// @dev Guards the deployVault pattern the constructor tests rely on. If either refusal ended the run early, as a
    ///      bare `new` of a src contract does under dynamic test linking, the sentinel was never written.
    function test_probe_twoDeployRefusalsInARowLetTheLinesAfterThemRun() public {
        this.runTwoDeployRefusals();
        assertEq(deployRefusalsPassed, 2, "a deployment refusal ended the run before the lines after it");
    }

    function test_listToken_namesThePoolAndPurchasesTradeInIt() public {
        vm.expectEmit(address(vault));
        emit GiftEscrow.TokenListed(otherStock);
        vm.expectEmit(address(vault));
        emit B20GiftVault.PoolListed(otherStock, OTHER_TICK_SPACING, pool);
        vm.prank(owner);
        vault.listToken(otherStock, OTHER_TICK_SPACING);
        assertTrue(vault.isListed(otherStock));
        assertEq(vault.tickSpacingOf(otherStock), OTHER_TICK_SPACING);
        assertEq(vault.listedTokens().length, 2);

        Order memory o = _personalOrder(false);
        o.t.token = otherStock;
        _signAll(o, vault, false);
        vm.expectCall(
            ROUTER, abi.encodeCall(IAeroSwapRouter.exactInputSingle, (_swapParams(otherStock, OTHER_TICK_SPACING, o.b)))
        );
        uint256 giftId = _submit(o, payer);
        assertEq(vault.getGift(giftId).token, otherStock);
        assertEq(IB20(otherStock).balanceOf(address(vault)), STOCK_OUT);
    }

    function test_listToken_refusesNoPoolBadSpacingUsdcAndAnythingButACreatedAssetB20() public {
        vm.startPrank(owner);
        vm.expectRevert(B20GiftVault.NoPool.selector);
        vault.listToken(otherStock, TICK_SPACING);
        vm.expectRevert(B20GiftVault.BadTickSpacing.selector);
        vault.listToken(otherStock, 0);
        vm.expectRevert(B20GiftVault.BadTickSpacing.selector);
        vault.listToken(otherStock, -OTHER_TICK_SPACING);
        vm.expectRevert(GiftEscrow.AlreadyListed.selector);
        vault.listToken(stock, TICK_SPACING);
        vm.stopPrank();

        bytes memory params = B20FactoryLib.encodeStablecoinCreateParams("Stand-in Dollar", "TUSD", issuer, "USD");
        vm.prank(issuer);
        address b20Dollar = StdPrecompiles.B20_FACTORY
            .createB20(IB20Factory.B20Variant.STABLECOIN, "moi-v3-dollar", params, new bytes[](0));
        address uncreated = address((uint160(0xB2) << 152) | uint160(0xCAFE));
        // Byte 10 reads as the ASSET variant, but the address has no B20 prefix.
        address unshaped = address(uint160(0x1234));
        address[5] memory refused = [USDC, b20Dollar, uncreated, unshaped, makeAddr("plain account")];
        for (uint256 i = 0; i < refused.length; ++i) {
            clFactory.setPool(USDC, refused[i], TICK_SPACING, pool);
            vm.expectRevert(GiftEscrow.NotStockToken.selector);
            vm.prank(owner);
            vault.listToken(refused[i], TICK_SPACING);
            assertFalse(vault.isListed(refused[i]));
            assertEq(vault.tickSpacingOf(refused[i]), 0);
        }

        clFactory.setPool(USDC, address(0), TICK_SPACING, pool);
        vm.expectRevert(GiftEscrow.ZeroAddress.selector);
        vm.prank(owner);
        vault.listToken(address(0), TICK_SPACING);

        vm.etch(CL_FACTORY, "");
        vm.expectRevert(B20GiftVault.NoPool.selector);
        vm.prank(owner);
        vault.listToken(otherStock, OTHER_TICK_SPACING);
    }

    function test_delistToken_refusesNewPurchasesButKeepsExistingGifts() public {
        (uint256 giftId, uint256 keyPk) = _buyPersonal();

        vm.expectEmit(address(vault));
        emit GiftEscrow.TokenDelisted(stock);
        vm.prank(owner);
        vault.delistToken(stock);
        assertFalse(vault.isListed(stock));
        assertEq(vault.tickSpacingOf(stock), 0);
        assertEq(vault.listedTokens().length, 0);

        Order memory o = _personalOrder(true);
        _expectBuyRevert(o, relayer, abi.encodePacked(GiftEscrow.TokenNotListed.selector));

        _claim(giftId, keyPk, friend);
        assertEq(IB20(stock).balanceOf(friend), STOCK_OUT);

        vm.startPrank(owner);
        vm.expectRevert(GiftEscrow.NotListed.selector);
        vault.delistToken(stock);
        vault.listToken(stock, TICK_SPACING);
        vm.stopPrank();
        assertEq(vault.tickSpacingOf(stock), TICK_SPACING);
    }

    function test_listingFunctions_refuseEveryoneButTheOwner() public {
        address[2] memory callers = [stranger, approverAddr];
        for (uint256 i = 0; i < callers.length; ++i) {
            vm.startPrank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[i]));
            vault.listToken(otherStock, OTHER_TICK_SPACING);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[i]));
            vault.delistToken(stock);
            vm.stopPrank();
        }
        assertTrue(vault.isListed(stock));
        assertFalse(vault.isListed(otherStock));
    }

    function test_buyAndGift_allowancePathPullsSwapsRecordsAndEmits() public {
        Order memory o = _personalOrder(false);
        vm.expectCall(USDC, abi.encodeCall(IERC20.transferFrom, (payer, address(vault), AMOUNT_IN)));
        vm.expectCall(USDC, abi.encodeCall(IERC20.approve, (ROUTER, AMOUNT_IN)));
        vm.expectCall(ROUTER, abi.encodeCall(IAeroSwapRouter.exactInputSingle, (_swapParams(stock, TICK_SPACING, o.b))));
        vm.expectCall(USDC, abi.encodeCall(IERC20.approve, (ROUTER, 0)));
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftCreated(1, stock, payer, o.t.claimKey, STOCK_OUT, 1, 0, o.t.expiry, address(0), 0);
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, payer, AMOUNT_IN, STOCK_OUT, 0);
        uint256 giftId = _submit(o, payer);

        assertEq(giftId, 1);
        assertEq(vault.nextGiftId(), 2);
        assertTrue(vault.keyUsed(o.t.claimKey));
        assertEq(vault.liabilities(stock), STOCK_OUT);
        assertEq(IB20(stock).balanceOf(address(vault)), STOCK_OUT);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING - AMOUNT_IN);
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertEq(usdc.balanceOf(pool), USDC_FUNDING + AMOUNT_IN);
        assertEq(_routerAllowance(), 0);

        GiftEscrow.Gift memory gift = vault.getGift(giftId);
        assertEq(gift.sender, payer);
        assertEq(gift.token, stock);
        assertEq(gift.claimKey, o.t.claimKey);
        assertEq(gift.amountPerSlot, STOCK_OUT);
        assertEq(gift.slots, 1);
        assertEq(gift.expiry, o.t.expiry);
        assertEq(uint8(gift.state), uint8(GiftEscrow.State.Open));
        assertEq(gift.note, o.note);
    }

    function test_buyAndGift_signaturePathLetsARelayerSubmitForThePayer() public {
        vm.prank(payer);
        usdc.approve(address(vault), 0);
        Order memory o = _personalOrder(true);
        bytes32 nonce = _nonce(vault, vault.termsHash(o.t, o.note), _route(vault, stock), o.b);
        assertTrue(IUSDCReceiveWithAuthorization.receiveWithAuthorization.selector == bytes4(0x88b7ab63));

        vm.expectCall(
            USDC,
            abi.encodeCall(
                IUSDCReceiveWithAuthorization.receiveWithAuthorization,
                (payer, address(vault), AMOUNT_IN, 0, uint256(o.b.deadline), nonce, o.payment)
            )
        );
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, payer, AMOUNT_IN, STOCK_OUT, 0);
        uint256 giftId = _submit(o, relayer);

        assertEq(vault.getGift(giftId).sender, payer);
        assertTrue(usdc.authorizationState(payer, nonce));
        assertEq(usdc.balanceOf(payer), USDC_FUNDING - AMOUNT_IN);
        assertEq(usdc.balanceOf(relayer), 0);
        assertEq(IB20(stock).balanceOf(relayer), 0);
        assertEq(IB20(stock).balanceOf(address(vault)), STOCK_OUT);
        assertEq(_routerAllowance(), 0);

        // The relayer is never the sender: it cannot take the gift back.
        vm.expectRevert(GiftEscrow.NotSender.selector);
        vm.prank(relayer);
        vault.takeBack(giftId);
    }

    function test_buyNonce_isTheDocumentedHashOfTagChainVaultAndEveryTerm() public {
        Order memory o = _personalOrder(true);
        bytes32 terms = vault.termsHash(o.t, o.note);
        bytes32 route = vault.poolRoute(stock);
        bytes32 nonce = vault.buyNonce(terms, o.b.amountIn, o.b.minStockOut, route, o.b.deadline);
        assertEq(nonce, _nonce(vault, terms, route, o.b));
        assertTrue(nonce != vault.buyNonce(terms, o.b.amountIn, o.b.minStockOut + 1, route, o.b.deadline));
        assertTrue(nonce != vault.buyNonce(terms, o.b.amountIn, o.b.minStockOut, route, o.b.deadline + 1));
        assertTrue(nonce != vault.buyNonce(terms, o.b.amountIn + 1, o.b.minStockOut, route, o.b.deadline));
        assertTrue(
            nonce != vault.buyNonce(keccak256("other terms"), o.b.amountIn, o.b.minStockOut, route, o.b.deadline)
        );
        assertTrue(nonce != vault.buyNonce(terms, o.b.amountIn, o.b.minStockOut, bytes32(0), o.b.deadline));
        assertTrue(
            nonce
                != vault.buyNonce(
                    terms, o.b.amountIn, o.b.minStockOut, keccak256(abi.encode(OTHER_TICK_SPACING)), o.b.deadline
                )
        );
        assertTrue(nonce != _deployVault().buyNonce(terms, o.b.amountIn, o.b.minStockOut, route, o.b.deadline));
        vm.chainId(84532);
        assertTrue(nonce != vault.buyNonce(terms, o.b.amountIn, o.b.minStockOut, route, o.b.deadline));
    }

    function test_poolRoute_isTheHashOfTheListedTickSpacing() public {
        assertEq(vault.poolRoute(stock), keccak256(abi.encode(TICK_SPACING)));
        assertEq(vault.poolRoute(stock), keccak256(abi.encode(uint256(10))));
        assertEq(vault.poolRoute(otherStock), keccak256(abi.encode(int24(0))));

        vm.startPrank(owner);
        vault.listToken(otherStock, OTHER_TICK_SPACING);
        assertEq(vault.poolRoute(otherStock), keccak256(abi.encode(OTHER_TICK_SPACING)));
        vault.delistToken(otherStock);
        vm.stopPrank();
        assertEq(vault.poolRoute(otherStock), keccak256(abi.encode(int24(0))));
    }

    /// @dev The audit's L-1 turned around. An order is signed while the stock trades at one spacing, then the owner
    ///      delists it and lists it again at a spacing whose pool the factory also names. On both pay paths the
    ///      already-signed order now fails at the serverOk; on the relayed path a serverOk signed again for the new
    ///      pool still meets the payer's USDC signature, which names the old one. Put back at the old spacing, the
    ///      same signatures go through, so the pool is what they were refused for.
    function test_L1_aSignedOrderFailsOnceItsTokenIsListedInAnotherPool_onBothPaths() public {
        clFactory.setPool(USDC, stock, OTHER_TICK_SPACING, makeAddr("thin pool at another spacing"));
        Order memory direct = _personalOrder(false);
        Order memory relayed = _personalOrder(true);
        bytes memory relayedOk = relayed.serverOk;
        bytes32 signedRoute = vault.poolRoute(stock);

        vm.startPrank(owner);
        vault.delistToken(stock);
        vault.listToken(stock, OTHER_TICK_SPACING);
        vm.stopPrank();
        assertTrue(vault.poolRoute(stock) != signedRoute);

        bytes memory stale = abi.encodePacked(GiftEscrow.BadServerOk.selector);
        _expectBuyRevert(direct, payer, stale);
        _expectBuyRevert(relayed, relayer, stale);

        _signServerOk(relayed, vault, APPROVER_PK);
        _expectBuyRevert(relayed, relayer, bytes("FiatTokenV2: invalid signature"));
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
        assertEq(vault.nextGiftId(), 1);

        vm.startPrank(owner);
        vault.delistToken(stock);
        vault.listToken(stock, TICK_SPACING);
        vm.stopPrank();
        assertEq(vault.poolRoute(stock), signedRoute);
        relayed.serverOk = relayedOk;
        vm.expectCall(
            ROUTER, abi.encodeCall(IAeroSwapRouter.exactInputSingle, (_swapParams(stock, TICK_SPACING, direct.b)))
        );
        _submit(direct, payer);
        _submit(relayed, relayer);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING - 2 * AMOUNT_IN);
    }

    function test_buyAndGift_payerOtherThanTheCallerWithNoPaymentIsRefused() public {
        Order memory o = _personalOrder(false);
        _expectBuyRevert(o, relayer, abi.encodePacked(B20GiftVault.PayerNotCaller.selector));
        _expectBuyRevert(o, stranger, abi.encodePacked(B20GiftVault.PayerNotCaller.selector));
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
        assertFalse(vault.keyUsed(o.t.claimKey));
        assertEq(vault.nextGiftId(), 1);
    }

    function test_buyAndGift_changedMinimumDeadlineAmountOrVaultBreaksThePayment() public {
        Order memory o = _personalOrder(true);
        bytes memory signed = o.payment;
        bytes memory refused = bytes("FiatTokenV2: invalid signature");

        // Each change comes with a serverOk for the changed values, so only the payer's own signature stands in
        // the way, as it would for a submitter who also fooled Moi's server.
        o.b.minStockOut = 1;
        _signServerOk(o, vault, APPROVER_PK);
        _expectBuyRevert(o, relayer, refused);
        o.b.minStockOut = STOCK_OUT;

        o.b.deadline += 1;
        _signServerOk(o, vault, APPROVER_PK);
        _expectBuyRevert(o, relayer, refused);
        o.b.deadline -= 1;

        o.b.amountIn = AMOUNT_IN / 2;
        o.b.minStockOut = STOCK_OUT / 2;
        _signServerOk(o, vault, APPROVER_PK);
        _expectBuyRevert(o, relayer, refused);
        o.b.amountIn = AMOUNT_IN;
        o.b.minStockOut = STOCK_OUT;

        B20GiftVault other = _deployVault();
        Order memory elsewhere = o;
        elsewhere.keyProof = _sign(o.keyPk, other.keyProofDigest(payer));
        _signServerOk(elsewhere, other, APPROVER_PK);
        elsewhere.payment = signed;
        vm.expectRevert(refused);
        vm.prank(relayer);
        other.buyAndGift(
            elsewhere.t, elsewhere.note, elsewhere.keyProof, elsewhere.b, elsewhere.payment, elsewhere.serverOk
        );

        // Nothing was used up: the order as signed still goes through.
        _signAll(o, vault, false);
        o.payment = signed;
        _submit(o, relayer);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING - AMOUNT_IN);
    }

    function test_buyAndGift_keyProofMustBindThePayerNotTheSubmitter() public {
        Order memory o = _personalOrder(true);
        o.keyProof = _sign(o.keyPk, vault.keyProofDigest(relayer));
        _expectBuyRevert(o, relayer, abi.encodePacked(GiftEscrow.BadKeyProof.selector));
        assertFalse(vault.keyUsed(o.t.claimKey));
    }

    function test_buyAndGift_sameOrderTwiceIsRefusedOnBothPaths() public {
        Order memory direct = _personalOrder(false);
        _submit(direct, payer);
        _expectBuyRevert(direct, payer, abi.encodePacked(GiftEscrow.ClaimKeyAlreadyUsed.selector));

        Order memory relayed = _personalOrder(true);
        _submit(relayed, relayer);
        _expectBuyRevert(relayed, relayer, abi.encodePacked(GiftEscrow.ClaimKeyAlreadyUsed.selector));
        assertEq(usdc.balanceOf(payer), USDC_FUNDING - 2 * AMOUNT_IN);
    }

    function test_buyAndGift_refusesAMissingForeignOrMismatchedServerOk() public {
        Order memory o = _personalOrder(false);
        bytes memory good = o.serverOk;
        bytes memory bad = abi.encodePacked(GiftEscrow.BadServerOk.selector);

        o.serverOk = "";
        _expectBuyRevert(o, payer, bad);

        _signServerOk(o, vault, STRANGER_PK);
        _expectBuyRevert(o, payer, bad);

        o.note = hex"beef";
        _signServerOk(o, vault, APPROVER_PK);
        o.note = hex"c0ffee";
        _expectBuyRevert(o, payer, bad);

        o.t.slots = 2;
        _signServerOk(o, vault, APPROVER_PK);
        o.t.slots = 1;
        _expectBuyRevert(o, payer, bad);

        o.b.amountIn = AMOUNT_IN + 1;
        _signServerOk(o, vault, APPROVER_PK);
        o.b.amountIn = AMOUNT_IN;
        _expectBuyRevert(o, payer, bad);

        o.b.minStockOut = 1;
        _signServerOk(o, vault, APPROVER_PK);
        o.b.minStockOut = STOCK_OUT;
        _expectBuyRevert(o, payer, bad);

        o.b.payer = stranger;
        _signServerOk(o, vault, APPROVER_PK);
        o.b.payer = payer;
        _expectBuyRevert(o, payer, bad);

        // The route field that was zero on Base before the pool was bound, then another spacing's route.
        _signServerOkFor(o, vault, APPROVER_PK, bytes32(0));
        _expectBuyRevert(o, payer, bad);
        _signServerOkFor(o, vault, APPROVER_PK, keccak256(abi.encode(OTHER_TICK_SPACING)));
        _expectBuyRevert(o, payer, bad);

        _signServerOk(o, _deployVault(), APPROVER_PK);
        _expectBuyRevert(o, payer, bad);

        o.serverOk = good;
        _submit(o, payer);
    }

    function test_buyAndGift_serverOkDeadlineMustBeLiveAndWithinTheBuyWindow() public {
        uint64 window = vault.MAX_BUY_WINDOW();
        Order memory o = _personalOrder(false);

        o.b.deadline = uint64(block.timestamp) - 1;
        _signServerOk(o, vault, APPROVER_PK);
        _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.ServerOkExpired.selector));

        o.b.deadline = uint64(block.timestamp) + window + 1;
        _signServerOk(o, vault, APPROVER_PK);
        _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.ServerOkWindowTooLong.selector));

        o.b.deadline = uint64(block.timestamp) * 1000;
        _signServerOk(o, vault, APPROVER_PK);
        _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.ServerOkWindowTooLong.selector));

        o.b.deadline = uint64(block.timestamp) + window;
        _signServerOk(o, vault, APPROVER_PK);
        _submit(o, payer);
    }

    function test_buyAndGift_serverOkStillCountsWhileTheApproverIsStopped() public {
        (uint256 giftId, uint256 keyPk) = _buyPersonal();
        vm.prank(owner);
        vault.stopApprover();
        assertTrue(vault.approverStopped());

        Order memory o = _personalOrder(true);
        uint256 bought = _submit(o, relayer);
        assertEq(uint8(_state(bought)), uint8(GiftEscrow.State.Open));

        _expectClaimRevert(giftId, keyPk, friend, abi.encodePacked(GiftEscrow.ApproverStopped.selector));
        vm.prank(payer);
        vault.takeBack(bought);
        assertEq(IB20(stock).balanceOf(payer), STOCK_OUT);
    }

    function test_buyAndGift_onlyTheCurrentApproverCanApprove() public {
        vm.prank(owner);
        vault.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + vault.APPROVER_DELAY());

        Order memory o = _personalOrder(false);
        _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.BadServerOk.selector));
        _signServerOk(o, vault, NEXT_APPROVER_PK);
        _submit(o, payer);
    }

    /// @dev The core's approver term rule (V3-C13, V3-C80) run through a Base claim of a bought gift. Approver A signs
    ///      in its first term for a deadline still live once A is back after a change to B, so only the epoch stands
    ///      in its way. A's approval for its new term, same key, recipient and deadline, then pays the slot with the
    ///      gift id as the memo, so the old epoch is the one thing the first approval was refused for.
    function test_claim_anApprovalSignedByADiesAfterAChangeToBAndBackToA() public {
        (uint256 giftId, uint256 keyPk) = _buyPersonal();
        uint64 delay = vault.APPROVER_DELAY();
        uint64 backToA = uint64(block.timestamp) + 2 * delay;
        uint64 deadline = backToA + 5 minutes;
        uint64 firstTerm = vault.approvalEpoch();
        assertEq(firstTerm, 0);
        bytes memory keySig = _sign(keyPk, vault.claimDigest(giftId, friend));
        bytes memory stale = _sign(APPROVER_PK, vault.approvalDigest(giftId, friend, deadline, firstTerm));

        vm.prank(owner);
        vault.scheduleApprover(nextApprover);
        vm.warp(block.timestamp + delay);
        assertEq(vault.approver(), nextApprover);
        assertEq(vault.approvalEpoch(), firstTerm + 1);
        vm.prank(owner);
        vault.scheduleApprover(approverAddr);
        vm.warp(backToA);
        assertEq(vault.approver(), approverAddr);
        assertEq(vault.approvalEpoch(), firstTerm + 2);

        vm.expectRevert(GiftEscrow.BadApproval.selector);
        vm.prank(relayer);
        vault.claim(giftId, friend, keySig, stale, deadline);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Open));
        assertFalse(vault.hasClaimed(giftId, friend));
        assertEq(IB20(stock).balanceOf(friend), 0);

        bytes memory fresh = _sign(APPROVER_PK, vault.approvalDigest(giftId, friend, deadline, vault.approvalEpoch()));
        vm.expectEmit(address(vault));
        emit GiftEscrow.ApproverChanged(nextApprover, approverAddr, false);
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftClaimed(giftId, friend, relayer, STOCK_OUT, 1);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), friend, STOCK_OUT);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(relayer);
        vault.claim(giftId, friend, keySig, fresh, deadline);
        assertEq(IB20(stock).balanceOf(friend), STOCK_OUT);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Claimed));
    }

    function test_buyAndGift_refusesZeroPayerZeroAmountAndZeroMinimum() public {
        Order memory o = _personalOrder(false);
        o.b.payer = address(0);
        _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.ZeroAddress.selector));
        o.b.payer = payer;
        o.b.amountIn = 0;
        _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.ZeroAmount.selector));
        o.b.amountIn = AMOUNT_IN;
        o.b.minStockOut = 0;
        _expectBuyRevert(o, payer, abi.encodePacked(B20GiftVault.ZeroMinStockOut.selector));
    }

    function test_buyAndGift_whilePausedIsRefused() public {
        vm.prank(owner);
        vault.pause();
        Order memory o = _personalOrder(true);
        _expectBuyRevert(o, relayer, abi.encodePacked(Pausable.EnforcedPause.selector));
        vm.prank(owner);
        vault.unpause();
        _submit(o, relayer);
    }

    function test_buyAndGift_unlistedTokenIsRefused() public {
        Order memory o = _personalOrder(false);
        o.t.token = otherStock;
        _signAll(o, vault, false);
        _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.TokenNotListed.selector));
    }

    function test_buyAndGift_payerTheTokenAlreadyRefusesIsRefusedOnBothPaths() public {
        _setBlocked(payer, true);
        bytes memory refused = abi.encodePacked(GiftEscrow.SenderNotAllowed.selector);
        _expectBuyRevert(_personalOrder(false), payer, refused);
        _expectBuyRevert(_personalOrder(true), relayer, refused);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
        assertEq(vault.nextGiftId(), 1);

        _setBlocked(payer, false);
        _submit(_personalOrder(true), relayer);
    }

    /// @dev The sender policy allows the payer throughout, so only the receive check can refuse them: every way
    ///      back from the gift would pay the payer, and the token would refuse each one.
    function test_buyAndGift_payerTheReceiverPolicyRefusesIsRefusedOnBothPaths() public {
        (address split, uint64[3] memory lists) = _listSplitRulesStock("moi-v3-receiver-rule");
        address[] memory thePayer = new address[](1);
        thePayer[0] = payer;
        vm.prank(issuer);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(lists[0], true, thePayer);
        assertTrue(StdPrecompiles.POLICY_REGISTRY.isAuthorized(lists[1], payer));
        bytes memory refused = abi.encodePacked(GiftEscrow.SenderCannotReceive.selector);

        Order memory direct = _personalOrder(false);
        direct.t.token = split;
        _signAll(direct, vault, false);
        _expectBuyRevert(direct, payer, refused);

        Order memory relayed = _personalOrder(true);
        relayed.t.token = split;
        _signAll(relayed, vault, true);
        _expectBuyRevert(relayed, relayer, refused);

        bytes32 nonce = _nonce(vault, vault.termsHash(relayed.t, relayed.note), _route(vault, split), relayed.b);
        assertFalse(usdc.authorizationState(payer, nonce));
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
        assertEq(usdc.balanceOf(pool), USDC_FUNDING);
        assertEq(IB20(split).balanceOf(pool), POOL_STOCK);
        assertEq(IB20(split).balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(split), 0);
        assertFalse(vault.keyUsed(direct.t.claimKey));
        assertFalse(vault.keyUsed(relayed.t.claimKey));
        assertEq(vault.nextGiftId(), 1);

        vm.prank(issuer);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(lists[0], false, thePayer);
        _submit(relayed, relayer);
        assertEq(vault.liabilities(split), STOCK_OUT);
    }

    function test_buyAndGift_refusesWhenTheTokenWouldFreezeTheGift() public {
        Order memory o = _personalOrder(false);
        bytes memory frozen = abi.encodePacked(GiftEscrow.VaultCannotHoldAndSend.selector);
        _setStockTransfersPaused(true);
        _expectBuyRevert(o, payer, frozen);
        _setStockTransfersPaused(false);
        _setBlocked(address(vault), true);
        _expectBuyRevert(o, payer, frozen);
        _setBlocked(address(vault), false);
        _submit(o, payer);
    }

    /// @dev A listed stock with its own block list for each transfer role: lists[0] receiver, lists[1] sender,
    ///      lists[2] executor. Funded in the pool, which has approved the router.
    function _listSplitRulesStock(bytes32 salt) internal returns (address split, uint64[3] memory lists) {
        vm.startPrank(issuer);
        for (uint256 i = 0; i < 3; ++i) {
            lists[i] = StdPrecompiles.POLICY_REGISTRY.createPolicy(issuer, IPolicyRegistry.PolicyType.BLOCKLIST);
        }
        bytes[] memory initCalls = new bytes[](4);
        initCalls[0] = B20FactoryLib.encodeGrantRole(B20Constants.MINT_ROLE, issuer);
        initCalls[1] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_RECEIVER_POLICY, lists[0]);
        initCalls[2] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_SENDER_POLICY, lists[1]);
        initCalls[3] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_EXECUTOR_POLICY, lists[2]);
        split = StdPrecompiles.B20_FACTORY
            .createB20(
                IB20Factory.B20Variant.ASSET,
                salt,
                B20FactoryLib.encodeAssetCreateParams("Split Rules", "SPLc", issuer, 8),
                initCalls
            );
        IB20(split).mint(pool, POOL_STOCK);
        vm.stopPrank();
        vm.prank(pool);
        IB20(split).approve(ROUTER, type(uint256).max);
        clFactory.setPool(USDC, split, TICK_SPACING, pool);
        vm.prank(owner);
        vault.listToken(split, TICK_SPACING);
    }

    /// @dev A token with its own block list per role, so each of the three role checks has to refuse on its own.
    function test_buyAndGift_refusesATokenThatBlocksTheVaultInAnyOneRole() public {
        (address split, uint64[3] memory lists) = _listSplitRulesStock("moi-v3-split-rules");

        address[] memory theVault = new address[](1);
        theVault[0] = address(vault);
        for (uint256 i = 0; i < 3; ++i) {
            Order memory o = _personalOrder(false);
            o.t.token = split;
            _signAll(o, vault, false);
            vm.prank(issuer);
            StdPrecompiles.POLICY_REGISTRY.updateBlocklist(lists[i], true, theVault);
            _expectBuyRevert(o, payer, abi.encodePacked(GiftEscrow.VaultCannotHoldAndSend.selector));
            vm.prank(issuer);
            StdPrecompiles.POLICY_REGISTRY.updateBlocklist(lists[i], false, theVault);
            _submit(o, payer);
        }
        assertEq(vault.liabilities(split), 3 * STOCK_OUT);
    }

    function test_buyAndGift_partialFillReturnsTheUnspentUsdcToThePayer() public {
        uint256 mistaken = 7e6;
        usdc.mint(address(vault), mistaken);
        router.setMode(MockAeroRouter.Mode.PartialFill);

        Order memory direct = _order(1, AMOUNT_IN, STOCK_OUT / 2, false);
        vm.expectEmit(USDC);
        emit IERC20.Transfer(address(vault), payer, AMOUNT_IN / 2);
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, payer, AMOUNT_IN / 2, STOCK_OUT / 2, 0);
        uint256 giftId = _submit(direct, payer);
        assertEq(vault.getGift(giftId).amountPerSlot, STOCK_OUT / 2);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING - AMOUNT_IN / 2);
        assertEq(usdc.balanceOf(address(vault)), mistaken);
        assertEq(_routerAllowance(), 0);

        Order memory relayed = _order(1, AMOUNT_IN, STOCK_OUT / 2, true);
        _submit(relayed, relayer);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING - AMOUNT_IN);
        assertEq(usdc.balanceOf(relayer), 0);
        assertEq(usdc.balanceOf(address(vault)), mistaken);

        // The owner can take only what was there before; no purchase leaves the payer's USDC behind.
        vm.prank(owner);
        vault.rescueSurplus(USDC, owner);
        assertEq(usdc.balanceOf(owner), mistaken);
        assertEq(usdc.balanceOf(address(vault)), 0);
    }

    function test_buyAndGift_underDeliveryReverts() public {
        router.setMode(MockAeroRouter.Mode.UnderDeliver);
        Order memory o = _personalOrder(false);
        _expectBuyRevert(
            o, payer, abi.encodeWithSelector(B20GiftVault.TooLittleReceived.selector, STOCK_OUT - 1, STOCK_OUT)
        );
        assertFalse(vault.keyUsed(o.t.claimKey));
        assertEq(vault.nextGiftId(), 1);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
        assertEq(IB20(stock).balanceOf(address(vault)), 0);
        assertEq(_routerAllowance(), 0);
    }

    function test_buyAndGift_routerRefusesLessThanTheMinimum() public {
        Order memory o = _order(1, AMOUNT_IN, STOCK_OUT + 1, false);
        _expectBuyRevert(o, payer, bytes("Too little received"));
        assertEq(usdc.balanceOf(payer), USDC_FUNDING);
    }

    function test_buyAndGift_remainderGoesToThePayerWithTheMemo() public {
        uint256 perSlot = STOCK_OUT / 3;
        uint256 remainder = STOCK_OUT % 3;
        assertEq(remainder, 1);
        Order memory o = _order(3, AMOUNT_IN, STOCK_OUT, true);

        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), payer, remainder);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(uint256(1)));
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftCreated(1, stock, payer, o.t.claimKey, perSlot, 3, 0, o.t.expiry, address(0), 0);
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, payer, AMOUNT_IN, STOCK_OUT, remainder);
        uint256 giftId = _submit(o, relayer);

        assertEq(vault.getGift(giftId).amountPerSlot, perSlot);
        assertEq(vault.liabilities(stock), 3 * perSlot);
        assertEq(IB20(stock).balanceOf(address(vault)), 3 * perSlot);
        assertEq(IB20(stock).balanceOf(payer), remainder);
        assertEq(IB20(stock).balanceOf(relayer), 0);
    }

    function test_buyAndGift_routerAllowanceIsZeroAfterEveryPath() public {
        _submit(_personalOrder(false), payer);
        assertEq(_routerAllowance(), 0);
        _submit(_personalOrder(true), relayer);
        assertEq(_routerAllowance(), 0);

        router.setMode(MockAeroRouter.Mode.PartialFill);
        _submit(_order(1, AMOUNT_IN, STOCK_OUT / 2, false), payer);
        assertEq(_routerAllowance(), 0);

        router.setMode(MockAeroRouter.Mode.UnderDeliver);
        _expectBuyRevert(
            _personalOrder(false),
            payer,
            abi.encodeWithSelector(B20GiftVault.TooLittleReceived.selector, STOCK_OUT - 1, STOCK_OUT)
        );
        assertEq(_routerAllowance(), 0);

        router.setMode(MockAeroRouter.Mode.Fill);
        _expectBuyRevert(_order(1, AMOUNT_IN, STOCK_OUT + 1, false), payer, bytes("Too little received"));
        assertEq(_routerAllowance(), 0);

        router.setMode(MockAeroRouter.Mode.Reenter);
        router.setReentryCall(abi.encodeCall(GiftEscrow.pause, ()));
        _expectBuyRevert(
            _personalOrder(false),
            payer,
            abi.encodePacked(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector)
        );
        assertEq(_routerAllowance(), 0);

        router.setMode(MockAeroRouter.Mode.Kickback);
        _expectBuyRevert(
            _personalOrder(false),
            payer,
            abi.encodeWithSelector(B20GiftVault.PayInBalanceMoved.selector, 0, AMOUNT_IN + 1)
        );
        assertEq(_routerAllowance(), 0);
    }

    function test_buyAndGift_forcedEthDoesNotBreakItAndIsNeverOwed() public {
        vm.deal(address(vault), 5);
        vm.deal(ROUTER, 1 ether);
        router.setMode(MockAeroRouter.Mode.PushEth);
        uint256 giftId = _submit(_personalOrder(false), payer);
        assertEq(ROUTER.balance, 0);
        assertEq(address(vault).balance, 1 ether + 5);

        vm.deal(stranger, 2);
        vm.prank(stranger);
        (bool sent,) = payable(address(vault)).call{value: 2}("");
        assertTrue(sent);
        vm.deal(ROUTER, 3);
        _submit(_personalOrder(true), relayer);
        uint256 native = 1 ether + 10;
        assertEq(address(vault).balance, native);
        assertEq(vault.liabilities(stock), 2 * STOCK_OUT);

        vm.expectEmit(address(vault));
        emit GiftEscrow.SurplusRescued(address(0), owner, native);
        vm.prank(owner);
        vault.rescueSurplus(address(0), owner);
        assertEq(owner.balance, native);
        assertEq(IB20(stock).balanceOf(address(vault)), 2 * STOCK_OUT);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Open));
    }

    function test_buyAndGift_reentryFromTheRouterIsRefusedAtEveryDoor() public {
        (uint256 giftId, uint256 keyPk) = _buyDrop(2);
        Order memory inner = _personalOrder(true);
        uint64 deadline = _deadline();
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, friend, deadline);

        bytes[] memory doors = new bytes[](17);
        doors[0] = abi.encodeCall(
            B20GiftVault.buyAndGift, (inner.t, inner.note, inner.keyProof, inner.b, inner.payment, inner.serverOk)
        );
        doors[1] = abi.encodeCall(GiftEscrow.createGift, (inner.t, inner.note, inner.keyProof, 1));
        doors[2] = abi.encodeCall(GiftEscrow.claim, (giftId, friend, keySig, approval, deadline));
        doors[3] = abi.encodeCall(GiftEscrow.decline, (giftId, keySig));
        doors[4] = abi.encodeCall(GiftEscrow.takeBack, (giftId));
        doors[5] = abi.encodeCall(GiftEscrow.close, (giftId));
        doors[6] = abi.encodeCall(GiftEscrow.refund, (giftId));
        doors[7] = abi.encodeCall(GiftEscrow.rescueSurplus, (stock, stranger));
        doors[8] = abi.encodeCall(B20GiftVault.listToken, (otherStock, OTHER_TICK_SPACING));
        doors[9] = abi.encodeCall(B20GiftVault.delistToken, (stock));
        doors[10] = abi.encodeCall(GiftEscrow.scheduleApprover, (stranger));
        doors[11] = abi.encodeCall(GiftEscrow.cancelApproverChange, ());
        doors[12] = abi.encodeCall(GiftEscrow.stopApprover, ());
        doors[13] = abi.encodeCall(GiftEscrow.pause, ());
        doors[14] = abi.encodeCall(GiftEscrow.unpause, ());
        doors[15] = abi.encodeCall(GiftEscrow.transferOwnership, (stranger));
        doors[16] = abi.encodeCall(GiftEscrow.acceptOwnership, ());

        router.setMode(MockAeroRouter.Mode.Reenter);
        bytes memory refused = abi.encodePacked(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        for (uint256 i = 0; i < doors.length; ++i) {
            router.setReentryCall(doors[i]);
            _expectBuyRevert(_personalOrder(false), payer, refused);
        }
        assertEq(vault.slotsLeft(giftId), 2);
        assertEq(vault.nextGiftId(), 2);
        assertEq(IB20(stock).balanceOf(address(vault)), STOCK_OUT);
        assertEq(usdc.balanceOf(payer), USDC_FUNDING - AMOUNT_IN);
    }

    function test_buyAndGift_callsOnlyFixedAddressesAndTheGiftsToken() public {
        for (uint256 path = 0; path < 2; ++path) {
            bool relayed = path == 1;
            Order memory o = _order(3, AMOUNT_IN, STOCK_OUT, relayed);
            vm.startStateDiffRecording();
            _submit(o, relayed ? relayer : payer);
            VmSafe.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();

            uint256 routerCalls;
            for (uint256 i = 0; i < accesses.length; ++i) {
                VmSafe.AccountAccess memory a = accesses[i];
                if (a.accessor != address(vault) || !_isCall(a.kind)) continue;
                assertTrue(_isAllowedTarget(a.account), "the vault called an address outside its fixed set");
                assertEq(a.value, 0, "the vault sent native coin");
                if (a.account == ROUTER) ++routerCalls;
            }
            assertEq(routerCalls, 1);
        }
    }

    function _isCall(VmSafe.AccountAccessKind kind) internal pure returns (bool) {
        return kind == VmSafe.AccountAccessKind.Call || kind == VmSafe.AccountAccessKind.StaticCall
            || kind == VmSafe.AccountAccessKind.DelegateCall || kind == VmSafe.AccountAccessKind.CallCode;
    }

    /// @dev The fixed addresses, the gift's own listed token, and the ecrecover precompile signature checks use.
    function _isAllowedTarget(address target) internal view returns (bool) {
        return target == USDC || target == ROUTER || target == stock || target == StdPrecompiles.B20_FACTORY_ADDRESS
            || target == StdPrecompiles.POLICY_REGISTRY_ADDRESS || target == address(1);
    }

    function test_buyAndGift_builderCodeSuffixChangesNothing() public {
        _assertSuffixChangesNothing(false);
        _assertSuffixChangesNothing(true);
        assertEq(vault.liabilities(stock), 2 * (STOCK_OUT / 3) * 3);
    }

    /// @dev Runs one order with and without the suffix from the same starting state and compares what each left.
    function _assertSuffixChangesNothing(bool relayed) internal {
        address from = relayed ? relayer : payer;
        Order memory o = _order(3, AMOUNT_IN, STOCK_OUT, relayed);
        bytes memory data =
            abi.encodeCall(B20GiftVault.buyAndGift, (o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk));

        uint256 snapshot = vm.snapshotState();
        vm.prank(from);
        (bool plainOk, bytes memory plainReturn) = address(vault).call(data);
        assertTrue(plainOk);
        bytes memory plainEnd = _endState(abi.decode(plainReturn, (uint256)));
        vm.revertToState(snapshot);

        vm.prank(from);
        (bool suffixOk, bytes memory suffixReturn) = address(vault).call(bytes.concat(data, BUILDER_SUFFIX));
        assertTrue(suffixOk);
        assertEq(suffixReturn, plainReturn);
        assertEq(_endState(abi.decode(suffixReturn, (uint256))), plainEnd);
    }

    function _endState(uint256 giftId) internal view returns (bytes memory) {
        return abi.encode(
            vault.getGift(giftId),
            vault.liabilities(stock),
            IB20(stock).balanceOf(payer),
            IB20(stock).balanceOf(address(vault)),
            usdc.balanceOf(payer),
            usdc.balanceOf(address(vault)),
            _routerAllowance()
        );
    }

    function test_claim_ofABoughtGiftPaysTheRecipientWithTheGiftIdMemo() public {
        (uint256 giftId, uint256 keyPk) = _buyPersonal();
        uint64 deadline = _deadline();
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, friend, deadline);

        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftClaimed(giftId, friend, stranger, STOCK_OUT, 1);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), friend, STOCK_OUT);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(stranger);
        vault.claim(giftId, friend, keySig, approval, deadline);

        assertEq(IB20(stock).balanceOf(friend), STOCK_OUT);
        assertEq(vault.liabilities(stock), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Claimed));
    }

    function test_decline_ofABoughtGiftPaysThePayerWithTheGiftIdMemo() public {
        Order memory o = _personalOrder(true);
        uint256 giftId = _submit(o, relayer);
        bytes memory declineSig = _sign(o.keyPk, vault.declineDigest(giftId));

        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftDeclined(giftId, payer, STOCK_OUT);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), payer, STOCK_OUT);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(relayer);
        vault.decline(giftId, declineSig);

        assertEq(IB20(stock).balanceOf(payer), STOCK_OUT);
        assertEq(IB20(stock).balanceOf(relayer), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Declined));
    }

    function test_takeBack_ofABoughtGiftPaysThePayerWithTheGiftIdMemo() public {
        (uint256 giftId,) = _buyPersonal();

        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftTakenBack(giftId, payer, STOCK_OUT);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), payer, STOCK_OUT);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(payer);
        vault.takeBack(giftId);

        assertEq(IB20(stock).balanceOf(payer), STOCK_OUT);
        assertEq(vault.liabilities(stock), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.TakenBack));
    }

    function test_close_ofABoughtDropPaysTheUnclaimedSlotsWithTheGiftIdMemo() public {
        (uint256 giftId, uint256 keyPk) = _buyDrop(3);
        uint256 perSlot = STOCK_OUT / 3;
        _claim(giftId, keyPk, friend);

        vm.expectEmit(address(vault));
        emit GiftEscrow.DropClosed(giftId, payer, 2 * perSlot, 2);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), payer, 2 * perSlot);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(payer);
        vault.close(giftId);

        assertEq(IB20(stock).balanceOf(payer), 2 * perSlot + STOCK_OUT % 3);
        assertEq(IB20(stock).balanceOf(address(vault)), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Closed));
    }

    function test_refund_ofABoughtDropPaysThePayerWithTheGiftIdMemo() public {
        (uint256 giftId, uint256 keyPk) = _buyDrop(2);
        uint256 perSlot = STOCK_OUT / 2;
        _claim(giftId, keyPk, friend);
        vm.warp(vault.getGift(giftId).expiry);

        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftRefunded(giftId, payer, perSlot, 1);
        vm.expectEmit(stock);
        emit IB20.Transfer(address(vault), payer, perSlot);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vm.prank(stranger);
        vault.refund(giftId);

        assertEq(IB20(stock).balanceOf(payer), perSlot);
        assertEq(vault.liabilities(stock), 0);
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Refunded));
    }

    function test_createGift_withHeldStockRunsTheSameBaseRules() public {
        vm.prank(issuer);
        IB20(stock).mint(payer, STOCK_OUT);
        vm.prank(payer);
        IB20(stock).approve(address(vault), STOCK_OUT);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(1, vm.addr(keyPk));
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(payer));

        _setBlocked(address(vault), true);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        vm.prank(payer);
        vault.createGift(t, "", proof, STOCK_OUT);
        _setBlocked(address(vault), false);

        vm.prank(payer);
        uint256 giftId = vault.createGift(t, "", proof, STOCK_OUT);
        uint64 deadline = _deadline();
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, friend, deadline);
        vm.expectEmit(stock);
        emit IB20.Memo(address(vault), bytes32(giftId));
        vault.claim(giftId, friend, keySig, approval, deadline);
        assertEq(IB20(stock).balanceOf(friend), STOCK_OUT);
    }

    function test_claim_toZeroTheVaultUsdcTheRouterOrAnyLiveB20IsRefused() public {
        (uint256 giftId, uint256 keyPk) = _buyDrop(2);
        // A created STABLECOIN-variant B20 strands stock just as a stock token would, so the variant must not matter.
        bytes memory params = B20FactoryLib.encodeStablecoinCreateParams("Stand-in Dollar", "TUSD", issuer, "USD");
        vm.prank(issuer);
        address b20Dollar = StdPrecompiles.B20_FACTORY
            .createB20(IB20Factory.B20Variant.STABLECOIN, "moi-v3-refused-dollar", params, new bytes[](0));
        assertTrue(bytes20(b20Dollar)[10] != bytes1(uint8(IB20Factory.B20Variant.ASSET)));
        assertTrue(StdPrecompiles.B20_FACTORY.isB20Initialized(b20Dollar));
        address[7] memory refused = [address(0), address(vault), USDC, ROUTER, stock, otherStock, b20Dollar];
        for (uint256 i = 0; i < refused.length; ++i) {
            _expectClaimRevert(giftId, keyPk, refused[i], abi.encodePacked(GiftEscrow.BadRecipient.selector));
        }

        // Shaped like a token but never created: an ordinary account the bare prefix would wrongly catch.
        address shaped = address((uint160(0xB2) << 152) | uint160(0xCAFE));
        assertTrue(StdPrecompiles.B20_FACTORY.isB20(shaped));
        assertFalse(StdPrecompiles.B20_FACTORY.isB20Initialized(shaped));
        _claim(giftId, keyPk, shaped);
        assertEq(IB20(stock).balanceOf(shaped), STOCK_OUT / 2);
    }

    function test_claim_blockedOriginalSenderIsRefused() public {
        (uint256 giftId, uint256 keyPk) = _buyPersonal();
        _setBlocked(payer, true);
        _expectClaimRevert(giftId, keyPk, friend, abi.encodePacked(GiftEscrow.SenderNotAllowed.selector));
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Open));
        _setBlocked(payer, false);
        _claim(giftId, keyPk, friend);
        assertEq(IB20(stock).balanceOf(friend), STOCK_OUT);
    }

    function test_giftSharesPerSlot_followsTheTokensMultiplierWhileRawAmountsStay() public {
        assertEq(vault.giftSharesPerSlot(99), 0);
        (uint256 giftId,) = _buyDrop(2);
        uint256 perSlot = STOCK_OUT / 2;
        assertEq(vault.giftSharesPerSlot(giftId), perSlot);

        vm.prank(issuer);
        IB20Asset(stock).updateUIMultiplier(2e18, block.timestamp + 60);
        vm.warp(block.timestamp + 60);
        assertEq(vault.giftSharesPerSlot(giftId), 2 * perSlot);
        assertEq(vault.getGift(giftId).amountPerSlot, perSlot);
        assertEq(vault.liabilities(stock), 2 * perSlot);
    }

    /// @dev Every unit the swap delivers is either owed by the new gift or already back with the payer, the vault
    ///      holds exactly what it owes, and only the USDC the swap took leaves the payer.
    function testFuzz_buyAndGift_everyUnitBoughtIsOwedOrReturned(
        uint256 amountIn,
        uint256 outTarget,
        uint32 slots,
        bool partialFill,
        bool relayed
    ) public {
        amountIn = bound(amountIn, 2, USDC_FUNDING);
        slots = uint32(bound(slots, 1, 500));
        outTarget = bound(outTarget, slots, POOL_STOCK);
        uint256 taken = partialFill ? amountIn / 2 : amountIn;
        uint256 rate = outTarget * 1e18 / taken;
        uint256 out = taken * rate / 1e18;
        vm.assume(out >= slots);
        router.configure(pool, rate);
        if (partialFill) router.setMode(MockAeroRouter.Mode.PartialFill);

        Order memory o = _order(slots, amountIn, out, relayed);
        uint256 giftId = _submit(o, relayed ? relayer : payer);

        uint256 perSlot = vault.getGift(giftId).amountPerSlot;
        assertEq(perSlot, out / slots);
        assertEq(perSlot * slots + IB20(stock).balanceOf(payer), out);
        assertEq(vault.liabilities(stock), perSlot * slots);
        assertEq(IB20(stock).balanceOf(address(vault)), vault.liabilities(stock));
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertEq(USDC_FUNDING - usdc.balanceOf(payer), taken);
        assertEq(_routerAllowance(), 0);
    }
}
