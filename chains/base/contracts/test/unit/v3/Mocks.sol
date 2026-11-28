// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Stand-ins for the outside contracts B20GiftVault calls, planted by the unit tests at their mainnet addresses with
// vm.etch, so each one keeps no constructor state and is set up by calls after planting: Circle's USDC with
// EIP-3009 receiveWithAuthorization, Aero's Slipstream CLFactory pool lookup, Aero's SwapRouter with switches for
// the ways a swap can go wrong, a factory that answers with a word too wide for an address, a token whose rule
// reads and memo transfer misbehave, and a gate that makes any target's read fail unless it is handed nearly the
// whole rule read cap.
// Does NOT cover: the real USDC proxy (blacklist, pause, its ERC-1271 and ERC-6492 handling, gas), the real
// router's pool math, callback checks, fee hook and MEV tax, the real factory, or Base's B20 precompiles. The fork
// tests in the next work order run against those.

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @dev ERC-20 plus USDC's receiveWithAuthorization with the bytes signature, checked in the same order and with
///      the same messages as Circle's FiatTokenV2_2: payee is the caller, validAfter < now < validBefore, nonce
///      unused, then the signature (ECDSA for a plain key, ERC-1271 for a contract). Nonces are random 32-byte values
///      kept per authorizer. `pullShortfall` makes a signed pull deliver that many units less than it was told to.
contract MockUSDC is ERC20 {
    bytes32 public constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    mapping(address authorizer => mapping(bytes32 nonce => bool)) public authorizationState;
    uint256 public pullShortfall;

    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);

    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setPullShortfall(uint256 units) external {
        pullShortfall = units;
    }

    /// @dev Built from the planted address at call time, as USDC's own domain is.
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("USD Coin"), keccak256("2"), block.chainid, address(this)));
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external {
        require(to == msg.sender, "FiatTokenV2: caller must be the payee");
        require(block.timestamp > validAfter, "FiatTokenV2: authorization is not yet valid");
        require(block.timestamp < validBefore, "FiatTokenV2: authorization is expired");
        require(!authorizationState[from][nonce], "FiatTokenV2: authorization is used or canceled");
        bytes32 structHash =
            keccak256(abi.encode(RECEIVE_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
        require(SignatureChecker.isValidSignatureNow(from, digest, signature), "FiatTokenV2: invalid signature");
        authorizationState[from][nonce] = true;
        emit AuthorizationUsed(from, nonce);
        _transfer(from, to, value - pullShortfall);
    }
}

/// @dev Aero's CLFactory pool mapping, filled only by setPool and only in the order given.
contract MockCLFactory {
    mapping(address tokenA => mapping(address tokenB => mapping(int24 tickSpacing => address))) public getPool;

    function setPool(address tokenA, address tokenB, int24 tickSpacing, address pool) external {
        getPool[tokenA][tokenB][tickSpacing] = pool;
    }
}

/// @dev Answers every call with a word that has bits above an address's 160.
contract OversizedAnswer {
    fallback() external {
        assembly ("memory-safe") {
            mstore(0x00, not(0))
            return(0x00, 0x20)
        }
    }
}

/// @dev Aero's exactInputSingle, in the order Aero's CLPool runs it: the pool account sends the output to the
///      recipient, then the input is pulled from the caller, then the router checks the deadline it was given and
///      its own amountOut against amountOutMinimum. The output is input times `stockPerUsdcWad` / 1e18. The pool
///      account must have approved this router for both tokens. Modes:
///      PartialFill takes only half the input; UnderDeliver reports the full output but sends one unit less;
///      PushEth sends the router's whole ETH balance to the caller and requires it to be accepted, as Aero's router
///      does after a swap; Reenter makes `reentryCall` on the caller between output and input and bubbles its
///      revert; Kickback has the pool send the caller one unit more USDC than it was paid.
contract MockAeroRouter {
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

    enum Mode {
        Fill,
        PartialFill,
        UnderDeliver,
        PushEth,
        Reenter,
        Kickback
    }

    address public pool;
    uint256 public stockPerUsdcWad;
    Mode public mode;
    bytes public reentryCall;

    function configure(address pool_, uint256 stockPerUsdcWad_) external {
        pool = pool_;
        stockPerUsdcWad = stockPerUsdcWad_;
    }

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function setReentryCall(bytes calldata data) external {
        reentryCall = data;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 amountOut) {
        require(block.timestamp <= p.deadline, "Transaction too old");
        Mode m = mode;
        uint256 taken = m == Mode.PartialFill ? p.amountIn / 2 : p.amountIn;
        amountOut = taken * stockPerUsdcWad / 1e18;
        uint256 delivered = m == Mode.UnderDeliver ? amountOut - 1 : amountOut;

        IERC20(p.tokenOut).transferFrom(pool, p.recipient, delivered);
        if (m == Mode.Reenter) _reenter();
        IERC20(p.tokenIn).transferFrom(msg.sender, pool, taken);
        if (m == Mode.Kickback) IERC20(p.tokenIn).transferFrom(pool, msg.sender, p.amountIn + 1);
        require(amountOut >= p.amountOutMinimum, "Too little received");

        if (m == Mode.PushEth && address(this).balance != 0) {
            (bool ok,) = msg.sender.call{value: address(this).balance}("");
            require(ok, "STE");
        }
    }

    function _reenter() private {
        (bool ok, bytes memory ret) = msg.sender.call(reentryCall);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }
}

/// @dev Planted over a target whose own code has been moved to `inner`. A call whose selector is `gated` (every
///      call when `gated` is zero) burns all its gas unless it arrives with at least NEED; any other call, and a
///      gated one with enough gas, runs the target's own code on the target's own storage by delegatecall, so the
///      target answers exactly as before. NEED is just under the vault's RULE_READ_GAS, so a read the vault starved
///      fails as a read that needs its whole cap would, and a read handed the full cap answers honestly.
contract GasGate {
    uint256 public constant NEED = 99_000;
    address internal immutable _inner;
    bytes4 internal immutable _gated;

    constructor(address inner, bytes4 gated) {
        _inner = inner;
        _gated = gated;
    }

    fallback() external {
        address inner = _inner;
        bytes4 gated = _gated;
        assembly {
            if and(lt(gas(), NEED), or(iszero(gated), eq(shr(224, calldataload(0)), shr(224, gated)))) {
                invalid()
            }
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), inner, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }
}

/// @dev Planted at an ASSET-shaped address the mock B20 factory reports as created. Plain balances with no
///      allowance checks; its policy reads answer 0 (always allow) unless a switch makes them revert or answer a
///      word wider than a policy id, its pause read can be made to revert, its memo transfer can be made to answer
///      false, and with `overdraws` set its memo transfer takes one unit more from the sender than it delivers.
contract OddStock {
    mapping(address account => uint256) public balanceOf;
    bool public policyReverts;
    bool public policyOversized;
    bool public pauseReadReverts;
    bool public memoRefused;
    bool public overdraws;

    function setModes(bool policyReverts_, bool policyOversized_, bool pauseReadReverts_, bool memoRefused_)
        external
    {
        policyReverts = policyReverts_;
        policyOversized = policyOversized_;
        pauseReadReverts = pauseReadReverts_;
        memoRefused = memoRefused_;
    }

    function setOverdraws(bool overdraws_) external {
        overdraws = overdraws_;
    }

    function credit(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

    function policyId(bytes32) external view returns (uint256) {
        require(!policyReverts, "policy read refused");
        return policyOversized ? uint256(type(uint64).max) + 1 : 0;
    }

    function isPaused(uint8) external view returns (bool) {
        require(!pauseReadReverts, "pause read refused");
        return false;
    }

    function toUIAmount(uint256 rawAmount) external pure returns (uint256) {
        return rawAmount;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferWithMemo(address to, uint256 amount, bytes32) external returns (bool) {
        if (memoRefused) return false;
        balanceOf[msg.sender] -= overdraws ? amount + 1 : amount;
        balanceOf[to] += amount;
        return true;
    }
}
