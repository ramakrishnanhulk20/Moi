// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IB20} from "base-std/interfaces/IB20.sol";

/// @dev The overload that takes the signature as bytes (selector 0x88b7ab63). USDC checks a smart wallet or a
///      7702-delegated account through ERC-1271 with these bytes untouched, which the v, r, s overload cannot carry.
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

/// @title BuySlice
/// @notice Test harness for the one path the Base gift vault stands on: a USDC authorization the payer signed pays
///         for the purchase, the contract buys one Coinbase stock on Aero into itself, measures what arrived, and
///         pays it out with the gift number as the memo. Never deployed: it keeps no gift record, checks no server
///         OK, cannot be paused, and anyone may call payOut.
contract BuySlice is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @notice Leads every payment nonce, so an authorization signed for a Moi purchase cannot be read as one
    ///         signed for anything else that happens to pick the same 32 bytes.
    bytes32 public constant BUY_TAG = keccak256("Moi.buy.v3");

    /// @notice Circle's USDC on Base, the only coin a purchase is paid in.
    address public immutable USDC;
    /// @notice Aero's SwapRouter. It pulls only from its caller, so the harness must hold the USDC first.
    address public immutable ROUTER;
    /// @notice The stock token this harness buys.
    IB20 public immutable stock;
    /// @notice Tick spacing of the Aero USDC pool for `stock`, which names the pool to the router.
    int24 public immutable tickSpacing;

    /// @notice A purchase completed: `payer` paid `amountIn` USDC and the harness now holds `received` more stock.
    event Bought(address indexed payer, uint256 amountIn, uint256 received);

    error ZeroAddress();
    error BadTickSpacing();
    error ZeroAmount();
    error ZeroMinStockOut();
    error TooLittleReceived(uint256 received, uint256 minStockOut);
    error PayInBalanceMoved(uint256 balanceBefore, uint256 balanceAfter);
    error PayOutFailed();

    /// @param stock_ The stock token to buy. Reverts ZeroAddress for the zero address.
    /// @param tickSpacing_ Tick spacing of its Aero USDC pool. Reverts BadTickSpacing unless above zero.
    constructor(address stock_, int24 tickSpacing_) {
        if (stock_ == address(0)) revert ZeroAddress();
        if (tickSpacing_ <= 0) revert BadTickSpacing();
        USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
        ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
        stock = IB20(stock_);
        tickSpacing = tickSpacing_;
    }

    /// @notice The USDC authorization nonce the payer must sign for one purchase. It is built here from the
    ///         purchase terms and never read from call data, so a submitter who changes any term, or replays the
    ///         signature on another chain or contract, breaks the payer's signature.
    /// @param terms Hash of the gift terms the payer agreed to.
    /// @param amountIn USDC to spend, in 6-decimal units.
    /// @param minStockOut The least stock the payer accepts, in the stock's raw units.
    /// @param deadline Last second the purchase may happen; also the authorization's validBefore.
    function nonceFor(bytes32 terms, uint256 amountIn, uint256 minStockOut, uint64 deadline)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(BUY_TAG, block.chainid, address(this), terms, amountIn, minStockOut, deadline));
    }

    /// @notice Pulls `amountIn` USDC from `payer` with their signed ReceiveWithAuthorization, buys `stock` with all
    ///         of it on Aero into this contract, and returns how much stock arrived. Anyone may submit; only the
    ///         payer's signature over these exact terms pays.
    /// @dev Preconditions: the payer signed ReceiveWithAuthorization(from = payer, to = this, value = amountIn,
    ///      validAfter = 0, validBefore = deadline, nonce = nonceFor(...)) on USDC's domain, and block.timestamp is
    ///      before `deadline`. Reverts ZeroAddress, ZeroAmount or ZeroMinStockOut on empty inputs; USDC's own
    ///      errors for a bad, used or expired authorization; the router's for a missed deadline or too little out;
    ///      TooLittleReceived if the measured balance gain is below `minStockOut`; PayInBalanceMoved if USDC held
    ///      here does not end where it began. Emits Bought.
    /// @param payer The account whose USDC pays.
    /// @param terms Hash of the gift terms, bound into the nonce.
    /// @param amountIn USDC to spend.
    /// @param minStockOut The least stock accepted.
    /// @param deadline Authorization expiry and swap deadline.
    /// @param signature The payer's signature, 65 bytes for a plain key or whatever its wallet's ERC-1271 accepts.
    /// @return received Stock that arrived, measured by this contract's balance.
    function buy(
        address payer,
        bytes32 terms,
        uint256 amountIn,
        uint256 minStockOut,
        uint64 deadline,
        bytes calldata signature
    ) external nonReentrant returns (uint256 received) {
        if (payer == address(0)) revert ZeroAddress();
        if (amountIn == 0) revert ZeroAmount();
        if (minStockOut == 0) revert ZeroMinStockOut();

        IERC20 usdc = IERC20(USDC);
        uint256 usdcBefore = usdc.balanceOf(address(this));
        uint256 stockBefore = stock.balanceOf(address(this));

        _pull(payer, nonceFor(terms, amountIn, minStockOut, deadline), amountIn, deadline, signature);
        _swap(amountIn, minStockOut, deadline);

        // The router's amountOut is the pool's arithmetic; only the balance says what this contract can pay out.
        received = stock.balanceOf(address(this)) - stockBefore;
        if (received < minStockOut) revert TooLittleReceived(received, minStockOut);

        uint256 usdcAfter = usdc.balanceOf(address(this));
        if (usdcAfter > usdcBefore) usdc.safeTransfer(payer, usdcAfter - usdcBefore);
        usdcAfter = usdc.balanceOf(address(this));
        if (usdcAfter != usdcBefore) revert PayInBalanceMoved(usdcBefore, usdcAfter);

        emit Bought(payer, amountIn, received);
    }

    /// @notice Sends `amount` of the stock to `to` with `giftId` as the transfer memo, the way the vault pays a
    ///         claim. Open to anyone because this is a harness; the vault pays only out of a gift record.
    /// @dev Reverts with the token's own error when its policy refuses `to` or the balance is short, and
    ///      PayOutFailed if the token answers false. The token emits Transfer and Memo(this, bytes32(giftId)).
    /// @param to Recipient.
    /// @param amount Stock to send, in raw units.
    /// @param giftId Gift number, written into the memo.
    function payOut(address to, uint256 amount, uint256 giftId) external nonReentrant {
        if (!stock.transferWithMemo(to, amount, bytes32(giftId))) revert PayOutFailed();
    }

    function _pull(address payer, bytes32 nonce, uint256 amountIn, uint64 deadline, bytes calldata signature)
        private
    {
        // receiveWithAuthorization, not transferWithAuthorization: USDC refuses it from anyone but the payee, so
        // a stranger who copies the signature from the mempool cannot spend it first.
        IUSDCReceiveWithAuthorization(USDC).receiveWithAuthorization(
            payer, address(this), amountIn, 0, deadline, nonce, signature
        );
    }

    function _swap(uint256 amountIn, uint256 minStockOut, uint64 deadline) private {
        IERC20(USDC).forceApprove(ROUTER, amountIn);
        IAeroSwapRouter(ROUTER).exactInputSingle(
            IAeroSwapRouter.ExactInputSingleParams({
                tokenIn: USDC,
                tokenOut: address(stock),
                tickSpacing: tickSpacing,
                recipient: address(this),
                deadline: deadline,
                amountIn: amountIn,
                amountOutMinimum: minStockOut,
                sqrtPriceLimitX96: 0
            })
        );
        IERC20(USDC).forceApprove(ROUTER, 0);
    }

    /// @notice Takes the ETH the router pushes to its caller after every swap. Anyone can force a wei onto the
    ///         router, so without this every buy could be made to revert.
    receive() external payable {}
}
