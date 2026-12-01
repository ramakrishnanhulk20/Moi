// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// BStockGiftVault on a fork of the latest BNB Chain block, against real state: real BSC-USD, Binance's real trading
// contract (and hostile code etched at its address), real Permit2, and the nine real bStocks with their live
// compliance and pause contracts. A fresh vault is deployed in the fork listing all nine. Purchases run real
// trading call data that chains/bnb/contracts/script/run-fork.mjs passes in as MOI_V3_ROUTES. Without it the whole
// suite is skipped in setUp, before any fork, with a message naming that script, so no run of this suite can pass
// with the real trade left out; a MOI_V3_ROUTES that is set but does not decode fails setUp instead. The issuer's
// blocklist and pause accounts, checked with hasRole in setUp, are impersonated in the fork only. Nothing here signs
// or sends a mainnet transaction.
// Run from the repo root: node chains/bnb/contracts/script/run-fork.mjs (gets call data, forks, runs).
// Does NOT cover: live wallet apps (MetaMask, OKX, Binance Wallet) building or signing these messages, since the
// EIP-7702 tests sign with a fresh key delegated to each vendor's live delegate, as a wallet signs typed data; any
// trading route other than the ones passed in (run-fork.mjs records which, and when only gift 15's NVDAB route is
// available every other stock and amount is unproven here); RFQ routes, which settle outside the transaction; Moi's
// server deciding what to approve; a forced transfer by the issuer, which today's bStock code cannot do (the unit
// suite proves the vault's check with a stand-in); and anything on the live chain beyond the fork block, such as a
// real beacon upgrade (one test makes a hostile one in the fork only, signed by the beacon owner's impersonated
// key), a new compliance contract, new trading contract code or a new delegate version. Gas figures are
// execution inside the call, measured with every touched account cold; add the 21,000 base and the call data for
// a whole transaction.

import {Test, console} from "forge-std/Test.sol";
import {Vm, VmSafe} from "forge-std/Vm.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {BStockGiftVault, IPermit2} from "../../../src/BStockGiftVault.sol";
import {HostileTrader, LookalikeStock, SmartWallet} from "../../v3/StandIns.sol";

/// @dev The parts of Binance's bStock Compliance contract these tests drive.
interface IRealCompliance {
    error UserBlocked();

    function addToBlocklist(address token, address[] calldata addresses) external;
    function removeFromBlocklist(address token, address[] calldata addresses) external;
    function blockedAddresses(address token, address user) external view returns (bool);
}

/// @dev The parts of Binance's bStock PauseManager these tests drive.
interface IRealPauseManager {
    function pauseToken(address token) external;
    function unpauseToken(address token) external;
    function isTokenPaused(address token) external view returns (bool);
}

/// @dev The SecuritiesToken views and pause error these tests read.
interface IRealBStock {
    error TokenPaused();

    function compliance() external view returns (address);
    function pauseManager() external view returns (address);
}

/// @dev Real Permit2's domain, its nonce bitmap and the errors its signature transfer reverts with.
interface IRealPermit2 {
    error InvalidNonce();
    error InvalidSigner();
    error InvalidContractSignature();
    error SignatureExpired(uint256 signatureDeadline);

    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function nonceBitmap(address owner, uint256 wordPosition) external view returns (uint256);
}

/// @dev Binance's bStock beacon, the one contract every bStock proxy asks for the code it runs. Its address is part
///      of the proxy code, so it is part of the pinned code hash.
interface IBStockBeacon {
    function implementation() external view returns (address);
    function owner() external view returns (address);
    function upgradeTo(address newImplementation) external;
}

/// @dev Code a beacon upgrade could point every bStock at. It runs the real SecuritiesToken code for every call,
///      except that `token`'s balanceOf(`watched`) reverts while `watched` holds exactly `rest` BSC-USD: a
///      lookalike that breaks only at rest, arriving the only way a token with the pinned code can become one.
contract RestingBStockLogic {
    address private constant USDT = 0x55d398326f99059fF775485246999027B3197955;

    address private immutable _logic;
    address private immutable _token;
    address private immutable _watched;
    uint256 private immutable _rest;

    error AtRest();

    constructor(address logic, address token, address watched, uint256 rest) {
        _logic = logic;
        _token = token;
        _watched = watched;
        _rest = rest;
    }

    fallback() external {
        if (
            address(this) == _token && msg.sig == IERC20.balanceOf.selector && msg.data.length >= 36
                && abi.decode(msg.data[4:], (address)) == _watched && IERC20(USDT).balanceOf(_watched) == _rest
        ) revert AtRest();
        address logic = _logic;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), logic, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

contract BStockGiftVaultForkTest is Test {
    /// @dev One trading call as run-fork.mjs passes it in. `minOut` is the least stock the payer accepts.
    struct Route {
        string source;
        string symbol;
        address stock;
        uint256 amountIn;
        uint256 minOut;
        bytes data;
    }

    struct Purchase {
        GiftEscrow.GiftTerms t;
        bytes note;
        bytes keyProof;
        BStockGiftVault.Buy b;
        bytes route;
        bytes payment;
        bytes serverOk;
        uint256 keyPk;
    }

    address internal constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant TRADER = 0xB44446b0c8E56988c34f7Ff73Ae904982b5FdDA5;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address internal constant AAPLB = 0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A;
    address internal constant NVDAB = 0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436;
    address internal constant TSLAB = 0x5b1910eAaD6450E50f816082Aa078C41F10C292f;
    address internal constant MSFTB = 0x80106cb3EAD06659A5ad19DF39D9b4733863B9b0;
    address internal constant AMZNB = 0x1a4b499833A79A09ad7Cf1D42D7DacF71e92eb00;
    address internal constant GOOGLB = 0x3F53De71c126BdaBAe20f9cD64848d317f6C3238;
    address internal constant METAB = 0x7425889FE94F9d693E8daefE88BCCed6AcFEf4c0;
    address internal constant SPYB = 0x7138b48df7D98D7e3cc221BfE7192D0a178182D8;
    address internal constant QQQB = 0x205812CdBed920aFf76C6580abD681a46D11efc7;
    address internal constant COMPLIANCE = 0x53dBa7AaBDe774787A1F57236B235567dA8e14F4;
    address internal constant PAUSE_MANAGER = 0x9fc74Be63f3589485B2423984a7a0557e0CF700a;
    /// @dev The runtime code hash of the one bStock beacon proxy, the pin the mainnet deploy passes.
    bytes32 internal constant BSTOCK_PROXY_CODEHASH =
        0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9;
    /// @dev The beacon named inside that proxy code, read from NVDAB's code on 2026-11-28.
    address internal constant BSTOCK_BEACON = 0x156D6dce9a4f6139a3406F1f021F1A4880De93a3;
    /// @dev Holds OPS_ROLE on Compliance, the role allowed to edit the blocklist.
    address internal constant BLOCKLIST_OPS = 0xA4E4975433038361eDc07D726022cb29A6aABC3e;
    /// @dev Holds OPS_ROLE on PauseManager, the role allowed to pause a token.
    address internal constant PAUSE_OPS = 0x6A8ba4A89E6877Be3170a559C4Cec29A4cF77F46;
    bytes32 internal constant OPS_ROLE = keccak256("OPS_ROLE");
    /// @dev MetaMask's EIP-7702 delegate contract on BNB Chain.
    address internal constant METAMASK_DELEGATE = 0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B;
    /// @dev OKX's EIP-7702 delegator contract on BNB Chain. Moi's owner wallet on BNB Chain is delegated to it today.
    address internal constant OKX_DELEGATOR = 0xe40ccB2D94975c51bff0C004eFDfd9B3a5796fA4;
    bytes4 internal constant TRADE_SELECTOR = 0xad43f73d;
    bytes32 internal constant TOKEN_PERMISSIONS_TYPEHASH = keccak256("TokenPermissions(address token,uint256 amount)");
    /// @dev Fresh keys only: a well-known test key is already delegated by a stranger on BSC mainnet, and Permit2
    ///      judges a signer with code by EIP-1271 instead of by its signature.
    uint256 internal constant APPROVER_PK = uint256(keccak256("moi v3 fork approver 2026-11-28"));
    uint64 internal constant LIFETIME = 7 days;
    uint256 internal constant HELD = 0.01e18;
    uint256 internal constant STRAY_USDT = 5e18;
    uint256 internal constant PAYER_USDT = 200e18;
    uint256 internal constant HOSTILE_IN = 1e18;
    uint256 internal constant HOSTILE_OUT = 0.006e18;

    BStockGiftVault internal vault;
    IERC20 internal usdt = IERC20(USDT);
    HostileTrader internal trader = HostileTrader(TRADER);
    Route[] internal _routes;

    address internal owner = makeAddr("moi v3 fork owner");
    address internal holder = makeAddr("moi v3 fork holder");
    address internal relayer = makeAddr("moi v3 fork relayer");
    address internal friend = makeAddr("moi v3 fork friend");
    address internal stranger = makeAddr("moi v3 fork stranger");
    address internal payer;
    uint256 internal payerPk;

    uint256 internal heldNvda;
    uint256 internal heldNvdaKey;
    uint256 internal heldTsla;
    uint256 internal heldAapl;
    uint256 private _keyCount;

    function setUp() public {
        // Read as text first, so only an unset or empty value skips; anything else must decode in _loadRoutes.
        if (bytes(vm.envOr("MOI_V3_ROUTES", string(""))).length == 0) {
            vm.skip(
                true,
                "MOI_V3_ROUTES is not set: run node script/run-fork.mjs in chains/bnb/contracts, or node chains/bnb/contracts/script/run-fork.mjs from the repo root"
            );
        }
        if (block.chainid != 56) vm.createSelectFork("bsc");
        assertEq(block.chainid, 56);
        address[] memory nine = _nine();
        for (uint256 i = 0; i < nine.length; ++i) {
            assertEq(IRealBStock(nine[i]).compliance(), COMPLIANCE, "every bStock uses the one compliance contract");
            assertEq(IRealBStock(nine[i]).pauseManager(), PAUSE_MANAGER, "every bStock uses the one pause contract");
            assertFalse(IRealPauseManager(PAUSE_MANAGER).isTokenPaused(nine[i]), "no bStock is paused at the fork");
        }
        assertTrue(IAccessControl(COMPLIANCE).hasRole(OPS_ROLE, BLOCKLIST_OPS));
        assertTrue(IAccessControl(PAUSE_MANAGER).hasRole(OPS_ROLE, PAUSE_OPS));
        assertGt(TRADER.code.length, 0, "the trading contract is live");
        assertGt(PERMIT2.code.length, 0, "Permit2 is live");

        (payer, payerPk) = makeAddrAndKey("moi v3 fork payer 2026-11-28");
        assertEq(payer.code.length, 0, "the payer is a plain key");
        vault = new BStockGiftVault(
            owner, vm.addr(APPROVER_PK), uint64(block.timestamp + 180 days), BSTOCK_PROXY_CODEHASH, nine
        );
        _loadRoutes();

        deal(USDT, payer, PAYER_USDT);
        deal(USDT, address(vault), STRAY_USDT);
        heldNvdaKey = _nextKey();
        heldNvda = _hold(NVDAB, HELD, heldNvdaKey, LIFETIME);
        heldTsla = _hold(TSLAB, HELD, _nextKey(), LIFETIME);
        heldAapl = _hold(AAPLB, HELD, _nextKey(), LIFETIME);
    }

    // Setup helpers

    function _nine() internal pure returns (address[] memory list) {
        list = new address[](9);
        list[0] = AAPLB;
        list[1] = NVDAB;
        list[2] = TSLAB;
        list[3] = MSFTB;
        list[4] = AMZNB;
        list[5] = GOOGLB;
        list[6] = METAB;
        list[7] = SPYB;
        list[8] = QQQB;
    }

    function _loadRoutes() internal {
        bytes memory raw = vm.envOr("MOI_V3_ROUTES", bytes(""));
        require(raw.length != 0, "MOI_V3_ROUTES holds no bytes: run node chains/bnb/contracts/script/run-fork.mjs");
        Route[] memory list = abi.decode(raw, (Route[]));
        require(list.length != 0, "MOI_V3_ROUTES holds no route: run node chains/bnb/contracts/script/run-fork.mjs");
        for (uint256 i = 0; i < list.length; ++i) {
            assertTrue(vault.isListed(list[i].stock), "a route buys a stock the vault lists");
            assertEq(bytes4(list[i].data), TRADE_SELECTOR, "a route calls the one trading function");
            _routes.push(list[i]);
        }
    }

    function _route() internal view returns (Route memory) {
        return _routes[0];
    }

    function _nextKey() internal returns (uint256) {
        return uint256(keccak256(abi.encode("moi v3 fork claim key", _keyCount++)));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _terms(address token, uint32 slots, uint256 keyPk) internal view returns (GiftEscrow.GiftTerms memory t) {
        t.token = token;
        t.slots = slots;
        t.expiry = uint64(block.timestamp) + LIFETIME;
        t.claimKey = vm.addr(keyPk);
    }

    /// @dev A gift from `holder` in stock it already holds, the "other gifts" every purchase must leave alone.
    function _hold(address token, uint256 amount, uint256 keyPk, uint64 lifetime) internal returns (uint256 giftId) {
        giftId = _giftFrom(holder, token, 1, amount, keyPk, lifetime);
    }

    /// @dev A gift of `slots` slots of `amountPerSlot` from `from`, in stock dealt to it first.
    function _giftFrom(address from, address token, uint32 slots, uint256 amountPerSlot, uint256 keyPk, uint64 lifetime)
        internal
        returns (uint256 giftId)
    {
        uint256 total = uint256(slots) * amountPerSlot;
        deal(token, from, total);
        GiftEscrow.GiftTerms memory t = _terms(token, slots, keyPk);
        t.expiry = uint64(block.timestamp) + lifetime;
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(from));
        vm.startPrank(from);
        IERC20(token).approve(address(vault), total);
        giftId = vault.createGift(t, "", proof, amountPerSlot);
        vm.stopPrank();
    }

    function _purchase(Route memory r, uint32 slots) internal returns (Purchase memory p) {
        p.keyPk = _nextKey();
        p.t = _terms(r.stock, slots, p.keyPk);
        p.note = "moi v3 fork";
        p.b = BStockGiftVault.Buy({
            payer: payer,
            amountIn: r.amountIn,
            minStockOut: r.minOut,
            deadline: uint64(block.timestamp) + 5 minutes
        });
        p.route = r.data;
        _seal(p);
    }

    function _seal(Purchase memory p) internal view {
        p.keyProof = _sign(p.keyPk, vault.keyProofDigest(p.b.payer));
        p.serverOk = _serverOk(p);
    }

    function _serverOk(Purchase memory p) internal view returns (bytes memory) {
        bytes32 terms = vault.termsHash(p.t, p.note);
        return _sign(
            APPROVER_PK,
            vault.serverOkDigest(p.b.payer, terms, p.b.amountIn, p.b.minStockOut, keccak256(p.route), p.b.deadline)
        );
    }

    function _approveVault(uint256 amount) internal {
        vm.prank(payer);
        usdt.approve(address(vault), amount);
    }

    /// @dev Nothing but the prank comes before the vault call, so a vm.expectRevert placed before this applies to it.
    function _send(Purchase memory p, address caller) internal returns (uint256 giftId) {
        vm.prank(caller, caller);
        giftId = vault.buyAndGift(p.t, p.note, p.keyProof, p.b, p.route, p.payment, p.serverOk);
    }

    function _buy(Purchase memory p) internal returns (uint256 giftId) {
        _approveVault(p.b.amountIn);
        giftId = _send(p, payer);
    }

    function _buyCall(Purchase memory p) internal view returns (bytes memory) {
        return abi.encodeCall(vault.buyAndGift, (p.t, p.note, p.keyProof, p.b, p.route, p.payment, p.serverOk));
    }

    function _witness(Purchase memory p) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                vault.MOI_BUY_TYPEHASH(), vault.termsHash(p.t, p.note), p.b.minStockOut, keccak256(p.route), p.b.deadline
            )
        );
    }

    /// @dev The Permit2 signature by key `pk` over this purchase as it stands, with the vault as spender.
    function _permitSignatureBy(uint256 pk, Purchase memory p, uint256 nonce) internal view returns (bytes memory) {
        bytes32 typeHash = keccak256(
            abi.encodePacked(
                "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,",
                vault.WITNESS_TYPE_STRING()
            )
        );
        bytes32 permitted = keccak256(abi.encode(TOKEN_PERMISSIONS_TYPEHASH, USDT, p.b.amountIn));
        bytes32 structHash =
            keccak256(abi.encode(typeHash, permitted, address(vault), nonce, uint256(p.b.deadline), _witness(p)));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", IRealPermit2(PERMIT2).DOMAIN_SEPARATOR(), structHash));
        return _sign(pk, digest);
    }

    function _signPayment(Purchase memory p, uint256 nonce) internal view {
        p.payment = abi.encode(nonce, _permitSignatureBy(payerPk, p, nonce));
    }

    function _nonceUsed(uint256 nonce) internal view returns (bool) {
        return _nonceUsedBy(payer, nonce);
    }

    function _nonceUsedBy(address owner_, uint256 nonce) internal view returns (bool) {
        return IRealPermit2(PERMIT2).nonceBitmap(owner_, nonce >> 8) & (uint256(1) << (nonce & 0xff)) != 0;
    }

    function _claimArgs(uint256 giftId, uint256 keyPk, address recipient)
        internal
        view
        returns (bytes memory keySig, bytes memory approval, uint64 deadline)
    {
        deadline = uint64(block.timestamp) + 5 minutes;
        keySig = _sign(keyPk, vault.claimDigest(giftId, recipient));
        approval = _sign(APPROVER_PK, vault.approvalDigest(giftId, recipient, deadline, vault.approvalEpoch()));
    }

    function _claimCall(uint256 giftId, uint256 keyPk, address recipient) internal view returns (bytes memory) {
        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, keyPk, recipient);
        return abi.encodeCall(vault.claim, (giftId, recipient, keySig, approval, deadline));
    }

    function _claim(uint256 giftId, uint256 keyPk, address recipient) internal {
        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(giftId, keyPk, recipient);
        vm.prank(relayer, relayer);
        vault.claim(giftId, recipient, keySig, approval, deadline);
    }

    function _state(uint256 giftId) internal view returns (GiftEscrow.State) {
        return vault.getGift(giftId).state;
    }

    function _setBlocked(address token, address who, bool blocked) internal {
        address[] memory list = new address[](1);
        list[0] = who;
        vm.prank(BLOCKLIST_OPS);
        if (blocked) IRealCompliance(COMPLIANCE).addToBlocklist(token, list);
        else IRealCompliance(COMPLIANCE).removeFromBlocklist(token, list);
        assertEq(IRealCompliance(COMPLIANCE).blockedAddresses(token, who), blocked);
    }

    function _setPaused(address token, bool paused) internal {
        vm.prank(PAUSE_OPS);
        if (paused) IRealPauseManager(PAUSE_MANAGER).pauseToken(token);
        else IRealPauseManager(PAUSE_MANAGER).unpauseToken(token);
        assertEq(IRealPauseManager(PAUSE_MANAGER).isTokenPaused(token), paused);
    }

    /// @dev The gifts made in setUp, the stray USDT, and every allowance the vault could have left behind.
    function _assertOthersSafe() internal view {
        assertEq(uint8(_state(heldNvda)), uint8(GiftEscrow.State.Open), "the other NVDAB gift is still open");
        assertEq(uint8(_state(heldTsla)), uint8(GiftEscrow.State.Open), "the TSLAB gift is still open");
        assertEq(uint8(_state(heldAapl)), uint8(GiftEscrow.State.Open), "the AAPLB gift is still open");
        assertEq(IERC20(TSLAB).balanceOf(address(vault)), HELD, "TSLAB untouched");
        assertEq(IERC20(AAPLB).balanceOf(address(vault)), HELD, "AAPLB untouched");
        address[] memory nine = _nine();
        for (uint256 i = 0; i < nine.length; ++i) {
            IERC20 token = IERC20(nine[i]);
            assertGe(token.balanceOf(address(vault)), vault.liabilities(nine[i]), "every stock covers what it owes");
            assertEq(token.allowance(address(vault), TRADER), 0, "no stock allowance to the trading contract");
        }
        assertEq(usdt.balanceOf(address(vault)), STRAY_USDT, "the stray USDT stays put");
        assertEq(usdt.allowance(address(vault), TRADER), 0, "no USDT allowance left to the trading contract");
        assertEq(usdt.allowance(address(vault), PERMIT2), 0, "no USDT allowance to Permit2");
    }

    // (a) The allowance path with real call data

    /// @dev V3-C3, C14, C18, C19, C20: every route passed in buys through the real trading contract, the vault
    ///      records exactly what arrived, the payer pays exactly amountIn, and a relayed claim pays the recipient.
    function test_a_allowancePath_realTradeArrivesAndAClaimPays() public {
        console.log("fork block %d, time %d", block.number, block.timestamp);
        for (uint256 i = 0; i < _routes.length; ++i) {
            Route memory r = _routes[i];
            Purchase memory p = _purchase(r, 1);
            uint256 payerUsdt = usdt.balanceOf(payer);
            uint256 vaultStock = IERC20(r.stock).balanceOf(address(vault));

            uint256 giftId = _buy(p);

            uint256 received = IERC20(r.stock).balanceOf(address(vault)) - vaultStock;
            GiftEscrow.Gift memory g = vault.getGift(giftId);
            assertGe(received, r.minOut, "at least the minimum arrived");
            assertEq(g.amountPerSlot, received, "the gift is what the vault measured");
            assertEq(g.sender, payer);
            assertEq(usdt.balanceOf(payer), payerUsdt - r.amountIn, "the payer paid exactly amountIn");
            assertEq(usdt.allowance(payer, address(vault)), 0, "the payer's exact approval was used up");
            _assertOthersSafe();
            console.log("route %s, %s: %d raw stock", r.source, r.symbol, received);

            address recipient = makeAddr(string.concat("moi v3 fork recipient ", vm.toString(i)));
            _claim(giftId, p.keyPk, recipient);
            assertEq(IERC20(r.stock).balanceOf(recipient), received, "the claim paid the recipient");
            assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Claimed));
        }
    }

    /// @dev V3-C14: the payer's standing approval to the vault can be spent only by the payer's own call.
    function test_a_C14_payersApprovalUsableOnlyByThePayer() public {
        Purchase memory p = _purchase(_route(), 1);
        _approveVault(p.b.amountIn);
        uint256 payerUsdt = usdt.balanceOf(payer);
        vm.expectRevert(BStockGiftVault.PayerNotCaller.selector);
        _send(p, relayer);
        assertEq(usdt.balanceOf(payer), payerUsdt);
        assertEq(usdt.allowance(payer, address(vault)), p.b.amountIn, "the approval is still the payer's");
        _assertOthersSafe();
    }

    /// @dev V3-C20: the vault's own minimum binds even where it is above the trading contract's.
    function test_a_C20_vaultMinimumAboveWhatArrivesRefusesTheRealTrade() public {
        Purchase memory p = _purchase(_route(), 1);
        uint256 snapshot = vm.snapshotState();
        uint256 received = vault.getGift(_buy(p)).amountPerSlot;
        vm.revertToState(snapshot);

        p.b.minStockOut = received + 1;
        _seal(p);
        _approveVault(p.b.amountIn);
        uint256 payerUsdt = usdt.balanceOf(payer);
        vm.expectRevert(BStockGiftVault.StockShort.selector);
        _send(p, payer);
        assertEq(usdt.balanceOf(payer), payerUsdt);
        _assertOthersSafe();
    }

    // (b) The relayed path through real Permit2

    /// @dev V3-C14, C16, C85: one approval to Permit2, then the payer only signs. The relayer submits and pays
    ///      nothing; real Permit2 pulls exactly amountIn from the signer. Without serverOk, or with a key proof bound
    ///      to the relayer, it is refused.
    function test_b_relayedPath_realPermit2PullsOnTheSignature() public {
        Purchase memory p = _purchase(_route(), 1);
        vm.prank(payer);
        usdt.approve(PERMIT2, p.b.amountIn);
        _signPayment(p, 11);
        uint256 payerUsdt = usdt.balanceOf(payer);

        bytes memory serverOk = p.serverOk;
        p.serverOk = "";
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, relayer);
        p.serverOk = serverOk;
        bytes memory keyProof = p.keyProof;
        p.keyProof = _sign(p.keyPk, vault.keyProofDigest(relayer));
        vm.expectRevert(GiftEscrow.BadKeyProof.selector);
        _send(p, relayer);
        p.keyProof = keyProof;
        assertFalse(_nonceUsed(11));

        uint256 giftId = _send(p, relayer);
        assertEq(vault.getGift(giftId).sender, payer, "the signer, not the relayer, is the sender");
        assertEq(usdt.balanceOf(payer), payerUsdt - p.b.amountIn, "real Permit2 pulled exactly amountIn");
        assertEq(usdt.balanceOf(relayer), 0, "the relayer paid nothing");
        assertEq(usdt.allowance(payer, PERMIT2), 0, "the one exact approval was used up");
        assertTrue(_nonceUsed(11), "real Permit2 spent the nonce");
        assertGe(vault.getGift(giftId).amountPerSlot, p.b.minStockOut);
        _assertOthersSafe();
    }

    /// @dev V3-C16, C17: the payer's signature binds the router bytes and the minimum. Changed bytes under the
    ///      original serverOk are refused by the vault; even with a serverOk signed over the change, real Permit2
    ///      refuses the payer's signature. The untouched purchase then goes through.
    function test_b_relayedPath_changedBytesOrMinimumRefusedByRealPermit2() public {
        Purchase memory p = _purchase(_route(), 1);
        vm.prank(payer);
        usdt.approve(PERMIT2, p.b.amountIn);
        _signPayment(p, 21);
        uint256 payerUsdt = usdt.balanceOf(payer);
        bytes memory signedRoute = p.route;
        bytes memory signedServerOk = p.serverOk;

        p.route = bytes.concat(signedRoute);
        p.route[p.route.length - 1] = bytes1(uint8(p.route[p.route.length - 1]) ^ 0x01);
        vm.expectRevert(GiftEscrow.BadServerOk.selector);
        _send(p, relayer);
        p.serverOk = _serverOk(p);
        vm.expectRevert(IRealPermit2.InvalidSigner.selector);
        _send(p, relayer);
        p.route = signedRoute;

        uint256 signedMin = p.b.minStockOut;
        p.b.minStockOut = 1;
        p.serverOk = _serverOk(p);
        vm.expectRevert(IRealPermit2.InvalidSigner.selector);
        _send(p, relayer);
        p.b.minStockOut = signedMin;
        p.serverOk = signedServerOk;

        assertEq(usdt.balanceOf(payer), payerUsdt, "no refused attempt moved the payer's USDT");
        assertFalse(_nonceUsed(21), "no refused attempt spent the nonce");
        _send(p, relayer);
        assertEq(usdt.balanceOf(payer), payerUsdt - p.b.amountIn);
        _assertOthersSafe();
    }

    /// @dev V3-C16: a payment signature funds one purchase. Sent again whole, the vault refuses the used claim key;
    ///      moved onto a new purchase, real Permit2 refuses the spent nonce, and so it does for a fresh signature
    ///      that reuses it.
    function test_b_relayedPath_replayRefusedByRealPermit2() public {
        Route memory r = _route();
        Purchase memory first = _purchase(r, 1);
        vm.prank(payer);
        usdt.approve(PERMIT2, 3 * r.amountIn);
        _signPayment(first, 31);
        _send(first, relayer);
        uint256 payerUsdt = usdt.balanceOf(payer);

        vm.expectRevert(GiftEscrow.ClaimKeyAlreadyUsed.selector);
        _send(first, relayer);

        Purchase memory moved = _purchase(r, 1);
        moved.payment = first.payment;
        vm.expectRevert(IRealPermit2.InvalidNonce.selector);
        _send(moved, relayer);

        Purchase memory resigned = _purchase(r, 1);
        _signPayment(resigned, 31);
        vm.expectRevert(IRealPermit2.InvalidNonce.selector);
        _send(resigned, relayer);

        assertEq(usdt.balanceOf(payer), payerUsdt, "no replay moved the payer's USDT");
        _assertOthersSafe();
    }

    /// @dev V3-C16, C17: past the deadline the vault refuses before Permit2 is reached, and the same signature shown
    ///      to real Permit2 by the vault itself is refused as expired.
    function test_b_relayedPath_expiredDeadlineRefused() public {
        Purchase memory p = _purchase(_route(), 1);
        vm.prank(payer);
        usdt.approve(PERMIT2, p.b.amountIn);
        _signPayment(p, 41);
        uint256 payerUsdt = usdt.balanceOf(payer);
        vm.warp(uint256(p.b.deadline) + 1);

        vm.expectRevert(GiftEscrow.ServerOkExpired.selector);
        _send(p, relayer);

        (, bytes memory signature) = abi.decode(p.payment, (uint256, bytes));
        IPermit2.PermitTransferFrom memory permit = IPermit2.PermitTransferFrom({
            permitted: IPermit2.TokenPermissions({token: USDT, amount: p.b.amountIn}),
            nonce: 41,
            deadline: p.b.deadline
        });
        IPermit2.SignatureTransferDetails memory details =
            IPermit2.SignatureTransferDetails({to: address(vault), requestedAmount: p.b.amountIn});
        bytes32 witness = _witness(p);
        string memory witnessType = vault.WITNESS_TYPE_STRING();
        vm.prank(address(vault));
        vm.expectRevert(abi.encodeWithSelector(IRealPermit2.SignatureExpired.selector, uint256(p.b.deadline)));
        IPermit2(PERMIT2).permitWitnessTransferFrom(permit, details, payer, witness, witnessType, signature);

        assertEq(usdt.balanceOf(payer), payerUsdt);
        assertFalse(_nonceUsed(41));
    }

    // (c) Hostile code at the trading contract's address

    /// @dev Replaces the trading contract's code with the stand-in from test/v3/StandIns.sol, with its settings
    ///      cleared, and gives it real NVDAB to deliver and real TSLAB as the wrong token.
    function _etchHostile(HostileTrader.Mode mode) internal returns (Purchase memory p, uint256 payerUsdt) {
        vm.etch(TRADER, address(new HostileTrader()).code);
        for (uint256 slot = 0; slot < 6; ++slot) {
            vm.store(TRADER, bytes32(slot), bytes32(0));
        }
        trader.setMode(mode);
        trader.setOther(TSLAB);
        deal(NVDAB, TRADER, 1e18);
        deal(TSLAB, TRADER, 1e18);

        p.keyPk = _nextKey();
        p.t = _terms(NVDAB, 1, p.keyPk);
        p.note = "moi v3 fork hostile";
        p.b = BStockGiftVault.Buy({
            payer: payer,
            amountIn: HOSTILE_IN,
            minStockOut: HOSTILE_OUT,
            deadline: uint64(block.timestamp) + 5 minutes
        });
        p.route = abi.encodeWithSelector(TRADE_SELECTOR, NVDAB, HOSTILE_IN, HOSTILE_OUT);
        _seal(p);
        _approveVault(HOSTILE_IN);
        payerUsdt = usdt.balanceOf(payer);
    }

    function _assertNothingMoved(uint256 payerUsdt) internal view {
        assertEq(usdt.balanceOf(payer), payerUsdt, "the payer keeps all their USDT");
        assertEq(IERC20(NVDAB).balanceOf(address(vault)), HELD, "the vault holds only the NVDAB it held");
        _assertOthersSafe();
    }

    /// @dev V3-C18 to V3-C20 on real USDT and real bStocks. A trading contract that reverts, takes the money for
    ///      nothing or too little, delivers the wrong stock, or sends back more USDT than it took fails the buy.
    function test_c_hostileModesThatMustFailTheBuy() public {
        HostileTrader.Mode[5] memory modes = [
            HostileTrader.Mode.Revert,
            HostileTrader.Mode.TakeAll,
            HostileTrader.Mode.UnderDeliver,
            HostileTrader.Mode.WrongToken,
            HostileTrader.Mode.ReturnExtra
        ];
        bytes4[5] memory errors = [
            BStockGiftVault.TradeFailed.selector,
            BStockGiftVault.StockShort.selector,
            BStockGiftVault.StockShort.selector,
            BStockGiftVault.StockShort.selector,
            BStockGiftVault.UsdtNotRestored.selector
        ];
        for (uint256 i = 0; i < modes.length; ++i) {
            (Purchase memory p, uint256 payerUsdt) = _etchHostile(modes[i]);
            if (modes[i] == HostileTrader.Mode.ReturnExtra) deal(USDT, TRADER, 1);
            vm.expectRevert(errors[i]);
            _send(p, payer);
            _assertNothingMoved(payerUsdt);
        }
    }

    /// @dev Named for what it proves, which is less than V3-C21. Today's real bStock has no forced transfer, so the
    ///      stand-in's seize call reverts inside the real token, the trade fails, and the vault reverts TradeFailed
    ///      before its own after-trade checks ever run. Only that refusal by the real bStock is proven here. The
    ///      vault's own V3-C21 checks (OtherTokenMoved for another owed token, StockShort for the gift's own stock)
    ///      are proven by the unit edge tests test_trader_thatSeizesAnotherListedTokenRevertsTheBuy,
    ///      test_trader_thatSeizesADelistedButOwedTokenRevertsTheBuy and
    ///      test_trader_thatSeizesTheGiftsOwnStockRevertsTheBuy.
    function test_c_seizeModesRefusedInsideTheRealBStock_C21ProvenByTheUnitEdges() public {
        bytes memory seize = abi.encodeWithSignature("seize(address,address,uint256)", address(vault), TRADER, 1);
        vm.prank(TRADER);
        (bool seizedNvda,) = NVDAB.call(seize);
        vm.prank(TRADER);
        (bool seizedTsla,) = TSLAB.call(seize);
        assertFalse(seizedNvda || seizedTsla, "today's real bStock has no forced transfer");

        HostileTrader.Mode[2] memory modes = [HostileTrader.Mode.SeizeOther, HostileTrader.Mode.SeizeStock];
        for (uint256 i = 0; i < modes.length; ++i) {
            (Purchase memory p, uint256 payerUsdt) = _etchHostile(modes[i]);
            vm.expectRevert(BStockGiftVault.TradeFailed.selector);
            _send(p, payer);
            _assertNothingMoved(payerUsdt);
        }
    }

    /// @dev V3-C18 and C21: asking for more USDT than the exact allowance, or for a stock the vault never approved,
    ///      is refused inside real BSC-USD and the real bStock. The trade then goes on honestly.
    function test_c_hostilePullsRefusedInsideTheRealTokens() public {
        (Purchase memory p, uint256 payerUsdt) = _etchHostile(HostileTrader.Mode.PullMore);
        _send(p, payer);
        assertFalse(trader.overPullWorked(), "real BSC-USD refused the pull above the allowance");
        assertEq(trader.allowanceSeen(), HOSTILE_IN, "the allowance during the trade was exactly amountIn");
        assertEq(usdt.balanceOf(payer), payerUsdt - HOSTILE_IN);
        _assertOthersSafe();

        (p, payerUsdt) = _etchHostile(HostileTrader.Mode.PullOther);
        _send(p, payer);
        assertFalse(trader.otherPullWorked(), "the real TSLAB refused a pull the vault never approved");
        assertEq(usdt.balanceOf(payer), payerUsdt - HOSTILE_IN);
        _assertOthersSafe();
    }

    /// @dev V3-C19: a partial fill that meets the minimum goes through and the unspent USDT goes straight back to
    ///      the payer; the stray USDT the vault held is never paid out.
    function test_c_hostilePartialFillRefundsThePayer() public {
        (Purchase memory p, uint256 payerUsdt) = _etchHostile(HostileTrader.Mode.LeaveUsdt);
        uint256 giftId = _send(p, payer);
        assertEq(usdt.balanceOf(payer), payerUsdt - HOSTILE_IN / 2, "the payer paid only what was spent");
        assertEq(vault.getGift(giftId).amountPerSlot, HOSTILE_OUT);
        _assertOthersSafe();
    }

    /// @dev No return data is copied, so 400 KB of it costs the vault nothing.
    function test_c_hostileReturnBombCostsTheVaultNothing() public {
        (Purchase memory p,) = _etchHostile(HostileTrader.Mode.ReturnBomb);
        vm.prank(payer, payer);
        uint256 gasBefore = gasleft();
        uint256 giftId =
            vault.buyAndGift{gas: 2_000_000}(p.t, p.note, p.keyProof, p.b, p.route, p.payment, p.serverOk);
        console.log("gas for a buy whose trading contract returns 400 KB: %d", gasBefore - gasleft());
        assertEq(vault.getGift(giftId).amountPerSlot, HOSTILE_OUT);
        _assertOthersSafe();
    }

    /// @dev Every call but the first, which the caller fills with the purchase itself, is valid from the trading
    ///      contract's address on its own: it owns the vault, MSFTB is delisted so it can list it again, and it sent
    ///      the personal gift and the drop it takes back and closes. Moves the clock an hour, so build the purchase
    ///      after this.
    function _reentryDoors() internal returns (bytes[] memory doors) {
        uint256 takenKey = _nextKey();
        uint256 taken = _giftFrom(TRADER, NVDAB, 1, HELD, takenKey, LIFETIME);
        uint256 drop = _giftFrom(TRADER, NVDAB, 3, HELD, _nextKey(), LIFETIME);
        uint256 expiring = _hold(NVDAB, HELD, _nextKey(), 1 hours);
        uint256 declineKey = _nextKey();
        uint256 declined = _hold(NVDAB, HELD, declineKey, LIFETIME);
        vm.startPrank(owner);
        vault.delistToken(MSFTB);
        vault.transferOwnership(TRADER);
        vm.stopPrank();
        vm.startPrank(TRADER);
        vault.acceptOwnership();
        IERC20(NVDAB).approve(address(vault), type(uint256).max);
        vm.stopPrank();
        vm.warp(block.timestamp + 1 hours);
        vm.deal(address(vault), 1 ether);

        uint256 innerKey = _nextKey();
        GiftEscrow.GiftTerms memory inner = _terms(NVDAB, 1, innerKey);
        doors = new bytes[](9);
        doors[1] = _claimCall(heldNvda, heldNvdaKey, friend);
        doors[2] = abi.encodeCall(vault.refund, (expiring));
        doors[3] = abi.encodeCall(vault.createGift, (inner, "", _sign(innerKey, vault.keyProofDigest(TRADER)), HELD));
        doors[4] = abi.encodeCall(vault.decline, (declined, _sign(declineKey, vault.declineDigest(declined))));
        doors[5] = abi.encodeCall(vault.takeBack, (taken));
        doors[6] = abi.encodeCall(vault.close, (drop));
        doors[7] = abi.encodeCall(vault.rescueSurplus, (address(0), stranger));
        doors[8] = abi.encodeCall(vault.listToken, (MSFTB));
    }

    /// @dev V3-C4 on real state: a second purchase, a claim, a refund, createGift, decline, takeBack, close,
    ///      rescueSurplus and listToken, each tried from inside the trade, all meet the shared guard, so the purchase
    ///      credits only what the trade delivered. Run afterwards from the same address, every one of them but the
    ///      purchase goes through, so each was a real call and only the guard refused it.
    function test_c_hostileReentryFindsEveryDoorShut() public {
        bytes[] memory doors = _reentryDoors();
        uint256 expectedId = vault.nextGiftId();
        (Purchase memory p,) = _etchHostile(HostileTrader.Mode.Reenter);
        doors[0] = _buyCall(p);
        trader.arm(doors);
        uint256 strangerNative = stranger.balance;

        uint256 giftId = _send(p, payer);

        assertEq(giftId, expectedId, "no gift was made inside the trade");
        assertEq(trader.answerCount(), doors.length, "every door was tried");
        for (uint256 i = 0; i < doors.length; ++i) {
            assertEq(trader.answers(i), ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector, "a door opened");
        }
        assertEq(vault.getGift(giftId).amountPerSlot, HOSTILE_OUT, "only what the trade delivered was credited");
        _assertOthersSafe();

        for (uint256 i = 1; i < doors.length; ++i) {
            vm.prank(TRADER, TRADER);
            (bool ok,) = address(vault).call(doors[i]);
            assertTrue(ok, "a door that was valid outside the purchase");
        }
        assertEq(IERC20(NVDAB).balanceOf(friend), HELD, "the claim paid");
        assertEq(stranger.balance - strangerNative, 1 ether, "the rescue paid");
        assertTrue(vault.isListed(MSFTB), "the listing went through");
        address[] memory nine = _nine();
        for (uint256 i = 0; i < nine.length; ++i) {
            assertGe(IERC20(nine[i]).balanceOf(address(vault)), vault.liabilities(nine[i]), "still solvent");
        }
    }

    // (d) Every way a gift ends, on real stock bought with a real trade

    function _giftBought(Vm.Log[] memory logs) internal view returns (uint256 amountIn, uint256 received, uint256 rest) {
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == GiftEscrow.GiftBought.selector) {
                return abi.decode(logs[i].data, (uint256, uint256, uint256));
            }
        }
        revert("no GiftBought");
    }

    /// @dev V3-C3, C14, C40: a 3-slot drop splits what arrived evenly and sends the remainder to the payer, two
    ///      recipients claim one slot each, and closing returns the last slot to the payer, each with its event.
    function test_d_dropOfThree_twoClaims_thenClose() public {
        Purchase memory p = _purchase(_route(), 3);
        uint256 payerStock = IERC20(NVDAB).balanceOf(payer);
        uint256 owedBefore = vault.liabilities(p.t.token);
        vm.recordLogs();
        uint256 giftId = _buy(p);
        (uint256 spent, uint256 received, uint256 rest) = _giftBought(vm.getRecordedLogs());

        uint256 perSlot = vault.getGift(giftId).amountPerSlot;
        assertEq(spent, p.b.amountIn, "GiftBought logs the USDT spent");
        assertEq(perSlot, received / 3);
        assertEq(rest, received % 3);
        assertEq(IERC20(NVDAB).balanceOf(payer), payerStock + rest, "the remainder went to the payer");
        assertEq(vault.liabilities(p.t.token), owedBefore + 3 * perSlot, "the vault owes exactly three slots");

        address second = makeAddr("moi v3 fork second friend");
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftClaimed(giftId, friend, relayer, perSlot, 1);
        _claim(giftId, p.keyPk, friend);
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftClaimed(giftId, second, relayer, perSlot, 2);
        _claim(giftId, p.keyPk, second);

        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.DropClosed(giftId, payer, perSlot, 1);
        vm.prank(payer);
        vault.close(giftId);

        assertEq(IERC20(NVDAB).balanceOf(friend), perSlot);
        assertEq(IERC20(NVDAB).balanceOf(second), perSlot);
        assertEq(IERC20(NVDAB).balanceOf(payer), payerStock + rest + perSlot, "the unclaimed slot came back");
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Closed));
        assertEq(vault.liabilities(p.t.token), owedBefore);
        _assertOthersSafe();
    }

    /// @dev V3-C14, C40: a personal gift taken back by the payer, one declined by its link holder through anyone,
    ///      and one refunded by anyone at expiry, each paying only the payer and each with its event.
    function test_d_personalGifts_takenBack_declined_refundedAtExpiry() public {
        Route memory r = _route();
        Purchase memory a = _purchase(r, 1);
        Purchase memory b = _purchase(r, 1);
        Purchase memory c = _purchase(r, 1);
        uint256 taken = _buy(a);
        uint256 declined = _buy(b);
        uint256 refunded = _buy(c);
        uint256 payerStock = IERC20(NVDAB).balanceOf(payer);

        uint256 amount = vault.getGift(taken).amountPerSlot;
        vm.prank(stranger);
        vm.expectRevert(GiftEscrow.NotSender.selector);
        vault.takeBack(taken);
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftTakenBack(taken, payer, amount);
        vm.prank(payer);
        vault.takeBack(taken);
        payerStock += amount;
        assertEq(IERC20(NVDAB).balanceOf(payer), payerStock);

        amount = vault.getGift(declined).amountPerSlot;
        bytes memory declineSig = _sign(b.keyPk, vault.declineDigest(declined));
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftDeclined(declined, payer, amount);
        vm.prank(stranger);
        vault.decline(declined, declineSig);
        payerStock += amount;
        assertEq(IERC20(NVDAB).balanceOf(payer), payerStock);

        amount = vault.getGift(refunded).amountPerSlot;
        vm.expectRevert(GiftEscrow.GiftNotExpired.selector);
        vault.refund(refunded);
        vm.warp(c.t.expiry);
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.GiftRefunded(refunded, payer, amount, 1);
        vm.prank(stranger);
        vault.refund(refunded);
        payerStock += amount;
        assertEq(IERC20(NVDAB).balanceOf(payer), payerStock);

        assertEq(uint8(_state(taken)), uint8(GiftEscrow.State.TakenBack));
        assertEq(uint8(_state(declined)), uint8(GiftEscrow.State.Declined));
        assertEq(uint8(_state(refunded)), uint8(GiftEscrow.State.Refunded));
        assertEq(vault.liabilities(NVDAB), HELD, "only the other NVDAB gift is still owed");
        assertEq(IERC20(NVDAB).balanceOf(stranger), 0, "nothing went to whoever submitted");
    }

    // (e) The real compliance and pause rules

    /// @dev A recipient the real compliance blocks cannot be paid: the real token refuses the transfer, the claim
    ///      reverts whole and the gift stays open. Once the block is lifted the same claim pays.
    function test_e_blockedRecipient_refusedByTheRealToken_paysOnceLifted() public {
        Purchase memory p = _purchase(_route(), 1);
        uint256 giftId = _buy(p);
        uint256 amount = vault.getGift(giftId).amountPerSlot;
        uint256 owed = vault.liabilities(NVDAB);
        bytes memory claimCall = _claimCall(giftId, p.keyPk, friend);
        _setBlocked(NVDAB, friend, true);

        vm.prank(relayer, relayer);
        (bool ok, bytes memory answer) = address(vault).call(claimCall);
        assertFalse(ok);
        assertEq(bytes4(answer), IRealCompliance.UserBlocked.selector, "the real token refused the blocked recipient");
        assertEq(uint8(_state(giftId)), uint8(GiftEscrow.State.Open));
        assertEq(vault.liabilities(NVDAB), owed);
        assertFalse(vault.hasClaimed(giftId, friend));

        _setBlocked(NVDAB, friend, false);
        vm.prank(relayer, relayer);
        (ok,) = address(vault).call(claimCall);
        assertTrue(ok);
        assertEq(IERC20(NVDAB).balanceOf(friend), amount);
        _assertOthersSafe();
    }

    /// @dev V3-C35 on the real blocklist: a blocked payer cannot buy, and cannot cash out through a friend's claim.
    ///      The exits add no refusal of their own, but the real token will not pay a blocked address (non-goal N1),
    ///      so the take-back reverts until the issuer lifts the block, and then pays.
    function test_e_C35_blockedSender_claimRefused_exitPaysOnceLifted() public {
        Purchase memory p = _purchase(_route(), 1);
        uint256 claimable = _buy(p);
        uint256 taken = _buy(_purchase(_route(), 1));
        Purchase memory blockedBuy = _purchase(_route(), 1);
        _approveVault(blockedBuy.b.amountIn);
        _setBlocked(NVDAB, payer, true);

        uint256 payerUsdt = usdt.balanceOf(payer);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        _send(blockedBuy, payer);
        assertEq(usdt.balanceOf(payer), payerUsdt);

        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(claimable, p.keyPk, friend);
        vm.prank(relayer, relayer);
        vm.expectRevert(GiftEscrow.SenderNotAllowed.selector);
        vault.claim(claimable, friend, keySig, approval, deadline);

        vm.prank(payer);
        vm.expectRevert(IRealCompliance.UserBlocked.selector);
        vault.takeBack(taken);
        assertEq(uint8(_state(taken)), uint8(GiftEscrow.State.Open));

        _setBlocked(NVDAB, payer, false);
        uint256 amount = vault.getGift(taken).amountPerSlot;
        vm.prank(payer);
        vault.takeBack(taken);
        assertEq(IERC20(NVDAB).balanceOf(payer), amount, "the exit paid once the block was lifted");
        vm.prank(relayer, relayer);
        vault.claim(claimable, friend, keySig, approval, deadline);
        assertEq(IERC20(NVDAB).balanceOf(friend), vault.getGift(claimable).amountPerSlot);
        _assertOthersSafe();
    }

    /// @dev V3-C36 on the real pause manager and blocklist: while the token is paused, or the vault itself is
    ///      blocked, neither a purchase nor a gift from held stock can be made. A gift already open waits through the
    ///      pause (the real token refuses its claim) and pays after.
    function test_e_C36_pausedTokenOrBlockedVaultRefusesNewGifts() public {
        Purchase memory p = _purchase(_route(), 1);
        _approveVault(p.b.amountIn);
        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(NVDAB, 1, keyPk);
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(holder));
        deal(NVDAB, holder, HELD);
        vm.prank(holder);
        IERC20(NVDAB).approve(address(vault), HELD);
        (bytes memory keySig, bytes memory approval, uint64 deadline) = _claimArgs(heldNvda, heldNvdaKey, friend);

        _setPaused(NVDAB, true);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        _send(p, payer);
        vm.prank(holder);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        vault.createGift(t, "", proof, HELD);
        vm.prank(relayer, relayer);
        vm.expectRevert(IRealBStock.TokenPaused.selector);
        vault.claim(heldNvda, friend, keySig, approval, deadline);
        _setPaused(NVDAB, false);

        _setBlocked(NVDAB, address(vault), true);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        _send(p, payer);
        vm.prank(holder);
        vm.expectRevert(GiftEscrow.VaultCannotHoldAndSend.selector);
        vault.createGift(t, "", proof, HELD);
        _setBlocked(NVDAB, address(vault), false);

        vm.prank(relayer, relayer);
        vault.claim(heldNvda, friend, keySig, approval, deadline);
        assertEq(IERC20(NVDAB).balanceOf(friend), HELD, "the gift that waited through the pause paid");
        _send(p, payer);
        vm.prank(holder);
        vault.createGift(t, "", proof, HELD);
    }

    /// @dev V3-C37 on real tokens: the nine real bStocks list, the pay-in coin and WBNB (whose payable fallback
    ///      answers the compliance getter with nothing) do not, and a gift in an unlisted token is refused.
    function test_C37_nineRealBStocksList_usdtAndWbnbDoNot_unlistedCannotBeGifted() public {
        address[] memory listed = vault.listedTokens();
        address[] memory nine = _nine();
        assertEq(listed.length, 9);
        for (uint256 i = 0; i < 9; ++i) {
            assertEq(listed[i], nine[i]);
        }
        vm.startPrank(owner);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(USDT);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(WBNB);
        vm.stopPrank();

        uint256 keyPk = _nextKey();
        GiftEscrow.GiftTerms memory t = _terms(WBNB, 1, keyPk);
        bytes memory proof = _sign(keyPk, vault.keyProofDigest(holder));
        vm.prank(holder);
        vm.expectRevert(GiftEscrow.TokenNotListed.selector);
        vault.createGift(t, "", proof, 1);
    }

    /// @dev V3-C79 on real state: in a relayed 3-slot purchase with a remainder, the vault calls only USDT, the
    ///      trading contract, Permit2, the listed bStocks, the compliance and pause contracts they name, itself and
    ///      the signature precompile; only USDT, the trading contract, Permit2 and the gift's own stock with power to
    ///      change state, and the trading contract with exactly the bytes serverOk bound. The real bStocks are beacon
    ///      proxies and the trading contract is a diamond: their own delegate calls keep the vault as msg.sender, so
    ///      the record credits them to the vault one level deeper than the calls the vault itself makes.
    function test_C79_aRealPurchaseCallsOnlyFixedAddressesAndListedTokens() public {
        Purchase memory p = _purchase(_route(), 3);
        vm.prank(payer);
        usdt.approve(PERMIT2, p.b.amountIn);
        _signPayment(p, 51);
        vm.startStateDiffRecording();
        _send(p, relayer);
        VmSafe.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();

        uint64 vaultDepth;
        for (uint256 i = 0; i < accesses.length && vaultDepth == 0; ++i) {
            if (accesses[i].account == address(vault) && accesses[i].kind == VmSafe.AccountAccessKind.Call) {
                vaultDepth = accesses[i].depth;
            }
        }
        assertGt(vaultDepth, 0, "the purchase itself was recorded");

        uint256 tradeCalls;
        uint256 proxyDelegateCalls;
        for (uint256 i = 0; i < accesses.length; ++i) {
            VmSafe.AccountAccess memory a = accesses[i];
            if (a.accessor != address(vault)) continue;
            VmSafe.AccountAccessKind kind = a.kind;
            // Forge records a frame picking up again after a nested call as Resume; it is bookkeeping, not a call.
            if (kind == VmSafe.AccountAccessKind.Resume) continue;
            if (a.depth != vaultDepth + 1) {
                assertTrue(a.depth > vaultDepth + 1, "nothing credited to the vault outside its own call");
                assertEq(uint8(kind), uint8(VmSafe.AccountAccessKind.DelegateCall), "only a proxy's own delegate call");
                ++proxyDelegateCalls;
                continue;
            }
            assertTrue(
                kind != VmSafe.AccountAccessKind.DelegateCall && kind != VmSafe.AccountAccessKind.CallCode
                    && kind != VmSafe.AccountAccessKind.Create && kind != VmSafe.AccountAccessKind.SelfDestruct,
                "no delegate call, creation or self-destruct"
            );
            if (kind == VmSafe.AccountAccessKind.StaticCall) {
                bool allowed = a.account == USDT || a.account == TRADER || a.account == PERMIT2
                    || vault.isListed(a.account) || a.account == COMPLIANCE || a.account == PAUSE_MANAGER
                    || a.account == address(vault) || a.account == address(1);
                assertTrue(allowed, "read from an address outside the allowed set");
            } else if (kind == VmSafe.AccountAccessKind.Call) {
                assertTrue(
                    a.account == USDT || a.account == TRADER || a.account == PERMIT2 || a.account == p.t.token,
                    "state-changing call outside the allowed set"
                );
                if (a.account == TRADER) {
                    tradeCalls += 1;
                    assertEq(a.data, p.route, "the trading contract got exactly the bytes serverOk bound");
                }
            }
        }
        assertEq(tradeCalls, 1);
        assertGt(proxyDelegateCalls, 0, "the real proxies were exercised");
        _assertOthersSafe();
    }

    /// @dev V3-C37 on real state: a lookalike refused by the vault itself. Anyone can deploy a token that names the
    ///      real compliance and pause contracts and a bStock's name and symbol, and without the code hash pin the
    ///      vault's own stock test would let the owner list it. Its code is not the bStock proxy's, so the vault
    ///      refuses it both after deployment and in the deployment's own list. The deploy script refuses it by
    ///      address too (DeployBStockGiftVault.t.sol).
    function test_C37_lookalikeNamingTheRealRules_isRefusedByTheCodehashPin() public {
        LookalikeStock fake = new LookalikeStock("NVIDIA xStock", "NVDAB", COMPLIANCE, PAUSE_MANAGER);
        assertEq(fake.compliance(), COMPLIANCE, "the lookalike names the real compliance contract");
        assertEq(fake.pauseManager(), PAUSE_MANAGER, "and the real pause contract");
        assertEq(vault.stockCodehash(), BSTOCK_PROXY_CODEHASH);
        assertTrue(address(fake).codehash != BSTOCK_PROXY_CODEHASH, "its code is not the bStock proxy");

        vm.prank(owner);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        vault.listToken(address(fake));
        assertFalse(vault.isListed(address(fake)));

        address[] memory withFake = new address[](2);
        withFake[0] = NVDAB;
        withFake[1] = address(fake);
        vm.expectRevert(GiftEscrow.NotStockToken.selector);
        this.deployVault(withFake);
        withFake[1] = TSLAB;
        assertEq(this.deployVault(withFake).listedTokens().length, 2, "the same list with a real bStock deploys");
    }

    /// @dev An external call, so vm.expectRevert covers this deploy alone. Forge's dynamic test linking runs a bare
    ///      `new` in a test as a cheatcode, and an expected revert there ends the whole test at the first refusal.
    function deployVault(address[] calldata tokens) external returns (BStockGiftVault) {
        return new BStockGiftVault(
            owner, vm.addr(APPROVER_PK), uint64(block.timestamp + 180 days), BSTOCK_PROXY_CODEHASH, tokens
        );
    }

    /// @dev The first route that buys NVDAB, so a test can arm another bStock without touching the one it buys.
    function _nvdabRoute() internal view returns (Route memory) {
        for (uint256 i = 0; i < _routes.length; ++i) {
            if (_routes[i].stock == NVDAB) return _routes[i];
        }
        revert("no NVDAB route in MOI_V3_ROUTES: run node chains/bnb/contracts/script/run-fork.mjs");
    }

    /// @dev Points Binance's bStock beacon at `logic`, signed in the fork only by the beacon owner's key.
    function _upgradeBeacon(address logic) internal {
        IBStockBeacon beacon = IBStockBeacon(BSTOCK_BEACON);
        vm.prank(beacon.owner());
        beacon.upgradeTo(logic);
        assertEq(beacon.implementation(), logic, "every bStock now runs this code");
    }

    /// @dev V3-C21 on real state, against a lookalike that breaks only at rest. With the pin, the only way a listed
    ///      token can turn into one is new code behind Binance's bStock beacon, which one key can upgrade. In the fork
    ///      only, that key points the beacon at code that runs the real SecuritiesToken but makes TSLAB's
    ///      balanceOf(vault) revert while the vault holds exactly its resting BSC-USD. TSLAB is listed and owed (the
    ///      gift from setUp). A real NVDAB purchase with real call data reads TSLAB fine before the trade and not after
    ///      it, and lands; so does a native coin rescue with TSLAB unreadable throughout, and, at a resting value of
    ///      zero, a BSC-USD rescue that leaves TSLAB readable before paying and not after. While TSLAB stays broken
    ///      only its own gift is stuck, and once the beacon points back that gift pays in full.
    function test_C21_restingBStockAfterABeaconUpgrade_realNvdabPurchaseAndRescuesStillLand() public {
        address realLogic = IBStockBeacon(BSTOCK_BEACON).implementation();
        _upgradeBeacon(address(new RestingBStockLogic(realLogic, TSLAB, address(vault), STRAY_USDT)));
        assertEq(IERC20(NVDAB).balanceOf(address(vault)), HELD, "other bStocks still run the real code");
        vm.expectRevert(RestingBStockLogic.AtRest.selector);
        IERC20(TSLAB).balanceOf(address(vault));

        Purchase memory p = _purchase(_nvdabRoute(), 1);
        uint256 payerUsdt = usdt.balanceOf(payer);
        uint256 giftId = _buy(p);
        uint256 amount = vault.getGift(giftId).amountPerSlot;
        assertEq(vault.getGift(giftId).token, NVDAB);
        assertGe(amount, p.b.minStockOut, "the real NVDAB purchase landed");
        assertEq(usdt.balanceOf(payer), payerUsdt - p.b.amountIn, "the payer paid exactly amountIn");
        assertEq(usdt.balanceOf(address(vault)), STRAY_USDT, "the vault's BSC-USD is back at rest");
        assertEq(usdt.allowance(address(vault), TRADER), 0, "no allowance left to the trading contract");
        _claim(giftId, p.keyPk, friend);
        assertEq(IERC20(NVDAB).balanceOf(friend), amount, "the real gift claimed");

        vm.deal(address(vault), 1 ether);
        uint256 ownerNative = owner.balance;
        vm.prank(owner);
        vault.rescueSurplus(address(0), owner);
        assertEq(owner.balance - ownerNative, 1 ether, "the native coin was rescued");

        _upgradeBeacon(address(new RestingBStockLogic(realLogic, TSLAB, address(vault), 0)));
        assertEq(IERC20(TSLAB).balanceOf(address(vault)), HELD, "readable before the rescue pays");
        vm.prank(owner);
        vault.rescueSurplus(USDT, owner);
        assertEq(usdt.balanceOf(owner), STRAY_USDT, "the stray BSC-USD was rescued");
        vm.expectRevert(RestingBStockLogic.AtRest.selector);
        IERC20(TSLAB).balanceOf(address(vault));

        vm.prank(holder);
        vm.expectRevert(abi.encodeWithSelector(GiftEscrow.PayoutMismatch.selector, TSLAB));
        vault.takeBack(heldTsla);

        _upgradeBeacon(realLogic);
        vm.prank(holder);
        vault.takeBack(heldTsla);
        assertEq(IERC20(TSLAB).balanceOf(holder), HELD, "TSLAB's own gift paid in full once its code was back");
        assertEq(IERC20(NVDAB).balanceOf(address(vault)), vault.liabilities(NVDAB), "NVDAB still covered");
        assertEq(IERC20(AAPLB).balanceOf(address(vault)), HELD, "AAPLB untouched");
    }

    // (f) Gas, with every account the call touches cold

    /// @dev Decoded by hand because forge 1.8.1 returns five words while the pinned forge-std 1.17 Vm.Gas struct
    ///      declares six, so the typed cheatcode call cannot decode. Extra trailing words are ignored.
    function _lastFrameGas() internal view returns (uint256 used, uint256 refunded) {
        (bool ok, bytes memory data) = address(vm).staticcall(abi.encodeWithSignature("lastFrameGas()"));
        assertTrue(ok);
        (, uint64 gasUsed,, int64 gasRefunded,) = abi.decode(data, (uint64, uint64, uint64, int64, uint64));
        return (gasUsed, gasRefunded > 0 ? uint256(int256(gasRefunded)) : 0);
    }

    /// @dev Runs `data` once to learn every account it touches, undoes it, cools all of them, then runs it for the
    ///      figure, so each number is a first touch as in a real transaction.
    function _measure(string memory what, address caller, bytes memory data) internal returns (bytes memory answer) {
        uint256 snapshot = vm.snapshotState();
        vm.startStateDiffRecording();
        vm.prank(caller, caller);
        (bool ok,) = address(vault).call(data);
        VmSafe.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        assertTrue(ok, what);
        vm.revertToState(snapshot);
        for (uint256 i = 0; i < accesses.length; ++i) {
            _cool(accesses[i].account);
            _cool(accesses[i].accessor);
        }
        vm.prank(caller, caller);
        (ok, answer) = address(vault).call(data);
        assertTrue(ok, what);
        (uint256 used, uint256 refunded) = _lastFrameGas();
        console.log("%s: %d gas used, %d refunded", what, used, refunded);
    }

    /// @dev Precompiles are warm in every transaction, and the test contract and the cheatcodes are not part of one.
    function _cool(address account) internal {
        if (uint160(account) <= 0xff || account == address(this) || account == address(vm)) return;
        vm.cool(account);
    }

    function test_f_gas_buyClaimAndEveryExitOnRealState() public {
        Route memory r = _route();
        Purchase memory gift = _purchase(r, 1);
        _approveVault(r.amountIn);
        uint256 giftId = abi.decode(_measure("buyAndGift, allowance path, 1 slot", payer, _buyCall(gift)), (uint256));

        Purchase memory relayed = _purchase(r, 1);
        vm.prank(payer);
        usdt.approve(PERMIT2, r.amountIn);
        _signPayment(relayed, 61);
        _measure("buyAndGift, Permit2 path through a relayer, 1 slot", relayer, _buyCall(relayed));

        _measure("claim", relayer, _claimCall(giftId, gift.keyPk, friend));

        Purchase memory toContract = _purchase(r, 1);
        uint256 toContractId = _buy(toContract);
        address wallet = address(new SmartWallet());
        _measure("claim to a contract wallet", relayer, _claimCall(toContractId, toContract.keyPk, wallet));

        Purchase memory drop = _purchase(r, 3);
        uint256 dropId = _buy(drop);
        _claim(dropId, drop.keyPk, friend);
        _measure("close, a 3-slot drop with 1 claimed", payer, abi.encodeCall(vault.close, (dropId)));

        Purchase memory declined = _purchase(r, 1);
        uint256 declinedId = _buy(declined);
        bytes memory declineSig = _sign(declined.keyPk, vault.declineDigest(declinedId));
        _measure("decline", stranger, abi.encodeCall(vault.decline, (declinedId, declineSig)));

        uint256 takenId = _buy(_purchase(r, 1));
        _measure("takeBack", payer, abi.encodeCall(vault.takeBack, (takenId)));

        Purchase memory expiring = _purchase(r, 1);
        uint256 expiringId = _buy(expiring);
        vm.warp(expiring.t.expiry);
        _measure("refund at expiry", stranger, abi.encodeCall(vault.refund, (expiringId)));
    }

    /// @dev V3-C8 and the rule that every loop has a cap that fits far inside a block: with an open gift in all nine
    ///      bStocks, a purchase reads every owed balance twice through the beacon proxies.
    function test_f_gas_buyWhileAllNineStocksHaveOpenGifts() public {
        address[] memory nine = _nine();
        for (uint256 i = 0; i < nine.length; ++i) {
            if (vault.liabilities(nine[i]) == 0) _hold(nine[i], HELD, _nextKey(), LIFETIME);
        }
        for (uint256 i = 0; i < nine.length; ++i) {
            assertGt(vault.liabilities(nine[i]), 0, "every listed stock is owed");
        }
        Purchase memory p = _purchase(_route(), 1);
        _approveVault(p.b.amountIn);
        _measure("buyAndGift with all nine stocks owed", payer, _buyCall(p));
        _assertOthersSafe();
    }

    // (g) Native coin on the real trading contract

    /// @dev V3-C34 on real state. With 1 BNB added to the real trading contract, a real purchase still lands; on
    ///      the route passed in, today's code keeps its BNB, so none reaches the vault. Then code at the same
    ///      address that pushes all its BNB to its caller after the trade, and fails if the caller refuses it,
    ///      still lets a purchase in real USDT and real NVDAB land. The pushed coin is owed to no gift, and
    ///      rescueSurplus(address(0), owner) sends all of it out.
    function test_g_C34_nativeCoinAtTheTradingContractNeverStopsABuy_andIsRescued() public {
        vm.deal(TRADER, TRADER.balance + 1 ether);
        uint256 traderNative = TRADER.balance;
        Purchase memory real = _purchase(_route(), 1);
        uint256 realGift = _buy(real);
        assertGe(vault.getGift(realGift).amountPerSlot, real.b.minStockOut, "the real purchase landed");
        assertEq(TRADER.balance, traderNative, "today's trading contract kept its BNB");
        assertEq(address(vault).balance, 0, "so none reached the vault");
        _assertOthersSafe();

        (Purchase memory p,) = _etchHostile(HostileTrader.Mode.PushNative);
        uint256 pushed = TRADER.balance;
        uint256 giftId = _send(p, payer);
        assertEq(vault.getGift(giftId).amountPerSlot, HOSTILE_OUT, "the purchase landed despite the push");
        assertEq(address(vault).balance, pushed, "every pushed wei sits in the vault");
        assertEq(TRADER.balance, 0);
        _assertOthersSafe();

        uint256 ownerBefore = owner.balance;
        vm.expectEmit(true, true, false, true, address(vault));
        emit GiftEscrow.SurplusRescued(address(0), owner, pushed);
        vm.prank(owner);
        vault.rescueSurplus(address(0), owner);
        assertEq(owner.balance - ownerBefore, pushed, "the rescue sent out all the native coin");
        assertEq(address(vault).balance, 0);
        _assertOthersSafe();
    }

    // (h) Recipients the chain refuses

    /// @dev V3-C24 on real tokens: the stock test refuses a listed real bStock and a delisted one gifts still owe
    ///      (TSLAB, after delisting, with the TSLAB gift from setUp still open), and USDT, the trading contract and
    ///      Permit2 are refused by address. A plain wallet then claims.
    function test_h_C24_claimRefusesRealStocksListedOrNot_andTheFixedAddresses() public {
        vm.prank(owner);
        vault.delistToken(TSLAB);
        assertFalse(vault.isListed(TSLAB));
        assertGt(vault.liabilities(TSLAB), 0, "a gift still owes the delisted TSLAB");

        address[5] memory refused = [AAPLB, TSLAB, USDT, TRADER, PERMIT2];
        for (uint256 i = 0; i < refused.length; ++i) {
            (bytes memory keySig, bytes memory approval, uint64 deadline) =
                _claimArgs(heldNvda, heldNvdaKey, refused[i]);
            vm.prank(relayer, relayer);
            vm.expectRevert(GiftEscrow.BadRecipient.selector);
            vault.claim(heldNvda, refused[i], keySig, approval, deadline);
        }
        _claim(heldNvda, heldNvdaKey, friend);
        assertEq(IERC20(NVDAB).balanceOf(friend), HELD, "a plain wallet still claims");
    }

    // (i) EIP-7702 payers on the relayed path

    /// @dev A fresh key whose account holds the code an EIP-7702 upgrade to `delegate` leaves behind (0xef0100 and
    ///      the delegate's address), the state Moi's owner wallet on BNB Chain is in today. BNB Chain has run EIP-7702
    ///      since its Pascal upgrade, so from here on the fork runs Prague rules; under the suite's default Cancun
    ///      rules that code would not run as a delegation.
    function _delegated(address delegate, string memory label) internal returns (address account, uint256 pk) {
        vm.setEvmVersion("prague");
        assertGt(delegate.code.length, 0, "the delegate is live on BNB Chain");
        (account, pk) = makeAddrAndKey(label);
        vm.etch(account, abi.encodePacked(hex"ef0100", delegate));
        assertEq(account.code, abi.encodePacked(hex"ef0100", delegate), "the account is delegated");
    }

    /// @dev V3-C14, C16, C85 for a payer whose account is delegated to `delegate`. Real Permit2 judges a signer with
    ///      code by ERC-1271 alone, so it asks the account's delegate code whether the signature is good. The payer
    ///      signs the Permit2 witness transfer the way a wallet signs typed data (a plain signature by the account's
    ///      key over the digest), and a relayer submits. A signature by any other key is refused first, so the
    ///      delegate really checks. A claim to a second account delegated the same way then pays, because the stock
    ///      test that refuses recipients finds no compliance contract behind the delegate code.
    function _relayedBuyFrom7702Payer(address delegate, string memory label) internal {
        (address account, uint256 pk) = _delegated(delegate, string.concat(label, " payer"));
        Purchase memory p = _purchase(_route(), 1);
        p.b.payer = account;
        _seal(p);
        deal(USDT, account, PAYER_USDT);
        vm.prank(account);
        usdt.approve(PERMIT2, p.b.amountIn);

        p.payment = abi.encode(uint256(71), _permitSignatureBy(payerPk, p, 71));
        vm.expectRevert(IRealPermit2.InvalidContractSignature.selector);
        _send(p, relayer);
        assertFalse(_nonceUsedBy(account, 71), "the refused attempt spent no nonce");

        p.payment = abi.encode(uint256(71), _permitSignatureBy(pk, p, 71));
        vm.expectCall(account, abi.encodeWithSelector(IERC1271.isValidSignature.selector));
        uint256 giftId = _send(p, relayer);
        GiftEscrow.Gift memory g = vault.getGift(giftId);
        assertEq(g.sender, account, "the delegated signer, not the relayer, is the sender");
        assertEq(usdt.balanceOf(account), PAYER_USDT - p.b.amountIn, "real Permit2 pulled exactly amountIn");
        assertEq(usdt.balanceOf(relayer), 0, "the relayer paid nothing");
        assertTrue(_nonceUsedBy(account, 71), "real Permit2 spent the nonce");
        assertGe(g.amountPerSlot, p.b.minStockOut);
        _assertOthersSafe();
        console.log("%s: real Permit2 accepted the delegated payer through ERC-1271", label);

        (address recipient,) = _delegated(delegate, string.concat(label, " recipient"));
        _claim(giftId, p.keyPk, recipient);
        assertEq(IERC20(p.t.token).balanceOf(recipient), g.amountPerSlot, "a delegated recipient was paid");
        _assertOthersSafe();
    }

    /// @dev MetaMask's delegate: real Permit2 accepts the delegated payer's signature through ERC-1271.
    function test_i_7702MetaMaskPayer_realPermit2AcceptsThroughErc1271() public {
        _relayedBuyFrom7702Payer(METAMASK_DELEGATE, "moi v3 fork metamask 7702");
    }

    /// @dev OKX's delegator, the one Moi's owner wallet on BNB Chain is delegated to today: real Permit2 accepts the
    ///      delegated payer's signature through ERC-1271.
    function test_i_7702OkxPayer_realPermit2AcceptsThroughErc1271() public {
        _relayedBuyFrom7702Payer(OKX_DELEGATOR, "moi v3 fork okx 7702");
    }
}
