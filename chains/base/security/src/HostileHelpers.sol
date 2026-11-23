// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Hostile contracts for the attacks on the vault. ForkAttacks.t.sol creates them inside forge's local copy of
// Base Sepolia, and the live phases in RolePlan.s.sol deploy the same bytecode to Base Sepolia from the
// deployer's test key, recorded in security/deployments.json. They hold no value of their own and are aimed only
// at this project's vaults. SenderGate keeps whatever its drop returns to it, because it has no way to send
// tokens on.

import {IGiftVault, IStandInToken} from "./Targets.sol";

/// @dev A gate token whose balanceOf always reverts.
contract RevertingGate {
    error NoAnswer();

    function balanceOf(address) external pure returns (uint256) {
        revert NoAnswer();
    }
}

/// @dev A gate token that answers with 64 bytes: a huge balance followed by a second word.
contract LongAnswerGate {
    function balanceOf(address) external pure returns (uint256, uint256) {
        return (type(uint256).max, 1);
    }
}

/// @dev A gate token that burns every unit of gas it is given.
contract BurnerGate {
    function balanceOf(address) external pure returns (uint256 burned) {
        while (true) {
            ++burned;
        }
    }
}

/// @dev A gate token that uses its balanceOf call to send the vault a call of the attacker's choice, then
///      answers as armed. The vault reads gates with a static call, so the inner call cannot change state.
contract ReenteringGate {
    address public target;
    bytes public payload;
    uint256 public answer;

    function arm(address target_, bytes calldata payload_, uint256 answer_) external {
        target = target_;
        payload = payload_;
        answer = answer_;
    }

    function balanceOf(address) external returns (uint256) {
        (bool reentered,) = target.call(payload);
        // If the vault ever let the inner call through, the gate reports it as an impossible balance.
        if (reentered) return type(uint256).max;
        return answer;
    }
}

/// @dev A contract that is both the sender of a drop and its gate token. When a claim asks it for a balance it
///      tries to close the drop and pull every unclaimed slot out, hoping the claim then pays one more.
contract SenderGate {
    IGiftVault public immutable vault;
    uint256 public giftId;

    constructor(IGiftVault vault_) {
        vault = vault_;
    }

    function create(IGiftVault.CreateParams calldata p, bytes calldata keyProof) external {
        IStandInToken(p.token).approve(address(vault), p.amountPerSlot * p.slots);
        giftId = vault.createGift(p, keyProof);
    }

    function balanceOf(address) external returns (uint256) {
        (bool closed,) = address(vault).call(abi.encodeCall(IGiftVault.close, (giftId)));
        // Either way the gate says yes, so the claim carries on and pays: the test then counts what left the vault.
        return closed ? type(uint256).max : type(uint256).max - 1;
    }

    function closeDirectly() external {
        vault.close(giftId);
    }
}

/// @dev A contract wallet that calls every signature valid under ERC-1271.
contract AlwaysValidWallet {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }
}

/// @dev An ordinary ERC-20 that Base's factory never created.
contract PlainToken {
    string public constant name = "Plain";
    string public constant symbol = "PLAIN";
    uint8 public constant decimals = 8;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}
