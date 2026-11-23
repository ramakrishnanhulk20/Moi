// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Scratch probe for the test design: can a plain local run (no --fork-url, hardfork base:Cobalt from
// foundry.toml) create a B20 ASSET token through the factory precompile, mint it and move it?
// It records each step's outcome in the log and asserts nothing, so it passes whatever the answer is.
// Read the answer with: forge test --match-path test/probe/LocalB20Probe.t.sol -vv
// Does NOT cover: policies, pause, multipliers, memo transfers, or the vault.

import {Test, console} from "forge-std/Test.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {B20Constants} from "base-std/lib/B20Constants.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";
import {StdPrecompiles} from "base-std/StdPrecompiles.sol";

contract LocalB20Probe is Test {
    function test_recordsWhetherLocalFactoryCreatesAnAssetToken() public {
        console.log("chain id", block.chainid);
        console.log("factory code length", StdPrecompiles.B20_FACTORY_ADDRESS.code.length);

        bytes[] memory initCalls = new bytes[](1);
        initCalls[0] = B20FactoryLib.encodeGrantRole(B20Constants.MINT_ROLE, address(this));
        bytes memory params = B20FactoryLib.encodeAssetCreateParams("Probe Stock", "PRBc", address(this), 8);

        // A low-level call, so an empty or undecodable answer is logged instead of failing the probe.
        (bool created, bytes memory ret) = StdPrecompiles.B20_FACTORY_ADDRESS.call(
            abi.encodeCall(IB20Factory.createB20, (IB20Factory.B20Variant.ASSET, bytes32("moi-probe"), params, initCalls))
        );
        console.log("createB20 succeeded", created);
        console.log("createB20 return or revert data:");
        console.logBytes(ret);

        if (!created) {
            // FeatureNotActivated(keccak256("base.b20_asset")) means the Activation Registry gate is shut.
            // First try opening it as an admin would, then by writing the feature flag straight into the
            // registry's storage at the ERC-7201 slot base-std's own mock documents.
            bytes32 assetFeature = keccak256("base.b20_asset");
            (, bytes memory adminRet) =
                StdPrecompiles.ACTIVATION_REGISTRY_ADDRESS.staticcall(abi.encodeWithSignature("admin()"));
            console.log("activation admin, raw:");
            console.logBytes(adminRet);
            vm.prank(0xCB00000000000000000000000000000000000000);
            (bool activated, bytes memory activateRet) = StdPrecompiles.ACTIVATION_REGISTRY_ADDRESS.call(
                abi.encodeWithSignature("activate(bytes32)", assetFeature)
            );
            console.log("activate as the admin base-std's mock names succeeded", activated);
            console.logBytes(activateRet);

            if (!activated) {
                bytes32 registryRoot = 0x43ee1bbe25e988521cccd8b2c8fbd38c8287ebff8e074e825a70dfd3885cce00;
                try vm.store(
                    StdPrecompiles.ACTIVATION_REGISTRY_ADDRESS,
                    keccak256(abi.encode(assetFeature, registryRoot)),
                    bytes32(uint256(1))
                ) {
                    console.log("feature flag written with vm.store");
                } catch (bytes memory storeErr) {
                    console.log("vm.store refused, raw cheatcode error:");
                    console.logBytes(storeErr);
                }
            }
            console.log(
                "isActivated(base.b20_asset)", StdPrecompiles.ACTIVATION_REGISTRY.isActivated(assetFeature)
            );

            (created, ret) = StdPrecompiles.B20_FACTORY_ADDRESS.call(
                abi.encodeCall(
                    IB20Factory.createB20, (IB20Factory.B20Variant.ASSET, bytes32("moi-probe"), params, initCalls)
                )
            );
            console.log("createB20 after activation succeeded", created);
            console.logBytes(ret);
        }
        if (!created || ret.length != 32) return;

        address token = abi.decode(ret, (address));
        console.log("token", token);
        console.log("isB20", StdPrecompiles.B20_FACTORY.isB20(token));
        console.log("isB20Initialized", StdPrecompiles.B20_FACTORY.isB20Initialized(token));

        (bool minted, bytes memory mintRet) = token.call(abi.encodeCall(IB20.mint, (address(this), 1e8)));
        console.log("mint succeeded", minted);
        console.logBytes(mintRet);
        if (!minted) return;

        (bool moved, bytes memory moveRet) = token.call(abi.encodeCall(IB20.transfer, (address(0xBEEF), 4e7)));
        console.log("transfer succeeded", moved);
        console.logBytes(moveRet);
        console.log("receiver balance", IB20(token).balanceOf(address(0xBEEF)));
    }
}
