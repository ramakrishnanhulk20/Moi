// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Stand-in tokens for the GiftEscrow tests: well-behaved, fee-taking, over-delivering, over-charging, re-entering,
// reachable under two addresses, and a gate token that misbehaves on purpose. None of them models a real stock token.

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";

/// @dev A plain ERC-20 anyone can mint.
contract PlainToken is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Burns one percent of every transfer between two accounts, so the receiver gets less than was sent.
contract FeeToken is PlainToken {
    constructor() PlainToken("Fee Token", "FEE") {}

    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0) || to == address(0)) {
            super._update(from, to, value);
            return;
        }
        uint256 fee = value / 100;
        super._update(from, to, value - fee);
        super._update(from, address(0), fee);
    }
}

/// @dev Mints the receiver one extra unit on every transfer between two accounts, so it delivers more than asked.
contract BonusToken is PlainToken {
    constructor() PlainToken("Bonus Token", "BON") {}

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0)) super._update(address(0), to, 1);
    }
}

/// @dev Takes one extra unit from the sender of every transfer between two accounts, so a sender loses more than
///      it sent while the receiver gets exactly the amount.
contract SurchargeToken is PlainToken {
    constructor() PlainToken("Surcharge Token", "SUR") {}

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0)) super._update(from, address(0), 1);
    }
}

/// @dev On its next transfer between two accounts, calls `target` with `payload` and bubbles any revert, so a
///      test can try to re-enter the vault in the middle of a pull or a payout.
contract ReentrantToken is PlainToken {
    address public target;
    bytes public payload;

    constructor() PlainToken("Reentrant Token", "RE") {}

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        address armed = target;
        if (armed != address(0) && from != address(0) && to != address(0)) {
            target = address(0);
            Address.functionCall(armed, payload);
        }
    }
}

/// @dev One ledger reachable under two addresses, like a token with a second entry point. TwinToken is the
///      real one; its front answers balanceOf and transfer on the same balances.
contract TwinToken is PlainToken {
    address public immutable front;

    error NotFront();

    constructor() PlainToken("Twin Token", "TWIN") {
        front = address(new TwinFront());
    }

    function frontTransfer(address from, address to, uint256 amount) external {
        if (msg.sender != front) revert NotFront();
        _transfer(from, to, amount);
    }
}

contract TwinFront {
    TwinToken public immutable main;

    constructor() {
        main = TwinToken(msg.sender);
    }

    function balanceOf(address account) external view returns (uint256) {
        return main.balanceOf(account);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        main.frontTransfer(msg.sender, to, amount);
        return true;
    }
}

/// @dev A holder gate token chosen by a hostile sender. Each mode answers balanceOf in a different bad way.
contract HostileGate {
    enum Mode {
        Honest,
        BurnGas,
        Revert,
        ShortAnswer,
        LongAnswer,
        HugeAnswer,
        MaxAnswer,
        TryWrite,
        Reenter,
        Greedy
    }

    Mode public mode;
    uint256 public writes;
    uint256 public greedyWork;
    address public reentryTarget;
    bytes public reentryPayload;
    mapping(address account => uint256) public held;

    error GateRefused();

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function setHeld(address account, uint256 amount) external {
        held[account] = amount;
    }

    function setGreedyWork(uint256 work) external {
        greedyWork = work;
    }

    function arm(address target, bytes calldata payload) external {
        reentryTarget = target;
        reentryPayload = payload;
    }

    function balanceOf(address account) external returns (uint256) {
        Mode m = mode;
        if (m == Mode.Honest) return held[account];
        if (m == Mode.BurnGas) {
            while (true) {}
        }
        if (m == Mode.Revert) revert GateRefused();
        if (m == Mode.ShortAnswer) {
            assembly ("memory-safe") {
                mstore(0x00, not(0))
                return(0x00, 31)
            }
        }
        if (m == Mode.LongAnswer) {
            assembly ("memory-safe") {
                mstore(0x00, not(0))
                mstore(0x20, not(0))
                return(0x00, 64)
            }
        }
        if (m == Mode.HugeAnswer) {
            assembly {
                mstore(0x00, not(0))
                return(0x00, 4096)
            }
        }
        if (m == Mode.TryWrite) {
            writes += 1;
            return type(uint256).max;
        }
        if (m == Mode.Reenter) {
            (bool ok,) = reentryTarget.call(reentryPayload);
            if (!ok) revert GateRefused();
            return type(uint256).max;
        }
        if (m == Mode.Greedy) {
            uint256 start = gasleft();
            while (start - gasleft() < greedyWork) {}
        }
        return type(uint256).max;
    }
}
