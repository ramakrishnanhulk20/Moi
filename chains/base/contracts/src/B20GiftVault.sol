// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Asset} from "base-std/interfaces/IB20Asset.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {IPolicyRegistry} from "base-std/interfaces/IPolicyRegistry.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";

/// @dev Circle's USDC, the overload that takes the signature as bytes (selector 0x88b7ab63). USDC checks a smart
///      wallet or a 7702-delegated account through ERC-1271 with these bytes untouched, which the v, r, s overload
///      cannot carry.
interface IUSDCReceiveWithAuthorization {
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

/// @dev Aero's Slipstream SwapRouter, copied from its verified ISwapRouter.sol. exactInputSingle is 0xa026383e.
interface IAeroSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @dev Aero's Slipstream CLFactory. getPool is its public pool mapping.
interface IAeroCLFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

/// @title B20GiftVault
/// @notice Moi's version 3 gift vault on Base. It holds Coinbase stock tokens (B20 ASSET tokens) for personal
///         gifts and drops under GiftEscrow's rules, and it can buy the stock itself: buyAndGift takes the sender's
///         USDC, buys the gift's stock on Aero in the pool the owner listed for it, and records the gift in the
///         same call. Every purchase needs a purchase approval (serverOk) from Moi's approver. Every payout carries
///         the gift id as the token's memo.
/// @dev Rule numbers V3-C1 to V3-C85 point to the version 3 threat model, sections C and E. Amounts are raw token
///      units. The vault takes no fee and cannot be upgraded.
contract B20GiftVault is GiftEscrow {
    using SafeERC20 for IERC20;

    /// @notice What one purchase spends and the least it must deliver.
    /// @param payer Whose USDC pays. The payer becomes the gift's sender.
    /// @param amountIn USDC to spend, in 6-decimal units.
    /// @param minStockOut The least stock the purchase must deliver, in the stock's raw units.
    /// @param deadline Last second the purchase may happen: the serverOk deadline, the swap deadline and the USDC
    ///        authorization's validBefore.
    struct Buy {
        address payer;
        uint256 amountIn;
        uint256 minStockOut;
        uint64 deadline;
    }

    /// @notice Leads every USDC payment nonce, so an authorization signed for a Moi purchase cannot be read as one
    ///         signed for anything else that happens to pick the same 32 bytes.
    bytes32 public constant BUY_TAG = keccak256("Moi.buy.v3");

    /// @notice Circle's USDC on Base, the only coin a purchase is paid in.
    address public immutable USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    /// @notice Aero's Slipstream SwapRouter, the only contract a purchase swaps through (V3-C21).
    address public immutable ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    /// @notice Aero's Slipstream CLFactory, which must report a USDC pool before a token is listed.
    address public immutable CL_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;

    /// @notice Gas each token, Policy Registry or factory rule read may use. A read that runs out fails closed, so a
    ///         target that burns gas costs a caller at most this much per read instead of nearly all it sent.
    uint256 public constant RULE_READ_GAS = 100_000;

    /// @dev The EVM forwards at most 63/64 of the gas left (EIP-150), so a rule read gets its full RULE_READ_GAS
    ///      only when the caller holds that plus a 64th of it, plus the cost of the call itself (a cold account read
    ///      is 2,600) and the few instructions before it. 5,000 covers that with room to spare.
    uint256 private constant RULE_READ_GAS_FLOOR = RULE_READ_GAS + RULE_READ_GAS / 63 + 5_000;

    mapping(address token => int24) private _tickSpacing;

    /// @notice Purchases of `token` trade in Aero's USDC pool `pool`, named to the router by `tickSpacing`.
    /// @param token The stock token just listed.
    /// @param tickSpacing The spacing the vault passes to Aero's router for this token.
    /// @param pool The pool Aero's factory reported for (USDC, token, tickSpacing) when the token was listed.
    event PoolListed(address indexed token, int24 tickSpacing, address pool);

    error LengthMismatch();
    error BadTickSpacing();
    error NoPool();
    error ZeroMinStockOut();
    error PayerNotCaller();
    error TooLittleReceived(uint256 received, uint256 minStockOut);
    error PayInBalanceMoved(uint256 balanceBefore, uint256 balanceAfter);
    error TransferFailed();
    error RuleGasTooLow();

    /// @notice Deploys the vault with its owner, first approver, service end date and starting token list.
    /// @param initialOwner Holder of the owner powers. Reverts OwnableInvalidOwner if zero.
    /// @param initialApprover The first key whose signature claims and purchases need. Reverts ZeroAddress if zero.
    /// @param serviceEnd_ Unix time in seconds no gift may expire after. Reverts ServiceEndInPast unless it is later
    ///        than the deployment block (V3-C74).
    /// @param tokens Stock tokens to list, each under listToken's rules.
    /// @param tickSpacings The tick spacing of each token's Aero USDC pool, in the same order as `tokens`.
    /// @dev Reverts LengthMismatch when the two lists differ in length, then listToken's error for the first bad
    ///      entry. Emits OwnershipTransferred, ApproverScheduled(0, initialApprover, now), and TokenListed and
    ///      PoolListed for each token.
    constructor(
        address initialOwner,
        address initialApprover,
        uint64 serviceEnd_,
        address[] memory tokens,
        int24[] memory tickSpacings
    ) GiftEscrow(initialOwner, initialApprover, serviceEnd_) {
        uint256 count = tokens.length;
        if (count != tickSpacings.length) revert LengthMismatch();
        // The list refuses a 33rd token, so this loop runs at most MAX_TOKENS times before it reverts.
        for (uint256 i = 0; i < count; ++i) {
            _listWithPool(tokens[i], tickSpacings[i]);
        }
    }

    /// @notice Takes native coin and does nothing else. Aero's router sends any ETH it holds to its caller after a
    ///         swap, and anyone can force a wei onto the router, so without this every purchase could be made to
    ///         revert. No gift is ever owed native coin; rescueSurplus(address(0), to) sends it out (V3-C34).
    /// @dev Outside the shared guard on purpose, because the router's push arrives in the middle of a purchase. It
    ///      writes nothing and calls nothing (V3-C4).
    receive() external payable {}

    /// @notice Buys the gift's stock with the payer's USDC on Aero and records the gift, all in one call. Funds a
    ///         personal gift (one slot) or a drop (up to 500 slots). The payer becomes the gift's sender.
    /// @param t The terms: a listed stock token, the slot count, the open time (0 for now), the expiry, an optional
    ///        holder gate (token and minimum, or both zero) and the one-time claim key's address.
    /// @param note At most 512 bytes, kept on chain as given.
    /// @param keyProof A 65-byte signature by t.claimKey over keyProofDigest(b.payer).
    /// @param b The purchase: payer, USDC in, the least stock out and the deadline.
    /// @param payment Empty to pay by allowance, which only the payer may submit. Otherwise the payer's signature
    ///        over USDC's ReceiveWithAuthorization(from = payer, to = this vault, value = amountIn, validAfter = 0,
    ///        validBefore = deadline, nonce = buyNonce(termsHash(t, note), amountIn, minStockOut, poolRoute(t.token),
    ///        deadline)), which anyone may submit (V3-C85).
    /// @param serverOk A 65-byte signature by approver() over serverOkDigest(payer, termsHash(t, note), amountIn,
    ///        minStockOut, poolRoute(t.token), deadline) (V3-C17).
    /// @return giftId The new gift's id.
    /// @dev Reverts EnforcedPause; ZeroAddress for a zero payer; ZeroAmount for zero USDC in; ZeroMinStockOut
    ///      (V3-C20); every _checkTerms error, the key proof bound to the payer (V3-C14, V3-C15), SenderNotAllowed
    ///      for a payer the token's sender policy already refuses (V3-C35, V3-C36) and SenderCannotReceive for one
    ///      its receiver policy refuses, since every way back pays the payer (V3-C36); ServerOkExpired,
    ///      ServerOkWindowTooLong or BadServerOk (V3-C17), which a stopped approver does not cause (V3-C80), and
    ///      BadServerOk too when the token now trades in another pool than the one the serverOk was signed for;
    ///      PayerNotCaller when payment is empty and the caller is not the payer (V3-C14); USDC's own error for a
    ///      bad, used or expired authorization, or one signed for another pool (V3-C16); the router's own error for
    ///      too little out; TooLittleReceived when the vault's measured stock gain is below minStockOut (V3-C3,
    ///      V3-C20); PayInBalanceMoved when the vault's USDC does not end where it began (V3-C19); the token's error,
    ///      TransferFailed or PayoutMismatch on the remainder (V3-C1); ZeroAmount when the stock received is less
    ///      than one unit per slot; RuleGasTooLow when the caller left too little gas for a token, Policy Registry
    ///      or factory rule read to get its full RULE_READ_GAS. Emits GiftCreated and GiftBought, whose amountIn is
    ///      the USDC actually spent after any unspent part went back to the payer.
    function buyAndGift(
        GiftTerms calldata t,
        bytes calldata note,
        bytes calldata keyProof,
        Buy calldata b,
        bytes calldata payment,
        bytes calldata serverOk
    ) external nonReentrant whenNotPaused returns (uint256 giftId) {
        bytes32 terms = _checkBuy(t, note, keyProof, b, serverOk);
        (uint256 received, uint256 spent) = _buy(t.token, b, terms, payment);
        giftId = _recordBuy(t, note, b, received, spent);
    }

    /// @notice Lets new gifts and purchases use `token`, trading in its Aero USDC pool with `tickSpacing`
    ///         (V3-C21, V3-C37).
    /// @param token A Coinbase stock token (a created B20 ASSET token).
    /// @param tickSpacing The tick spacing that names the token's USDC pool to Aero's router.
    /// @dev Only the owner. Reverts BadTickSpacing unless tickSpacing is above zero; NoPool unless Aero's factory
    ///      reports a pool for (USDC, token, tickSpacing), read fail closed; then ZeroAddress, AlreadyListed,
    ///      NotStockToken (USDC, or anything that is not a created B20 ASSET token) or TooManyTokens; RuleGasTooLow
    ///      when the caller left too little gas for the factory reads. Emits TokenListed and PoolListed.
    function listToken(address token, int24 tickSpacing) external nonReentrant onlyOwner {
        _listWithPool(token, tickSpacing);
    }

    /// @notice Stops new gifts and purchases in `token`. Gifts already made in it keep their claims and every exit
    ///         (V3-C7).
    /// @param token A listed token.
    /// @dev Only the owner. Reverts NotListed. Forgets the token's tick spacing, so listing it again names its pool
    ///      afresh, and listing it at another spacing changes poolRoute, which kills every order signed for the old
    ///      pool. Emits TokenDelisted.
    function delistToken(address token) external nonReentrant onlyOwner {
        _delist(token);
        delete _tickSpacing[token];
    }

    /// @notice The tick spacing of the Aero USDC pool a listed token's purchases trade in.
    /// @param token The token to read.
    /// @return The listed tick spacing, or zero for a token that is not listed.
    function tickSpacingOf(address token) external view returns (int24) {
        return _tickSpacing[token];
    }

    /// @notice The route a purchase of `token` is signed for: the hash of the tick spacing that names its listed Aero
    ///         USDC pool (V3-C16, V3-C17, V3-C21). ServerOk and the payer's USDC nonce both carry it, so an order
    ///         signed before the owner points the token at another pool fails instead of trading there.
    /// @param token The token to read.
    /// @return keccak256(abi.encode(tickSpacingOf(token))). For a token that is not listed it is the hash of zero,
    ///         which no purchase reaches, because creation refuses an unlisted token first.
    /// @dev The spacing, not the pool address, because the spacing is what the router is handed, and Aero keeps
    ///      one pool per pair and spacing, checked at listing.
    function poolRoute(address token) public view returns (bytes32) {
        return keccak256(abi.encode(_tickSpacing[token]));
    }

    /// @notice The USDC authorization nonce a payer signs for one purchase (V3-C16). The vault builds it from every
    ///         term that shapes the result and never reads it from call data, so changing any of them, or replaying
    ///         the signature on another chain or vault, breaks the payer's signature.
    /// @param terms termsHash of the gift being bought, which carries the single-use claim key.
    /// @param amountIn USDC to spend, in 6-decimal units.
    /// @param minStockOut The least stock the payer accepts, in raw units.
    /// @param route poolRoute of the gift's token, so a payment signed for one pool cannot pay for a trade in another.
    /// @param deadline The purchase deadline, also the authorization's validBefore.
    /// @return keccak256(abi.encode(BUY_TAG, chain id, this vault, terms, amountIn, minStockOut, route, deadline)).
    function buyNonce(bytes32 terms, uint256 amountIn, uint256 minStockOut, bytes32 route, uint64 deadline)
        public
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(BUY_TAG, block.chainid, address(this), terms, amountIn, minStockOut, route, deadline)
        );
    }

    /// @notice The share count one slot stands for today, from the token's own multiplier after splits and
    ///         dividends. Raw amounts never change; this number can (V3-C38).
    /// @param giftId The gift to read.
    /// @return The token's toUIAmount(amountPerSlot). Zero for an id that was never created.
    /// @dev A display read only. Reverts only if the token's own toUIAmount reverts.
    function giftSharesPerSlot(uint256 giftId) external view returns (uint256) {
        Gift storage gift = _giftAt(giftId);
        if (gift.state == State.None) return 0;
        return IB20Asset(gift.token).toUIAmount(gift.amountPerSlot);
    }

    /// @dev V3-C9, C10, C14, C15, C17, C20, C21, C36, C37: every check that needs no outside call that moves value.
    ///      A stopped approver still passes _checkServerOk, because a stop shuts claims only (V3-C80). The route is
    ///      read after _checkTerms has refused an unlisted token, and the shared guard keeps the listing from
    ///      changing before _pull and _swap read it again.
    function _checkBuy(
        GiftTerms calldata t,
        bytes calldata note,
        bytes calldata keyProof,
        Buy calldata b,
        bytes calldata serverOk
    ) private returns (bytes32 terms) {
        if (b.payer == address(0)) revert ZeroAddress();
        if (b.amountIn == 0) revert ZeroAmount();
        if (b.minStockOut == 0) revert ZeroMinStockOut();
        _checkTerms(t, note, keyProof, b.payer);
        terms = termsHash(t, note);
        _checkServerOk(b.payer, terms, b.amountIn, b.minStockOut, poolRoute(t.token), b.deadline, serverOk);
    }

    /// @dev V3-C3, C18 to C21. Pulls the payer's USDC, swaps all of it for `token`, and returns the stock that
    ///      arrived, measured by balance, and the USDC actually spent.
    function _buy(address token, Buy calldata b, bytes32 terms, bytes calldata payment)
        private
        returns (uint256 received, uint256 spent)
    {
        IERC20 usdc = IERC20(USDC);
        IERC20 stock = IERC20(token);
        uint256 usdcBefore = usdc.balanceOf(address(this));
        uint256 stockBefore = stock.balanceOf(address(this));

        _pull(token, b, terms, payment);
        _swap(token, b);

        // The router's amountOut is the pool's arithmetic; only the balance says what the vault can pay out.
        received = stock.balanceOf(address(this)) - stockBefore;
        if (received < b.minStockOut) revert TooLittleReceived(received, b.minStockOut);
        spent = _settlePayIn(usdc, b, usdcBefore);
    }

    /// @dev V3-C14, V3-C16, V3-C78, V3-C85. Tokens come in only from the payer, for exactly amountIn.
    function _pull(address token, Buy calldata b, bytes32 terms, bytes calldata payment) private {
        if (payment.length == 0) {
            // The batch path. Only the caller's own allowance is ever spent, so nobody can buy with an approval
            // someone else gave the vault.
            if (b.payer != msg.sender) revert PayerNotCaller();
            IERC20(USDC).safeTransferFrom(msg.sender, address(this), b.amountIn);
        } else {
            // The relayed path. USDC refuses receiveWithAuthorization from anyone but the payee, so a stranger who
            // copies the signature out of a pending transaction cannot spend it first, which permit and
            // transferWithAuthorization would allow.
            bytes32 nonce = buyNonce(terms, b.amountIn, b.minStockOut, poolRoute(token), b.deadline);
            IUSDCReceiveWithAuthorization(USDC).receiveWithAuthorization(
                b.payer, address(this), b.amountIn, 0, b.deadline, nonce, payment
            );
        }
    }

    /// @dev V3-C18, V3-C21. The router pulls only from its caller, so the vault approves it for exactly amountIn,
    ///      for this one swap, in the pool the owner listed, and takes the allowance back before returning.
    function _swap(address token, Buy calldata b) private {
        IERC20(USDC).forceApprove(ROUTER, b.amountIn);
        // The returned amountOut is never used (V3-C3); _buy measures the balance instead.
        // forge-lint: disable-start(unused-return)
        IAeroSwapRouter(ROUTER).exactInputSingle(
            IAeroSwapRouter.ExactInputSingleParams({
                tokenIn: USDC,
                tokenOut: token,
                tickSpacing: _tickSpacing[token],
                recipient: address(this),
                deadline: b.deadline,
                amountIn: b.amountIn,
                amountOutMinimum: b.minStockOut,
                sqrtPriceLimitX96: 0
            })
        );
        // forge-lint: disable-end(unused-return)
        IERC20(USDC).forceApprove(ROUTER, 0);
    }

    /// @dev V3-C19. A partial fill leaves part of the payer's USDC here, and it goes straight back to the payer.
    ///      Any other end state, including more USDC than the payer paid in, reverts, so USDC already in the vault
    ///      is never spent or handed out by a purchase.
    function _settlePayIn(IERC20 usdc, Buy calldata b, uint256 usdcBefore) private returns (uint256 spent) {
        uint256 usdcAfter = usdc.balanceOf(address(this));
        spent = b.amountIn;
        if (usdcAfter > usdcBefore) {
            uint256 unspent = usdcAfter - usdcBefore;
            if (unspent > spent) revert PayInBalanceMoved(usdcBefore, usdcAfter);
            spent -= unspent;
            usdc.safeTransfer(b.payer, unspent);
            usdcAfter = usdc.balanceOf(address(this));
        }
        if (usdcAfter != usdcBefore) revert PayInBalanceMoved(usdcBefore, usdcAfter);
    }

    /// @dev V3-C1, V3-C3. Splits what arrived into equal slots, pays the remainder to the payer and records the gift.
    function _recordBuy(
        GiftTerms calldata t,
        bytes calldata note,
        Buy calldata b,
        uint256 received,
        uint256 spent
    ) private returns (uint256 giftId) {
        uint256 amountPerSlot = received / t.slots;
        uint256 remainder = received % t.slots;
        // Paid before _record, so the memo is the id _record is about to hand out. The shared guard keeps any other
        // gift from taking that id in between. Measured like every other payout, so a token that takes more than
        // the remainder cannot leave the new gift short of what _record is about to owe it.
        if (remainder != 0) _payExact(t.token, b.payer, remainder, nextGiftId);
        giftId = _record(t, note, b.payer, amountPerSlot);
        // The swap and the remainder ran under the one shared guard, so nothing could re-enter to reorder or fake
        // this log.
        // forge-lint: disable-next-line(reentrancy-events)
        emit GiftBought(giftId, b.payer, spent, received, remainder);
    }

    /// @dev listToken's checks, shared with the constructor. The pool read fails closed: a failed call, a short or
    ///      long answer, zero, or a word wider than an address all mean no pool.
    function _listWithPool(address token, int24 tickSpacing) private {
        // The constructor lists its starting tokens in a loop, and one bad token must fail the deploy.
        // forge-lint: disable-start(require-revert-in-loop)
        if (tickSpacing <= 0) revert BadTickSpacing();
        (bool ok, uint256 pool) =
            _readRule(CL_FACTORY, abi.encodeCall(IAeroCLFactory.getPool, (USDC, token, tickSpacing)));
        if (!ok || pool == 0 || pool > type(uint160).max) revert NoPool();
        // forge-lint: disable-end(require-revert-in-loop)
        _list(token);
        _tickSpacing[token] = tickSpacing;
        // The only calls before this point are static reads, which cannot change state. The cast is safe because
        // a wider word was refused above.
        // forge-lint: disable-next-line(reentrancy-events, unsafe-typecast)
        emit PoolListed(token, tickSpacing, address(uint160(pool)));
    }

    /// @dev V3-C6, V3-C40: every payout carries the gift id as the token's memo. B20 tokens have no receive hooks.
    function _pay(address token, address to, uint256 amount, uint256 giftId) internal override {
        // Every entry point that reaches a payout holds the shared guard, so no state written after this call can
        // be read half-done by a re-entry.
        // forge-lint: disable-next-line(reentrancy-no-eth)
        if (!IB20(token).transferWithMemo(to, amount, bytes32(giftId))) revert TransferFailed();
    }

    /// @dev V3-C35, fail closed: the token's live sender policy, answered by the Policy Registry.
    function _senderAllowed(address token, address sender) internal view override returns (bool) {
        return _authorized(token, B20Constants.TRANSFER_SENDER_POLICY, sender);
    }

    /// @dev V3-C36, fail closed. A B20 token judges the receiving side by its own receiver policy, which can refuse
    ///      an account the sender policy allows, so the default (the sender policy) would let through a gift whose
    ///      four exits all revert.
    function _senderCanReceive(address token, address sender) internal view override returns (bool) {
        return _authorized(token, B20Constants.TRANSFER_RECEIVER_POLICY, sender);
    }

    /// @dev V3-C36, fail closed. The token checks these roles on every transfer the vault takes part in: the pool
    ///      sends the stock to the vault as receiver, and every payout has the vault as sender and executor.
    function _vaultCanHoldAndSend(address token) internal view override returns (bool) {
        return _transfersOpen(token) && _authorized(token, B20Constants.TRANSFER_RECEIVER_POLICY, address(this))
            && _authorized(token, B20Constants.TRANSFER_SENDER_POLICY, address(this))
            && _authorized(token, B20Constants.TRANSFER_EXECUTOR_POLICY, address(this));
    }

    /// @dev V3-C24. A send to USDC or to any live B20 token succeeds on chain and strands the stock there, since a
    ///      token cannot send its own balance. Stock sent to Aero's router can be swept out by anyone. GiftEscrow
    ///      already refuses zero and this vault.
    function _refusedRecipient(address account) internal view override returns (bool) {
        return account == USDC || account == ROUTER || _isLiveB20(account);
    }

    /// @dev V3-C37. Only a created B20 ASSET token, never USDC.
    function _isStockToken(address token) internal view override returns (bool) {
        return token != USDC && _isAssetB20(token);
    }

    /// @dev isB20 is only an address-shape check, so isB20Initialized confirms the factory created the token, and
    ///      byte 10 of the address names the variant. All three answers come from Base's own factory, not from a
    ///      list Moi keeps. Which company issued the token is the owner's call.
    function _isAssetB20(address token) private view returns (bool) {
        if (bytes20(token)[10] != bytes1(uint8(IB20Factory.B20Variant.ASSET))) return false;
        (bool ok, uint256 shaped) =
            _readRule(StdPrecompiles.B20_FACTORY_ADDRESS, abi.encodeCall(IB20Factory.isB20, (token)));
        if (!ok || shaped != 1) return false;
        uint256 created;
        (ok, created) =
            _readRule(StdPrecompiles.B20_FACTORY_ADDRESS, abi.encodeCall(IB20Factory.isB20Initialized, (token)));
        return ok && created == 1;
    }

    /// @dev The address prefix alone would also catch ordinary accounts, so the factory's liveness answer decides.
    ///      Fails closed: an unreadable answer counts as a live token.
    function _isLiveB20(address account) private view returns (bool) {
        (bool ok, uint256 created) =
            _readRule(StdPrecompiles.B20_FACTORY_ADDRESS, abi.encodeCall(IB20Factory.isB20Initialized, (account)));
        return !ok || created != 0;
    }

    /// @dev Fail closed: true only when the token answers exactly "not paused" for TRANSFER.
    function _transfersOpen(address token) private view returns (bool) {
        (bool ok, uint256 paused) = _readRule(token, abi.encodeCall(IB20.isPaused, (IB20.PausableFeature.TRANSFER)));
        return ok && paused == 0;
    }

    /// @dev Fail closed. The policy id is read from the token on every call and the Policy Registry answers for it,
    ///      which covers any list type, composites and inverted ids. True only when both reads return one
    ///      well-formed word and the answer is exactly true. Never reverts.
    function _authorized(address token, bytes32 scope, address account) private view returns (bool) {
        (bool ok, uint256 policy) = _readRule(token, abi.encodeCall(IB20.policyId, (scope)));
        if (!ok || policy > type(uint64).max) return false;
        uint256 answer;
        (ok, answer) = _readRule(
            StdPrecompiles.POLICY_REGISTRY_ADDRESS,
            // forge-lint: disable-next-line(unsafe-typecast)
            abi.encodeCall(IPolicyRegistry.isAuthorized, (uint64(policy), account))
        );
        return ok && answer == 1;
    }

    /// @dev Every token, Policy Registry and factory rule read goes through here, capped at RULE_READ_GAS. A read
    ///      handed less than that could fail for want of gas alone and be taken as a refusal, so a caller that
    ///      leaves too little is refused with its own error instead, never BadRecipient, NoPool, NotStockToken,
    ///      SenderNotAllowed, SenderCannotReceive or VaultCannotHoldAndSend.
    function _readRule(address target, bytes memory data) private view returns (bool ok, uint256 word) {
        // The constructor's listing loop reaches this too, and a starved read there must fail the deploy.
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (gasleft() < RULE_READ_GAS_FLOOR) revert RuleGasTooLow();
        return _readWord(target, data, RULE_READ_GAS);
    }
}
