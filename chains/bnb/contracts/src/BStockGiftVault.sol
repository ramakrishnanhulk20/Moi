// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {LowLevelCall} from "@openzeppelin/contracts/utils/LowLevelCall.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";

/// @title IBStock
/// @notice The two bStock getters that name the contracts judging the token's transfers.
interface IBStock {
    /// @notice The compliance contract the token asks about every party to a transfer.
    /// @return The compliance contract address.
    function compliance() external view returns (address);

    /// @notice The contract that says whether the token's transfers are paused.
    /// @return The pause contract address.
    function pauseManager() external view returns (address);
}

/// @title IBStockCompliance
/// @notice The bStock compliance contract (0x53dBa7Aa...14F4 when this was written).
interface IBStockCompliance {
    /// @notice Reverts when `user` is blocked for `token` or sanctioned, and returns nothing otherwise.
    /// @param token The token being moved.
    /// @param user The address being judged.
    function checkIsCompliant(address token, address user) external view;
}

/// @title IBStockPause
/// @notice The bStock pause contract (0x9fc74Be6...700a when this was written).
interface IBStockPause {
    /// @notice Whether every transfer, mint and burn of `token` is paused, on its own or with all tokens.
    /// @param token The token to ask about.
    /// @return True while the token is paused.
    function isTokenPaused(address token) external view returns (bool);
}

/// @title IPermit2
/// @notice The one Permit2 signature transfer the vault uses for relayed purchases.
interface IPermit2 {
    struct TokenPermissions {
        address token;
        uint256 amount;
    }

    struct PermitTransferFrom {
        TokenPermissions permitted;
        uint256 nonce;
        uint256 deadline;
    }

    struct SignatureTransferDetails {
        address to;
        uint256 requestedAmount;
    }

    /// @notice Moves `transferDetails.requestedAmount` of `permit.permitted.token` from `owner` to
    ///         `transferDetails.to`, if `owner` signed this permit, with the caller as spender and `witness` bound.
    /// @param permit The token, the most it may move, the nonce and the deadline the owner signed.
    /// @param transferDetails Where the tokens go and how many.
    /// @param owner The signer, whose tokens move.
    /// @param witness The hash of the extra data the owner signed.
    /// @param witnessTypeString The EIP-712 type of the witness, as Permit2 expects it.
    /// @param signature The owner's signature.
    function permitWitnessTransferFrom(
        PermitTransferFrom calldata permit,
        SignatureTransferDetails calldata transferDetails,
        address owner,
        bytes32 witness,
        string calldata witnessTypeString,
        bytes calldata signature
    ) external;
}

/// @title BStockGiftVault
/// @notice Moi's version 3 gift vault on BNB Chain. It holds bStocks for personal gifts and drops under the shared
///         GiftEscrow rules. buyAndGift buys the stock with the sender's USDT through Binance's trading contract and
///         records the gift in the same call. That trading contract has no published source and one key can
///         replace its code, so the vault treats it as hostile: a purchase goes through only if the vault's USDT
///         ends where it began, at least the sender's minimum of the gift's stock arrived, and no other token that
///         open gifts are owed went down. Every owed token is watched, listed or delisted; the only one left out is
///         a token whose balance cannot be read before or after the trade, since no gift in it can pay out anyway.
///         Only tokens with the bStock proxy's code can be listed, so that is a bStock whose own code broke.
/// @dev Rule numbers V3-C1 to V3-C85 point to the version 3 threat model, sections C and E. Amounts are raw token
///      units. No fee, no upgrade.
contract BStockGiftVault is GiftEscrow {
    using SafeERC20 for IERC20;

    /// @notice One purchase. `payer` pays, becomes the gift's sender and gets back any USDT the trade did not
    ///         spend and the stock that did not divide evenly into slots.
    struct Buy {
        address payer;
        uint256 amountIn;
        uint256 minStockOut;
        uint64 deadline;
    }

    /// @notice BSC-USD, the coin purchases are paid in. It has no permit and no signed transfer.
    address public constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    /// @notice Binance's trading contract, the only address a purchase sends caller-supplied bytes to (V3-C21).
    address public constant TRADER = 0xB44446b0c8E56988c34f7Ff73Ae904982b5FdDA5;
    /// @notice The only trading contract function a purchase may call (V3-C21).
    bytes4 public constant TRADE_SELECTOR = 0xad43f73d;
    /// @notice Uniswap's Permit2, which pulls USDT on the payer's signature for relayed purchases (V3-C16).
    address public constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    /// @notice EIP-712 type of the data a payer's Permit2 signature binds besides the amount (V3-C16).
    bytes32 public constant MOI_BUY_TYPEHASH =
        keccak256("MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)");
    /// @notice The witness type string Permit2 needs to rebuild the payer's signed message (V3-C16).
    string public constant WITNESS_TYPE_STRING =
        "MoiBuy witness)MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)TokenPermissions(address token,uint256 amount)";
    /// @notice Gas given to each read of a token's rules: its compliance and pause getters, the compliance check
    ///         and the pause check.
    /// @dev Worked out from the verified sources: a cold getter read through the token's beacon proxy is about
    ///      16,000 gas (three cold accounts, three cold storage reads) and the compliance check about 10,000 (one
    ///      cold account, three storage reads), so 100,000 leaves room for a heavier rule set. A rule set that needs
    ///      more reads as "not allowed" or "paused", which only ever refuses the caller's own claim or purchase
    ///      (V3-C35, V3-C36). A caller who leaves too little gas for the full 100,000 gets RuleGasTooLow instead.
    uint256 public constant RULE_READ_GAS = 100_000;

    /// @dev The EVM forwards at most 63/64 of the gas left (EIP-150), so a rule read gets its full RULE_READ_GAS
    ///      only when the caller holds RULE_READ_GAS plus a 64th of it, plus the cost of the call itself (a cold
    ///      account read is 2,600) and the few instructions before it. 5,000 covers that with room to spare, as
    ///      GiftEscrow's gate floor does.
    uint256 private constant RULE_GAS_FLOOR = RULE_READ_GAS + RULE_READ_GAS / 63 + 5_000;

    /// @notice The runtime code hash every token must have to be listed or treated as a stock (V3-C24, V3-C37).
    /// @dev All of Binance's bStocks are one beacon proxy whose beacon address is part of its code, so this hash
    ///      binds a token to Binance's beacon: anyone can deploy a token that names the real compliance and pause
    ///      contracts, but not one with this code that points anywhere else. A beacon upgrade changes the code the
    ///      proxies run, never this hash, so a future bStock shape needs a new vault.
    bytes32 public immutable stockCodehash;

    error ZeroCodehash();
    error ZeroMinimum();
    error BadTradeCall();
    error PayerNotCaller();
    error TradeFailed();
    error UsdtNotRestored();
    error StockShort();
    error OtherTokenMoved(address token);
    error RuleGasTooLow();

    /// @notice Sets the owner, the first approver and the service end date, and lists the starting stocks.
    /// @param initialOwner Holder of the owner powers. Reverts OwnableInvalidOwner if zero.
    /// @param initialApprover The first key whose signature claims and purchases need. Reverts ZeroAddress if zero.
    /// @param serviceEnd_ Unix time in seconds no gift may expire after. Reverts ServiceEndInPast unless later than
    ///        the deployment block.
    /// @param stockCodehash_ The bStock proxy's runtime code hash, fixed for the vault's life. Reverts ZeroCodehash
    ///        if zero.
    /// @param tokens bStocks to list, under listToken's rules (ZeroAddress, AlreadyListed, NotStockToken,
    ///        TooManyTokens).
    /// @dev Emits OwnershipTransferred, ApproverScheduled and one TokenListed per token.
    constructor(
        address initialOwner,
        address initialApprover,
        uint64 serviceEnd_,
        bytes32 stockCodehash_,
        address[] memory tokens
    ) GiftEscrow(initialOwner, initialApprover, serviceEnd_) {
        if (stockCodehash_ == bytes32(0)) revert ZeroCodehash();
        stockCodehash = stockCodehash_;
        // _list refuses a 33rd token, so this runs at most MAX_TOKENS + 1 times whatever the deployer passes.
        for (uint256 i = 0; i < tokens.length; ++i) {
            _list(tokens[i]);
        }
    }

    /// @notice Takes native coin and does nothing else. The trading contract's code is unpublished and one key can
    ///         replace it, so if it ever pushes leftover BNB to its caller after a trade, a vault that refused the
    ///         coin would revert every purchase. No gift is ever owed native coin; rescueSurplus(address(0), to)
    ///         sends it out (V3-C34).
    /// @dev Outside the shared guard on purpose, because such a push arrives in the middle of a purchase. It writes
    ///      nothing and calls nothing (V3-C4).
    receive() external payable {}

    /// @notice Buys a listed bStock with the payer's USDT through the trading contract and records it as a personal
    ///         gift (one slot) or a drop (up to 500 slots) in the same call. Either the gift exists afterwards or
    ///         nothing moved.
    /// @param t The terms: a listed stock token, the slot count, the open time (0 for now), the expiry, an optional
    ///        holder gate and the one-time claim key's address.
    /// @param note At most 512 bytes, kept on chain as given.
    /// @param keyProof A 65-byte signature by t.claimKey over keyProofDigest(b.payer) (V3-C15).
    /// @param b The payer, the USDT to spend, the least stock to accept and the deadline for serverOk and Permit2.
    /// @param routerCallData The trading contract call Moi's server checked, starting with TRADE_SELECTOR.
    /// @param payment Empty to pull b.amountIn by allowance from the caller, who must be b.payer. Otherwise
    ///        abi.encode(uint256 nonce, bytes signature) for a Permit2 transfer signed by b.payer, which anyone may
    ///        submit (V3-C85).
    /// @param serverOk The approver's signature over serverOkDigest(b.payer, termsHash(t, note), b.amountIn,
    ///        b.minStockOut, keccak256(routerCallData), b.deadline) (V3-C17). Works while the approver is stopped.
    /// @return giftId The new gift's id.
    /// @dev Reverts EnforcedPause; ZeroAddress for a zero payer; ZeroAmount for a zero amountIn; ZeroMinimum;
    ///      BadTradeCall for call data shorter than 4 bytes or with another selector; every _checkTerms error;
    ///      RuleGasTooLow when the caller left too little gas for a token rule read to get its full RULE_READ_GAS;
    ///      ServerOkExpired, ServerOkWindowTooLong or BadServerOk; PayerNotCaller; the token's or Permit2's own
    ///      error for a failed pull; BalanceReadGasTooLow when too little gas is left to read an owed token's
    ///      balance with its full BALANCE_READ_GAS; TradeFailed when the trading contract reverts; UsdtNotRestored
    ///      when more USDT came back than was paid in or, after any unspent USDT went back to the payer, the vault's
    ///      USDT is not where it began (V3-C19); StockShort when the gift's token rose by less than b.minStockOut
    ///      (V3-C20); OtherTokenMoved(token) when another token open gifts are owed, read both before and after the
    ///      trade, fell (V3-C21); ZeroAmount when the stock received is less than one unit per slot
    ///      (V3-C3); PayoutMismatch(token) unless the vault's stock fell by exactly the remainder sent back (V3-C1);
    ///      or a transfer error while returning unspent USDT or the remainder. The trading contract is approved for
    ///      exactly b.amountIn and back to zero before any check (V3-C18). Emits GiftCreated, then GiftBought, whose
    ///      amountIn is the USDT actually spent.
    function buyAndGift(
        GiftTerms calldata t,
        bytes calldata note,
        bytes calldata keyProof,
        Buy calldata b,
        bytes calldata routerCallData,
        bytes calldata payment,
        bytes calldata serverOk
    ) external nonReentrant whenNotPaused returns (uint256 giftId) {
        bytes32 witness = _checkPurchase(t, note, keyProof, b, routerCallData, serverOk);
        giftId = _tradeAndRecord(t, note, b, routerCallData, payment, witness);
    }

    /// @notice Lets new gifts use `token`.
    /// @param token A bStock: code whose hash is stockCodehash, and a compliance() that names a contract with code.
    /// @dev Only the owner. Reverts ZeroAddress, AlreadyListed, NotStockToken (USDT and any token with other code
    ///      included, V3-C37), TooManyTokens (V3-C8) or RuleGasTooLow (too little gas left to read the compliance
    ///      getter in full). Emits TokenListed.
    function listToken(address token) external nonReentrant onlyOwner {
        _list(token);
    }

    /// @notice Stops new gifts using `token`. Gifts already made in it keep their claims and every exit (V3-C7).
    /// @param token A listed token.
    /// @dev Only the owner. Reverts NotListed. Emits TokenDelisted.
    function delistToken(address token) external nonReentrant onlyOwner {
        _delist(token);
    }

    function _pay(address token, address to, uint256 amount, uint256) internal override {
        IERC20(token).safeTransfer(to, amount);
    }

    function _senderAllowed(address token, address sender) internal view override returns (bool) {
        return _compliant(token, sender);
    }

    /// @dev checkIsCompliant(token, user) is one rule that covers a user both sending and receiving the token, and
    ///      _senderAllowed has just asked it about this sender in the same creation check, so asking again would
    ///      only repeat the read (V3-C35, V3-C36).
    function _senderCanReceive(address, address) internal pure override returns (bool) {
        return true;
    }

    /// @dev The vault is the receiver at creation and the sender and caller at payout, so one compliance check on
    ///      its own address covers every role (V3-C36).
    function _vaultCanHoldAndSend(address token) internal view override returns (bool) {
        return _compliant(token, address(this)) && !_paused(token);
    }

    /// @dev V3-C24, chain part. A stock, the pay-in coin, the trading contract, Permit2, or a compliance or pause
    ///      contract a stock names, holding a slot would strand it for good: each can receive a bStock and none can
    ///      send it on. Stocks are refused by the chain's own stock test rather than the list, so a delisted bStock
    ///      that gifts still owe, or one never listed here, is refused too. This hook is not told which gift is being
    ///      claimed, so the rule contracts refused are the ones every listed token and every token open gifts are
    ///      owed names at this block. An address without code can be none of these, so a plain wallet costs one
    ///      code-size read. It does not cover any other address that cannot use the stock, such as the old vault,
    ///      nor a stock or rule contract behind a getter that has stopped answering within RULE_READ_GAS.
    function _refusedRecipient(address account) internal view override returns (bool) {
        if (account == USDT || account == TRADER || account == PERMIT2) return true;
        if (account.code.length == 0) return false;
        return _isStockToken(account) || _isRuleContract(account);
    }

    /// @dev The code hash comes before the getter read, so a token with any other code is never called at all.
    function _isStockToken(address token) internal view override returns (bool) {
        return token != USDT && token.code.length != 0 && token.codehash == stockCodehash
            && _ruleContract(token, IBStock.compliance.selector) != address(0);
    }

    /// @dev Every purchase check that needs no money moved (V3-C9, C10, C14, C15, C20, C21), then the purchase
    ///      approval (V3-C17). Returns the Permit2 witness, so a payer's signature covers the terms, the minimum,
    ///      the router bytes and the deadline (V3-C16).
    function _checkPurchase(
        GiftTerms calldata t,
        bytes calldata note,
        bytes calldata keyProof,
        Buy calldata b,
        bytes calldata routerCallData,
        bytes calldata serverOk
    ) private returns (bytes32 witness) {
        if (b.payer == address(0)) revert ZeroAddress();
        if (b.amountIn == 0) revert ZeroAmount();
        if (b.minStockOut == 0) revert ZeroMinimum();
        if (routerCallData.length < 4 || bytes4(routerCallData[:4]) != TRADE_SELECTOR) revert BadTradeCall();
        _checkTerms(t, note, keyProof, b.payer);
        // V3-C17: hashing the exact bytes means the call Moi checked is the call that runs.
        bytes32 route = keccak256(routerCallData);
        bytes32 terms = termsHash(t, note);
        _checkServerOk(b.payer, terms, b.amountIn, b.minStockOut, route, b.deadline, serverOk);
        witness = keccak256(abi.encode(MOI_BUY_TYPEHASH, terms, b.minStockOut, route, b.deadline));
    }

    /// @dev Its own frame, because buyAndGift's seven arguments leave no stack room there for both figures the
    ///      trade returns.
    function _tradeAndRecord(
        GiftTerms calldata t,
        bytes calldata note,
        Buy calldata b,
        bytes calldata routerCallData,
        bytes calldata payment,
        bytes32 witness
    ) private returns (uint256 giftId) {
        (uint256 received, uint256 spent) = _payAndTrade(t.token, b, routerCallData, payment, witness);
        giftId = _recordPurchase(t, note, b, received, spent);
    }

    /// @dev Pulls the USDT, runs the trade and checks what it did. Returns the measured rise in `stock` and the
    ///      USDT the payer actually spent.
    function _payAndTrade(
        address stock,
        Buy calldata b,
        bytes calldata routerCallData,
        bytes calldata payment,
        bytes32 witness
    ) private returns (uint256 received, uint256 spent) {
        uint256 usdtBefore = IERC20(USDT).balanceOf(address(this));
        _pull(b, payment, witness);

        uint256 stockBefore = IERC20(stock).balanceOf(address(this));
        (address[] memory watched, uint256[] memory othersBefore) = _otherBalances(stock);

        // V3-C18: the only allowance the vault ever grants, exact and gone before anything is checked.
        IERC20(USDT).forceApprove(TRADER, b.amountIn);
        // No return data is copied, so an answer of any size never lands in the vault's memory; the trading
        // contract pays for its own.
        if (!LowLevelCall.callNoReturn(TRADER, routerCallData)) revert TradeFailed();
        IERC20(USDT).forceApprove(TRADER, 0);

        spent = _settleUsdt(b, usdtBefore);
        uint256 stockAfter = IERC20(stock).balanceOf(address(this));
        if (stockAfter < stockBefore || stockAfter - stockBefore < b.minStockOut) revert StockShort();
        received = stockAfter - stockBefore;
        _requireOthersKept(watched, othersBefore);
    }

    /// @dev V3-C14: the allowance path pulls only from the caller; the Permit2 path only from the signer, with
    ///      this vault as spender (Permit2 enforces it) and exactly amountIn.
    function _pull(Buy calldata b, bytes calldata payment, bytes32 witness) private {
        if (payment.length == 0) {
            if (b.payer != msg.sender) revert PayerNotCaller();
            IERC20(USDT).safeTransferFrom(msg.sender, address(this), b.amountIn);
            return;
        }
        (uint256 nonce, bytes memory signature) = abi.decode(payment, (uint256, bytes));
        IPermit2(PERMIT2).permitWitnessTransferFrom(
            IPermit2.PermitTransferFrom({
                permitted: IPermit2.TokenPermissions({token: USDT, amount: b.amountIn}),
                nonce: nonce,
                deadline: b.deadline
            }),
            IPermit2.SignatureTransferDetails({to: address(this), requestedAmount: b.amountIn}),
            b.payer,
            witness,
            WITNESS_TYPE_STRING,
            signature
        );
    }

    /// @dev V3-C19. USDT above the starting balance, up to b.amountIn, is the payer's own unspent coin: it goes back
    ///      to them and does not count as spent. More coming back than was paid in, or the balance ending anywhere
    ///      but where it began, reverts the purchase. USDT the vault held before this call is never paid out here.
    function _settleUsdt(Buy calldata b, uint256 usdtBefore) private returns (uint256 spent) {
        IERC20 usdt = IERC20(USDT);
        uint256 usdtAfter = usdt.balanceOf(address(this));
        spent = b.amountIn;
        if (usdtAfter > usdtBefore) {
            uint256 unspent = usdtAfter - usdtBefore;
            if (unspent > spent) revert UsdtNotRestored();
            spent -= unspent;
            usdt.safeTransfer(b.payer, unspent);
            usdtAfter = usdt.balanceOf(address(this));
        }
        if (usdtAfter != usdtBefore) revert UsdtNotRestored();
    }

    /// @dev Splits what arrived into equal slots, records the gift, then sends the leftover to the payer through
    ///      _payExact, so the vault's stock must fall by exactly the remainder (V3-C1, V3-C3). GiftBought carries
    ///      the USDT actually spent, as on Base.
    function _recordPurchase(
        GiftTerms calldata t,
        bytes calldata note,
        Buy calldata b,
        uint256 received,
        uint256 spent
    ) private returns (uint256 giftId) {
        uint256 amountPerSlot = received / t.slots;
        uint256 remainder = received % t.slots;
        giftId = _record(t, note, b.payer, amountPerSlot);
        if (remainder != 0) _payExact(t.token, b.payer, remainder, giftId);
        // Every call above ran under the one shared guard, so nothing could re-enter to reorder this log.
        // forge-lint: disable-next-line(reentrancy-events)
        emit GiftBought(giftId, b.payer, spent, received, remainder);
    }

    /// @dev V3-C21. Every token open gifts are owed, listed or not, other than `stock`, whose balance _readBalance
    ///      can read now, with that balance. A token that cannot be read is left out: no gift in it can pay out
    ///      anyway, because every payout reads that balance, and the vault grants no allowance on it, so it cannot
    ///      freeze purchases of other stocks. _requireOthersKept skips one that fails after the trade for the same
    ///      reason. The set cannot change mid-purchase, because every gift function needs the shared guard, and
    ///      tokens enter it only through a gift in a listed token. With 32 owed tokens a purchase measured 810,555
    ///      gas against plain stand-in tokens. A cold bStock read through its beacon proxy costs a few thousand more,
    ///      so with the real trade a purchase stays under 2,000,000 gas, under 3 percent of the 70,000,000 gas BSC
    ///      block limit GiftVault.sol records. GiftEscrow puts a token that spends nearly all of BALANCE_READ_GAS on
    ///      both reads at about 205,000, so 32 such tokens, which only the owner can list, stay under 10 percent of
    ///      that block.
    function _otherBalances(address stock) private view returns (address[] memory watched, uint256[] memory before) {
        address[] memory owed = _owedTokens();
        uint256 count = owed.length;
        watched = new address[](count);
        before = new uint256[](count);
        uint256 n = 0;
        for (uint256 i = 0; i < count; ++i) {
            address token = owed[i];
            if (token == stock) continue;
            (bool ok, uint256 balance) = _readBalance(token);
            if (!ok) continue;
            watched[n] = token;
            before[n] = balance;
            ++n;
        }
        // Shortens both arrays to the n entries written; memory past them is never read.
        assembly ("memory-safe") {
            mstore(watched, n)
            mstore(before, n)
        }
    }

    /// @dev V3-C21. Reverts OtherTokenMoved(token) when a watched token now reads below its balance before the
    ///      trade. The trading contract holds no allowance on them, so only a power over the token itself could
    ///      lower one; this check makes sure even that cannot pass as a purchase. A watched token whose read fails
    ///      now is skipped, as one that failed before was: a token that can break its own reads can also lie in
    ///      them, so no reading of it is evidence, and none of its gifts can pay out while it stays broken, because
    ///      every payout reads it the same way. Otherwise a token that reads fine only while the vault holds the
    ///      payer's USDT would refuse every purchase. _readBalance refuses a starved read with its own error before
    ///      reading, so the caller's gas limit can never make an honest token look broken and skip it. Tokens no
    ///      open gift is owed are surplus and not watched.
    function _requireOthersKept(address[] memory watched, uint256[] memory before) private view {
        uint256 count = watched.length;
        for (uint256 i = 0; i < count; ++i) {
            (bool ok, uint256 balance) = _readBalance(watched[i]);
            if (ok && balance < before[i]) revert OtherTokenMoved(watched[i]);
        }
    }

    /// @dev V3-C24. Whether `account` is the compliance or pause contract that a listed token, or a token open gifts
    ///      are owed, names now. Each listed token is read once; an owed token that is also listed is not read again.
    ///      The list holds at most MAX_TOKENS tokens, the owed set grows only as the owner lists new stocks, as
    ///      _otherBalances notes, and every read is capped at RULE_READ_GAS. On a BNB Chain fork with the nine
    ///      bStocks listed, a claim to a contract recipient measured 139,379 gas more than one to a plain wallet,
    ///      which never gets here.
    function _isRuleContract(address account) private view returns (bool) {
        address[] storage listed = _listedTokens();
        uint256 listedCount = listed.length;
        for (uint256 i = 0; i < listedCount; ++i) {
            if (_namesAsRules(listed[i], account)) return true;
        }
        address[] memory owed = _owedTokens();
        for (uint256 i = 0; i < owed.length; ++i) {
            if (!isListed[owed[i]] && _namesAsRules(owed[i], account)) return true;
        }
        return false;
    }

    /// @dev Whether `token`'s compliance or pause getter names `account`, read as _ruleContract reads them.
    function _namesAsRules(address token, address account) private view returns (bool) {
        return _ruleContract(token, IBStock.compliance.selector) == account
            || _ruleContract(token, IBStock.pauseManager.selector) == account;
    }

    /// @dev V3-C35, fail closed. True only when the token names a compliance contract with code and that
    ///      contract's checkIsCompliant(token, account) returns within RULE_READ_GAS. A revert, any wrong answer
    ///      from the getter or needing more than RULE_READ_GAS is false. It does not cover a compliance contract
    ///      that wrongly approves a blocked address.
    function _compliant(address token, address account) private view returns (bool success) {
        address rules = _ruleContract(token, IBStock.compliance.selector);
        if (rules == address(0)) return false;
        bytes memory query = abi.encodeCall(IBStockCompliance.checkIsCompliant, (token, account));
        uint256 gasLimit = RULE_READ_GAS;
        _requireRuleGas();
        // The check answers by reverting or not, so nothing is copied back.
        assembly ("memory-safe") {
            success := staticcall(gasLimit, rules, add(query, 0x20), mload(query), 0x00, 0x00)
        }
    }

    /// @dev V3-C36, fail closed. False only when the token names a pause contract with code that answers
    ///      isTokenPaused(token) with exactly the 32-byte word for false. Anything else counts as paused.
    function _paused(address token) private view returns (bool) {
        address pauseRules = _ruleContract(token, IBStock.pauseManager.selector);
        if (pauseRules == address(0)) return true;
        bytes memory query = abi.encodeCall(IBStockPause.isTokenPaused, (token));
        _requireRuleGas();
        (bool ok, uint256 word) = _readWord(pauseRules, query, RULE_READ_GAS);
        return !ok || word != 0;
    }

    /// @dev Calls the no-argument getter `getter` on `token` and returns the contract it names, or zero unless the
    ///      call succeeded within RULE_READ_GAS, answered exactly 32 bytes, those bytes are a non-zero address with
    ///      clean upper bits, and that address has code. The code check matters most: a call to an address with
    ///      no code succeeds, so without it a getter naming a plain wallet would pass every compliance check.
    function _ruleContract(address token, bytes4 getter) private view returns (address) {
        bytes memory query = abi.encodeWithSelector(getter);
        _requireRuleGas();
        (bool ok, uint256 word) = _readWord(token, query, RULE_READ_GAS);
        if (!ok || word == 0 || word > type(uint160).max) return address(0);
        // The cast cannot truncate: word was checked against type(uint160).max just above.
        // forge-lint: disable-next-line(unsafe-typecast)
        address named = address(uint160(word));
        return named.code.length == 0 ? address(0) : named;
    }

    /// @dev Runs last before every capped rule read. A read handed less than RULE_READ_GAS could fail where the
    ///      full amount would pass, and that failure reads as "not allowed" or "paused", blaming the sender, the
    ///      vault or the token for the caller's short gas. So a starved caller is refused with its own error.
    function _requireRuleGas() private view {
        if (gasleft() < RULE_GAS_FLOOR) revert RuleGasTooLow();
    }
}
