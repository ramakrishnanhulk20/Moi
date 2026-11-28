// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Shared setup for the B20GiftVault unit and edge suites. base-std's BaseTest etches its Solidity mocks of the B20
// factory, the stock token and the Policy Registry at the precompile addresses (FOUNDRY_PROFILE=unit leaves them
// empty), and this file plants the USDC, Aero factory and Aero router stand-ins from Mocks.sol at their mainnet
// addresses. Two stand-in stocks are ASSET tokens with one block list on every transfer scope, as Coinbase's are;
// only the first is listed. A pool account holds the stock and has approved the router. It adds no behaviour of
// its own, and its own comment on what it does NOT cover is the one in each suite that uses it.

import {BaseTest} from "base-std-test/lib/BaseTest.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVault} from "../../../src/B20GiftVault.sol";
import {MockAeroRouter, MockCLFactory, MockUSDC} from "./Mocks.sol";

abstract contract B20GiftVaultSetup is BaseTest {
    /// @dev Everything one buyAndGift call needs, signed. keyPk is the claim key's private key.
    struct Order {
        GiftEscrow.GiftTerms t;
        bytes note;
        bytes keyProof;
        B20GiftVault.Buy b;
        bytes payment;
        bytes serverOk;
        uint256 keyPk;
    }

    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    address internal constant CL_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    int24 internal constant TICK_SPACING = 10;
    int24 internal constant OTHER_TICK_SPACING = 100;
    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant NEXT_APPROVER_PK = 0xA771;
    uint256 internal constant STRANGER_PK = 0xBAD;
    uint256 internal constant FIRST_KEY_PK = 0xC1A1;
    /// @dev 15 Nov 2026. Foundry's default timestamp of 1 would make every time window trivially true.
    uint256 internal constant START = 1_794_700_000;
    /// @dev 30 June 2027 23:59:59 UTC.
    uint64 internal constant SERVICE_END = 1_814_399_999;
    uint64 internal constant LIFETIME = 7 days;
    uint64 internal constant BUY_WINDOW = 5 minutes;
    /// @dev $250 a share: 1e8 raw units of an 8-decimal stock for 250e6 raw USDC units.
    uint256 internal constant STOCK_PER_USDC_WAD = 0.4e18;
    uint256 internal constant AMOUNT_IN = 100e6;
    /// @dev What AMOUNT_IN buys at that price, 0.4 shares.
    uint256 internal constant STOCK_OUT = 40e6;
    uint256 internal constant USDC_FUNDING = 10_000e6;
    uint256 internal constant POOL_STOCK = 1_000_000e8;
    /// @dev Moi's Builder Code: "bc_p21amm1z", its length 11, schema 0, then the ERC-8021 marker.
    bytes internal constant BUILDER_SUFFIX = hex"62635f703231616d6d317a0b0080218021802180218021802180218021";
    bytes32 internal constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 internal constant USDC_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    B20GiftVault internal vault;
    MockUSDC internal usdc = MockUSDC(USDC);
    MockAeroRouter internal router = MockAeroRouter(ROUTER);
    MockCLFactory internal clFactory = MockCLFactory(CL_FACTORY);
    address internal stock;
    address internal otherStock;
    uint64 internal blockList;
    uint64 internal seizeList;
    address internal issuer = makeAddr("issuer");
    address internal owner = makeAddr("owner");
    address internal relayer = makeAddr("relayer");
    address internal friend = makeAddr("friend");
    address internal stranger = makeAddr("stranger");
    address internal pool = makeAddr("pool");
    address internal approverAddr = vm.addr(APPROVER_PK);
    address internal nextApprover = vm.addr(NEXT_APPROVER_PK);
    address internal payer;
    uint256 internal payerPk;
    uint256 private _keyCount;

    function setUp() public virtual override {
        super.setUp();
        assertFalse(livePrecompiles, "run with FOUNDRY_PROFILE=unit so base-std etches its mocks");
        vm.warp(START);
        (payer, payerPk) = makeAddrAndKey("payer");

        vm.etch(USDC, address(new MockUSDC()).code);
        vm.etch(CL_FACTORY, address(new MockCLFactory()).code);
        vm.etch(ROUTER, address(new MockAeroRouter()).code);

        vm.startPrank(issuer);
        blockList = StdPrecompiles.POLICY_REGISTRY.createPolicy(issuer, IPolicyRegistry.PolicyType.BLOCKLIST);
        seizeList = StdPrecompiles.POLICY_REGISTRY.createPolicy(issuer, IPolicyRegistry.PolicyType.BLOCKLIST);
        vm.stopPrank();
        stock = _createStock("moi-v3-stock");
        otherStock = _createStock("moi-v3-other-stock");
        clFactory.setPool(USDC, stock, TICK_SPACING, pool);
        clFactory.setPool(USDC, otherStock, OTHER_TICK_SPACING, pool);

        vault = _deployVault();

        router.configure(pool, STOCK_PER_USDC_WAD);
        vm.startPrank(issuer);
        IB20(stock).mint(pool, POOL_STOCK);
        IB20(otherStock).mint(pool, POOL_STOCK);
        vm.stopPrank();
        usdc.mint(pool, USDC_FUNDING);
        vm.startPrank(pool);
        IB20(stock).approve(ROUTER, type(uint256).max);
        IB20(otherStock).approve(ROUTER, type(uint256).max);
        usdc.approve(ROUTER, type(uint256).max);
        vm.stopPrank();

        usdc.mint(payer, USDC_FUNDING);
        vm.prank(payer);
        usdc.approve(address(vault), type(uint256).max);
    }

    function _deployVault() internal returns (B20GiftVault) {
        address[] memory tokens = new address[](1);
        tokens[0] = stock;
        int24[] memory spacings = new int24[](1);
        spacings[0] = TICK_SPACING;
        return new B20GiftVault(owner, approverAddr, SERVICE_END, tokens, spacings);
    }

    function _createStock(bytes32 salt) internal returns (address token) {
        bytes[] memory initCalls = new bytes[](10);
        initCalls[0] = B20FactoryLib.encodeGrantRole(B20Constants.MINT_ROLE, issuer);
        initCalls[1] = B20FactoryLib.encodeGrantRole(B20Constants.PAUSE_ROLE, issuer);
        initCalls[2] = B20FactoryLib.encodeGrantRole(B20Constants.UNPAUSE_ROLE, issuer);
        initCalls[3] = B20FactoryLib.encodeGrantRole(B20Constants.OPERATOR_ROLE, issuer);
        initCalls[4] = B20FactoryLib.encodeGrantRole(B20Constants.SEIZE_ROLE, issuer);
        initCalls[5] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_SENDER_POLICY, blockList);
        initCalls[6] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_RECEIVER_POLICY, blockList);
        initCalls[7] = B20FactoryLib.encodeUpdatePolicy(B20Constants.TRANSFER_EXECUTOR_POLICY, blockList);
        initCalls[8] = B20FactoryLib.encodeUpdatePolicy(B20Constants.MINT_RECEIVER_POLICY, blockList);
        initCalls[9] = B20FactoryLib.encodeUpdatePolicy(B20Constants.SEIZE_EXEMPT_POLICY, seizeList);
        bytes memory params = B20FactoryLib.encodeAssetCreateParams("Stand-in Stock", "TSTc", issuer, 8);
        vm.prank(issuer);
        token = StdPrecompiles.B20_FACTORY.createB20(IB20Factory.B20Variant.ASSET, salt, params, initCalls);
    }

    function _nextKey() internal returns (uint256) {
        return FIRST_KEY_PK + _keyCount++;
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _usdcDomain() internal view returns (bytes32) {
        return keccak256(abi.encode(USDC_DOMAIN_TYPEHASH, keccak256("USD Coin"), keccak256("2"), block.chainid, USDC));
    }

    /// @dev The documented route, hashed here from the spacing the vault lists for `token`, so a purchase that goes
    ///      through proves the vault's poolRoute agrees.
    function _route(B20GiftVault target, address token) internal view returns (bytes32) {
        return keccak256(abi.encode(target.tickSpacingOf(token)));
    }

    /// @dev Built here from the documented formula rather than read from the vault, so a payment that goes through
    ///      proves both sides agree.
    function _nonce(B20GiftVault target, bytes32 terms, bytes32 route, B20GiftVault.Buy memory b)
        internal
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                keccak256("Moi.buy.v3"),
                block.chainid,
                address(target),
                terms,
                b.amountIn,
                b.minStockOut,
                route,
                b.deadline
            )
        );
    }

    function _terms(uint32 slots, address key) internal view returns (GiftEscrow.GiftTerms memory t) {
        t.token = stock;
        t.slots = slots;
        t.claimKey = key;
        t.expiry = uint64(block.timestamp) + LIFETIME;
    }

    /// @dev A complete, correctly signed order on `vault` with the payer as sender. `relayed` signs a USDC payment;
    ///      otherwise payment is empty and the payer must submit it.
    function _order(uint32 slots, uint256 amountIn, uint256 minStockOut, bool relayed)
        internal
        returns (Order memory o)
    {
        o.keyPk = _nextKey();
        o.t = _terms(slots, vm.addr(o.keyPk));
        o.note = hex"c0ffee";
        o.b = B20GiftVault.Buy({
            payer: payer,
            amountIn: amountIn,
            minStockOut: minStockOut,
            deadline: uint64(block.timestamp) + BUY_WINDOW
        });
        _signAll(o, vault, relayed);
    }

    function _personalOrder(bool relayed) internal returns (Order memory) {
        return _order(1, AMOUNT_IN, STOCK_OUT, relayed);
    }

    /// @dev Signs the key proof, the serverOk and, when `relayed`, the payment for `o` as it stands, on `target`.
    function _signAll(Order memory o, B20GiftVault target, bool relayed) internal view {
        o.keyProof = _sign(o.keyPk, target.keyProofDigest(o.b.payer));
        _signServerOk(o, target, APPROVER_PK);
        o.payment = relayed ? _payment(o, target, payerPk) : bytes("");
    }

    function _signServerOk(Order memory o, B20GiftVault target, uint256 signerPk) internal view {
        _signServerOkFor(o, target, signerPk, _route(target, o.t.token));
    }

    function _signServerOkFor(Order memory o, B20GiftVault target, uint256 signerPk, bytes32 route) internal view {
        bytes32 terms = target.termsHash(o.t, o.note);
        o.serverOk = _sign(
            signerPk, target.serverOkDigest(o.b.payer, terms, o.b.amountIn, o.b.minStockOut, route, o.b.deadline)
        );
    }

    function _payment(Order memory o, B20GiftVault target, uint256 signerPk) internal view returns (bytes memory) {
        bytes32 nonce = _nonce(target, target.termsHash(o.t, o.note), _route(target, o.t.token), o.b);
        bytes32 structHash = keccak256(
            abi.encode(RECEIVE_TYPEHASH, o.b.payer, address(target), o.b.amountIn, uint256(0), uint256(o.b.deadline), nonce)
        );
        return _sign(signerPk, keccak256(abi.encodePacked("\x19\x01", _usdcDomain(), structHash)));
    }

    function _submit(Order memory o, address from) internal returns (uint256 giftId) {
        vm.prank(from);
        giftId = vault.buyAndGift(o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk);
    }

    function _expectBuyRevert(Order memory o, address from, bytes memory err) internal {
        vm.expectRevert(err);
        vm.prank(from);
        vault.buyAndGift(o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk);
    }

    function _buyPersonal() internal returns (uint256 giftId, uint256 keyPk) {
        Order memory o = _personalOrder(false);
        giftId = _submit(o, payer);
        keyPk = o.keyPk;
    }

    function _buyDrop(uint32 slots) internal returns (uint256 giftId, uint256 keyPk) {
        Order memory o = _order(slots, AMOUNT_IN, STOCK_OUT, false);
        giftId = _submit(o, payer);
        keyPk = o.keyPk;
    }

    function _deadline() internal view returns (uint64) {
        return uint64(block.timestamp) + 5 minutes;
    }

    function _claimSigs(uint256 keyPk, uint256 giftId, address recipient, uint64 deadline)
        internal
        view
        returns (bytes memory keySig, bytes memory approval)
    {
        keySig = _sign(keyPk, vault.claimDigest(giftId, recipient));
        approval = _sign(APPROVER_PK, vault.approvalDigest(giftId, recipient, deadline, vault.approvalEpoch()));
    }

    function _claim(uint256 giftId, uint256 keyPk, address recipient) internal {
        uint64 deadline = _deadline();
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, recipient, deadline);
        vault.claim(giftId, recipient, keySig, approval, deadline);
    }

    function _expectClaimRevert(uint256 giftId, uint256 keyPk, address recipient, bytes memory err) internal {
        uint64 deadline = _deadline();
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, recipient, deadline);
        vm.expectRevert(err);
        vault.claim(giftId, recipient, keySig, approval, deadline);
    }

    function _setBlocked(address account, bool blocked) internal {
        address[] memory accounts = new address[](1);
        accounts[0] = account;
        vm.prank(issuer);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(blockList, blocked, accounts);
    }

    function _setStockTransfersPaused(bool paused) internal {
        IB20.PausableFeature[] memory features = new IB20.PausableFeature[](1);
        features[0] = IB20.PausableFeature.TRANSFER;
        vm.prank(issuer);
        if (paused) {
            IB20(stock).pause(features);
        } else {
            IB20(stock).unpause(features);
        }
    }

    function _state(uint256 giftId) internal view returns (GiftEscrow.State) {
        return vault.getGift(giftId).state;
    }

    function _routerAllowance() internal view returns (uint256) {
        return usdc.allowance(address(vault), ROUTER);
    }
}
