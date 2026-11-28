// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Shared setup for the B20GiftVault fork suites, on a copy of Base mainnet at the latest block. It deploys a fresh
// vault with the real USDC, Aero router and CL factory addresses, listing NVDAc, TSLAc and AAPLc at the tick
// spacing whose pool the real factory reports, and funds a throwaway payer with USDC by writing USDC's balance
// mapping (slot 9). Every contract and precompile called after that is live mainnet code. Run from
// chains/base/contracts with base-anvil v1.5.1's forge, the one build with Denim token rules:
//   FOUNDRY_PROFILE=denim base-forge test --fork-url https://mainnet.base.org --match-path "test/fork/v3/*" -vv
// It adds no behaviour of its own; what each suite does NOT cover is stated at the top of that suite.

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVault, IAeroCLFactory} from "../../../src/B20GiftVault.sol";

interface IUSDCState {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}

abstract contract B20GiftVaultForkSetup is Test {
    /// @dev Everything one buyAndGift call needs. keyPk is the claim key's private key.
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
    address internal constant NVDA = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant NVDA_POOL = 0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC;
    address internal constant TSLA = 0xb2000000000000000000001e800a7f5189430cD0;
    address internal constant TSLA_POOL = 0x7A33000372f3F028f074182CCb9d16cBEEfBF920;
    address internal constant AAPL = 0xb200000000000000000000C2e324d24d7eEcd1fb;
    address internal constant AAPL_POOL = 0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6;
    /// @dev Every launch stock's pool uses 10 (chains/base/core/src/stocks.ts); setUp checks the factory agrees.
    int24 internal constant TICK_SPACING = 10;
    /// @dev The block list every Coinbase stock uses for its sender, receiver and executor rules, and its admin.
    uint64 internal constant BLOCKLIST = 5;
    address internal constant POLICY_ADMIN = 0xEC0F05C174e54FBf0Fe16ad930a8AFEbCe612812;
    uint256 internal constant USDC_BALANCE_SLOT = 9;
    /// @dev 30 June 2027 23:59:59 UTC, the decided service end.
    uint64 internal constant SERVICE_END = 1_814_399_999;
    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant STRANGER_PK = 0xBAD;
    uint256 internal constant FIRST_KEY_PK = 0xC1A1;
    uint256 internal constant FUNDING = 1_000e6;
    uint256 internal constant AMOUNT_IN = 5e6;
    uint64 internal constant LIFETIME = 7 days;
    uint64 internal constant BUY_WINDOW = 5 minutes;
    /// @dev Moi's Builder Code: "bc_p21amm1z", its length 11, schema 0, then the ERC-8021 marker.
    bytes internal constant BUILDER_SUFFIX = hex"62635f703231616d6d317a0b0080218021802180218021802180218021";
    bytes16 internal constant ERC8021_MARKER = bytes16(hex"80218021802180218021802180218021");
    bytes32 internal constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    IERC20 internal usdc = IERC20(USDC);
    B20GiftVault internal vault;
    address internal owner;
    address internal approver;
    address internal payer;
    uint256 internal payerPk;
    address internal relayer;
    address internal stranger;
    address internal friend;
    uint256 private _keyCount;

    function setUp() public virtual {
        assertEq(block.chainid, 8453, "run with --fork-url pointing at Base mainnet");
        assertEq(IUSDCState(USDC).DOMAIN_SEPARATOR(), _usdcDomain());
        assertEq(StdPrecompiles.POLICY_REGISTRY.policyAdmin(BLOCKLIST), POLICY_ADMIN);

        address[3] memory pools = [NVDA_POOL, TSLA_POOL, AAPL_POOL];
        address[] memory tokens = new address[](3);
        (tokens[0], tokens[1], tokens[2]) = (NVDA, TSLA, AAPL);
        int24[] memory spacings = new int24[](3);
        for (uint256 i = 0; i < 3; ++i) {
            spacings[i] = TICK_SPACING;
            assertEq(IAeroCLFactory(CL_FACTORY).getPool(USDC, tokens[i], TICK_SPACING), pools[i]);
            assertEq(IB20(tokens[i]).policyId(B20Constants.TRANSFER_SENDER_POLICY), BLOCKLIST);
            assertEq(IB20(tokens[i]).policyId(B20Constants.TRANSFER_RECEIVER_POLICY), BLOCKLIST);
            assertEq(IB20(tokens[i]).policyId(B20Constants.TRANSFER_EXECUTOR_POLICY), BLOCKLIST);
        }

        owner = makeAddr("moi-v3-fork-owner");
        approver = vm.addr(APPROVER_PK);
        (payer, payerPk) = makeAddrAndKey("moi-v3-fork-payer");
        relayer = makeAddr("moi-v3-fork-relayer");
        stranger = makeAddr("moi-v3-fork-stranger");
        friend = makeAddr("moi-v3-fork-friend");
        assertEq(payer.code.length, 0);

        // The vault reads each pool from the real factory itself, so these events prove it found the pinned ones.
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        for (uint256 i = 0; i < 3; ++i) {
            vm.expectEmit(predicted);
            emit B20GiftVault.PoolListed(tokens[i], TICK_SPACING, pools[i]);
        }
        vault = new B20GiftVault(owner, approver, SERVICE_END, tokens, spacings);
        for (uint256 i = 0; i < 3; ++i) {
            assertTrue(vault.isListed(tokens[i]));
            assertEq(vault.tickSpacingOf(tokens[i]), TICK_SPACING);
        }
        _fundUsdc(payer, FUNDING);
    }

    function _fundUsdc(address account, uint256 amount) internal {
        vm.store(USDC, keccak256(abi.encode(account, USDC_BALANCE_SLOT)), bytes32(amount));
        assertEq(usdc.balanceOf(account), amount);
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev USDC's domain built from the stated name, version, chain and address, not read from the token.
    function _usdcDomain() internal pure returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("USD Coin"), keccak256("2"), uint256(8453), USDC));
    }

    /// @dev A gift of `slots` in `token` paid by `from`, with its key proof and serverOk signed and payment empty.
    function _order(address token, uint32 slots, address from, uint256 amountIn, uint256 minStockOut)
        internal
        returns (Order memory o)
    {
        o.keyPk = FIRST_KEY_PK + _keyCount++;
        o.t = GiftEscrow.GiftTerms({
            token: token,
            slots: slots,
            opensAt: 0,
            expiry: uint64(block.timestamp) + LIFETIME,
            gateToken: address(0),
            gateMin: 0,
            claimKey: vm.addr(o.keyPk)
        });
        o.note = bytes("for you");
        o.b = B20GiftVault.Buy({
            payer: from, amountIn: amountIn, minStockOut: minStockOut, deadline: uint64(block.timestamp) + BUY_WINDOW
        });
        o.keyProof = _sign(o.keyPk, vault.keyProofDigest(from));
        _signServerOk(o, APPROVER_PK);
    }

    function _signServerOk(Order memory o, uint256 signerPk) internal view {
        bytes32 terms = vault.termsHash(o.t, o.note);
        o.serverOk = _sign(
            signerPk, vault.serverOkDigest(o.b.payer, terms, o.b.amountIn, o.b.minStockOut, _route(o), o.b.deadline)
        );
    }

    /// @dev The documented route, hashed here from the spacing the vault lists for the order's token.
    function _route(Order memory o) internal view returns (bytes32) {
        return keccak256(abi.encode(vault.tickSpacingOf(o.t.token)));
    }

    /// @dev Built here from the documented formula rather than read from the vault, so a payment that goes through
    ///      proves the vault, USDC and this formula agree.
    function _buyNonce(Order memory o) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("Moi.buy.v3"),
                block.chainid,
                address(vault),
                vault.termsHash(o.t, o.note),
                o.b.amountIn,
                o.b.minStockOut,
                _route(o),
                o.b.deadline
            )
        );
    }

    /// @dev The digest USDC checks for ReceiveWithAuthorization(payer, vault, amountIn, 0, deadline, buy nonce).
    function _usdcDigest(Order memory o) internal view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                RECEIVE_TYPEHASH,
                o.b.payer,
                address(vault),
                o.b.amountIn,
                uint256(0),
                uint256(o.b.deadline),
                _buyNonce(o)
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", _usdcDomain(), structHash));
    }

    function _signPayment(Order memory o, uint256 signerPk) internal view {
        o.payment = _sign(signerPk, _usdcDigest(o));
    }

    function _buyCall(Order memory o) internal pure returns (bytes memory) {
        return abi.encodeCall(B20GiftVault.buyAndGift, (o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk));
    }

    function _submit(Order memory o, address from) internal returns (uint256 giftId) {
        vm.prank(from, from);
        giftId = vault.buyAndGift(o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk);
    }

    function _expectBuyRevert(Order memory o, address from, bytes memory err) internal {
        vm.expectRevert(err);
        vm.prank(from, from);
        vault.buyAndGift(o.t, o.note, o.keyProof, o.b, o.payment, o.serverOk);
    }

    /// @dev The allowance path: the payer approves exactly amountIn and submits the purchase itself.
    function _approveAndSubmit(Order memory o) internal returns (uint256 giftId) {
        vm.prank(o.b.payer);
        assertTrue(usdc.approve(address(vault), o.b.amountIn));
        giftId = _submit(o, o.b.payer);
    }

    /// @dev A relayed purchase of `slots` in `token` by the payer. The minimum of 1 is for tests about what
    ///      happens after the purchase, not about slippage.
    function _buyRelayed(address token, uint32 slots) internal returns (uint256 giftId, uint256 keyPk) {
        Order memory o = _order(token, slots, payer, AMOUNT_IN, 1);
        _signPayment(o, payerPk);
        giftId = _submit(o, relayer);
        keyPk = o.keyPk;
    }

    /// @dev What the vault measures arriving for `amountIn` right now: one real purchase, then the fork is put back.
    function _poolOut(address token, uint256 amountIn) internal returns (uint256 out) {
        uint256 snapshot = vm.snapshotState();
        uint256 before = IERC20(token).balanceOf(address(vault));
        _approveAndSubmit(_order(token, 1, payer, amountIn, 1));
        out = IERC20(token).balanceOf(address(vault)) - before;
        assertTrue(vm.revertToState(snapshot));
    }

    /// @dev One percent under the pool's output, the kind of minimum a quote would set.
    function _minOut(uint256 poolOut) internal pure returns (uint256) {
        return poolOut - poolOut / 100;
    }

    /// @dev A fresh vault holds nothing else, so its whole stock balance must be what this gift is owed.
    function _assertBought(Order memory o, uint256 giftId, uint256 received, uint256 payerUsdcBefore) internal view {
        GiftEscrow.Gift memory gift = vault.getGift(giftId);
        uint256 perSlot = received / o.t.slots;
        assertEq(gift.sender, o.b.payer);
        assertEq(gift.token, o.t.token);
        assertEq(gift.amountPerSlot, perSlot);
        assertEq(uint8(gift.state), uint8(GiftEscrow.State.Open));
        assertEq(vault.liabilities(o.t.token), perSlot * o.t.slots);
        assertEq(IERC20(o.t.token).balanceOf(address(vault)), perSlot * o.t.slots);
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertEq(usdc.allowance(address(vault), ROUTER), 0);
        assertEq(usdc.balanceOf(o.b.payer), payerUsdcBefore - o.b.amountIn);
    }

    function _claimSigs(uint256 keyPk, uint256 giftId, address recipient, uint64 deadline)
        internal
        view
        returns (bytes memory keySig, bytes memory approval)
    {
        keySig = _sign(keyPk, vault.claimDigest(giftId, recipient));
        approval = _sign(APPROVER_PK, vault.approvalDigest(giftId, recipient, deadline, vault.approvalEpoch()));
    }

    /// @dev Submitted by the relayer, as Moi's server does.
    function _claim(uint256 giftId, uint256 keyPk, address recipient) internal {
        uint64 deadline = uint64(block.timestamp) + 5 minutes;
        (bytes memory keySig, bytes memory approval) = _claimSigs(keyPk, giftId, recipient, deadline);
        vm.prank(relayer, relayer);
        vault.claim(giftId, recipient, keySig, approval, deadline);
    }

    /// @dev The real token's own events for a payout of `amount` to `to` carrying `giftId` as the memo.
    function _expectPayout(address token, address to, uint256 amount, uint256 giftId) internal {
        vm.expectEmit(token);
        emit IB20.Transfer(address(vault), to, amount);
        vm.expectEmit(token);
        emit IB20.Memo(address(vault), bytes32(giftId));
    }

    /// @dev Adds or removes `account` on the real block list 5 as its real admin.
    function _setBlocked(address account, bool blocked) internal {
        address[] memory accounts = new address[](1);
        accounts[0] = account;
        vm.prank(POLICY_ADMIN);
        StdPrecompiles.POLICY_REGISTRY.updateBlocklist(BLOCKLIST, blocked, accounts);
        assertEq(StdPrecompiles.POLICY_REGISTRY.isAuthorized(BLOCKLIST, account), !blocked);
    }

    function _last16(bytes memory data) internal pure returns (bytes16 tail) {
        bytes memory last = new bytes(16);
        for (uint256 i = 0; i < 16; ++i) {
            last[i] = data[data.length - 16 + i];
        }
        tail = bytes16(last);
    }
}
