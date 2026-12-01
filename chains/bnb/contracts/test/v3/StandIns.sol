// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Stand-ins for everything BStockGiftVault touches on BNB Chain, for the v3 unit suites. Three are etched over the
// fixed addresses the vault calls: a USDT-like coin, a trading contract that can turn hostile, and a Permit2 that
// only records what it was asked. A second trading contract makes one armed call into the vault in the middle of an
// honest trade. Two lookalike tokens can break their own balance reads, one at will and one only while the vault's
// BSC-USD sits at a set value. The vault's code hash pin refuses both at listing, so the tests etch them over a
// bStock stand-in that is already listed and owed, as a code swap behind the bStock beacon would arrive.
// None of them is the real contract: the real trading contract, Permit2 and bStocks are exercised in the fork suite.

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPermit2} from "../../src/BStockGiftVault.sol";

/// @dev A plain coin with open minting and no permit, like BSC-USD. The fee switch exists only to prove the vault's
///      USDT check; the real BSC-USD takes no fee and cannot be upgraded.
contract UsdtStandIn is ERC20 {
    bool public feeOn;

    constructor() ERC20("Tether USD", "USDT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setFeeOn(bool on) external {
        feeOn = on;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (!feeOn || from == address(0) || to == address(0)) {
            super._update(from, to, value);
            return;
        }
        uint256 fee = value / 100;
        super._update(from, to, value - fee);
        super._update(from, address(0), fee);
    }
}

/// @dev The bStock compliance contract reduced to a per-token blocklist, plus two ways to be a costly judge.
contract BStockCompliance {
    error UserBlocked();

    mapping(address token => mapping(address user => bool)) public blocked;
    mapping(address user => uint256) public extraWork;
    mapping(address user => bool) public revertBomb;

    function setBlocked(address token, address user, bool isBlocked) external {
        blocked[token][user] = isBlocked;
    }

    /// @dev Judging `user` burns at least `work` gas, like a heavier rule set an issuer could switch to.
    function setExtraWork(address user, uint256 work) external {
        extraWork[user] = work;
    }

    /// @dev Judging `user` reverts with 20,000 bytes of data.
    function setRevertBomb(address user, bool on) external {
        revertBomb[user] = on;
    }

    function checkIsCompliant(address token, address user) external view {
        if (blocked[token][user]) revert UserBlocked();
        if (revertBomb[user]) {
            assembly {
                revert(0, 20000)
            }
        }
        uint256 work = extraWork[user];
        if (work != 0) {
            uint256 start = gasleft();
            while (start - gasleft() < work) {}
        }
    }
}

/// @dev The bStock pause contract, with ways to answer badly.
contract BStockPause {
    enum Answer {
        Honest,
        Revert,
        NotABool,
        Short
    }

    error PauseUnavailable();

    mapping(address token => bool) public paused;
    Answer public answer;

    function setPaused(address token, bool isPaused) external {
        paused[token] = isPaused;
    }

    function setAnswer(Answer answer_) external {
        answer = answer_;
    }

    function isTokenPaused(address token) external view returns (bool) {
        Answer a = answer;
        if (a == Answer.Revert) revert PauseUnavailable();
        if (a == Answer.NotABool) {
            assembly ("memory-safe") {
                mstore(0x00, 2)
                return(0x00, 0x20)
            }
        }
        if (a == Answer.Short) {
            assembly ("memory-safe") {
                mstore(0x00, 0)
                return(0x00, 31)
            }
        }
        return paused[token];
    }
}

/// @dev Behaves like a bStock (SecuritiesToken at 0xCFEd6c46...4e46): every transfer, mint and burn first asks the
///      pause contract, then the compliance contract about a third-party caller, the sender and the receiver. Its
///      two getters can be switched to answer badly while the transfer checks keep using the real contracts, like
///      an upgrade that breaks a getter. seize stands in for a forced transfer a future upgrade could add, and
///      extraDebit for an upgrade that takes more from a sender than the receiver gets.
contract BStockStandIn is ERC20 {
    enum Answer {
        Honest,
        Revert,
        Zero,
        Wallet,
        Dirty,
        Short,
        Long,
        Huge,
        BurnGas
    }

    error TokenPaused();
    error RulesUnavailable();

    address public complianceTarget;
    address public pauseTarget;
    Answer public complianceAnswer;
    Answer public pauseAnswer;
    uint256 public extraDebit;

    constructor(string memory name_, string memory symbol_, address compliance_, address pause_)
        ERC20(name_, symbol_)
    {
        complianceTarget = compliance_;
        pauseTarget = pause_;
    }

    /// @dev Every transfer between two holders also burns `extra` from the sender.
    function setExtraDebit(uint256 extra) external {
        extraDebit = extra;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function seize(address from, address to, uint256 amount) external {
        _transfer(from, to, amount);
    }

    function setComplianceAnswer(Answer answer_) external {
        complianceAnswer = answer_;
    }

    function setPauseAnswer(Answer answer_) external {
        pauseAnswer = answer_;
    }

    function compliance() external view returns (address) {
        return _answer(complianceAnswer, complianceTarget);
    }

    function pauseManager() external view returns (address) {
        return _answer(pauseAnswer, pauseTarget);
    }

    function _answer(Answer a, address target) private pure returns (address) {
        if (a == Answer.Honest) return target;
        if (a == Answer.Revert) revert RulesUnavailable();
        if (a == Answer.Zero) return address(0);
        if (a == Answer.Wallet) return address(0xBEEF);
        uint256 dirty = (uint256(1) << 160) | uint256(uint160(target));
        uint8 code = uint8(a);
        assembly {
            switch code
            case 4 {
                mstore(0x00, dirty)
                return(0x00, 0x20)
            }
            case 5 {
                mstore(0x00, target)
                return(0x00, 31)
            }
            case 6 {
                mstore(0x00, target)
                mstore(0x20, 1)
                return(0x00, 0x40)
            }
            case 7 {
                mstore(0x00, target)
                return(0x00, 20000)
            }
            default {
                for {} 1 {} {}
            }
        }
        return target;
    }

    function _update(address from, address to, uint256 value) internal virtual override {
        if (BStockPause(pauseTarget).isTokenPaused(address(this))) revert TokenPaused();
        BStockCompliance rules = BStockCompliance(complianceTarget);
        if (from != msg.sender && to != msg.sender) rules.checkIsCompliant(address(this), msg.sender);
        if (from != address(0)) rules.checkIsCompliant(address(this), from);
        if (to != address(0)) rules.checkIsCompliant(address(this), to);
        super._update(from, to, value);
        uint256 extra = extraDebit;
        if (extra != 0 && from != address(0) && to != address(0)) super._update(from, address(0), extra);
    }
}

/// @dev Anyone could deploy this. It names whichever compliance and pause contracts it is given, as a lookalike
///      naming Binance's real ones does, so only the vault's code hash pin refuses it. Its maker can make every
///      balance read and transfer of it revert at will. It keeps BStockStandIn's storage, so etched over a listed
///      stand-in it is that stock after an upgrade that hands its issuer this switch.
contract LookalikeStock is BStockStandIn {
    error Broken();

    bool public broken;

    constructor(string memory name_, string memory symbol_, address compliance_, address pause_)
        BStockStandIn(name_, symbol_, compliance_, pause_)
    {}

    function setBroken(bool on) external {
        broken = on;
    }

    function balanceOf(address account) public view override returns (uint256) {
        if (broken) revert Broken();
        return super.balanceOf(account);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (broken) revert Broken();
        super._update(from, to, value);
    }
}

/// @dev A lookalike that breaks only at rest. Once armed, balanceOf(watched) reverts while watched's BSC-USD
///      balance is `rest` and answers honestly otherwise. Armed on the vault at its resting BSC-USD, it reads fine
///      before a trade, while the vault holds the payer's coin, and fails after it, once the vault's coin is back
///      where it began. It keeps BStockStandIn's storage, so etched over a listed stand-in it is that stock after
///      such an upgrade.
contract RestingLookalike is BStockStandIn {
    address private constant USDT = 0x55d398326f99059fF775485246999027B3197955;

    error AtRest();

    address public watched;
    bool public armed;
    uint256 public rest;

    constructor() BStockStandIn("Resting", "RST", address(0), address(0)) {}

    function arm(address watched_, uint256 rest_) external {
        watched = watched_;
        rest = rest_;
        armed = true;
    }

    function disarm() external {
        armed = false;
    }

    function balanceOf(address account) public view override returns (uint256) {
        if (armed && account == watched && IERC20(USDT).balanceOf(account) == rest) revert AtRest();
        return super.balanceOf(account);
    }
}

/// @dev A contract account that is neither a stock nor a rule contract, like a smart wallet receiving a claim.
contract SmartWallet {}

/// @dev A plain token with open minting, used as a holder gate and as an unlisted coin.
contract PlainToken is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Etched over the trading contract's address. Call data is TRADE_SELECTOR followed by abi.encode(stock, pull,
///      deliver): an honest run pulls `pull` USDT from the caller and sends it `deliver` of `stock`. Each mode
///      misbehaves in one way. Settings live in storage, set through the functions below, because etched code
///      never runs a constructor.
contract HostileTrader {
    enum Mode {
        Honest,
        Revert,
        TakeAll,
        UnderDeliver,
        WrongToken,
        LeaveUsdt,
        PullMore,
        PullOther,
        SeizeOther,
        SeizeStock,
        Reenter,
        ReturnBomb,
        ReturnExtra,
        PushNative,
        BreakOther
    }

    address private constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    /// @dev Recorded when a call back into the vault went through.
    bytes4 public constant WENT_THROUGH = 0xffffffff;

    error RouteExpired();
    error NativeRefused();

    Mode public mode;
    address public other;
    uint256 public allowanceSeen;
    bool public overPullWorked;
    bool public otherPullWorked;
    bool public otherBroken;
    bytes[] private _doors;
    /// @notice What each armed call into the vault answered in the last Reenter trade, in arming order:
    ///         WENT_THROUGH, the 4-byte error, or zero for a revert without one.
    bytes4[] public answers;

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function setOther(address other_) external {
        other = other_;
    }

    /// @dev The calls Reenter mode tries, in this order, from inside the trade.
    function arm(bytes[] calldata doors) external {
        delete _doors;
        for (uint256 i = 0; i < doors.length; ++i) {
            _doors.push(doors[i]);
        }
    }

    function answerCount() external view returns (uint256) {
        return answers.length;
    }

    fallback() external {
        (address stock, uint256 pull, uint256 deliver) = abi.decode(msg.data[4:], (address, uint256, uint256));
        address vault = msg.sender;
        Mode m = mode;
        allowanceSeen = IERC20(USDT).allowance(vault, address(this));
        if (m == Mode.Revert) revert RouteExpired();
        if (m == Mode.PullMore) {
            try IERC20(USDT).transferFrom(vault, address(this), pull + 1) returns (bool ok) {
                overPullWorked = ok;
            } catch {}
        } else if (m == Mode.PullOther) {
            try IERC20(other).transferFrom(vault, address(this), 1) returns (bool ok) {
                otherPullWorked = ok;
            } catch {}
        } else if (m == Mode.SeizeOther) {
            BStockStandIn(other).seize(vault, address(this), 1);
        } else if (m == Mode.SeizeStock) {
            BStockStandIn(stock).seize(vault, address(this), deliver + 1);
        } else if (m == Mode.Reenter) {
            delete answers;
            uint256 count = _doors.length;
            for (uint256 i = 0; i < count; ++i) {
                answers.push(_attempt(vault, _doors[i]));
            }
        } else if (m == Mode.BreakOther) {
            // A token that cannot be broken ignores this, and the trade runs honestly.
            (otherBroken,) = other.call(abi.encodeCall(LookalikeStock.setBroken, (true)));
        }

        if (m == Mode.LeaveUsdt) pull /= 2;
        IERC20(USDT).transferFrom(vault, address(this), pull);
        if (m == Mode.TakeAll) return;
        if (m == Mode.UnderDeliver) deliver /= 2;
        IERC20(m == Mode.WrongToken ? other : stock).transfer(vault, deliver);
        // Sends back one unit more USDT than it took, out of its own pocket.
        if (m == Mode.ReturnExtra) IERC20(USDT).transfer(vault, pull + 1);
        // Hands its whole native balance to the caller after the trade and fails if the caller refuses it, as a
        // router that refunds leftover native coin does.
        if (m == Mode.PushNative) {
            (bool sent,) = vault.call{value: address(this).balance}("");
            if (!sent) revert NativeRefused();
        }
        if (m == Mode.ReturnBomb) {
            assembly {
                return(0, 400000)
            }
        }
    }

    function _attempt(address vault, bytes memory data) private returns (bytes4) {
        (bool ok, bytes memory answer) = vault.call(data);
        if (ok) return WENT_THROUGH;
        if (answer.length < 4) return bytes4(0);
        return bytes4(answer);
    }
}

/// @dev A trading contract that calls back into the vault once in the middle of a trade, etched over the trading
///      contract's address. Pulls `pull` USDT, makes the one armed call into the vault and records how it went, then
///      delivers `deliver` of the stock, like an honest trade.
contract CreatingTrader {
    address private constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    bytes private _inner;
    bool public innerWorked;
    bytes4 public innerError;

    function arm(bytes calldata inner) external {
        _inner = inner;
    }

    function approveToken(address token, address spender) external {
        IERC20(token).approve(spender, type(uint256).max);
    }

    fallback() external {
        (address stock, uint256 pull, uint256 deliver) = abi.decode(msg.data[4:], (address, uint256, uint256));
        address vault = msg.sender;
        IERC20(USDT).transferFrom(vault, address(this), pull);
        (bool ok, bytes memory answer) = vault.call(_inner);
        innerWorked = ok;
        if (!ok && answer.length >= 4) innerError = bytes4(answer);
        IERC20(stock).transfer(vault, deliver);
    }
}

/// @dev Etched over Permit2's address. It checks no signature: it records every argument it was given and then
///      moves the tokens with the allowance the owner gave Permit2, so a test can assert exactly what the vault
///      asked for. The real Permit2's signature check runs in the fork suite.
contract RecordingPermit2 {
    uint256 public calls;
    address public caller;
    address public token;
    uint256 public amount;
    uint256 public nonce;
    uint256 public deadline;
    address public to;
    uint256 public requestedAmount;
    address public owner;
    bytes32 public witness;
    string public witnessTypeString;
    bytes public signature;

    function permitWitnessTransferFrom(
        IPermit2.PermitTransferFrom calldata permit,
        IPermit2.SignatureTransferDetails calldata transferDetails,
        address owner_,
        bytes32 witness_,
        string calldata witnessTypeString_,
        bytes calldata signature_
    ) external {
        calls += 1;
        caller = msg.sender;
        token = permit.permitted.token;
        amount = permit.permitted.amount;
        nonce = permit.nonce;
        deadline = permit.deadline;
        to = transferDetails.to;
        requestedAmount = transferDetails.requestedAmount;
        owner = owner_;
        witness = witness_;
        witnessTypeString = witnessTypeString_;
        signature = signature_;
        IERC20(permit.permitted.token).transferFrom(owner_, transferDetails.to, transferDetails.requestedAmount);
    }
}
