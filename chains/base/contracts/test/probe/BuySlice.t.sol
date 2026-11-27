// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// The Base buy slice on a copy of Base mainnet at the latest block. A throwaway payer key signs one USDC
// ReceiveWithAuthorization; a different relayer address submits it to BuySlice, which pulls the USDC, buys Coinbase's
// NVDAc on Aero into itself, measures what arrived and pays it out with the gift number as the memo. Runs under
// base-anvil v1.5.1's forge, the one build with Denim token rules. From chains/base/contracts:
//   FOUNDRY_PROFILE=denim base-forge test --fork-url https://mainnet.base.org --match-path "test/probe/BuySlice.t.sol" -vv
// The payer's USDC is written straight into USDC's balance mapping (slot 9); every contract and precompile called is
// live mainnet code. Gas figures are logged by tests (a), (b) and (g).
// Does NOT cover: the server OK, key proofs and the gift record (not part of this slice); the buy window cap; smart
// wallets other than MetaMask's 7702 delegate, and undeployed ERC-6492 wallets, which USDC cannot check; partial
// fills (the harness sets no price limit); a fee hook, MEV tax, policy or pause change after today's block; other
// stocks; fuzz runs; mainnet gas prices and the L1 data fee.

import {Test, console} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {BuySlice} from "./BuySlice.sol";

interface IUSDCAuthorizations {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;
}

interface ICLFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

contract BuySliceTest is Test {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    address internal constant CL_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    address internal constant NVDA = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant NVDA_POOL = 0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC;
    /// @dev MetaMask's EIP7702StatelessDeleGator on Base.
    address internal constant METAMASK_DELEGATE = 0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B;
    /// @dev Every launch stock's pool uses 10 (chains/base/core/src/stocks.ts); setUp checks the factory agrees.
    int24 internal constant TICK_SPACING = 10;
    uint256 internal constant USDC_BALANCE_SLOT = 9;
    uint256 internal constant FUNDING = 20e6;
    uint256 internal constant AMOUNT_IN = 5e6;
    bytes32 internal constant TERMS = keccak256("stand-in for a GiftTerms struct hash");
    uint256 internal constant GIFT_ID = 42;
    /// @dev Moi's Builder Code: "bc_p21amm1z", its length 11, schema 0, then the ERC-8021 marker.
    bytes internal constant BUILDER_SUFFIX = hex"62635f703231616d6d317a0b0080218021802180218021802180218021";
    bytes16 internal constant ERC8021_MARKER = bytes16(hex"80218021802180218021802180218021");
    bytes32 internal constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    IERC20 internal usdc = IERC20(USDC);
    IB20 internal stock = IB20(NVDA);
    BuySlice internal harness;
    address internal payer;
    uint256 internal payerPk;
    address internal relayer;
    address internal stranger;

    function setUp() public {
        assertEq(block.chainid, 8453, "run with --fork-url pointing at Base mainnet");
        assertEq(ICLFactory(CL_FACTORY).getPool(USDC, NVDA, TICK_SPACING), NVDA_POOL);
        assertEq(IUSDCAuthorizations(USDC).DOMAIN_SEPARATOR(), _usdcDomain());

        (payer, payerPk) = makeAddrAndKey("moi-buy-slice-payer");
        relayer = makeAddr("moi-buy-slice-relayer");
        stranger = makeAddr("moi-buy-slice-stranger");
        assertEq(payer.code.length, 0);

        harness = new BuySlice(NVDA, TICK_SPACING);
        vm.store(USDC, keccak256(abi.encode(payer, USDC_BALANCE_SLOT)), bytes32(FUNDING));
        assertEq(usdc.balanceOf(payer), FUNDING);
    }

    /// @dev USDC's domain built from the stated name, version, chain and address, not read from the token.
    function _usdcDomain() internal pure returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("USD Coin"), keccak256("2"), uint256(8453), USDC));
    }

    /// @dev Computed here rather than read from the harness, so a signature that pays proves both sides agree.
    function _nonce(uint256 minStockOut, uint64 deadline) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("Moi.buy.v3"), block.chainid, address(harness), TERMS, AMOUNT_IN, minStockOut, deadline
            )
        );
    }

    function _signBuy(uint256 minStockOut, uint64 deadline) internal view returns (bytes memory sig, bytes32 nonce) {
        nonce = _nonce(minStockOut, deadline);
        bytes32 structHash = keccak256(
            abi.encode(RECEIVE_TYPEHASH, payer, address(harness), AMOUNT_IN, uint256(0), uint256(deadline), nonce)
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(payerPk, keccak256(abi.encodePacked("\x19\x01", _usdcDomain(), structHash)));
        sig = abi.encodePacked(r, s, v);
    }

    function _deadline() internal view returns (uint64) {
        return uint64(block.timestamp + 5 minutes);
    }

    function _buy(uint256 minStockOut, uint64 deadline, bytes memory sig)
        internal
        returns (uint256 received, uint256 gasUsed)
    {
        vm.prank(relayer, relayer);
        uint256 start = gasleft();
        received = harness.buy(payer, TERMS, AMOUNT_IN, minStockOut, deadline, sig);
        gasUsed = start - gasleft();
    }

    /// @dev What the pool gives for AMOUNT_IN right now: one real buy, then the whole fork is put back.
    function _poolOut() internal returns (uint256 out) {
        uint256 snapshot = vm.snapshotState();
        uint64 deadline = _deadline();
        (bytes memory sig,) = _signBuy(1, deadline);
        (out,) = _buy(1, deadline, sig);
        assertTrue(vm.revertToState(snapshot));
    }

    /// @dev One percent under the pool's output, the kind of minimum a quote would set.
    function _minOut(uint256 poolOut) internal pure returns (uint256) {
        return poolOut - poolOut / 100;
    }

    function _assertSettled(uint256 received, uint256 stockBefore) internal view {
        assertGt(received, 0);
        assertEq(stock.balanceOf(address(harness)) - stockBefore, received);
        assertEq(usdc.balanceOf(address(harness)), 0);
        assertEq(usdc.allowance(address(harness), ROUTER), 0);
        assertEq(usdc.balanceOf(payer), FUNDING - AMOUNT_IN);
    }

    function _last16(bytes memory data) internal pure returns (bytes16 tail) {
        bytes memory last = new bytes(16);
        for (uint256 i = 0; i < 16; ++i) {
            last[i] = data[data.length - 16 + i];
        }
        tail = bytes16(last);
    }

    // (a) Also the gas figures for buy and payOut.
    function test_plainKeyPayerSignsRelayerBuysAndPayOutCarriesTheGiftIdMemo() public {
        uint256 poolOut = _poolOut();
        uint256 minOut = _minOut(poolOut);
        uint64 deadline = _deadline();
        (bytes memory sig, bytes32 nonce) = _signBuy(minOut, deadline);
        assertEq(harness.nonceFor(TERMS, AMOUNT_IN, minOut, deadline), nonce);
        uint256 stockBefore = stock.balanceOf(address(harness));

        vm.expectEmit(address(harness));
        emit BuySlice.Bought(payer, AMOUNT_IN, poolOut);
        (uint256 received, uint256 buyGas) = _buy(minOut, deadline, sig);

        assertEq(received, poolOut);
        _assertSettled(received, stockBefore);
        assertTrue(IUSDCAuthorizations(USDC).authorizationState(payer, nonce));

        address recipient = makeAddr("moi-buy-slice-recipient");
        assertEq(stock.balanceOf(recipient), 0);
        vm.expectEmit(NVDA);
        emit IB20.Transfer(address(harness), recipient, received);
        vm.expectEmit(NVDA);
        emit IB20.Memo(address(harness), bytes32(GIFT_ID));
        uint256 start = gasleft();
        harness.payOut(recipient, received, GIFT_ID);
        uint256 payOutGas = start - gasleft();

        assertEq(stock.balanceOf(recipient), received);
        assertEq(stock.balanceOf(address(harness)), stockBefore);
        console.log("NVDAc raw units bought for 5 USDC", received);
        console.log("gas: buy, plain key payer", buyGas);
        console.log("gas: payOut with memo", payOutGas);
    }

    // (b) Also the gas figure for buy with a delegated payer.
    function test_payerDelegatedBy7702ToMetaMaskSignsAndRelayerBuys() public {
        uint256 poolOut = _poolOut();
        uint256 minOut = _minOut(poolOut);
        uint64 deadline = _deadline();
        (bytes memory sig, bytes32 nonce) = _signBuy(minOut, deadline);
        uint256 stockBefore = stock.balanceOf(address(harness));

        Vm.SignedDelegation memory delegation = vm.signDelegation(METAMASK_DELEGATE, payerPk);
        vm.attachDelegation(delegation);
        // USDC sees code at the payer, so it must ask the MetaMask delegate through ERC-1271 instead of ecrecover.
        vm.expectCall(payer, abi.encodePacked(IERC1271.isValidSignature.selector));
        vm.expectEmit(address(harness));
        emit BuySlice.Bought(payer, AMOUNT_IN, poolOut);
        (uint256 received, uint256 buyGas) = _buy(minOut, deadline, sig);

        assertEq(payer.code, abi.encodePacked(hex"ef0100", METAMASK_DELEGATE));
        assertEq(received, poolOut);
        _assertSettled(received, stockBefore);
        assertTrue(IUSDCAuthorizations(USDC).authorizationState(payer, nonce));
        console.log("gas: buy, payer delegated to MetaMask by 7702", buyGas);
    }

    // (c)
    function test_strangerCopyingTheSignatureStraightIntoUsdcIsRefused() public {
        uint256 poolOut = _poolOut();
        uint256 minOut = _minOut(poolOut);
        uint64 deadline = _deadline();
        (bytes memory sig, bytes32 nonce) = _signBuy(minOut, deadline);
        IUSDCAuthorizations auth = IUSDCAuthorizations(USDC);

        vm.prank(stranger);
        vm.expectRevert(bytes("FiatTokenV2: caller must be the payee"));
        auth.receiveWithAuthorization(payer, address(harness), AMOUNT_IN, 0, deadline, nonce, sig);

        // Naming itself as the payee changes the signed message, so the payer's signature no longer matches.
        vm.prank(stranger);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        auth.receiveWithAuthorization(payer, stranger, AMOUNT_IN, 0, deadline, nonce, sig);

        assertEq(usdc.balanceOf(payer), FUNDING);
        assertEq(usdc.balanceOf(stranger), 0);
        assertFalse(auth.authorizationState(payer, nonce));

        (uint256 received,) = _buy(minOut, deadline, sig);
        assertEq(received, poolOut);
    }

    // (d) The nonce is rebuilt from the call's own terms, so the signed message no longer matches the signature.
    function test_changedMinStockOutOrDeadlineWithTheSameSignatureReverts() public {
        uint256 minOut = _minOut(_poolOut());
        uint64 deadline = _deadline();
        (bytes memory sig, bytes32 nonce) = _signBuy(minOut, deadline);

        vm.prank(relayer, relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        harness.buy(payer, TERMS, AMOUNT_IN, minOut - 1, deadline, sig);

        vm.prank(relayer, relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        harness.buy(payer, TERMS, AMOUNT_IN, minOut, deadline + 1, sig);

        assertEq(usdc.balanceOf(payer), FUNDING);
        assertFalse(IUSDCAuthorizations(USDC).authorizationState(payer, nonce));
    }

    // (e)
    function test_weiForcedOntoTheRouterDoesNotBreakBuy() public {
        uint256 poolOut = _poolOut();
        uint256 minOut = _minOut(poolOut);
        uint64 deadline = _deadline();
        (bytes memory sig,) = _signBuy(minOut, deadline);
        uint256 stockBefore = stock.balanceOf(address(harness));

        vm.deal(ROUTER, ROUTER.balance + 1);
        uint256 forced = ROUTER.balance;
        assertGe(forced, 1);
        assertEq(address(harness).balance, 0);

        (uint256 received,) = _buy(minOut, deadline, sig);

        assertEq(received, poolOut);
        _assertSettled(received, stockBefore);
        assertEq(ROUTER.balance, 0);
        assertEq(address(harness).balance, forced);
    }

    // (f)
    function test_minStockOutAboveWhatThePoolGivesRevertsAndPayerKeepsUsdc() public {
        uint256 tooHigh = _poolOut() + 1;
        uint64 deadline = _deadline();
        (bytes memory sig, bytes32 nonce) = _signBuy(tooHigh, deadline);
        uint256 stockBefore = stock.balanceOf(address(harness));

        vm.prank(relayer, relayer);
        vm.expectRevert(bytes("Too little received"));
        harness.buy(payer, TERMS, AMOUNT_IN, tooHigh, deadline, sig);

        assertEq(usdc.balanceOf(payer), FUNDING);
        assertFalse(IUSDCAuthorizations(USDC).authorizationState(payer, nonce));
        assertEq(usdc.balanceOf(address(harness)), 0);
        assertEq(usdc.allowance(address(harness), ROUTER), 0);
        assertEq(stock.balanceOf(address(harness)), stockBefore);
    }

    // (g) Also the gas figure for buy with the suffix.
    function test_builderCodeSuffixOnTheCallDataBuysTheSame() public {
        uint256 poolOut = _poolOut();
        uint256 minOut = _minOut(poolOut);
        uint64 deadline = _deadline();
        (bytes memory sig,) = _signBuy(minOut, deadline);
        uint256 stockBefore = stock.balanceOf(address(harness));

        bytes memory plain = abi.encodeCall(BuySlice.buy, (payer, TERMS, AMOUNT_IN, minOut, deadline, sig));
        bytes memory tagged = bytes.concat(plain, BUILDER_SUFFIX);
        assertEq(BUILDER_SUFFIX.length, 29);
        assertEq(tagged.length, plain.length + 29);
        assertEq(bytes32(_last16(tagged)), bytes32(ERC8021_MARKER));

        vm.expectEmit(address(harness));
        emit BuySlice.Bought(payer, AMOUNT_IN, poolOut);
        vm.prank(relayer, relayer);
        uint256 start = gasleft();
        (bool ok, bytes memory ret) = address(harness).call(tagged);
        uint256 buyGas = start - gasleft();

        assertTrue(ok);
        uint256 received = abi.decode(ret, (uint256));
        assertEq(received, poolOut);
        _assertSettled(received, stockBefore);
        console.log("gas: buy with the Builder Code suffix", buyGas);
    }
}
