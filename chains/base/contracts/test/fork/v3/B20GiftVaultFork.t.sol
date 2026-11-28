// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// B20GiftVault's purchase paths on a copy of Base mainnet at the latest block (B20GiftVaultForkSetup): the
// allowance path; the relayed path with a plain key, with the payer delegated by EIP-7702 to MetaMask's and to
// OKX's real delegate, and with a real Coinbase Smart Wallet signing through ERC-1271; a Builder Code suffix on the
// relayed call; orders signed before the owner lists NVDAc at its real thin pool at spacing 50, which then fail;
// a minimum above what the pool gives, which the router refuses; a billion-USDC purchase and one
// beyond the pool's whole depth; a wei forced onto the router. Every signature is checked by the real USDC and
// every swap runs in the real Aero pool.
// Does NOT cover: live wallet apps (whether MetaMask, OKX or Coinbase Wallet actually hand back these signatures);
// a Coinbase Smart Wallet that is not deployed yet (USDC refuses ERC-6492, a known limit); passkey owners; Moi's
// server, its quotes and its relayer; the live chain after the fork block (a policy, pause, fee hook or MEV tax
// change); mainnet gas prices and the L1 data fee; fuzz runs.

import {console} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVault, IAeroCLFactory} from "../../../src/B20GiftVault.sol";
import {B20GiftVaultForkSetup, IUSDCState} from "./B20GiftVaultForkSetup.sol";

/// @dev Coinbase Smart Wallet's factory and the two wallet reads used here, from its verified source.
interface ICoinbaseSmartWalletFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address account);
    function getAddress(bytes[] calldata owners, uint256 nonce) external view returns (address);
}

interface ICoinbaseSmartWallet {
    function replaySafeHash(bytes32 hash) external view returns (bytes32);
    function ownerAtIndex(uint256 index) external view returns (bytes memory);
}

contract B20GiftVaultForkTest is B20GiftVaultForkSetup {
    /// @dev The wrapper Coinbase Smart Wallet's _isValidSignature decodes (CoinbaseSmartWallet.sol, SignatureWrapper).
    struct SignatureWrapper {
        uint256 ownerIndex;
        bytes signatureData;
    }

    /// @dev MetaMask's EIP7702StatelessDeleGator and OKX's delegator on Base.
    address internal constant METAMASK_DELEGATE = 0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B;
    address internal constant OKX_DELEGATE = 0xe40ccB2D94975c51bff0C004eFDfd9B3a5796fA4;
    address internal constant CBSW_FACTORY = 0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842;
    bytes32 internal constant CBSW_MESSAGE_TYPEHASH = keccak256("CoinbaseSmartWalletMessage(bytes32 hash)");
    /// @dev A billion USDC, hundreds of times what the NVDAc pool holds.
    uint256 internal constant BILLION_IN = 1_000_000_000e6;
    /// @dev 1e30 USDC. The pool's liquidity (about 1.7e14 in range at the time of writing) runs up to Aero's
    ///      highest price, and pushing the price all the way there takes under 1e35 raw units, so this cannot be
    ///      filled in full. Still under 2^255, USDC's balance limit.
    uint256 internal constant BEYOND_DEPTH_IN = 1e36;

    IERC20 internal nvda = IERC20(NVDA);

    // (a)
    function test_allowancePath_plainKeyPayerBuysInTheListedPoolAndTheClaimPaysWithTheMemo() public {
        uint256 poolOut = _poolOut(NVDA, AMOUNT_IN);
        Order memory o = _order(NVDA, 1, payer, AMOUNT_IN, _minOut(poolOut));
        vm.prank(payer);
        assertTrue(usdc.approve(address(vault), AMOUNT_IN));

        // V3-C14: the allowance belongs to the payer, so nobody else can spend it on the payer's behalf.
        _expectBuyRevert(o, relayer, abi.encodePacked(B20GiftVault.PayerNotCaller.selector));

        uint256 poolUsdc = usdc.balanceOf(NVDA_POOL);
        uint256 poolStock = nvda.balanceOf(NVDA_POOL);
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, payer, AMOUNT_IN, poolOut, 0);
        uint256 giftId = _submit(o, payer);

        _assertBought(o, giftId, poolOut, FUNDING);
        assertEq(usdc.allowance(payer, address(vault)), 0);
        assertEq(usdc.balanceOf(NVDA_POOL) - poolUsdc, AMOUNT_IN);
        assertEq(poolStock - nvda.balanceOf(NVDA_POOL), poolOut);

        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftClaimed(giftId, friend, relayer, poolOut, 1);
        _expectPayout(NVDA, friend, poolOut, giftId);
        _claim(giftId, o.keyPk, friend);
        assertEq(nvda.balanceOf(friend), poolOut);
        assertEq(nvda.balanceOf(address(vault)), 0);
        assertEq(vault.liabilities(NVDA), 0);
        assertEq(uint8(vault.getGift(giftId).state), uint8(GiftEscrow.State.Claimed));
        console.log("NVDAc raw units bought for 5 USDC", poolOut);
    }

    // (b)
    function test_relayedPath_plainKeyPayerSignsAndTheRelayerSubmitsWithTheBuilderCode() public {
        uint256 poolOut = _poolOut(NVDA, AMOUNT_IN);
        uint256 minOut = _minOut(poolOut);
        Order memory o = _order(NVDA, 1, payer, AMOUNT_IN, minOut);
        _signPayment(o, payerPk);
        bytes32 nonce = _buyNonce(o);
        assertEq(
            vault.buyNonce(vault.termsHash(o.t, o.note), AMOUNT_IN, minOut, vault.poolRoute(NVDA), o.b.deadline), nonce
        );
        bytes memory signedOk = o.serverOk;

        // V3-C17: only the approver's serverOk lets a purchase go ahead.
        _signServerOk(o, STRANGER_PK);
        _expectBuyRevert(o, relayer, abi.encodePacked(GiftEscrow.BadServerOk.selector));
        // V3-C16: even with the approver's OK for a looser minimum, the payer's signature no longer matches it.
        o.b.minStockOut = minOut - 1;
        _signServerOk(o, APPROVER_PK);
        _expectBuyRevert(o, relayer, bytes("FiatTokenV2: invalid signature"));
        o.b.minStockOut = minOut;
        o.serverOk = signedOk;
        assertFalse(IUSDCState(USDC).authorizationState(payer, nonce));

        bytes memory plain = _buyCall(o);
        bytes memory tagged = bytes.concat(plain, BUILDER_SUFFIX);
        assertEq(BUILDER_SUFFIX.length, 29);
        assertEq(tagged.length, plain.length + 29);
        assertEq(bytes32(_last16(tagged)), bytes32(ERC8021_MARKER));

        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, payer, AMOUNT_IN, poolOut, 0);
        vm.prank(relayer, relayer);
        (bool ok, bytes memory ret) = address(vault).call(tagged);
        assertTrue(ok);
        uint256 giftId = abi.decode(ret, (uint256));

        _assertBought(o, giftId, poolOut, FUNDING);
        assertTrue(IUSDCState(USDC).authorizationState(payer, nonce));
        assertEq(usdc.balanceOf(relayer), 0);
    }

    // (c)
    function test_relayedPath_payerDelegatedBy7702ToMetaMaskSignsWithItsOwnKey() public {
        _relayedBuyByDelegatedPayer(METAMASK_DELEGATE);
    }

    // (c)
    function test_relayedPath_payerDelegatedBy7702ToOkxSignsWithItsOwnKey() public {
        _relayedBuyByDelegatedPayer(OKX_DELEGATE);
    }

    function _relayedBuyByDelegatedPayer(address delegate) internal {
        uint256 poolOut = _poolOut(NVDA, AMOUNT_IN);
        Order memory o = _order(NVDA, 1, payer, AMOUNT_IN, _minOut(poolOut));
        _signPayment(o, payerPk);

        vm.attachDelegation(vm.signDelegation(delegate, payerPk));
        // USDC sees code at the payer, so it must ask the delegate through ERC-1271 instead of ecrecover.
        vm.expectCall(payer, abi.encodeCall(IERC1271.isValidSignature, (_usdcDigest(o), o.payment)));
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, payer, AMOUNT_IN, poolOut, 0);
        uint256 giftId = _submit(o, relayer);

        assertEq(payer.code, abi.encodePacked(hex"ef0100", delegate));
        _assertBought(o, giftId, poolOut, FUNDING);
    }

    // (d)
    function test_relayedPath_deployedCoinbaseSmartWalletSignsThroughErc1271InItsWrappedForm() public {
        (address walletOwner, uint256 walletOwnerPk) = makeAddrAndKey("moi-v3-fork-cbsw-owner");
        bytes[] memory owners = new bytes[](1);
        owners[0] = abi.encode(walletOwner);
        address wallet = ICoinbaseSmartWalletFactory(CBSW_FACTORY).getAddress(owners, 0);
        assertEq(wallet.code.length, 0);
        assertEq(ICoinbaseSmartWalletFactory(CBSW_FACTORY).createAccount(owners, 0), wallet);
        assertGt(wallet.code.length, 0);
        assertEq(ICoinbaseSmartWallet(wallet).ownerAtIndex(0), owners[0]);
        _fundUsdc(wallet, FUNDING);

        uint256 poolOut = _poolOut(NVDA, AMOUNT_IN);
        Order memory o = _order(NVDA, 1, wallet, AMOUNT_IN, _minOut(poolOut));
        bytes32 digest = _usdcDigest(o);
        bytes32 walletDomain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Coinbase Smart Wallet"), keccak256("1"), block.chainid, wallet)
        );
        bytes32 replaySafe =
            keccak256(abi.encodePacked("\x19\x01", walletDomain, keccak256(abi.encode(CBSW_MESSAGE_TYPEHASH, digest))));
        assertEq(ICoinbaseSmartWallet(wallet).replaySafeHash(digest), replaySafe);

        // The wallet checks the owner signed its replay-safe hash inside the wrapper, so a bare signature over
        // USDC's digest is refused.
        o.payment = _sign(walletOwnerPk, digest);
        _expectBuyRevert(o, relayer, bytes("FiatTokenV2: invalid signature"));

        o.payment = abi.encode(SignatureWrapper({ownerIndex: 0, signatureData: _sign(walletOwnerPk, replaySafe)}));
        vm.expectCall(wallet, abi.encodeCall(IERC1271.isValidSignature, (digest, o.payment)));
        vm.expectEmit(address(vault));
        emit GiftEscrow.GiftBought(1, wallet, AMOUNT_IN, poolOut, 0);
        uint256 giftId = _submit(o, relayer);

        _assertBought(o, giftId, poolOut, FUNDING);
        assertTrue(IUSDCState(USDC).authorizationState(wallet, _buyNonce(o)));
    }

    // Audit L-1. NVDAc has real, thin Aero pools at spacings 1 and 50 beside the listed one at 10. Orders signed while
    // the vault trades NVDAc at 10 fail once the owner lists it at 50, on both pay paths, and on the relayed path even
    // with a serverOk signed again for the new pool, because the payer's USDC signature names the old one. Listed at
    // 10 again, the same signatures buy in the pinned pool.
    function test_ordersSignedBeforeTheOwnerRepointsThePoolFailOnBothPaths() public {
        address thin = IAeroCLFactory(CL_FACTORY).getPool(USDC, NVDA, 50);
        assertTrue(thin != address(0) && thin != NVDA_POOL);
        Order memory direct = _order(NVDA, 1, payer, AMOUNT_IN, 1);
        Order memory relayed = _order(NVDA, 1, payer, AMOUNT_IN, 1);
        _signPayment(relayed, payerPk);
        bytes memory relayedOk = relayed.serverOk;
        bytes32 signedNonce = _buyNonce(relayed);
        uint256 thinUsdc = usdc.balanceOf(thin);
        vm.prank(payer);
        assertTrue(usdc.approve(address(vault), AMOUNT_IN));

        vm.startPrank(owner);
        vault.delistToken(NVDA);
        vm.expectEmit(address(vault));
        emit B20GiftVault.PoolListed(NVDA, 50, thin);
        vault.listToken(NVDA, 50);
        vm.stopPrank();

        bytes memory stale = abi.encodePacked(GiftEscrow.BadServerOk.selector);
        _expectBuyRevert(direct, payer, stale);
        _expectBuyRevert(relayed, relayer, stale);
        _signServerOk(relayed, APPROVER_PK);
        _expectBuyRevert(relayed, relayer, bytes("FiatTokenV2: invalid signature"));
        assertFalse(IUSDCState(USDC).authorizationState(payer, signedNonce));
        assertEq(usdc.balanceOf(payer), FUNDING);
        assertEq(usdc.balanceOf(thin), thinUsdc);
        assertEq(vault.nextGiftId(), 1);

        vm.startPrank(owner);
        vault.delistToken(NVDA);
        vault.listToken(NVDA, TICK_SPACING);
        vm.stopPrank();
        relayed.serverOk = relayedOk;
        uint256 pinnedUsdc = usdc.balanceOf(NVDA_POOL);
        _submit(relayed, relayer);
        assertTrue(IUSDCState(USDC).authorizationState(payer, signedNonce));
        assertEq(usdc.balanceOf(NVDA_POOL) - pinnedUsdc, AMOUNT_IN);
        assertEq(usdc.balanceOf(thin), thinUsdc);
    }

    // V3-C20. The real router checks its own amountOut against the minimum and refuses first, so this never reaches
    // the vault's own check on the stock it measured arriving (TooLittleReceived). That check is proven by the unit
    // test test_buyAndGift_underDeliveryReverts, whose router reports the full amount but delivers one unit less.
    function test_aMinimumAboveWhatThePoolGivesIsRefusedByTheRouterAndThePayerKeepsTheUsdc() public {
        uint256 tooHigh = _poolOut(NVDA, AMOUNT_IN) + 1;
        Order memory o = _order(NVDA, 1, payer, AMOUNT_IN, tooHigh);
        _signPayment(o, payerPk);

        _expectBuyRevert(o, relayer, bytes("Too little received"));
        assertEq(usdc.balanceOf(payer), FUNDING);
        assertFalse(IUSDCState(USDC).authorizationState(payer, _buyNonce(o)));
        assertFalse(vault.keyUsed(o.t.claimKey));
        assertEq(vault.nextGiftId(), 1);
        assertEq(nvda.balanceOf(address(vault)), 0);
    }

    // (g) Reports whether Aero fills a billion USDC in full; either way the payer pays only what Aero took.
    function test_aBillionUsdcPurchaseChargesThePayerOnlyWhatAeroTook() public {
        (uint256 spent,) = _hugeBuy(BILLION_IN);
        console.log(spent == BILLION_IN ? "Aero filled all of it" : "Aero filled only part of it");
    }

    // (g)
    function test_aPurchaseBeyondThePoolsDepthIsFilledInPartAndTheRestGoesBackToThePayer() public {
        (uint256 spent,) = _hugeBuy(BEYOND_DEPTH_IN);
        assertLt(spent, BEYOND_DEPTH_IN, "Aero filled the whole amount");
        console.log("USDC sent back to the payer (raw)", BEYOND_DEPTH_IN - spent);
    }

    /// @dev One allowance-path purchase of `amountIn` with a minimum of 1, and every money check that must hold
    ///      whatever share of it Aero fills. A fresh vault holds no USDC, so its balance must end at zero.
    function _hugeBuy(uint256 amountIn) internal returns (uint256 spent, uint256 received) {
        _fundUsdc(payer, amountIn);
        Order memory o = _order(NVDA, 1, payer, amountIn, 1);
        uint256 poolStock = nvda.balanceOf(NVDA_POOL);
        uint256 poolUsdc = usdc.balanceOf(NVDA_POOL);

        vm.recordLogs();
        uint256 giftId = _approveAndSubmit(o);
        (spent, received) = _giftBought(vm.getRecordedLogs(), giftId);

        console.log("USDC offered (raw)", amountIn);
        console.log("USDC Aero took (raw)", spent);
        console.log("NVDAc raw units received", received);
        console.log("NVDAc raw units the pool held before", poolStock);
        assertEq(usdc.balanceOf(payer), amountIn - spent);
        assertEq(usdc.balanceOf(NVDA_POOL) - poolUsdc, spent);
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertEq(usdc.allowance(address(vault), ROUTER), 0);
        assertEq(poolStock - nvda.balanceOf(NVDA_POOL), received);
        assertEq(vault.liabilities(NVDA), received);
        assertEq(nvda.balanceOf(address(vault)), received);
    }

    /// @dev The amountIn and received fields of gift `giftId`'s GiftBought log.
    function _giftBought(Vm.Log[] memory logs, uint256 giftId) internal view returns (uint256 spent, uint256 received) {
        for (uint256 i = 0; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (
                entry.emitter == address(vault) && entry.topics[0] == GiftEscrow.GiftBought.selector
                    && uint256(entry.topics[1]) == giftId
            ) {
                (spent, received,) = abi.decode(entry.data, (uint256, uint256, uint256));
                return (spent, received);
            }
        }
        revert("no GiftBought log");
    }

    // (h)
    function test_aWeiForcedOntoTheRouterDoesNotBreakBuyAndGiftAndIsNeverOwed() public {
        vm.deal(ROUTER, ROUTER.balance + 1);
        uint256 forced = ROUTER.balance;
        assertEq(address(vault).balance, 0);

        (uint256 giftId,) = _buyRelayed(NVDA, 1);

        assertEq(ROUTER.balance, 0);
        assertEq(address(vault).balance, forced);
        uint256 owed = vault.liabilities(NVDA);
        assertEq(owed, vault.getGift(giftId).amountPerSlot);
        assertEq(nvda.balanceOf(address(vault)), owed);

        // V3-C34: no gift is owed native coin, so all of it is surplus the owner can send out.
        vm.prank(owner);
        vault.rescueSurplus(address(0), owner);
        assertEq(owner.balance, forced);
        assertEq(vault.liabilities(NVDA), owed);
    }
}
