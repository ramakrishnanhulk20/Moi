// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Runs every kind of Moi gift through the GiftVault that DeployVaultSepolia.s.sol put on live Base Sepolia,
// reading the vault and both tokens from deployments/base-sepolia-vault.json:
//   a. a personal gift of 1 MOISTc, claimed to a fresh recipient
//   b. a 3-slot drop of 0.5 MOISTc per slot, claimed by three fresh recipients
//   c. a personal gift of 0.25 MOISTc, declined back to its sender
//   d. a 4-slot drop of 0.2 MOISTc per slot, claimed once, then closed by its sender
//   e. a 2-slot holders-only drop of 0.1 MOISTc per slot, gated on holding 1 MOISTBc, claimed once, left open
//   f. a personal gift of 0.1 MOISTc that opens in 90 minutes and expires in 3 hours, left open
//   g. a personal gift of 0.1 MOISTc that expires in 1 hour 2 minutes, left open to be refunded
//   h. an approver change scheduled, then cancelled
// The deployer sends every transaction, so no recipient ever needs ETH.
//
// Run every command from the project root, so forge loads the project's .env.
//
// Simulation only. Sends nothing and writes no file:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/RehearseVaultSepolia.s.sol --root chains/base/contracts \
//     --rpc-url base_sepolia --hardfork base:Cobalt -vvv
//
// Broadcast. Adds the rehearsal to the record during forge's simulation, then sends 25 transactions:
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/RehearseVaultSepolia.s.sol --root chains/base/contracts \
//     --rpc-url base_sepolia --hardfork base:Cobalt --broadcast --slow --non-interactive -vvv
//
// Gift g's expiry is 1 hour 2 minutes after the simulated block, and the vault wants an hour of claim window
// from the block it lands in, so the broadcast must land within two minutes of its own simulation. Approval
// deadlines are five minutes after it.
//
// Record the transaction hashes, which forge learns only while sending:
//   HASHES=$(grep -o '"hash": *"0x[0-9a-fA-F]\{64\}"' \
//     chains/base/contracts/broadcast/RehearseVaultSepolia.s.sol/84532/run-latest.json \
//     | grep -o '0x[0-9a-fA-F]\{64\}' | paste -sd, -)
//   ~/.foundry/bin/forge.exe script chains/base/contracts/script/RehearseVaultSepolia.s.sol --root chains/base/contracts \
//     --rpc-url base_sepolia --sig "recordTransactions(bytes32[])" "[$HASHES]"
//
// prove-vault-sepolia.sh calls proofSignatures() on its own; it is not part of the rehearsal.

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {Vm, VmSafe} from "forge-std/Vm.sol";
import {IB20} from "base-std/interfaces/IB20.sol";
import {GiftVault} from "../src/GiftVault.sol";

contract RehearseVaultSepolia is Script {
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84532;
    string internal constant RECORD = "/deployments/base-sepolia-vault.json";
    uint256 internal constant REHEARSAL_TX_COUNT = 25;

    /// @dev Token amounts are raw units at 8 decimals: 1e8 is one token.
    uint256 internal constant GIFT_A_AMOUNT = 1e8;
    uint256 internal constant DROP_B_PER_SLOT = 0.5e8;
    uint32 internal constant DROP_B_SLOTS = 3;
    uint256 internal constant GIFT_C_AMOUNT = 0.25e8;
    uint256 internal constant DROP_D_PER_SLOT = 0.2e8;
    uint32 internal constant DROP_D_SLOTS = 4;
    uint256 internal constant DROP_E_PER_SLOT = 0.1e8;
    uint32 internal constant DROP_E_SLOTS = 2;
    uint256 internal constant GATE_MIN = 1e8;
    uint256 internal constant GIFT_F_AMOUNT = 0.1e8;
    uint256 internal constant GIFT_G_AMOUNT = 0.1e8;
    /// @dev What the rehearsal pulls from the deployer in total, before the decline and the close return some.
    uint256 internal constant TOTAL_PULLED = GIFT_A_AMOUNT + DROP_B_PER_SLOT * DROP_B_SLOTS + GIFT_C_AMOUNT
        + DROP_D_PER_SLOT * DROP_D_SLOTS + DROP_E_PER_SLOT * DROP_E_SLOTS + GIFT_F_AMOUNT + GIFT_G_AMOUNT;
    /// @dev Left owed at the end: drop e's second slot, gift f and gift g.
    uint256 internal constant OWED_AT_END = DROP_E_PER_SLOT + GIFT_F_AMOUNT + GIFT_G_AMOUNT;

    /// @dev Gifts a to e end in this run or stay open for later checks, so a week is plenty.
    uint64 internal constant LIFETIME = 7 days;
    uint64 internal constant F_OPENS_IN = 90 minutes;
    uint64 internal constant F_EXPIRES_IN = 3 hours;
    uint64 internal constant G_EXPIRES_IN = 1 hours + 2 minutes;
    /// @dev Inside the vault's 10-minute cap on approval deadlines, with room for the broadcast to land.
    uint64 internal constant APPROVAL_WINDOW = 5 minutes;

    /// @dev One claim as its transaction published it. Two of these go in the record for the prove script to
    ///      replay, because they are already public in calldata.
    struct Claim {
        address recipient;
        bytes keySignature;
        uint64 deadline;
        bytes approval;
    }

    /// @dev Everything one run creates. Private keys stay in memory; the record writer never reads them.
    struct Run {
        uint256 deployerKey;
        address deployer;
        uint256 approverKey;
        GiftVault vault;
        address moistc;
        address moistbc;
        uint256 startBlock;
        uint256 startTime;
        uint256 vaultStartBalance;
        string[] steps;
        address[] targets;
        uint256 txCount;
        uint256 giftA;
        uint256 giftB;
        uint256 giftC;
        uint256 giftD;
        uint256 giftE;
        uint256 giftF;
        uint256 giftG;
        address recipientA;
        address recipientB2;
        address recipientB3;
        address recipientD;
        Claim claimB1;
        Claim claimE;
        uint64 fOpensAt;
        uint64 fExpiry;
        uint64 gExpiry;
        address secondApprover;
    }

    struct Snapshot {
        uint256 sender;
        uint256 vault;
        uint256 owed;
        uint256 recipient;
    }

    /// @dev What proofSignatures needs to sign for one refusal.
    struct Signer {
        GiftVault vault;
        uint256 deployerKey;
        uint256 approverKey;
        uint256 startTime;
        uint64 deadline;
    }

    /// @notice Runs steps a to h, checks every balance change to the raw unit and every gift state, logs each.
    /// @dev Reverts on any network other than Base Sepolia, without a broadcast deployment record, on keys
    ///      that do not match their addresses in .env or the vault, on a vault that already holds gifts, and on
    ///      any step whose on-chain result differs from what the step expects.
    function run() external {
        Run memory r = _checkNetworkKeysAndVault();
        _stepA(r);
        _stepB(r);
        _stepC(r);
        _stepD(r);
        _stepE(r);
        _stepF(r);
        _stepG(r);
        _stepH(r);
        _checkEnd(r);
        _writeRecord(r);
    }

    /// @notice Adds the 25 rehearsal transaction hashes, in sending order, to the record as rehearsalTxHashes.
    /// @param hashes The hashes from broadcast/RehearseVaultSepolia.s.sol/84532/run-latest.json, in file order.
    /// @dev Sends nothing. Reverts off Base Sepolia, before the rehearsal is recorded, on a count that differs
    ///      from the record's rehearsalSteps, and on a zero or repeated hash. prove-vault-sepolia.sh checks each
    ///      receipt live.
    function recordTransactions(bytes32[] calldata hashes) external {
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "Refusing to run: this is not Base Sepolia (84532)");
        string memory path = string.concat(vm.projectRoot(), RECORD);
        require(vm.exists(path), "No deployments/base-sepolia-vault.json yet: run DeployVaultSepolia first");
        string[] memory steps = vm.parseJsonStringArray(vm.readFile(path), ".rehearsal.rehearsalSteps");
        require(hashes.length == steps.length, "The hash count does not match the record's rehearsalSteps");
        string memory list = "[";
        for (uint256 i = 0; i < hashes.length; ++i) {
            require(hashes[i] != bytes32(0), "A hash is zero");
            for (uint256 j = 0; j < i; ++j) {
                require(hashes[j] != hashes[i], "A hash appears twice");
            }
            list = string.concat(list, i == 0 ? "\"" : ",\"", vm.toString(hashes[i]), "\"");
            console2.log(string.concat("   ", steps[i], ": ", vm.toString(hashes[i])));
        }
        vm.writeJson(string.concat(list, "]"), path, ".rehearsalTxHashes");
        console2.log("   written to:", path);
    }

    /// @notice Prints fresh claim-key signatures and approvals for prove-vault-sepolia.sh's refusals (ii) to
    ///         (iv): gift f to a probe address, gift g to the blocked address, gift g to MOISTc itself. The
    ///         script asks for them only while gift f has not opened or gift g has not expired, or when
    ///         PROVE_FORCE_LIVE=1; otherwise mined transactions prove those refusals and no key is read.
    /// @dev Sends nothing and writes nothing. It rebuilds the claim keys of gifts f and g in memory from
    ///      SEPOLIA_DEPLOYER_KEY exactly as run() made them, and signs approvals with SEPOLIA_APPROVER_KEY, good
    ///      for five minutes. It prints only signatures, the deadline and the probe address, never a key.
    ///      Reverts off Base Sepolia, before the rehearsal is recorded, when either key does not match the
    ///      record or the vault, or when a rebuilt claim key is not the one stored on chain.
    function proofSignatures() external {
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "Refusing to run: this is not Base Sepolia (84532)");
        string memory path = string.concat(vm.projectRoot(), RECORD);
        require(vm.exists(path), "No deployments/base-sepolia-vault.json yet: run DeployVaultSepolia first");
        string memory json = vm.readFile(path);
        Signer memory s;
        s.vault = GiftVault(vm.parseJsonAddress(json, ".vault"));
        s.deployerKey = vm.envUint("SEPOLIA_DEPLOYER_KEY");
        require(vm.addr(s.deployerKey) == vm.parseJsonAddress(json, ".owner"), "SEPOLIA_DEPLOYER_KEY did not deploy");
        s.approverKey = vm.envUint("SEPOLIA_APPROVER_KEY");
        require(vm.addr(s.approverKey) == s.vault.approver(), "SEPOLIA_APPROVER_KEY is not the vault's approver");
        s.startTime = vm.parseJsonUint(json, ".rehearsal.rehearsalStartTimestamp");
        s.deadline = uint64(block.timestamp) + APPROVAL_WINDOW;

        address probe = _wallet(s.deployerKey, s.startTime, "moi-vault-probe-recipient").addr;
        console2.log("PROVE_DEADLINE", uint256(s.deadline));
        console2.log("PROVE_PROBE", probe);
        uint256 giftF = vm.parseJsonUint(json, ".rehearsal.giftF");
        uint256 giftG = vm.parseJsonUint(json, ".rehearsal.giftG");
        _printSignatures(s, "F_PROBE", "moi-vault-claim-key-f", giftF, probe);
        _printSignatures(s, "G_BLOCKED", "moi-vault-claim-key-g", giftG, vm.parseJsonAddress(json, ".blockedAddress"));
        _printSignatures(s, "G_TOKEN", "moi-vault-claim-key-g", giftG, vm.parseJsonAddress(json, ".tokenMOISTc"));
    }

    function _checkNetworkKeysAndVault() internal view returns (Run memory r) {
        console2.log("Network, keys and vault");
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "Refusing to run: this is not Base Sepolia (84532)");
        string memory path = string.concat(vm.projectRoot(), RECORD);
        require(vm.exists(path), "No deployments/base-sepolia-vault.json yet: run DeployVaultSepolia first");
        string memory json = vm.readFile(path);
        r.deployerKey = vm.envUint("SEPOLIA_DEPLOYER_KEY");
        r.deployer = vm.addr(r.deployerKey);
        require(
            r.deployer == vm.envAddress("SEPOLIA_DEPLOYER_ADDRESS"),
            "SEPOLIA_DEPLOYER_KEY does not belong to SEPOLIA_DEPLOYER_ADDRESS"
        );
        r.approverKey = vm.envUint("SEPOLIA_APPROVER_KEY");
        require(
            vm.addr(r.approverKey) == vm.envAddress("SEPOLIA_APPROVER_ADDRESS"),
            "SEPOLIA_APPROVER_KEY does not belong to SEPOLIA_APPROVER_ADDRESS"
        );
        r.vault = GiftVault(vm.parseJsonAddress(json, ".vault"));
        r.moistc = vm.parseJsonAddress(json, ".tokenMOISTc");
        r.moistbc = vm.parseJsonAddress(json, ".tokenMOISTBc");
        require(address(r.vault).code.length > 0, "No contract at the recorded vault");
        require(r.vault.owner() == r.deployer, "The deployer does not own the recorded vault");
        require(r.vault.approver() == vm.addr(r.approverKey), "SEPOLIA_APPROVER_KEY is not the vault's approver");
        require(r.vault.isListed(r.moistc) && r.vault.isListed(r.moistbc), "MOISTc or MOISTBc is not listed");
        // Gift ids in the record are counted from 1, so the rehearsal runs once per vault.
        require(r.vault.nextGiftId() == 1 && r.vault.liabilities(r.moistc) == 0, "This vault already holds gifts");
        require(IB20(r.moistc).balanceOf(r.deployer) >= TOTAL_PULLED, "The deployer holds too little MOISTc");
        r.startBlock = block.number;
        r.startTime = block.timestamp;
        r.vaultStartBalance = IB20(r.moistc).balanceOf(address(r.vault));
        r.steps = new string[](REHEARSAL_TX_COUNT);
        r.targets = new address[](REHEARSAL_TX_COUNT);
        console2.log("   chain id is Base Sepolia:", block.chainid);
        console2.log("   simulation block:", r.startBlock);
        console2.log("   simulation timestamp:", r.startTime);
        console2.log("   deployer, owner of the vault and sender of every gift:", r.deployer);
        console2.log("   approver key matches SEPOLIA_APPROVER_ADDRESS and the vault:", r.vault.approver());
        console2.log("   vault:", address(r.vault));
        console2.log("   deployer MOISTc balance, raw units:", IB20(r.moistc).balanceOf(r.deployer));
    }

    function _stepA(Run memory r) internal {
        console2.log("a. Personal gift of 1 MOISTc, claimed to a fresh recipient");
        Vm.Wallet memory key = _freshWallet(r, "moi-vault-claim-key-a");
        r.giftA = _create(
            r,
            "a1 approve the vault for gift a",
            "a2 createGift a: personal gift of 1 MOISTc",
            _params(r.moistc, GIFT_A_AMOUNT, 1, key.addr, 0, _expiry(LIFETIME)),
            key.privateKey
        );
        r.recipientA = _freshWallet(r, "moi-vault-recipient-a").addr;
        _claim(r, "a3 claim a: to recipient a", r.giftA, key, r.recipientA);
        _requireState(r, r.giftA, GiftVault.State.Claimed, 1, 0);
    }

    function _stepB(Run memory r) internal {
        console2.log("b. Drop of 3 slots at 0.5 MOISTc, claimed by three fresh recipients");
        Vm.Wallet memory key = _freshWallet(r, "moi-vault-claim-key-b");
        r.giftB = _create(
            r,
            "b1 approve the vault for drop b",
            "b2 createGift b: 3 slots of 0.5 MOISTc",
            _params(r.moistc, DROP_B_PER_SLOT, DROP_B_SLOTS, key.addr, 0, _expiry(LIFETIME)),
            key.privateKey
        );
        r.claimB1 = _claim(
            r, "b3 claim b: slot 1 to recipient b1", r.giftB, key, _freshWallet(r, "moi-vault-recipient-b1").addr
        );
        r.recipientB2 = _freshWallet(r, "moi-vault-recipient-b2").addr;
        _claim(r, "b4 claim b: slot 2 to recipient b2", r.giftB, key, r.recipientB2);
        r.recipientB3 = _freshWallet(r, "moi-vault-recipient-b3").addr;
        _claim(r, "b5 claim b: slot 3 to recipient b3", r.giftB, key, r.recipientB3);
        _requireState(r, r.giftB, GiftVault.State.Claimed, DROP_B_SLOTS, 0);
    }

    function _stepC(Run memory r) internal {
        console2.log("c. Personal gift of 0.25 MOISTc, declined back to its sender");
        Vm.Wallet memory key = _freshWallet(r, "moi-vault-claim-key-c");
        r.giftC = _create(
            r,
            "c1 approve the vault for gift c",
            "c2 createGift c: personal gift of 0.25 MOISTc",
            _params(r.moistc, GIFT_C_AMOUNT, 1, key.addr, 0, _expiry(LIFETIME)),
            key.privateKey
        );
        bytes memory signature = _sign(key.privateKey, r.vault.declineDigest(r.giftC));
        Snapshot memory before = _snapshot(r, address(0));
        vm.startBroadcast(r.deployerKey);
        r.vault.decline(r.giftC, signature);
        vm.stopBroadcast();
        _tx(r, "c3 decline c: back to the sender, submitted by the deployer", address(r.vault));
        _requireMoved(before, _snapshot(r, address(0)), int256(GIFT_C_AMOUNT), 0);
        _requireState(r, r.giftC, GiftVault.State.Declined, 0, 0);
    }

    function _stepD(Run memory r) internal {
        console2.log("d. Drop of 4 slots at 0.2 MOISTc, claimed once, then closed by its sender");
        Vm.Wallet memory key = _freshWallet(r, "moi-vault-claim-key-d");
        r.giftD = _create(
            r,
            "d1 approve the vault for drop d",
            "d2 createGift d: 4 slots of 0.2 MOISTc",
            _params(r.moistc, DROP_D_PER_SLOT, DROP_D_SLOTS, key.addr, 0, _expiry(LIFETIME)),
            key.privateKey
        );
        r.recipientD = _freshWallet(r, "moi-vault-recipient-d").addr;
        _claim(r, "d3 claim d: slot 1 to recipient d", r.giftD, key, r.recipientD);
        Snapshot memory before = _snapshot(r, address(0));
        vm.startBroadcast(r.deployerKey);
        r.vault.close(r.giftD);
        vm.stopBroadcast();
        _tx(r, "d4 close d: 3 unclaimed slots back to the sender", address(r.vault));
        _requireMoved(before, _snapshot(r, address(0)), int256(DROP_D_PER_SLOT * (DROP_D_SLOTS - 1)), 0);
        _requireState(r, r.giftD, GiftVault.State.Closed, 1, 0);
    }

    function _stepE(Run memory r) internal {
        console2.log("e. Holders-only drop of 2 slots at 0.1 MOISTc, gated on holding 1 MOISTBc");
        address recipient = _freshWallet(r, "moi-vault-recipient-e").addr;
        uint256 gateBefore = IB20(r.moistbc).balanceOf(recipient);
        vm.startBroadcast(r.deployerKey);
        IB20(r.moistbc).mint(recipient, GATE_MIN);
        vm.stopBroadcast();
        _tx(r, "e1 mint 1 MOISTBc to recipient e", r.moistbc);
        require(IB20(r.moistbc).balanceOf(recipient) - gateBefore == GATE_MIN, "The MOISTBc mint did not land");
        console2.log("   recipient e now holds MOISTBc, raw units:", IB20(r.moistbc).balanceOf(recipient));

        Vm.Wallet memory key = _freshWallet(r, "moi-vault-claim-key-e");
        GiftVault.CreateParams memory p =
            _params(r.moistc, DROP_E_PER_SLOT, DROP_E_SLOTS, key.addr, 0, _expiry(LIFETIME));
        p.gateToken = r.moistbc;
        p.gateMin = GATE_MIN;
        r.giftE = _create(
            r,
            "e2 approve the vault for drop e",
            "e3 createGift e: 2 holders-only slots of 0.1 MOISTc",
            p,
            key.privateKey
        );
        r.claimE = _claim(r, "e4 claim e: slot 1 to recipient e, a MOISTBc holder", r.giftE, key, recipient);
        _requireState(r, r.giftE, GiftVault.State.Open, 1, 1);
    }

    function _stepF(Run memory r) internal {
        console2.log("f. Personal gift of 0.1 MOISTc that opens in 90 minutes, left open");
        Vm.Wallet memory key = _freshWallet(r, "moi-vault-claim-key-f");
        r.fOpensAt = _expiry(F_OPENS_IN);
        r.fExpiry = _expiry(F_EXPIRES_IN);
        r.giftF = _create(
            r,
            "f1 approve the vault for gift f",
            "f2 createGift f: 0.1 MOISTc, opens in 90 minutes",
            _params(r.moistc, GIFT_F_AMOUNT, 1, key.addr, r.fOpensAt, r.fExpiry),
            key.privateKey
        );
        _requireState(r, r.giftF, GiftVault.State.Open, 0, 1);
    }

    function _stepG(Run memory r) internal {
        console2.log("g. Personal gift of 0.1 MOISTc that expires in 1 hour 2 minutes, left open for a refund");
        Vm.Wallet memory key = _freshWallet(r, "moi-vault-claim-key-g");
        r.gExpiry = _expiry(G_EXPIRES_IN);
        r.giftG = _create(
            r,
            "g1 approve the vault for gift g",
            "g2 createGift g: 0.1 MOISTc, expires in 1 hour 2 minutes",
            _params(r.moistc, GIFT_G_AMOUNT, 1, key.addr, 0, r.gExpiry),
            key.privateKey
        );
        _requireState(r, r.giftG, GiftVault.State.Open, 0, 1);
        console2.log("   anyone may refund it from this timestamp on:", r.gExpiry);
    }

    function _stepH(Run memory r) internal {
        console2.log("h. Approver change scheduled, then cancelled");
        r.secondApprover = _freshWallet(r, "moi-vault-second-approver").addr;
        address current = r.vault.approver();
        vm.startBroadcast(r.deployerKey);
        r.vault.scheduleApprover(r.secondApprover);
        vm.stopBroadcast();
        _tx(r, "h1 scheduleApprover: a second testnet approver, 48 hours out", address(r.vault));
        (address pending, uint64 effectiveAt) = r.vault.pendingApprover();
        require(
            pending == r.secondApprover && effectiveAt == block.timestamp + r.vault.APPROVER_DELAY()
                && r.vault.approver() == current,
            "The approver change is not waiting 48 hours"
        );
        console2.log("   waiting approver:", pending);
        console2.log("   takes effect at:", effectiveAt);
        console2.log("   approver in effect is unchanged:", r.vault.approver());

        vm.startBroadcast(r.deployerKey);
        r.vault.cancelApproverChange();
        vm.stopBroadcast();
        _tx(r, "h2 cancelApproverChange: the second approver never takes effect", address(r.vault));
        (pending, effectiveAt) = r.vault.pendingApprover();
        require(
            pending == address(0) && effectiveAt == 0 && r.vault.approver() == current,
            "The approver change was not cancelled"
        );
        console2.log("   nothing waiting now, approver still:", r.vault.approver());
    }

    function _checkEnd(Run memory r) internal view {
        console2.log("End of rehearsal");
        require(r.txCount == REHEARSAL_TX_COUNT, "The rehearsal did not send 25 transactions");
        uint256 owed = r.vault.liabilities(r.moistc);
        uint256 held = IB20(r.moistc).balanceOf(address(r.vault));
        require(owed == OWED_AT_END, "The vault does not owe exactly drop e's last slot plus gifts f and g");
        require(held - r.vaultStartBalance == owed, "The vault's MOISTc balance does not match what it owes");
        require(r.vault.liabilities(r.moistbc) == 0, "The vault owes MOISTBc");
        console2.log("   MOISTc the vault owes, raw units:", owed);
        console2.log("   MOISTc the vault holds, raw units:", held);
        console2.log("   transactions:", r.txCount);
    }

    function _create(
        Run memory r,
        string memory approveLabel,
        string memory createLabel,
        GiftVault.CreateParams memory p,
        uint256 keyPrivateKey
    ) internal returns (uint256 giftId) {
        bytes memory keyProof = _sign(keyPrivateKey, r.vault.keyProofDigest(r.deployer));
        uint256 total = p.amountPerSlot * p.slots;
        uint256 expectedId = r.vault.nextGiftId();
        Snapshot memory before = _snapshot(r, address(0));
        vm.startBroadcast(r.deployerKey);
        require(IB20(p.token).approve(address(r.vault), total), "approve returned false");
        giftId = r.vault.createGift(p, keyProof);
        vm.stopBroadcast();
        _tx(r, approveLabel, p.token);
        _tx(r, createLabel, address(r.vault));
        require(giftId == expectedId, "The gift did not get the next id");
        _requireMoved(before, _snapshot(r, address(0)), -int256(total), 0);
        _requireStored(r, giftId, p);
        console2.log("   gift id:", giftId);
        console2.log("   slots, and raw units per slot:", p.slots, p.amountPerSlot);
    }

    function _claim(Run memory r, string memory label, uint256 giftId, Vm.Wallet memory key, address recipient)
        internal
        returns (Claim memory c)
    {
        c.recipient = recipient;
        c.deadline = uint64(block.timestamp) + APPROVAL_WINDOW;
        c.keySignature = _sign(key.privateKey, r.vault.claimDigest(giftId, recipient));
        c.approval = _sign(r.approverKey, r.vault.approvalDigest(giftId, recipient, c.deadline));
        uint32 claimedBefore = r.vault.getGift(giftId).claimed;
        Snapshot memory before = _snapshot(r, recipient);
        vm.startBroadcast(r.deployerKey);
        r.vault.claim(giftId, recipient, c.keySignature, c.deadline, c.approval);
        vm.stopBroadcast();
        _tx(r, label, address(r.vault));
        console2.log("   claimed to fresh recipient:", recipient);
        console2.log("   approval deadline timestamp:", c.deadline);
        _requireMoved(before, _snapshot(r, recipient), 0, int256(r.vault.getGift(giftId).amountPerSlot));
        require(
            r.vault.getGift(giftId).claimed == claimedBefore + 1 && r.vault.hasClaimed(giftId, recipient),
            "The claim was not recorded once for this recipient"
        );
    }

    /// @dev C1 and C4 to the raw unit: the sender's change plus the recipient's change is exactly what left the
    ///      vault's balance and its liabilities, and nobody else gained.
    function _requireMoved(Snapshot memory before, Snapshot memory afterwards, int256 toSender, int256 toRecipient)
        internal
        pure
    {
        int256 fromVault = toSender + toRecipient;
        _requireDelta(before.sender, afterwards.sender, toSender, "sender balance");
        _requireDelta(before.recipient, afterwards.recipient, toRecipient, "recipient balance");
        _requireDelta(before.vault, afterwards.vault, -fromVault, "vault balance");
        _requireDelta(before.owed, afterwards.owed, -fromVault, "vault liabilities");
    }

    function _requireDelta(uint256 before, uint256 afterwards, int256 expected, string memory what) internal pure {
        int256 actual = int256(afterwards) - int256(before);
        require(actual == expected, string.concat(what, " did not change by the expected raw amount"));
        if (actual != 0) console2.log(string.concat("   ", what, " changed by exactly, raw units:"), actual);
    }

    function _requireStored(Run memory r, uint256 giftId, GiftVault.CreateParams memory p) internal view {
        GiftVault.Gift memory g = r.vault.getGift(giftId);
        require(
            g.state == GiftVault.State.Open && g.token == p.token && g.sender == r.deployer
                && g.claimKey == p.claimKey && g.gateToken == p.gateToken && g.amountPerSlot == p.amountPerSlot
                && g.gateMin == p.gateMin && g.opensAt == p.opensAt && g.expiry == p.expiry && g.slots == p.slots
                && g.claimed == 0,
            "The stored gift does not match what was sent"
        );
        require(r.vault.claimKeyUsed(p.claimKey), "The claim key is not marked used");
    }

    function _requireState(Run memory r, uint256 giftId, GiftVault.State want, uint32 claimed, uint32 slotsLeft)
        internal
        view
    {
        GiftVault.Gift memory g = r.vault.getGift(giftId);
        require(
            g.state == want && g.claimed == claimed && r.vault.slotsLeft(giftId) == slotsLeft,
            "The gift's state, claimed count or slots left is not what this step expects"
        );
        console2.log(string.concat("   gift ", vm.toString(giftId), " is now ", _stateName(g.state)));
        console2.log("   slots claimed, and slots left:", g.claimed, slotsLeft);
        console2.log("   shares per slot today, from the token's multiplier:", r.vault.giftSharesPerSlot(giftId));
    }

    function _snapshot(Run memory r, address recipient) internal view returns (Snapshot memory s) {
        IB20 token = IB20(r.moistc);
        s.sender = token.balanceOf(r.deployer);
        s.vault = token.balanceOf(address(r.vault));
        s.owed = r.vault.liabilities(r.moistc);
        s.recipient = recipient == address(0) ? 0 : token.balanceOf(recipient);
    }

    function _writeRecord(Run memory r) internal {
        console2.log("Rehearsal record");
        // Forge runs this during its simulation, before any transaction is sent. Only a broadcast may add the
        // rehearsal to the file prove-vault-sepolia.sh trusts.
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            console2.log("   simulation only, so the record was not changed");
            return;
        }
        string memory o = "rehearsal";
        vm.serializeUint(o, "rehearsalStartBlock", r.startBlock);
        vm.serializeUint(o, "rehearsalStartTimestamp", r.startTime);
        vm.serializeUint(o, "giftA", r.giftA);
        vm.serializeUint(o, "giftB", r.giftB);
        vm.serializeUint(o, "giftC", r.giftC);
        vm.serializeUint(o, "giftD", r.giftD);
        vm.serializeUint(o, "giftE", r.giftE);
        vm.serializeUint(o, "giftF", r.giftF);
        vm.serializeUint(o, "giftG", r.giftG);
        vm.serializeAddress(o, "recipientA", r.recipientA);
        vm.serializeAddress(o, "recipientB1", r.claimB1.recipient);
        vm.serializeAddress(o, "recipientB2", r.recipientB2);
        vm.serializeAddress(o, "recipientB3", r.recipientB3);
        vm.serializeAddress(o, "recipientD", r.recipientD);
        vm.serializeAddress(o, "recipientE", r.claimE.recipient);
        vm.serializeUint(o, "giftFOpensAt", r.fOpensAt);
        vm.serializeUint(o, "giftFExpiry", r.fExpiry);
        vm.serializeUint(o, "giftGExpiry", r.gExpiry);
        vm.serializeAddress(o, "secondApprover", r.secondApprover);
        // Two claims exactly as their transactions published them in calldata. Each recipient already has its
        // slot, so they can never pay again; prove-vault-sepolia.sh replays them to show that.
        vm.serializeBytes(o, "claimB1KeySignature", r.claimB1.keySignature);
        vm.serializeUint(o, "claimB1Deadline", r.claimB1.deadline);
        vm.serializeBytes(o, "claimB1Approval", r.claimB1.approval);
        vm.serializeBytes(o, "claimEKeySignature", r.claimE.keySignature);
        vm.serializeUint(o, "claimEDeadline", r.claimE.deadline);
        vm.serializeBytes(o, "claimEApproval", r.claimE.approval);
        vm.serializeString(o, "rehearsalSteps", r.steps);
        string memory json = vm.serializeAddress(o, "rehearsalTargets", r.targets);

        string memory path = string.concat(vm.projectRoot(), RECORD);
        vm.writeJson(json, path, ".rehearsal");
        console2.log("   broadcast run, rehearsal added to:", path);
    }

    function _printSignatures(
        Signer memory s,
        string memory tag,
        string memory keyLabel,
        uint256 giftId,
        address recipient
    ) internal {
        Vm.Wallet memory key = _wallet(s.deployerKey, s.startTime, keyLabel);
        require(key.addr == s.vault.getGift(giftId).claimKey, "A rebuilt claim key is not the one on chain");
        bytes memory keySignature = _sign(key.privateKey, s.vault.claimDigest(giftId, recipient));
        bytes memory approval = _sign(s.approverKey, s.vault.approvalDigest(giftId, recipient, s.deadline));
        console2.log(string.concat("PROVE_", tag, "_KEYSIG ", vm.toString(keySignature)));
        console2.log(string.concat("PROVE_", tag, "_APPROVAL ", vm.toString(approval)));
    }

    /// @dev One label and one target per transaction, in the order forge sends them.
    function _tx(Run memory r, string memory label, address target) internal pure {
        r.steps[r.txCount] = label;
        r.targets[r.txCount] = target;
        ++r.txCount;
    }

    function _params(address token, uint256 perSlot, uint32 slots, address claimKey, uint64 opensAt, uint64 expiry)
        internal
        pure
        returns (GiftVault.CreateParams memory p)
    {
        p.token = token;
        p.amountPerSlot = perSlot;
        p.slots = slots;
        p.claimKey = claimKey;
        p.opensAt = opensAt;
        p.expiry = expiry;
    }

    function _expiry(uint64 fromNow) internal view returns (uint64) {
        return uint64(block.timestamp) + fromNow;
    }

    function _freshWallet(Run memory r, string memory label) internal returns (Vm.Wallet memory) {
        return _wallet(r.deployerKey, r.startTime, label);
    }

    /// @dev The seed mixes in the deployer key, so nobody who reads this file and the public start time can
    ///      rebuild these keys. proofSignatures rebuilds two of them the same way, in memory only.
    function _wallet(uint256 deployerKey, uint256 startTime, string memory label)
        internal
        returns (Vm.Wallet memory)
    {
        string memory runLabel = string.concat(label, "-", vm.toString(startTime));
        return vm.createWallet(uint256(keccak256(abi.encode(deployerKey, runLabel))), runLabel);
    }

    function _sign(uint256 privateKey, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 sigR, bytes32 sigS) = vm.sign(privateKey, digest);
        return abi.encodePacked(sigR, sigS, v);
    }

    function _stateName(GiftVault.State state) internal pure returns (string memory) {
        if (state == GiftVault.State.Open) return "Open";
        if (state == GiftVault.State.Claimed) return "Claimed";
        if (state == GiftVault.State.Declined) return "Declined";
        if (state == GiftVault.State.Closed) return "Closed";
        if (state == GiftVault.State.Refunded) return "Refunded";
        return "None";
    }
}
