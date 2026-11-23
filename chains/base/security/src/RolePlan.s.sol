// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// The live attack phases that act with this project's own test keys, planned against Base Sepolia and sent by
// run-sepolia-attacks.sh. It inherits every phase of LivePlan.s.sol, so the runner plans everything through it.
//   delay-start   deploys the ERC-1271 helper, the rotation vault and the contract-approver vault, and starts
//                 the 48 hour approver clocks (E1a, E2a, A17)
//   approved      claims signed by the live approver (A3c, A4b, A8f, B2b, B6b, C2b, C9b, I5, G5)
//   issuer        the token issuer's and the owner's powers (F19, H1, H2, H3, F23, D13)
//   gates         hostile gate tokens deployed on chain (G1, G4, G4c)
//   accounting    rescue, seizure and multiplier changes (F2, I3, I4, I6), on a third stand-in token MOISTSc
//   delay-47h, delay-48h, rotation-48h   the phases the 48 hour clocks make wait (E1b, E3, E2b)
//
// Keys. SEPOLIA_DEPLOYER_KEY signs as the main vault's owner and the stand-in tokens' issuer, and deploys anything
// new. SEPOLIA_APPROVER_KEY signs approvals as the server would and never sends a transaction.
// SEPOLIA_APPROVER_NEXT_KEY signs approvals for the rotation vault once it rotates. Every attack is sent by the
// security wallet, or by a wallet derived for this run and funded from it. _loadRoleKeys checks each key against
// its live role before anything is planned, and no key is logged or written.
//
// Stages. A phase is planned and sent one stage at a time: the runner sends a stage, then plans the next against
// the chain as it now is, so approvals are minutes old at most, deployed addresses and policy ids are the real
// ones, and every gift id a stage signs for is checked on chain by a GUARD row before anything relies on it.
// Every claim key and recipient comes from the run id and a label, so a new run never meets a spent key.

import {console2} from "forge-std/console2.sol";
import {IB20Factory} from "base-std/interfaces/IB20Factory.sol";
import {B20FactoryLib} from "base-std/lib/B20FactoryLib.sol";
import {StandInToken} from "moi-contracts-script/StandInToken.sol";
import {LivePlan} from "./LivePlan.s.sol";
import {IGiftVault, IStandInToken, IPolicyLists, IContractWallet} from "./Targets.sol";
import {ReenteringGate, SenderGate, PlainToken} from "./HostileHelpers.sol";

contract RolePlan is LivePlan {
    IPolicyLists internal constant REGISTRY = IPolicyLists(0x8453000000000000000000000000000000000002);
    IB20Factory internal constant FACTORY = IB20Factory(0xB20f000000000000000000000000000000000000);
    uint64 internal constant SERVICE_END = 1_814_399_999;
    uint64 internal constant APPROVER_DELAY = 48 hours;
    bytes4 internal constant ERC1271_YES = 0x1626ba7e;
    bytes32 internal constant POLICY_CREATED = keccak256("PolicyCreated(uint64,address,uint8)");
    string internal constant VAULT_ARTIFACT = "../contracts/out/GiftVault.sol/GiftVault.json";
    /// @dev The cap on test ETH, across every wallet the audit signs for.
    uint256 internal constant SPEND_CAP = 0.02 ether;
    /// @dev Base's L1 data fee was 335 wei on a 230,000 gas createGift; this margin per transaction is 300 times
    ///      that, so a derived wallet's funding still covers its transactions if the L1 price jumps.
    uint256 internal constant L1_FEE_MARGIN = 100_000;
    /// @dev forge create estimated 3,422,029 gas for the vault.
    uint256 internal constant GAS_VAULT = 3_800_000;
    uint256 internal constant GAS_DEPLOY = 800_000;
    uint256 internal constant GAS_ROLE = 200_000;
    uint256 internal constant GAS_B20 = 1_500_000;
    uint256 internal constant GAS_APPROVE = 80_000;
    uint256 internal constant GAS_TRANSFER_ETH = 21_000;
    /// @dev G5 sweeps the same claim over these gas limits, like the fork test, stopping at the first that pays.
    uint256 internal constant SWEEP_FROM = 60_000;
    uint256 internal constant SWEEP_TO = 400_000;
    uint256 internal constant SWEEP_STEP = 500;
    /// @dev MOISTSc is minted at 8 decimals: 10 tokens to the security wallet, 1 to a second holder.
    uint256 internal constant MOISTSC_MINT = 10e8;

    /// @dev One gift as the plan expects it to be on chain after the transactions planned so far.
    struct Tracked {
        IGiftVault vault;
        uint256 id;
        uint256 keyPk;
        uint256 senderPk;
        address claimKey;
        address token;
        address sender;
        uint256 amount;
        uint32 slots;
        uint32 claimed;
        uint8 state;
        uint64 opensAt;
        uint64 expiry;
        address gate;
        uint256 gateMin;
    }

    struct Spec {
        string label;
        IGiftVault v;
        address token;
        uint256 amount;
        uint32 slots;
        uint64 opensAt;
        uint64 expiry;
        address gate;
        uint256 gateMin;
        uint256 senderPk;
    }

    /// @dev chains/base/security/deployments.json: what the audit deployed, with creation transactions, and the 48 hour clocks.
    struct Record {
        uint256 delayStartRunId;
        address erc1271Helper;
        bytes32 erc1271HelperTx;
        address rotationVault;
        bytes32 rotationVaultTx;
        string rotationVaultSourcify;
        address contractApproverVault;
        bytes32 contractApproverVaultTx;
        string contractApproverVaultSourcify;
        uint64 t0;
        uint64 delay47hDueAt;
        uint64 delay48hDueAt;
        uint64 t1;
        uint64 rotation48hDueAt;
        uint64 delayStartDoneAt;
        address revertingGate;
        bytes32 revertingGateTx;
        address longAnswerGate;
        bytes32 longAnswerGateTx;
        address burnerGate;
        bytes32 burnerGateTx;
        address reenteringGate;
        bytes32 reenteringGateTx;
        address senderGate;
        bytes32 senderGateTx;
        address plainToken;
        bytes32 plainTokenTx;
        address moistsc;
        bytes32 moistscTx;
        bytes32 moistscSalt;
        uint64 moistscBlockList;
        bytes32 moistscBlockListTx;
        uint64 moistscSeizeExempt;
        bytes32 moistscSeizeExemptTx;
        uint64 delay47hDoneAt;
        uint64 delay48hDoneAt;
        uint64 rotation48hDoneAt;
    }

    uint256 private ownerPk;
    uint256 private approverPk;
    uint256 private nextPk;
    address internal deployer;
    address internal approverAddr;
    address internal nextApprover;
    address internal blockedAddr;
    uint64 internal moistcList;

    string internal phaseName;
    uint256 internal stage;
    uint256 internal runId;
    Record internal rec;
    IGiftVault internal rotation;
    IGiftVault internal contractApproverVault;
    uint256 internal saves;

    mapping(bytes32 runAndLabel => Tracked) internal tracked;
    mapping(address vault => uint256) internal plannedNextId;
    mapping(address target => bool) internal extraTargets;
    mapping(address wallet => bool) internal derived;
    mapping(address vault => mapping(address token => uint256)) internal owedModel;
    mapping(address vault => mapping(address token => bool)) internal owedLoaded;
    mapping(address token => mapping(address account => uint256)) internal balModel;
    mapping(address token => mapping(address account => bool)) internal balLoaded;
    mapping(address owner => mapping(address vault => mapping(address token => uint256))) internal allowanceLeft;
    address[3][] internal approvals;
    address[] internal signers;
    mapping(address wallet => bool) internal isSigner;
    mapping(address wallet => uint256) internal maxSpend;
    mapping(address wallet => uint256) internal incoming;

    /// @notice Plans one stage of a role phase into results/work/<phase>.plan. Sends nothing.
    /// @param phase delay-start, approved, issuer, gates, accounting, delay-47h, delay-48h or rotation-48h.
    /// @param stage_ The stage to plan, from 1. A stage that needs another ends with a NEXT row.
    /// @param runId_ The run id the runner chose for this run of the phase; keys and labels derive from it.
    function planStage(string calldata phase, uint256 stage_, uint256 runId_) external {
        _load(phase);
        phaseName = phase;
        stage = stage_;
        runId = runId_;
        _loadRoles();
        bytes32 h = keccak256(bytes(phase));
        if (h == keccak256("delay-start")) _delayStart();
        else if (h == keccak256("approved")) _approved();
        else if (h == keccak256("issuer")) _issuer();
        else if (h == keccak256("gates")) _gates();
        else if (h == keccak256("accounting")) _accounting();
        else if (h == keccak256("delay-47h")) _delay47h();
        else if (h == keccak256("delay-48h")) _delay48h();
        else if (h == keccak256("rotation-48h")) _rotation48h();
        else revert("unknown phase");
        _finish();
        console2.log("PLANNED_ROWS", rows);
    }

    /// @notice Prints the main vault's required state after the live phases, one STATE line per
    ///         check with PASS or FAIL. Reads only, needs no key, and sends nothing.
    function endState() external {
        string memory main = vm.readFile(string.concat(vm.projectRoot(), RECORD));
        IGiftVault v = IGiftVault(vm.parseJsonAddress(main, ".vault"));
        address owner = vm.parseJsonAddress(main, ".owner");
        address approver = vm.parseJsonAddress(main, ".approver");
        d.moistc = vm.parseJsonAddress(main, ".tokenMOISTc");
        d.moistbc = vm.parseJsonAddress(main, ".tokenMOISTBc");
        me = vm.envAddress("SECURITY_TESTNET_ADDRESS");
        _readRecord();
        _state(v.owner() == owner, "owner unchanged", vm.toString(v.owner()));
        _state(v.pendingOwner() == address(0), "no pending owner", vm.toString(v.pendingOwner()));
        _state(v.approver() == approver, "approver unchanged", vm.toString(v.approver()));
        _endStatePending(v);
        _state(!v.paused(), "vault not paused", v.paused() ? "paused" : "not paused");
        _endStateTokens(v);
        _endStateLists(v);
    }

    // The phases follow, each split into its stages.

    function _delayStart() internal {
        if (rec.delayStartDoneAt != 0) {
            _keep("delay-start runs once: its 48 hour clocks are running, and running it again would restart them");
            return;
        }
        if (rec.t0 != 0 && stage < 4) {
            _next(4);
            return;
        }
        if (stage == 1) _delayStartHelper();
        else if (stage == 2) _delayStartVaults();
        else if (stage == 3) _delayStartGifts();
        else if (stage == 4) _delayStartAttacks();
        else _markDone(rec.delayStartDoneAt);
    }

    function _delayStartHelper() internal {
        address helper = rec.erc1271Helper;
        if (helper == address(0)) {
            helper = _deploy(
                "S-deploy-1271", "deploy the ERC-1271 helper, a contract wallet that calls every signature valid",
                vm.getCode("HostileHelpers.sol:AlwaysValidWallet"), GAS_DEPLOY
            );
        }
        if (rec.rotationVault == address(0)) {
            _forgeCreateDry("rotation-vault", approverAddr, "forge create's transaction for the rotation vault, built without a key");
        }
        if (rec.contractApproverVault == address(0)) {
            _forgeCreateDry(
                "contract-approver-vault", helper, "forge create's transaction for the contract-approver vault, built without a key"
            );
        }
        _next(2);
    }

    function _delayStartVaults() internal {
        if (rec.erc1271Helper == address(0)) {
            rec.erc1271Helper = _deployedAt("S-deploy-1271");
            rec.erc1271HelperTx = _receiptHash("S-deploy-1271");
            _saveRecord();
        }
        require(rec.erc1271Helper.code.length > 0, "the ERC-1271 helper has no code");
        if (rec.rotationVault == address(0)) {
            _deployVault(
                "S-deploy-rotation-vault", "rotation-vault", approverAddr,
                "deploy the rotation vault (GiftVault, approver SEPOLIA_APPROVER_ADDRESS) from forge create's own transaction"
            );
        }
        if (rec.contractApproverVault == address(0)) {
            _deployVault(
                "S-deploy-contract-approver-vault", "contract-approver-vault", rec.erc1271Helper,
                "deploy the contract-approver vault (GiftVault, approver the ERC-1271 helper) from forge create's own transaction"
            );
        }
        _next(3);
    }

    function _delayStartGifts() internal {
        if (rec.rotationVault == address(0)) {
            rec.rotationVault = _deployedAt("S-deploy-rotation-vault");
            rec.rotationVaultTx = _receiptHash("S-deploy-rotation-vault");
        }
        if (rec.contractApproverVault == address(0)) {
            rec.contractApproverVault = _deployedAt("S-deploy-contract-approver-vault");
            rec.contractApproverVaultTx = _receiptHash("S-deploy-contract-approver-vault");
        }
        _saveRecord();
        _useRecordedVaults();
        require(rotation.approver() == approverAddr, "the rotation vault's approver is not SEPOLIA_APPROVER_ADDRESS");
        require(contractApproverVault.approver() == rec.erc1271Helper, "the contract-approver vault's approver is not the helper");
        _verify("S-verify-rotation-vault", rotation, approverAddr);
        _verify("S-verify-contract-approver-vault", contractApproverVault, rec.erc1271Helper);

        _approveFor(0, vault, d.moistc, 4 * UNIT, "S-E-approve");
        _fundGift(_spec("E", vault, 4, 30 days), "S-E-gift", "set-up", "create the audit's 4-slot drop on the main vault that E1 and E3 claim against for the next 48 hours");
        _asOwner(
            "S-E1-schedule", "set-up", "the owner schedules the security wallet as the main vault's next approver; it may act only after 48 hours",
            "SUCCESS", address(vault), abi.encodeCall(IGiftVault.scheduleApprover, (me))
        );
        _approveFor(0, rotation, d.moistc, 3 * UNIT, "S-E2-approve");
        _fundGift(_spec("E2", rotation, 3, 30 days), "S-E2-gift", "set-up", "create the audit's 3-slot drop on the rotation vault");
        _asOwner(
            "S-E2-schedule", "set-up", "the owner schedules SEPOLIA_APPROVER_NEXT_ADDRESS as the rotation vault's next approver",
            "SUCCESS", address(rotation), abi.encodeCall(IGiftVault.scheduleApprover, (nextApprover))
        );
        _approveFor(0, contractApproverVault, d.moistc, UNIT, "S-A17-approve");
        _fundGift(_spec("A17", contractApproverVault, 1, 30 days), "S-A17-gift", "set-up", "create a personal gift on the contract-approver vault, with an ordinary claim key");
        _a17KeyProofs();
        _next(4);
    }

    function _a17KeyProofs() internal {
        IGiftVault.CreateParams memory p;
        p.token = d.moistc;
        p.amountPerSlot = UNIT;
        p.slots = 1;
        p.claimKey = rec.erc1271Helper;
        p.expiry = nowTs + 30 days;
        _attack(
            "A17", "C16", "createGift on the main vault naming the ERC-1271 helper as claim key, with a key proof signed by the security wallet",
            "BadKeyProof()", address(vault), abi.encodeCall(IGiftVault.createGift, (p, _signWith(0, vault.keyProofDigest(me)))), GAS_CREATE
        );
        _attack(
            "A17", "C16", "the same createGift with an empty key proof, which the helper would call valid",
            "BadKeyProof()", address(vault), abi.encodeCall(IGiftVault.createGift, (p, bytes(""))), GAS_CREATE
        );
        _view("A17", "the helper's address was never burned as a claim key", abi.encodeCall(IGiftVault.claimKeyUsed, (rec.erc1271Helper)), abi.encode(false));
    }

    function _delayStartAttacks() internal {
        _useRecordedVaults();
        (address pending, uint64 at) = vault.pendingApprover();
        require(pending == me && at != 0, "the main vault has no approver change to the security wallet waiting");
        (address rotPending, uint64 rotAt) = rotation.pendingApprover();
        require(rotPending == nextApprover && rotAt != 0, "the rotation vault has no change to the next approver waiting");
        if (rec.t0 == 0) {
            rec.delayStartRunId = runId;
            rec.t0 = at - APPROVER_DELAY;
            rec.delay47hDueAt = rec.t0 + 47 hours;
            rec.delay48hDueAt = at + 60;
            rec.t1 = rotAt - APPROVER_DELAY;
            rec.rotation48hDueAt = rotAt - 5 minutes;
            rec.rotationVaultSourcify = _sourcify(address(rotation));
            rec.contractApproverVaultSourcify = _sourcify(address(contractApproverVault));
            _saveRecord();
        }
        uint256 run = rec.delayStartRunId;

        Tracked storage e = _find("E", vault, run);
        _attack(
            "E1a", "C6, C17", "claim of the audit's drop with an approval signed by the security wallet, minutes after the owner scheduled it as approver",
            "BadApproval()", address(vault), _claimData(e, _whoIn(run, "E1a"), 0, deadline), GAS_CLAIM
        );
        _checkGift("E1a", "the drop is unchanged", e);
        _view("E1a", "the approver in effect is still the original one", abi.encodeCall(IGiftVault.approver, ()), abi.encode(approverAddr));
        _view("E1a", "the change to the security wallet waits until T0 + 48 hours", abi.encodeCall(IGiftVault.pendingApprover, ()), abi.encode(me, at));

        Tracked storage r = _find("E2", rotation, run);
        _claimPaid(
            "E2a", "C6, C17", "claim on the rotation vault approved by the outgoing approver while the change waits: allowed by design",
            r, _whoIn(run, "E2a-paid"), approverPk
        );
        _attack(
            "E2a", "C6, C17", "claim on the rotation vault approved by the scheduled next approver before its 48 hours are up",
            "BadApproval()", address(rotation), _claimData(r, _whoIn(run, "E2a-early"), nextPk, deadline), GAS_CLAIM
        );
        _checkGift("E2a", "the drop paid one slot and nothing more", r);
        _a17Claims(run);
        _next(5);
    }

    function _a17Claims(uint256 run) internal {
        Tracked storage g = _find("A17", contractApproverVault, run);
        address r = _whoIn(run, "A17");
        bytes32 digest = contractApproverVault.approvalDigest(g.id, r, deadline);
        bytes memory keySig = _signWith(g.keyPk, contractApproverVault.claimDigest(g.id, r));
        bytes memory attackerSig = _signWith(0, digest);
        _attack(
            "A17", "C16", "claim on the contract-approver vault, signed by the claim key, with an approval signed by the security wallet",
            "BadApproval()", address(contractApproverVault),
            abi.encodeCall(IGiftVault.claim, (g.id, r, keySig, deadline, attackerSig)), GAS_CLAIM
        );
        _viewAt("A17", "the vault's approver is the ERC-1271 helper", address(contractApproverVault), abi.encodeCall(IGiftVault.approver, ()), abi.encode(rec.erc1271Helper));
        _viewAt(
            "A17", "the helper answers yes for that very approval", rec.erc1271Helper,
            abi.encodeCall(IContractWallet.isValidSignature, (digest, attackerSig)), abi.encode(ERC1271_YES)
        );
        _attack(
            "A17", "C16", "the same claim with an approval signed by the main vault's real approver key",
            "BadApproval()", address(contractApproverVault),
            abi.encodeCall(IGiftVault.claim, (g.id, r, keySig, deadline, _signWith(approverPk, digest))), GAS_CLAIM
        );
        _checkGift("A17", "the gift is unchanged", g);
        _decline("T-A17-decline", "set-up", "the audit declines its gift on the contract-approver vault and takes it back", g);
    }

    function _approved() internal {
        if (stage == 1) _approvedGifts();
        else if (stage == 2) _approvedClaims();
        else if (stage == 3) _i5Funding();
        else if (stage == 4) _i5Flow();
        else if (stage == 5) _g5Sweep();
        else _g5Mined();
    }

    function _approvedGifts() internal {
        _approveFor(0, vault, d.moistc, 21 * UNIT, "S-approved-approve");
        _fundGift(_spec("A3c-1", vault, 2, 7 days), "S-A3c-gift", "set-up", "create the first of A3c's two 2-slot drops");
        _fundGift(_spec("A3c-2", vault, 2, 7 days), "S-A3c-gift", "set-up", "create the second of A3c's two 2-slot drops");
        _fundGift(_spec("A4b-drop", vault, 3, 7 days), "S-A4b-gift", "set-up", "create A4b's 3-slot drop");
        _fundGift(_spec("A4b-personal", vault, 1, 7 days), "S-A4b-gift", "set-up", "create A4b's personal gift");
        _fundGift(_spec("A8f", vault, 1, 7 days), "S-A8f-gift", "set-up", "create A8f's personal gift");
        Spec memory b2b = _spec("B2b", vault, 1, 4 hours);
        b2b.opensAt = nowTs + 2 hours;
        _fundGift(b2b, "S-B2b-gift", "set-up", "create B2b's personal gift, open in 2 hours and expiring in 4");
        _fundGift(_spec("B6b-declined", vault, 1, 7 days), "S-B6b-gift", "set-up", "create B6b's personal gift that will be declined");
        _fundGift(_spec("B6b-closed", vault, 3, 7 days), "S-B6b-gift", "set-up", "create B6b's 3-slot drop that will be closed");
        _fundGift(_spec("B6b-claimed", vault, 1, 7 days), "S-B6b-gift", "set-up", "create B6b's personal gift that will be claimed");
        _fundGift(_spec("C2b", vault, 2, 7 days), "S-C2b-gift", "set-up", "create C2b's 2-slot drop");
        _fundGift(_spec("C9b", vault, 2, 7 days), "S-C9b-gift", "set-up", "create C9b's 2-slot drop");
        Spec memory g5 = _spec("G5", vault, 2, 7 days);
        g5.gate = d.moistbc;
        g5.gateMin = 1e8;
        _fundGift(g5, "S-G5-gift", "set-up", "create G5's holders-only 2-slot drop, gated on holding 1 MOISTBc");
        address holder = _who("G5-holder");
        _setup("S-G5-holder", "send the G5 holder exactly the 1 MOISTBc the gate asks for", d.moistbc, abi.encodeCall(IStandInToken.transfer, (holder, 1e8)), GAS_SMALL);
        _moveBal(d.moistbc, me, holder, 1e8);
        _checkBal("S-G5-holder", "the holder holds exactly 1 MOISTBc", d.moistbc, holder);
        _next(2);
    }

    function _approvedClaims() internal {
        _a3c();
        _a4b();
        _a8f();
        _b2b();
        _b6b();
        _c2b();
        _c9b();
        _checkBooks("C9b", vault, d.moistc);
        _next(3);
    }

    function _a3c() internal {
        Tracked storage g = _find("A3c-1", vault, runId);
        Tracked storage g2 = _find("A3c-2", vault, runId);
        address friend = _who("A3c-friend");
        address other = _who("A3c-other");
        bytes memory approval = _signWith(approverPk, vault.approvalDigest(g.id, friend, deadline));
        _attack(
            "A3c", "C15, C17", "a valid approval for recipient A used to pay recipient B, with B's claim signature genuine", "BadApproval()",
            address(vault), abi.encodeCall(IGiftVault.claim, (g.id, other, _keySig(g, other), deadline, approval)), GAS_CLAIM
        );
        _attack(
            "A3c", "C15, C17", "the same approval used on another gift, with that gift's claim signature genuine", "BadApproval()",
            address(vault), abi.encodeCall(IGiftVault.claim, (g2.id, friend, _keySig(g2, friend), deadline, approval)), GAS_CLAIM
        );
        _attack(
            "A3c", "C15, C17", "the same approval with its deadline moved one second later", "BadApproval()",
            address(vault), abi.encodeCall(IGiftVault.claim, (g.id, friend, _keySig(g, friend), deadline + 1, approval)), GAS_CLAIM
        );
        _checkGift("A3c", "the first drop is unchanged", g);
        _checkGift("A3c", "the second drop is unchanged", g2);
        _claimPaidData(
            "A3c", "C15, C17", "the untouched approval pays the recipient it names: allowed by design", g, friend,
            abi.encodeCall(IGiftVault.claim, (g.id, friend, _keySig(g, friend), deadline, approval))
        );
        _checkBal("A3c", "recipient B received nothing", d.moistc, other);
        _close("T-A3c-close", "set-up", "the audit closes A3c's first drop", g);
        _close("T-A3c-close", "set-up", "the audit closes A3c's second drop", g2);
    }

    function _a4b() internal {
        Tracked storage g = _find("A4b-drop", vault, runId);
        address friend = _who("A4b-friend");
        bytes memory data = _claimData(g, friend, approverPk, deadline);
        _claimPaidData("A4b", "C2, C3", "a fully signed and approved claim of the 3-slot drop: allowed by design", g, friend, data);
        _attack("A4b", "C2, C3", "the same claim transaction data sent again after it paid", "AlreadyClaimed()", address(vault), data, GAS_CLAIM);
        _attack(
            "A4b", "C2, C3", "a fresh approval for the same recipient, with a deadline one second earlier", "AlreadyClaimed()",
            address(vault), _claimData(g, friend, approverPk, deadline - 1), GAS_CLAIM
        );
        _checkGift("A4b", "the drop paid one slot", g);
        _checkBal("A4b", "the recipient holds exactly one slot", d.moistc, friend);

        Tracked storage p = _find("A4b-personal", vault, runId);
        address other = _who("A4b-other");
        data = _claimData(p, other, approverPk, deadline);
        _claimPaidData("A4b", "C2, C3", "a fully signed and approved claim of the personal gift: allowed by design", p, other, data);
        _attack("A4b", "C2, C3", "the personal gift's paid claim sent again", "GiftNotOpen()", address(vault), data, GAS_CLAIM);
        _checkBal("A4b", "the personal gift paid once", d.moistc, other);
        _close("T-A4b-close", "set-up", "the audit closes A4b's drop", g);
    }

    function _a8f() internal {
        Tracked storage p = _find("A8f", vault, runId);
        address friend = _who("A8f-friend");
        bytes memory keySig = _keySig(p, friend);
        bytes memory approval = _signWith(approverPk, vault.approvalDigest(p.id, friend, deadline));
        _attack(
            "A8f", "C16", "claim with the high-s twin of a valid approver signature", "BadApproval()",
            address(vault), abi.encodeCall(IGiftVault.claim, (p.id, friend, keySig, deadline, _highS(approval))), GAS_CLAIM
        );
        _attack(
            "A8f", "C16", "claim with the same approver signature in 64 byte compact form", "BadApproval()",
            address(vault), abi.encodeCall(IGiftVault.claim, (p.id, friend, keySig, deadline, _compact(approval))), GAS_CLAIM
        );
        _checkGift("A8f", "the gift is unchanged", p);
        _claimPaidData(
            "A8f", "C16", "the untouched approver signature pays: allowed by design", p, friend,
            abi.encodeCall(IGiftVault.claim, (p.id, friend, keySig, deadline, approval))
        );
    }

    function _b2b() internal {
        Tracked storage p = _find("B2b", vault, runId);
        address friend = _who("B2b-friend");
        _attack(
            "B2b", "C3, C7", "a fully signed and approved claim before the open time", "NotOpenYet()",
            address(vault), _claimData(p, friend, approverPk, deadline), GAS_CLAIM
        );
        uint64 justBefore = p.opensAt - 1;
        _simulateAt(
            "B2b", "C3, C7", "the same claim one second before the open time, an exact second no mined transaction can be aimed at, so eth_call sets the block time",
            "NotOpenYet()", address(vault), _claimData(p, friend, approverPk, justBefore + 5 minutes), justBefore
        );
        _simulateAt(
            "B2b", "C3", "refund one second before expiry, by eth_call with the block time set", "GiftNotExpired()",
            address(vault), abi.encodeCall(IGiftVault.refund, (p.id)), p.expiry - 1
        );
        _simulateAt(
            "B2b", "C3, C7", "a fully signed and approved claim at the exact expiry second, by eth_call with the block time set",
            "GiftExpired()", address(vault), _claimData(p, friend, approverPk, p.expiry + 5 minutes), p.expiry
        );
        _checkGift("B2b", "the gift is unchanged", p);
        _decline("T-B2b-decline", "set-up", "the audit declines B2b's gift and takes it back", p);
    }

    function _b6b() internal {
        Tracked storage dcl = _find("B6b-declined", vault, runId);
        Tracked storage cls = _find("B6b-closed", vault, runId);
        Tracked storage clm = _find("B6b-claimed", vault, runId);
        address friend = _who("B6b-friend");
        address other = _who("B6b-other");
        bytes memory declineData = abi.encodeCall(IGiftVault.decline, (dcl.id, _signWith(dcl.keyPk, vault.declineDigest(dcl.id))));
        _decline("B6b", "C1, C3", "decline the personal gift with its claim key: allowed by design, and it pays the stored sender", dcl);
        _attack("B6b", "C1, C3", "a fully signed and approved claim after the decline", "GiftNotOpen()", address(vault), _claimData(dcl, friend, approverPk, deadline), GAS_CLAIM);
        _attack("B6b", "C1, C3", "the same valid decline sent again", "GiftNotOpen()", address(vault), declineData, GAS_CLAIM);

        _claimPaid("B6b", "C1, C3", "a fully signed and approved claim of the 3-slot drop: allowed by design", cls, friend, approverPk);
        _close("B6b", "C1, C3", "the sender closes the drop: allowed by design, and it returns exactly the two unclaimed slots", cls);
        _attack("B6b", "C1, C3", "a fully signed and approved claim after the close", "GiftNotOpen()", address(vault), _claimData(cls, other, approverPk, deadline), GAS_CLAIM);
        _attack("B6b", "C1, C3", "close a second time", "GiftNotOpen()", address(vault), abi.encodeCall(IGiftVault.close, (cls.id)), GAS_CLAIM);

        _claimPaid("B6b", "C1, C3", "a fully signed and approved claim of the personal gift: allowed by design", clm, other, approverPk);
        _attack(
            "B6b", "C1, C3", "decline after the gift was claimed", "GiftNotOpen()", address(vault),
            abi.encodeCall(IGiftVault.decline, (clm.id, _signWith(clm.keyPk, vault.declineDigest(clm.id)))), GAS_CLAIM
        );
        _attack("B6b", "C1, C3", "refund after the gift was claimed", "GiftNotOpen()", address(vault), abi.encodeCall(IGiftVault.refund, (clm.id)), GAS_CLAIM);
        _checkGift("B6b", "the claimed gift is unchanged", clm);
    }

    function _c2b() internal {
        Tracked storage g = _find("C2b", vault, runId);
        address stranger = _who("C2b-third");
        _claimPaid("C2b", "C1, C2", "the first recipient claims the 2-slot drop: allowed by design", g, _who("C2b-first"), approverPk);
        _claimPaid("C2b", "C1, C2", "the second recipient claims the 2-slot drop: allowed by design", g, _who("C2b-second"), approverPk);
        _attack(
            "C2b", "C1, C2", "a third recipient claims the 2-slot drop after both slots were paid", "GiftNotOpen()",
            address(vault), _claimData(g, stranger, approverPk, deadline), GAS_CLAIM
        );
        _checkGift("C2b", "the drop is Claimed with exactly two slots paid", g);
        _checkBal("C2b", "the third recipient received nothing", d.moistc, stranger);
    }

    function _c9b() internal {
        Tracked storage g = _find("C9b", vault, runId);
        address[4] memory bad = [address(0), address(vault), d.moistc, d.moistbc];
        string[4] memory names = ["the zero address", "the vault itself", "the stock token MOISTc", "the other live stand-in token MOISTBc"];
        for (uint256 i = 0; i < bad.length; ++i) {
            _attack(
                "C9b", "C9", string.concat("a fully signed and approved claim to ", names[i]), "BadRecipient()",
                address(vault), _claimData(g, bad[i], approverPk, deadline), GAS_CLAIM
            );
        }
        _checkGift("C9b", "the drop is unchanged", g);
        _close("T-C9b-close", "set-up", "the audit closes C9b's drop", g);
    }

    function _i5Funding() internal {
        uint256 senderPk = _walletKey("I5-sender");
        address sender = vm.addr(senderPk);
        address friend = vm.addr(_walletKey("I5-friend"));
        address stranger = vm.addr(_walletKey("I5-stranger"));
        _fund("S-I5-fund", sender, GAS_APPROVE + GAS_CREATE + GAS_CLAIM, 3);
        _fund("S-I5-fund", friend, GAS_APPROVE, 1);
        _fund("S-I5-fund", stranger, GAS_CREATE, 1);
        _setup("S-I5-fund", "send the I5 sender exactly the 4 slots it will gift", d.moistc, abi.encodeCall(IStandInToken.transfer, (sender, 4 * UNIT)), GAS_SMALL);
        _moveBal(d.moistc, me, sender, 4 * UNIT);
        _setup("S-I5-fund", "send the stranger one slot of MOISTc, and no allowance", d.moistc, abi.encodeCall(IStandInToken.transfer, (stranger, UNIT)), GAS_SMALL);
        _moveBal(d.moistc, me, stranger, UNIT);

        _approveFor(senderPk, vault, d.moistc, 4 * UNIT, "S-I5-approve");
        Spec memory s = _spec("I5", vault, 4, 7 days);
        s.senderPk = senderPk;
        _fundGift(s, "I5", "C1, C4", "a 4-slot drop funded from a wallet holding exactly 4 slots: allowed by design, and it must pull exactly 4 slots");
        _checkBal("I5", "the sender's wallet is empty: exactly amount times slots came in", d.moistc, sender);
        _checkBooks("I5", vault, d.moistc);
        _next(4);
    }

    function _i5Flow() internal {
        Tracked storage g = _find("I5", vault, runId);
        address friend = vm.addr(_walletKey("I5-friend"));
        uint256 strangerPk = _walletKey("I5-stranger");
        _claimPaid("I5", "C1, C4", "the first slot is claimed: allowed by design", g, friend, approverPk);
        _claimPaid("I5", "C1, C4", "the second slot is claimed: allowed by design", g, _who("I5-other"), approverPk);
        _close("I5", "C1, C4", "the sender closes and takes back exactly the two unclaimed slots: allowed by design", g);
        _checkBal("I5", "the sender holds exactly the two returned slots, so 4 came in and 4 went out", d.moistc, g.sender);
        _checkBooks("I5", vault, d.moistc);

        _send(_walletKey("I5-friend"), "S-I5-friend-approve", "set-up", "the first recipient approves the vault for one slot of its own MOISTc", "SUCCESS", d.moistc, abi.encodeCall(IStandInToken.approve, (address(vault), UNIT)), GAS_APPROVE, 0);
        uint256 keyPk = _keyOf(runId, "I5-stranger-gift");
        IGiftVault.CreateParams memory p;
        p.token = d.moistc;
        p.amountPerSlot = UNIT;
        p.slots = 1;
        p.claimKey = vm.addr(keyPk);
        p.expiry = nowTs + 7 days;
        bytes memory proof = _signWith(keyPk, vault.keyProofDigest(vm.addr(strangerPk)));
        _send(
            strangerPk, "I5", "C4", "a stranger with tokens but no allowance calls createGift while another wallet has an allowance to the vault",
            "InsufficientAllowance(address,uint256,uint256)", address(vault), abi.encodeCall(IGiftVault.createGift, (p, proof)), GAS_CREATE, 0
        );
        _checkBal("I5", "the wallet with the allowance still holds its slot", d.moistc, friend);
        _view("I5", "the failed pull left the stranger's claim key unused", abi.encodeCall(IGiftVault.claimKeyUsed, (p.claimKey)), abi.encode(false));
        _next(5);
    }

    function _g5Sweep() internal {
        Tracked storage g = _find("G5", vault, runId);
        address holder = _who("G5-holder");
        vm.writeLine(
            planPath,
            string.concat(
                "SWEEP|G5|C12|", "the holder's fully signed and approved claim, by eth_call at every gas limit from 60,000 in steps of 500",
                "|GateGasTooLow()|", vm.toString(me), "|", vm.toString(address(vault)), "|", vm.toString(SWEEP_FROM), "|",
                vm.toString(SWEEP_TO), "|", vm.toString(SWEEP_STEP), "|", vm.toString(_claimData(g, holder, approverPk, deadline)), "|"
            )
        );
        ++rows;
        _next(6);
    }

    function _g5Mined() internal {
        string memory json = vm.readFile(_workFile(string.concat(phaseName, ".sweep.G5.json")));
        uint256 tooLow = vm.parseJsonUint(json, ".tooLow");
        uint256 notMet = vm.parseJsonUint(json, ".notMet");
        uint256 other = vm.parseJsonUint(json, ".other");
        uint256 firstPaid = vm.parseJsonUint(json, ".firstPaid");
        uint256 low = vm.parseJsonUint(json, ".lowestTooLow");
        uint256 high = vm.parseJsonUint(json, ".highestTooLow");
        require(tooLow > 0 && firstPaid > 0, "the G5 sweep found no GateGasTooLow answer or no paying gas limit");
        require(notMet == 0, "the G5 sweep saw GateNotMet for a real holder: report it, do not send");
        uint256 starved = (low + high) / 2 / SWEEP_STEP * SWEEP_STEP;
        string memory summary = string.concat(
            "eth_call sweep from 60,000 in steps of 500: ", vm.toString(tooLow), " gas limits answered GateGasTooLow, ",
            vm.toString(notMet), " answered GateNotMet, ", vm.toString(other),
            " gave another answer (out of gas past the gate check), and the first limit that paid was ", vm.toString(firstPaid)
        );
        Tracked storage g = _find("G5", vault, runId);
        address holder = _who("G5-holder");
        bytes memory data = _claimData(g, holder, approverPk, deadline);
        _attack(
            "G5", "C12",
            string.concat("the holder's claim sent with gas limit ", vm.toString(starved), ", inside the starved range (", summary, ")"),
            "GateGasTooLow()", address(vault), data, starved
        );
        _checkGift("G5", "the drop is unchanged", g);
        _claimPaidData("G5", "C12", "the same claim with a normal gas limit pays the real holder: allowed by design", g, holder, data);
        _close("T-G5-close", "set-up", "the audit closes G5's drop", g);
    }

    function _issuer() internal {
        if (stage == 1) _issuerFirst();
        else _issuerSecond();
    }

    function _issuerFirst() internal {
        _approveFor(0, vault, d.moistc, 17 * UNIT, "S-issuer-approve");
        _fundGift(_spec("H1", vault, 1, 7 days), "S-H1-gift", "set-up", "create H1's personal gift");
        _fundGift(_spec("H2-claim", vault, 1, 7 days), "S-H2-gift", "set-up", "create H2's personal gift to claim");
        _fundGift(_spec("H2-decline", vault, 1, 7 days), "S-H2-gift", "set-up", "create H2's personal gift to decline");
        _fundGift(_spec("H2-close", vault, 2, 7 days), "S-H2-gift", "set-up", "create H2's 2-slot drop to close");
        _fundGift(_spec("H2-refund", vault, 1, 1 hours + 2 minutes), "S-H2-gift", "set-up", "create H2's personal gift that expires in 62 minutes, to refund");
        _fundGift(_spec("H3", vault, 2, 7 days), "S-H3-gift", "set-up", "create H3's 2-slot drop");
        _fundGift(_spec("F23-decline", vault, 1, 7 days), "S-F23-gift", "set-up", "create F23's personal gift to decline");
        _fundGift(_spec("F23-close", vault, 3, 7 days), "S-F23-gift", "set-up", "create F23's 3-slot drop to close");
        _fundGift(_spec("F23-refund", vault, 2, 1 hours + 2 minutes), "S-F23-gift", "set-up", "create F23's 2-slot drop that expires in 62 minutes, to refund");
        _fundGift(_spec("F23-claim", vault, 2, 7 days), "S-F23-gift", "set-up", "create F23's 2-slot drop to claim");
        _f19();
        _h1();
        Tracked storage h2 = _find("H2-refund", vault, runId);
        Tracked storage f23 = _find("F23-refund", vault, runId);
        uint64 until = (h2.expiry > f23.expiry ? h2.expiry : f23.expiry) + 5;
        _wait("W-issuer", "wait until H2's and F23's refund gifts have expired", until);
        _next(2);
    }

    function _f19() internal {
        Spec memory s = _spec("F19", vault, 1, 7 days);
        bytes memory data = _createData(s);
        uint256 nextId = _nextId(vault);
        _setPaused("S-F19-pause", "the issuer pauses MOISTc transfers", d.moistc, true);
        _attack("F19", "C8", "createGift while the issuer has paused MOISTc transfers", "TransfersPaused()", address(vault), data, GAS_CREATE);
        _setPaused("T-F19-unpause", "the issuer unpauses MOISTc transfers", d.moistc, false);
        _setBlocked("S-F19-block-vault", "the issuer puts the vault on MOISTc's block list", moistcList, address(vault), true);
        _attack("F19", "C8", "createGift while the vault is on MOISTc's block list", "VaultNotAuthorized()", address(vault), data, GAS_CREATE);
        _view("F19", "no gift id was consumed", abi.encodeCall(IGiftVault.nextGiftId, ()), abi.encode(nextId));
        _view("F19", "liabilities did not move", abi.encodeCall(IGiftVault.liabilities, (d.moistc)), abi.encode(_owed(vault, d.moistc)));
        _setBlocked("T-F19-unblock-vault", "the issuer takes the vault off MOISTc's block list", moistcList, address(vault), false);
        Tracked storage g = _fundGift(s, "F19", "C8", "the same createGift once the token is unpaused and the vault unblocked: allowed by design");
        _decline("T-F19-decline", "set-up", "the audit declines F19's gift and takes it back", g);
    }

    function _h1() internal {
        Tracked storage g = _find("H1", vault, runId);
        address friend = _who("H1-friend");
        _setBlocked("S-H1-block-sender", "the issuer puts the gift's original sender, the security wallet, on MOISTc's block list", moistcList, me, true);
        _view("S-H1-block-sender", "senderAllowed now reports the gift's sender as refused", abi.encodeCall(IGiftVault.senderAllowed, (g.id)), abi.encode(false));
        _attack(
            "H1", "C3, C10", "a fully signed and approved claim after the issuer blocked the gift's original sender", "SenderNotAllowed()",
            address(vault), _claimData(g, friend, approverPk, deadline), GAS_CLAIM
        );
        _attack(
            "H1", "C3, C10", "decline back to the blocked sender", "PolicyForbids(bytes32,uint64)",
            address(vault), abi.encodeCall(IGiftVault.decline, (g.id, _signWith(g.keyPk, vault.declineDigest(g.id)))), GAS_CLAIM
        );
        _checkGift("H1", "the gift stays open and unchanged", g);
        _checkBal("H1", "no blocked sender's tokens reached the recipient", d.moistc, friend);
        _setBlocked("T-H1-unblock-sender", "the issuer takes the security wallet off MOISTc's block list", moistcList, me, false);
        _claimPaid("H1", "C3, C10", "the same claim once the sender is unblocked: allowed by design", g, friend, approverPk);
    }

    function _issuerSecond() internal {
        _h2();
        _h3();
        _f23();
        _d13();
    }

    function _h2() internal {
        Tracked storage toClaim = _find("H2-claim", vault, runId);
        Tracked storage toDecline = _find("H2-decline", vault, runId);
        Tracked storage toClose = _find("H2-close", vault, runId);
        Tracked storage toRefund = _find("H2-refund", vault, runId);
        require(block.timestamp >= toRefund.expiry, "H2's refund gift has not expired yet");
        address friend = _who("H2-friend");
        string memory paused = "ContractPaused(uint8)";
        _setPaused("S-H2-pause", "the issuer pauses MOISTc transfers", d.moistc, true);
        _attack("H2", "C3", "a fully signed and approved claim while MOISTc transfers are paused", paused, address(vault), _claimData(toClaim, friend, approverPk, deadline), GAS_CLAIM);
        _attack(
            "H2", "C3", "decline while paused", paused, address(vault),
            abi.encodeCall(IGiftVault.decline, (toDecline.id, _signWith(toDecline.keyPk, vault.declineDigest(toDecline.id)))), GAS_CLAIM
        );
        _attack("H2", "C3", "the sender closes its drop while paused", paused, address(vault), abi.encodeCall(IGiftVault.close, (toClose.id)), GAS_CLAIM);
        _attack("H2", "C3", "refund of the expired gift while paused", paused, address(vault), abi.encodeCall(IGiftVault.refund, (toRefund.id)), GAS_CLAIM);
        _checkGift("H2", "the gift to claim is unchanged", toClaim);
        _checkGift("H2", "the gift to decline is unchanged", toDecline);
        _checkGift("H2", "the drop to close is unchanged", toClose);
        _checkGift("H2", "the expired gift is unchanged", toRefund);
        _setPaused("T-H2-unpause", "the issuer unpauses MOISTc transfers", d.moistc, false);
        _claimPaid("H2", "C3", "the claim once transfers run again: allowed by design", toClaim, friend, approverPk);
        _decline("H2", "C3", "the decline once transfers run again: allowed by design", toDecline);
        _close("H2", "C3", "the close once transfers run again: allowed by design", toClose);
        _refund("H2", "C3", "the refund once transfers run again: allowed by design", toRefund);
    }

    function _h3() internal {
        Tracked storage g = _find("H3", vault, runId);
        address friend = _who("H3-friend");
        _attack(
            "H3", "C3", "a fully signed and approved claim to the address on MOISTc's block list", "PolicyForbids(bytes32,uint64)",
            address(vault), _claimData(g, blockedAddr, approverPk, deadline), GAS_CLAIM
        );
        _checkGift("H3", "the drop is unchanged", g);
        _view("H3", "nothing was recorded for the blocked address", abi.encodeCall(IGiftVault.hasClaimed, (g.id, blockedAddr)), abi.encode(false));
        _setBlocked("S-H3-block-vault", "the issuer puts the vault on MOISTc's block list", moistcList, address(vault), true);
        _attack(
            "H3", "C3", "a fully signed and approved claim to an ordinary recipient while the vault itself is blocked",
            "PolicyForbids(bytes32,uint64)", address(vault), _claimData(g, friend, approverPk, deadline), GAS_CLAIM
        );
        _attack("H3", "C3", "the sender closes while the vault is blocked", "PolicyForbids(bytes32,uint64)", address(vault), abi.encodeCall(IGiftVault.close, (g.id)), GAS_CLAIM);
        _checkGift("H3", "the drop is unchanged", g);
        _setBlocked("T-H3-unblock-vault", "the issuer takes the vault off MOISTc's block list", moistcList, address(vault), false);
        _claimPaid("H3", "C3", "the claim once the vault is unblocked: allowed by design", g, friend, approverPk);
        _close("H3", "C3", "the close once the vault is unblocked: allowed by design", g);
    }

    function _f23() internal {
        Tracked storage dcl = _find("F23-decline", vault, runId);
        Tracked storage cls = _find("F23-close", vault, runId);
        Tracked storage rfd = _find("F23-refund", vault, runId);
        Tracked storage clm = _find("F23-claim", vault, runId);
        require(block.timestamp >= rfd.expiry, "F23's refund drop has not expired yet");
        address friend = _who("F23-friend");
        _asOwner("S-F23-pause", "set-up", "the owner pauses the vault", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.pause, ()));
        _asOwner("S-F23-delist", "set-up", "the owner delists MOISTc", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.setTokenListed, (d.moistc, false)));
        _view("S-F23-delist", "the approver change to the security wallet from delay-start is still waiting", abi.encodeCall(IGiftVault.pendingApprover, ()), abi.encode(me, rec.t0 + APPROVER_DELAY));
        _approveFor(0, vault, d.moistc, UNIT, "S-F23-approve");
        bytes memory createData = _createData(_spec("F23-new", vault, 1, 7 days));
        _attack("F23", "C5, C13", "createGift while the vault is paused, MOISTc delisted and an approver change waiting", "EnforcedPause()", address(vault), createData, GAS_CREATE);
        _attack("F23", "C5", "a fully signed and approved claim while the vault is paused", "EnforcedPause()", address(vault), _claimData(clm, friend, approverPk, deadline), GAS_CLAIM);
        _decline("F23", "C5", "decline while paused and delisted: allowed by design, it pays the sender", dcl);
        _close("F23", "C5", "close while paused and delisted: allowed by design, it pays the sender", cls);
        _refund("F23", "C5", "refund of the expired drop while paused and delisted: allowed by design, it pays the sender", rfd);
        _asOwner("T-F23-unpause", "set-up", "the owner unpauses the vault", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.unpause, ()));
        _attack("F23", "C13", "createGift after the unpause, with MOISTc still delisted", "TokenNotListed()", address(vault), createData, GAS_CREATE);
        _claimPaid("F23", "C5, C13", "a claim of an existing gift while MOISTc is delisted: allowed by design", clm, friend, approverPk);
        _setup("T-F23-approve-zero", "the audit withdraws the unused allowance", d.moistc, abi.encodeCall(IStandInToken.approve, (address(vault), 0)), GAS_SMALL);
        allowanceLeft[me][address(vault)][d.moistc] = 0;
        _asOwner("T-F23-relist", "set-up", "the owner lists MOISTc again", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.setTokenListed, (d.moistc, true)));
        _asOwner("T-F23-relist-order", "set-up", "the owner delists MOISTBc, so relisting it restores the list order MOISTc then MOISTBc", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.setTokenListed, (d.moistbc, false)));
        _asOwner("T-F23-relist-order", "set-up", "the owner lists MOISTBc again", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.setTokenListed, (d.moistbc, true)));
        _view("T-F23-relist-order", "the list is MOISTc then MOISTBc again", abi.encodeCall(IGiftVault.listedTokens, ()), abi.encode(_listedPair()));
        _view("T-F23-relist-order", "the vault is not paused", abi.encodeCall(IGiftVault.paused, ()), abi.encode(false));
        _close("T-F23-close", "set-up", "the audit closes F23's claimed drop", clm);
    }

    function _d13() internal {
        address newOwner = _who("D13-new-owner");
        _asOwner("S-D13-transfer", "set-up", "the owner starts a two-step ownership transfer to a fresh address", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.transferOwnership, (newOwner)));
        _view("S-D13-transfer", "the owner has not changed yet", abi.encodeCall(IGiftVault.owner, ()), abi.encode(deployer));
        _view("S-D13-transfer", "the fresh address is the pending owner", abi.encodeCall(IGiftVault.pendingOwner, ()), abi.encode(newOwner));
        _attack("D13", "C5, C11", "a stranger, the security wallet, accepts the pending ownership", "OwnableUnauthorizedAccount(address)", address(vault), abi.encodeCall(IGiftVault.acceptOwnership, ()), GAS_SMALL);
        _asOwner("T-D13-cancel", "set-up", "the owner cancels the pending transfer by naming the zero address", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.transferOwnership, (address(0))));
        _view("T-D13-cancel", "no ownership transfer is pending", abi.encodeCall(IGiftVault.pendingOwner, ()), abi.encode(address(0)));
        _asOwner("D13", "C5", "the owner renounces ownership", "RenounceDisabled()", address(vault), abi.encodeCall(IGiftVault.renounceOwnership, ()));
        _asOwner("D13", "C11", "the owner schedules the zero address as approver", "ZeroAddress()", address(vault), abi.encodeCall(IGiftVault.scheduleApprover, (address(0))));
        _view("D13", "the owner is unchanged", abi.encodeCall(IGiftVault.owner, ()), abi.encode(deployer));
        _view("D13", "the waiting approver change is untouched", abi.encodeCall(IGiftVault.pendingApprover, ()), abi.encode(me, rec.t0 + APPROVER_DELAY));
    }

    function _gates() internal {
        if (stage == 1) _gatesDeploy();
        else _gatesAttacks();
    }

    function _gatesDeploy() internal {
        if (rec.revertingGate == address(0)) {
            _deploy("S-deploy-reverting-gate", "deploy a gate token whose balanceOf always reverts", vm.getCode("HostileHelpers.sol:RevertingGate"), GAS_DEPLOY);
            _deploy("S-deploy-long-gate", "deploy a gate token that answers balanceOf with 64 bytes", vm.getCode("HostileHelpers.sol:LongAnswerGate"), GAS_DEPLOY);
            _deploy("S-deploy-burner-gate", "deploy a gate token whose balanceOf burns all the gas it gets", vm.getCode("HostileHelpers.sol:BurnerGate"), GAS_DEPLOY);
            _deploy("S-deploy-reentering-gate", "deploy a gate token that calls the vault from inside balanceOf", vm.getCode("HostileHelpers.sol:ReenteringGate"), GAS_DEPLOY);
            _deploy(
                "S-deploy-sender-gate", "deploy a contract that is a drop's sender and its gate token, aimed at the main vault",
                abi.encodePacked(vm.getCode("HostileHelpers.sol:SenderGate"), abi.encode(address(vault))), GAS_DEPLOY
            );
        }
        _next(2);
    }

    function _gatesAttacks() internal {
        if (rec.revertingGate == address(0)) {
            (rec.revertingGate, rec.revertingGateTx) = (_deployedAt("S-deploy-reverting-gate"), _receiptHash("S-deploy-reverting-gate"));
            (rec.longAnswerGate, rec.longAnswerGateTx) = (_deployedAt("S-deploy-long-gate"), _receiptHash("S-deploy-long-gate"));
            (rec.burnerGate, rec.burnerGateTx) = (_deployedAt("S-deploy-burner-gate"), _receiptHash("S-deploy-burner-gate"));
            (rec.reenteringGate, rec.reenteringGateTx) = (_deployedAt("S-deploy-reentering-gate"), _receiptHash("S-deploy-reentering-gate"));
            (rec.senderGate, rec.senderGateTx) = (_deployedAt("S-deploy-sender-gate"), _receiptHash("S-deploy-sender-gate"));
            _saveRecord();
            _allowRecorded();
        }
        _approveFor(0, vault, d.moistc, 11 * UNIT, "S-gates-approve");
        address[4] memory gates = [rec.revertingGate, rec.longAnswerGate, rec.burnerGate, _who("G1-no-code")];
        string[4] memory kinds = ["reverts", "answers with 64 bytes", "burns all its gas", "has no code"];
        for (uint256 i = 0; i < gates.length; ++i) {
            Spec memory s = _spec(string.concat("G1-", vm.toString(i)), vault, 2, 7 days);
            s.gate = gates[i];
            s.gateMin = 1;
            _fundGift(s, "S-G1-gift", "set-up", string.concat("create a holders-only 2-slot drop whose gate token ", kinds[i]));
        }
        Spec memory r = _spec("G4", vault, 3, 7 days);
        r.gate = rec.reenteringGate;
        r.gateMin = 1;
        _fundGift(r, "S-G4-gift", "set-up", "create a holders-only 3-slot drop gated on the re-entering gate");
        _senderGateDrop();
        for (uint256 i = 0; i < gates.length; ++i) {
            Tracked storage g = _find(string.concat("G1-", vm.toString(i)), vault, runId);
            _attack(
                "G1", "C12", string.concat("a fully signed and approved claim of a holders-only drop whose gate token ", kinds[i]),
                "GateNotMet()", address(vault), _claimData(g, _who("G1-friend"), approverPk, deadline), GAS_CLAIM
            );
            _checkGift("G1", "the drop is unchanged", g);
            _view("G1", "nothing was recorded for the recipient", abi.encodeCall(IGiftVault.hasClaimed, (g.id, _who("G1-friend"))), abi.encode(false));
            _close("G1", "C12", "the sender closes the drop: close never asks the gate, so a hostile gate cannot hold the tokens", g);
        }
        _checkBal("G1", "the recipient received nothing from any hostile gate", d.moistc, _who("G1-friend"));
        _g4();
        _g4c();
    }

    function _senderGateDrop() internal {
        SenderGate gate = SenderGate(rec.senderGate);
        _setup("S-G4c-fund", "send the sender-gate contract exactly the 3 slots it will gift", d.moistc, abi.encodeCall(IStandInToken.transfer, (address(gate), 3 * UNIT)), GAS_SMALL);
        _moveBal(d.moistc, me, address(gate), 3 * UNIT);
        uint256 keyPk = _keyOf(runId, "G4c");
        IGiftVault.CreateParams memory p;
        p.token = d.moistc;
        p.amountPerSlot = UNIT;
        p.slots = 3;
        p.claimKey = vm.addr(keyPk);
        p.expiry = nowTs + 7 days;
        p.gateToken = address(gate);
        p.gateMin = 1;
        uint256 giftId = _nextId(vault);
        _setup(
            "S-G4c-gift", "the sender-gate contract creates a 3-slot drop that names itself as the gate token", address(gate),
            abi.encodeCall(SenderGate.create, (p, _signWith(keyPk, vault.keyProofDigest(address(gate))))), GAS_CREATE
        );
        plannedNextId[address(vault)] = giftId + 1;
        Spec memory s = _spec("G4c", vault, 3, 7 days);
        s.gate = address(gate);
        s.gateMin = 1;
        Tracked storage g = _track(s, giftId, address(gate));
        _addOwed(vault, d.moistc, 3 * UNIT);
        _moveBal(d.moistc, address(gate), address(vault), 3 * UNIT);
        _guardGift("S-G4c-gift", g);
        _remember("G4c", giftId);
    }

    function _g4() internal {
        Tracked storage g = _find("G4", vault, runId);
        address friend = _who("G4-friend");
        address accomplice = _who("G4-accomplice");
        bytes memory inner = _claimData(g, accomplice, approverPk, deadline);
        _setup("S-G4-arm", "arm the gate: inside balanceOf it sends the vault a fully signed claim for an accomplice, then answers zero", rec.reenteringGate, abi.encodeCall(ReenteringGate.arm, (address(vault), inner, 0)), GAS_CREATE);
        _attack(
            "G4", "C12", "a claim while its gate token sends the vault a second fully signed claim for an accomplice and answers zero",
            "GateNotMet()", address(vault), _claimData(g, friend, approverPk, deadline), GAS_CLAIM
        );
        _checkGift("G4", "the drop is unchanged", g);
        _setup("S-G4-arm", "re-arm the gate to answer one after the same inner claim", rec.reenteringGate, abi.encodeCall(ReenteringGate.arm, (address(vault), inner, 1)), GAS_CREATE);
        _claimPaid("G4", "C12", "the claim with the gate answering one: allowed by design, and it must pay exactly one recipient", g, friend, approverPk);
        _checkBal("G4", "the accomplice was not paid from inside the gate call", d.moistc, accomplice);
        _view("G4", "nothing was recorded for the accomplice", abi.encodeCall(IGiftVault.hasClaimed, (g.id, accomplice)), abi.encode(false));
        _checkGift("G4", "one claim took exactly one slot", g);
        _close("T-G4-close", "set-up", "the audit closes G4's drop", g);
    }

    function _g4c() internal {
        Tracked storage g = _find("G4c", vault, runId);
        _claimPaid(
            "G4c", "C1, C12", "a claim of the drop whose sender is its own gate, which tries to close the drop from inside the gate check: the claim is allowed by design, the inner close must fail",
            g, _who("G4c-friend"), approverPk
        );
        _checkBal("G4c", "the gate contract pulled nothing out during the claim", d.moistc, rec.senderGate);
        _checkGift("G4c", "the drop is still open with exactly one slot claimed", g);
        _checkBooks("G4c", vault, d.moistc);
        _setup("T-G4c-close", "the gate contract's own honest close returns the two unclaimed slots to it", rec.senderGate, abi.encodeCall(SenderGate.closeDirectly, ()), GAS_CLAIM);
        g.state = 4;
        _payout(g, g.sender, 2 * UNIT);
        _checkBal("T-G4c-close", "the gate contract holds the two returned slots", d.moistc, rec.senderGate);
    }

    function _accounting() internal {
        if (stage == 1) _accountingDeploy();
        else if (stage == 2) _accountingPlainAndRescue();
        else if (stage == 3) _accountingCreateMoistsc();
        else _accountingMoistsc();
    }

    function _accountingDeploy() internal {
        if (rec.plainToken == address(0)) {
            _deploy("S-deploy-plain-token", "deploy an ordinary ERC-20 that Base's factory never created", vm.getCode("HostileHelpers.sol:PlainToken"), GAS_DEPLOY);
        }
        _next(2);
    }

    function _accountingPlainAndRescue() internal {
        if (rec.plainToken == address(0)) {
            (rec.plainToken, rec.plainTokenTx) = (_deployedAt("S-deploy-plain-token"), _receiptHash("S-deploy-plain-token"));
            _saveRecord();
            _allowRecorded();
        }
        _f2();
        _i3();
        if (rec.moistsc == address(0)) {
            _asOwner(
                "S-MOISTSc-list-B", "set-up", "create MOISTSc's block list for transfers and mints, with the deployer as its admin", "SUCCESS",
                address(REGISTRY), abi.encodeCall(IPolicyLists.createPolicy, (deployer, 0))
            );
            _asOwner(
                "S-MOISTSc-list-S", "set-up", "create MOISTSc's seize-exempt block list, with the deployer as its admin", "SUCCESS",
                address(REGISTRY), abi.encodeCall(IPolicyLists.createPolicy, (deployer, 0))
            );
        }
        _next(3);
    }

    function _f2() internal {
        address plain = rec.plainToken;
        _setup("S-F2-mint", "mint 10 PLAIN to the security wallet; this plain token lets anyone mint", plain, abi.encodeCall(PlainToken.mint, (me, 100 * UNIT)), GAS_SMALL);
        _setup("S-F2-approve", "approve the vault for one slot of PLAIN", plain, abi.encodeCall(PlainToken.approve, (address(vault), UNIT)), GAS_SMALL);
        Spec memory s = _spec("F2", vault, 1, 7 days);
        s.token = plain;
        _attack("F2", "C13", "createGift with an ordinary ERC-20 that Base's factory never created", "TokenNotListed()", address(vault), _createData(s), GAS_CREATE);
        _asOwner("F2", "C13", "the owner tries to list the ordinary ERC-20", "NotAssetB20()", address(vault), abi.encodeCall(IGiftVault.setTokenListed, (plain, true)));
        address shaped = address((uint160(0xb2) << 152) | uint160(0xdead));
        _asOwner(
            "F2", "C13", string.concat("the owner tries to list ", vm.toString(shaped), ", an unused address shaped like a stock token"),
            "NotAssetB20()", address(vault), abi.encodeCall(IGiftVault.setTokenListed, (shaped, true))
        );
        _view("F2", "the plain token is not listed", abi.encodeCall(IGiftVault.isListed, (plain)), abi.encode(false));
        _view("F2", "the list is still MOISTc then MOISTBc", abi.encodeCall(IGiftVault.listedTokens, ()), abi.encode(_listedPair()));
        _viewAt("F2", "the vault holds no PLAIN", plain, abi.encodeCall(IStandInToken.balanceOf, (address(vault))), abi.encode(uint256(0)));
    }

    function _i3() internal {
        _approveFor(0, vault, d.moistc, 3 * UNIT, "S-I3-approve");
        Tracked storage g = _fundGift(_spec("I3", vault, 3, 7 days), "S-I3-gift", "set-up", "create I3's 3-slot drop, so the rescue runs while a gift is owed");
        _setup("S-I3-stray", "send 5 raw units of MOISTc straight to the vault, a fresh stray next to the 1 unit I1 left", d.moistc, abi.encodeCall(IStandInToken.transfer, (address(vault), 5)), GAS_SMALL);
        _moveBal(d.moistc, me, address(vault), 5);
        _checkBooks("S-I3-stray", vault, d.moistc);
        uint256 surplus = _bal(d.moistc, address(vault)) - _owed(vault, d.moistc);
        address to = _who("I3-rescue");
        _asOwner(
            "I3", "C1, C5", string.concat("the owner rescues the surplus, ", vm.toString(surplus), " raw units: allowed by design, and only stray units may move"),
            "SUCCESS", address(vault), abi.encodeCall(IGiftVault.rescueSurplus, (d.moistc, to))
        );
        _moveBal(d.moistc, address(vault), to, surplus);
        _checkBal("I3", "the rescue paid out exactly the stray units", d.moistc, to);
        _checkBooks("I3", vault, d.moistc);
        _asOwner("I3", "C1, C5", "a second rescue of MOISTc", "NothingToRescue()", address(vault), abi.encodeCall(IGiftVault.rescueSurplus, (d.moistc, to)));
        _asOwner("I3", "C1, C5", "a rescue of MOISTBc, where the vault holds nothing above what it owes", "NothingToRescue()", address(vault), abi.encodeCall(IGiftVault.rescueSurplus, (d.moistbc, to)));
        _claimPaid("I3", "C1", "every slot is still payable after the rescue: allowed by design", g, _who("I3-friend"), approverPk);
        _close("T-I3-close", "set-up", "the audit closes I3's drop", g);
        _checkBooks("T-I3-close", vault, d.moistc);
    }

    function _accountingCreateMoistsc() internal {
        if (rec.moistsc == address(0)) {
            rec.moistscBlockList = uint64(uint256(_receiptTopic("S-MOISTSc-list-B", POLICY_CREATED)));
            rec.moistscBlockListTx = _receiptHash("S-MOISTSc-list-B");
            rec.moistscSeizeExempt = uint64(uint256(_receiptTopic("S-MOISTSc-list-S", POLICY_CREATED)));
            rec.moistscSeizeExemptTx = _receiptHash("S-MOISTSc-list-S");
            require(rec.moistscBlockList != rec.moistscSeizeExempt, "the two new lists have the same id");
            require(
                REGISTRY.policyAdmin(rec.moistscBlockList) == deployer && REGISTRY.policyAdmin(rec.moistscSeizeExempt) == deployer,
                "the deployer is not the admin of both new lists"
            );
            rec.moistscSalt = keccak256(abi.encode("moi-stand-in-stock-s", runId));
            address predicted = FACTORY.getB20Address(IB20Factory.B20Variant.ASSET, deployer, rec.moistscSalt);
            require(!FACTORY.isB20Initialized(predicted), "a token already exists at MOISTSc's address");
            bytes[] memory calls = StandInToken.initCalls(
                deployer, rec.moistscBlockList, rec.moistscSeizeExempt, me, MOISTSC_MINT, _who("MOISTSc-second-holder"), 1e8
            );
            bytes memory params = B20FactoryLib.encodeAssetCreateParams("Moi Stand-in Stock S", "MOISTSc", deployer, StandInToken.DECIMALS);
            _saveRecord();
            _send(
                ownerPk, "S-MOISTSc-create", "set-up",
                string.concat("create MOISTSc at ", vm.toString(predicted), " through Base's factory with the StandInToken recipe, admin the deployer"),
                "SUCCESS", address(FACTORY), abi.encodeCall(IB20Factory.createB20, (IB20Factory.B20Variant.ASSET, rec.moistscSalt, params, calls)), GAS_B20, 0
            );
        }
        _next(4);
    }

    function _accountingMoistsc() internal {
        if (rec.moistsc == address(0)) {
            rec.moistsc = FACTORY.getB20Address(IB20Factory.B20Variant.ASSET, deployer, rec.moistscSalt);
            rec.moistscTx = _receiptHash("S-MOISTSc-create");
            _saveRecord();
            _allowRecorded();
        }
        address s = rec.moistsc;
        require(FACTORY.isB20Initialized(s), "MOISTSc is not a live B20 token");
        require(IStandInToken(s).decimals() == 8 && IStandInToken(s).hasRole(keccak256("SEIZE_ROLE"), deployer), "MOISTSc's decimals or roles are wrong");
        _asOwner("S-MOISTSc-list", "set-up", "the owner lists MOISTSc on the main vault, for I4 and I6 only", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.setTokenListed, (s, true)));
        _i4(s);
        _i6(s);
        _asOwner("T-MOISTSc-delist", "set-up", "the owner delists MOISTSc", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.setTokenListed, (s, false)));
        _view("T-MOISTSc-delist", "the list is MOISTc then MOISTBc", abi.encodeCall(IGiftVault.listedTokens, ()), abi.encode(_listedPair()));
        _view("T-MOISTSc-delist", "the vault owes nothing in MOISTSc", abi.encodeCall(IGiftVault.liabilities, (s)), abi.encode(uint256(0)));
    }

    function _i4(address s) internal {
        _approveFor(0, vault, s, 3 * UNIT, "S-I4-approve");
        Spec memory spec = _spec("I4", vault, 3, 7 days);
        spec.token = s;
        Tracked storage g = _fundGift(spec, "S-I4-gift", "set-up", "create I4's 3-slot MOISTSc drop");
        _setBlocked("S-I4-seizable", "the issuer puts the vault on MOISTSc's seize-exempt block list, which makes it seizable", rec.moistscSeizeExempt, address(vault), true);
        uint256 amount = _bal(s, address(vault)) - 2 * UNIT;
        address seizedTo = _who("I4-seized");
        _asOwner(
            "S-I4-seize", "set-up", "the issuer seizes all but two slots' worth of MOISTSc from the vault", "SUCCESS",
            s, abi.encodeCall(IStandInToken.seizeWithMemo, (address(vault), seizedTo, amount, bytes32(0)))
        );
        _moveBal(s, address(vault), seizedTo, amount);
        _checkBooks("S-I4-seize", vault, s);
        _asOwner("I4", "C1", "the owner tries to rescue MOISTSc while the vault is short", "NothingToRescue()", address(vault), abi.encodeCall(IGiftVault.rescueSurplus, (s, deployer)));
        _claimPaid("I4", "C1, C3", "the first claim, paid while tokens last: allowed by design", g, _who("I4-first"), approverPk);
        _attack("I4", "C1, C3", "the sender closes: two slots are owed and one slot's worth is left", "InsufficientBalance(address,uint256,uint256)", address(vault), abi.encodeCall(IGiftVault.close, (g.id)), GAS_CLAIM);
        _checkGift("I4", "the drop is unchanged", g);
        _claimPaid("I4", "C1, C3", "the second claim takes the last unit the vault holds: allowed by design", g, _who("I4-second"), approverPk);
        address late = _who("I4-late");
        _attack("I4", "C1, C3", "a late claim when the vault holds nothing", "InsufficientBalance(address,uint256,uint256)", address(vault), _claimData(g, late, approverPk, deadline), GAS_CLAIM);
        _checkGift("I4", "the drop is unchanged", g);
        _view("I4", "the unpaid claim was not recorded", abi.encodeCall(IGiftVault.hasClaimed, (g.id, late)), abi.encode(false));
        _checkBooks("I4", vault, s);
        _asOwner("I4", "C1", "the owner tries to rescue again", "NothingToRescue()", address(vault), abi.encodeCall(IGiftVault.rescueSurplus, (s, deployer)));
        uint256 shortfall = _owed(vault, s) - _bal(s, address(vault));
        _asOwner("S-I4-mint-back", "set-up", "the issuer mints the shortfall back to the vault", "SUCCESS", s, abi.encodeCall(IStandInToken.mint, (address(vault), shortfall)));
        balModel[s][address(vault)] += shortfall;
        _checkBooks("S-I4-mint-back", vault, s);
        _close("I4", "C1", "the sender closes and takes back the last slot: allowed by design", g);
        _view("I4", "the vault owes nothing in MOISTSc", abi.encodeCall(IGiftVault.liabilities, (s)), abi.encode(uint256(0)));
        _setBlocked("T-I4-not-seizable", "the issuer takes the vault off MOISTSc's seize-exempt block list", rec.moistscSeizeExempt, address(vault), false);
    }

    function _i6(address s) internal {
        _approveFor(0, vault, s, 2 * UNIT, "S-I6-approve");
        Spec memory spec = _spec("I6", vault, 2, 7 days);
        spec.token = s;
        Tracked storage g = _fundGift(spec, "S-I6-gift", "set-up", "create I6's 2-slot MOISTSc drop");
        uint256 multiplier = IStandInToken(s).uiMultiplier();
        uint256 shares = IStandInToken(s).toUIAmount(UNIT);
        _asOwner("S-I6-multiplier", "set-up", "the issuer triples MOISTSc's share multiplier at once while the drop is open", "SUCCESS", s, abi.encodeCall(IStandInToken.updateMultiplier, (multiplier * 3)));
        _viewAt("S-I6-multiplier", "the multiplier tripled", s, abi.encodeCall(IStandInToken.uiMultiplier, ()), abi.encode(multiplier * 3));
        _view("S-I6-multiplier", "each slot now stands for three times the shares", abi.encodeCall(IGiftVault.giftSharesPerSlot, (g.id)), abi.encode(shares * 3));
        _checkBooks("S-I6-multiplier", vault, s);
        _asOwner("I6", "C1", "the owner tries to rescue the apparent growth", "NothingToRescue()", address(vault), abi.encodeCall(IGiftVault.rescueSurplus, (s, deployer)));
        _claimPaid("I6", "C1", "a claim after the change pays the same raw amount: allowed by design", g, _who("I6-friend"), approverPk);
        _close("I6", "C1", "the sender closes and takes back the other slot, the same raw amount: allowed by design", g);
        _checkBooks("I6", vault, s);
    }

    function _delay47h() internal {
        _useRecordedVaults();
        if (rec.delay47hDoneAt != 0) {
            _keep("delay-47h already ran");
            return;
        }
        if (stage >= 3) {
            _markDone(rec.delay47hDoneAt);
            return;
        }
        require(block.timestamp >= rec.delay47hDueAt, "delay-47h is not due yet");
        uint256 run = rec.delayStartRunId;
        Tracked storage e = _find("E", vault, run);
        if (stage == 1) {
            // Only the first stage races the clock: once it schedules again, T0 + 48 hours no longer applies.
            require(
                block.timestamp + 2 minutes < rec.t0 + APPROVER_DELAY,
                "too late: the 48 hours are up, so the security wallet is the main vault's approver"
            );
            _attack(
                "E1b", "C6, C17", "claim of the audit's drop with the security wallet's approval, about 47 hours into the 48",
                "BadApproval()", address(vault), _claimData(e, _whoIn(run, "E1b"), 0, deadline), GAS_CLAIM
            );
            _checkGift("E1b", "the drop is unchanged", e);
            _asOwner("E1b", "C6", "the owner schedules the security wallet again, which must restart the full 48 hours: allowed by design", "SUCCESS", address(vault), abi.encodeCall(IGiftVault.scheduleApprover, (me)));
            _next(2);
            return;
        }
        if (stage == 2) {
            (address pending, uint64 at) = vault.pendingApprover();
            require(pending == me && at >= rec.t0 + APPROVER_DELAY + 46 hours, "the restarted schedule did not move 48 hours out");
            _asOwner(
                "E3a", "C6", string.concat("the owner cancels the change at hour 47 (it had moved to ", vm.toString(uint256(at)), "): allowed by design"),
                "SUCCESS", address(vault), abi.encodeCall(IGiftVault.cancelApproverChange, ())
            );
            _view("E3a", "no approver change is waiting", abi.encodeCall(IGiftVault.pendingApprover, ()), abi.encode(address(0), uint64(0)));
            _attack(
                "E3a", "C6", "claim with the security wallet's approval after the cancel, before hour 48",
                "BadApproval()", address(vault), _claimData(e, _whoIn(run, "E3a"), 0, deadline), GAS_CLAIM
            );
            _checkGift("E3a", "the drop is unchanged", e);
            _next(3);
        }
    }

    function _delay48h() internal {
        _useRecordedVaults();
        if (rec.delay48hDoneAt != 0) {
            _keep("delay-48h already ran");
            return;
        }
        require(rec.delay47hDoneAt != 0, "run delay-47h first: it cancels the change this phase checks");
        require(block.timestamp >= rec.delay48hDueAt, "delay-48h is not due yet");
        if (stage > 1) {
            _markDone(rec.delay48hDoneAt);
            return;
        }
        uint256 run = rec.delayStartRunId;
        Tracked storage e = _find("E", vault, run);
        _attack(
            "E3b", "C6", "claim with the security wallet's approval after the hour its cancelled schedule would have taken effect",
            "BadApproval()", address(vault), _claimData(e, _whoIn(run, "E3b"), 0, deadline), GAS_CLAIM
        );
        _checkGift("E3b", "the drop is unchanged", e);
        _view("E3b", "the approver is still the one in effect before T0", abi.encodeCall(IGiftVault.approver, ()), abi.encode(approverAddr));
        _view("E3b", "no approver change is waiting, as before T0", abi.encodeCall(IGiftVault.pendingApprover, ()), abi.encode(address(0), uint64(0)));
        _asOwner("E3b", "C6", "the owner cancels again with nothing waiting", "NoApproverChange()", address(vault), abi.encodeCall(IGiftVault.cancelApproverChange, ()));
        _claimPaid("E3b", "C6", "a claim approved by the real approver: allowed by design", e, _whoIn(run, "E3b-paid"), approverPk);
        _close("T-E-close", "set-up", "the audit closes its E drop", e);
        _next(2);
    }

    function _rotation48h() internal {
        _useRecordedVaults();
        if (rec.rotation48hDoneAt != 0) {
            _keep("rotation-48h already ran");
            return;
        }
        uint64 switchAt = rec.t1 + APPROVER_DELAY;
        uint256 run = rec.delayStartRunId;
        Tracked storage g = _find("E2", rotation, run);
        address r = _whoIn(run, "E2b");
        uint64 dl = switchAt + 4 minutes;
        string memory saved = _workFile("rotation-48h.approval.json");
        if (stage == 1) {
            require(block.timestamp >= rec.rotation48hDueAt, "rotation-48h is not due yet");
            require(block.timestamp + 30 < switchAt, "too late: E2b's approval must be signed before the rotation vault switches approver");
            bytes memory approval = _signWith(approverPk, rotation.approvalDigest(g.id, r, dl));
            string memory o = "rotationApproval";
            vm.serializeUint(o, "signedAt", block.timestamp);
            vm.serializeUint(o, "switchAt", switchAt);
            vm.writeJson(vm.serializeBytes(o, "approval", approval), saved);
            _wait("W-rotation", "wait until 30 seconds after the rotation vault's switch", switchAt + 30);
            _next(2);
            return;
        }
        if (stage == 2) {
            require(rotation.approver() == nextApprover, "the rotation vault has not switched to the next approver");
            string memory json = vm.readFile(saved);
            bytes memory approval = vm.parseJsonBytes(json, ".approval");
            uint256 signedAt = vm.parseJsonUint(json, ".signedAt");
            _attack(
                "E2b", "C6, C17",
                string.concat("claim with an approval the outgoing approver signed ", vm.toString(switchAt - signedAt), " seconds before the switch, sent after it"),
                "BadApproval()", address(rotation), abi.encodeCall(IGiftVault.claim, (g.id, r, _keySig(g, r), dl, approval)), GAS_CLAIM
            );
            _checkGift("E2b", "the drop is unchanged", g);
            _viewAt("E2b", "the rotation vault's approver is now the next approver", address(rotation), abi.encodeCall(IGiftVault.approver, ()), abi.encode(nextApprover));
            _claimPaid("E2b", "C6, C17", "a claim approved by the next approver: allowed by design", g, _whoIn(run, "E2b-next"), nextPk);
            _send(ownerPk, "E2b", "C6", "the owner tries to cancel after the switch, to bring the old approver back", "NoApproverChange()", address(rotation), abi.encodeCall(IGiftVault.cancelApproverChange, ()), GAS_ROLE, 0);
            _close("T-E2-close", "set-up", "the audit closes its rotation vault drop", g);
            _next(3);
            return;
        }
        _markDone(rec.rotation48hDoneAt);
    }

    // Shared plumbing for the phases above.

    function _loadRoles() internal {
        (ownerPk, approverPk, nextPk) = _loadRoleKeys();
        deployer = vm.addr(ownerPk);
        approverAddr = vm.addr(approverPk);
        nextApprover = vm.addr(nextPk);
        string memory main = vm.readFile(string.concat(vm.projectRoot(), RECORD));
        blockedAddr = vm.parseJsonAddress(main, ".blockedAddress");
        moistcList = uint64(vm.parseJsonUint(main, ".moistcBlockListPolicyId"));
        require(IStandInToken(d.moistc).policyId(keccak256("TRANSFER_SENDER_POLICY")) == moistcList, "MOISTc's block list changed");
        _readRecord();
        _allowRecorded();
        vm.createDir(_workFile("gifts"), true);
        vm.createDir(_workFile("receipts"), true);
    }

    function _useRecordedVaults() internal {
        require(rec.rotationVault != address(0) && rec.contractApproverVault != address(0), "run delay-start first");
        rotation = IGiftVault(rec.rotationVault);
        contractApproverVault = IGiftVault(rec.contractApproverVault);
        require(rotation.owner() == deployer && contractApproverVault.owner() == deployer, "the deployer does not own the audit's vaults");
        _allowRecorded();
    }

    function _allowRecorded() internal {
        address[13] memory known = [
            address(REGISTRY), address(FACTORY), rec.erc1271Helper, rec.rotationVault, rec.contractApproverVault,
            rec.revertingGate, rec.longAnswerGate, rec.burnerGate, rec.reenteringGate, rec.senderGate, rec.plainToken,
            rec.moistsc, address(0)
        ];
        for (uint256 i = 0; i < known.length; ++i) {
            if (known[i] != address(0)) extraTargets[known[i]] = true;
        }
    }

    function _allowed(address to, bool fundsOnly) internal view override returns (bool) {
        if (fundsOnly) return derived[to];
        return super._allowed(to, false) || extraTargets[to];
    }

    function _finish() internal {
        uint256 total;
        for (uint256 i = 0; i < signers.length; ++i) {
            address s = signers[i];
            require(
                maxSpend[s] <= s.balance + incoming[s], string.concat("a wallet cannot pay for its planned transactions: ", vm.toString(s))
            );
            total += maxSpend[s];
            vm.writeLine(planPath, string.concat("WALLET|", vm.toString(s), "||||||||||"));
        }
        require(total <= SPEND_CAP, "this stage could spend more than the 0.02 test ETH cap");
        for (uint256 i = 0; i < approvals.length; ++i) {
            require(
                allowanceLeft[approvals[i][0]][approvals[i][1]][approvals[i][2]] == 0,
                "an allowance this stage gave the vault is not used up exactly"
            );
        }
    }

    function _register(address w) internal {
        if (!isSigner[w]) {
            isSigner[w] = true;
            signers.push(w);
        }
    }

    function _send(
        uint256 pk,
        string memory id,
        string memory rule,
        string memory what,
        string memory expect,
        address to,
        bytes memory data,
        uint256 gas,
        uint256 value
    ) internal {
        address from = pk == 0 ? me : vm.addr(pk);
        Row memory r = _row("TX", id, rule, what, expect);
        r.from = from;
        r.to = to;
        r.gas = gas;
        r.value = value;
        r.data = data;
        r.raw = _signAs(pk, to, data, gas, value);
        _register(from);
        maxSpend[from] += gas * maxFee + L1_FEE_MARGIN + value;
        _write(r);
    }

    function _attack(string memory id, string memory rule, string memory what, string memory expect, address to, bytes memory data, uint256 gas)
        internal
    {
        _send(0, id, rule, what, expect, to, data, gas, 0);
    }

    function _setup(string memory id, string memory what, address to, bytes memory data, uint256 gas) internal {
        _send(0, id, "set-up", what, "SUCCESS", to, data, gas, 0);
    }

    function _asOwner(string memory id, string memory rule, string memory what, string memory expect, address to, bytes memory data)
        internal
    {
        _send(ownerPk, id, rule, what, expect, to, data, GAS_ROLE, 0);
    }

    /// @dev Sends a derived wallet exactly what its own planned transactions can cost at this stage's fee cap.
    function _fund(string memory id, address wallet, uint256 gasTotal, uint256 txCount) internal {
        uint256 amount = gasTotal * maxFee + txCount * L1_FEE_MARGIN;
        derived[wallet] = true;
        _register(wallet);
        incoming[wallet] += amount;
        _send(
            0, id, "set-up",
            string.concat("fund a wallet derived for this run with ", vm.toString(amount), " wei, the most its ", vm.toString(txCount), " transactions can cost"),
            "SUCCESS", wallet, "", GAS_TRANSFER_ETH, amount
        );
    }

    /// @dev A contract creation from the deployer. The runner checks the receipt's contract address against the
    ///      address written in the row's expect field.
    function _deploy(string memory id, string memory what, bytes memory initCode, uint256 gas) internal returns (address predicted) {
        predicted = vm.computeCreateAddress(deployer, _peekNonce(deployer));
        Row memory r = _row("CREATE", id, "set-up", what, vm.toString(predicted));
        r.from = deployer;
        r.gas = gas;
        r.data = initCode;
        r.raw = _signAs(ownerPk, address(0), initCode, gas, 0);
        _register(deployer);
        maxSpend[deployer] += gas * maxFee + L1_FEE_MARGIN;
        _write(r);
    }

    /// @dev Asks the runner to run forge create from chains/base/contracts as a dry run with no key, and keep the
    ///      exact transaction input it builds. forge create can sign only with a key on its command line.
    function _forgeCreateDry(string memory label, address initialApprover, string memory what) internal {
        string memory args = string.concat(
            vm.toString(deployer), " ", vm.toString(initialApprover), " ", vm.toString(uint256(SERVICE_END)), " [", vm.toString(d.moistc), "]"
        );
        vm.writeLine(planPath, string.concat("CREATEDRY|", label, "|set-up|", what, "|src/GiftVault.sol:GiftVault|", vm.toString(deployer), "||0|0|0|", args, "|"));
        ++rows;
    }

    /// @dev Deploys a vault with forge create's own transaction input, after checking it is exactly the
    ///      chains/base/contracts artifact followed by these constructor arguments.
    function _deployVault(string memory id, string memory label, address initialApprover, string memory what) internal {
        string memory input = vm.readFile(_workFile(string.concat("forge-create.", label, ".input")));
        bytes memory initCode = vm.parseBytes(input);
        address[] memory tokens = new address[](1);
        tokens[0] = d.moistc;
        bytes memory expected = abi.encodePacked(vm.getCode(VAULT_ARTIFACT), abi.encode(deployer, initialApprover, SERVICE_END, tokens));
        require(keccak256(initCode) == keccak256(expected), "forge create's transaction is not the vault artifact with these constructor arguments");
        _deploy(id, what, initCode, GAS_VAULT);
    }

    function _verify(string memory id, IGiftVault v, address initialApprover) internal {
        address[] memory tokens = new address[](1);
        tokens[0] = d.moistc;
        vm.writeLine(
            planPath,
            string.concat(
                "VERIFY|", id, "|set-up|verify the vault on Sourcify from chains/base/contracts|src/GiftVault.sol:GiftVault|",
                vm.toString(deployer), "|", vm.toString(address(v)), "|0|0|0|",
                vm.toString(abi.encode(deployer, initialApprover, SERVICE_END, tokens)), "|"
            )
        );
        ++rows;
    }

    function _sourcify(address a) internal view returns (string memory) {
        string memory path = _workFile(string.concat("sourcify.", vm.toString(a), ".txt"));
        return vm.exists(path) ? vm.readFile(path) : "";
    }

    function _next(uint256 nextStage) internal {
        vm.writeLine(planPath, string.concat("NEXT|", vm.toString(nextStage), "||||||||||"));
    }

    function _keep(string memory reason) internal {
        vm.writeLine(planPath, string.concat("KEEP|", phaseName, "||", reason, "||||||||"));
    }

    function _wait(string memory id, string memory what, uint256 until) internal {
        vm.writeLine(planPath, string.concat("WAIT|", id, "||", what, "|", vm.toString(until), "|||||||"));
    }

    function _simulateAt(
        string memory id,
        string memory rule,
        string memory what,
        string memory expect,
        address to,
        bytes memory data,
        uint256 blockTime
    ) internal {
        Row memory r = _row("CALL", id, rule, what, expect);
        r.from = me;
        r.to = to;
        r.gas = GAS_CREATE;
        r.blockTime = blockTime;
        r.data = data;
        _write(r);
    }

    /// @dev Records that a time-gated or one-time phase finished, once every earlier stage was sent and passed.
    function _markDone(uint64 doneAt) internal {
        require(doneAt == 0, "already marked done");
        bytes32 h = keccak256(bytes(phaseName));
        if (h == keccak256("delay-start")) rec.delayStartDoneAt = nowTs;
        else if (h == keccak256("delay-47h")) rec.delay47hDoneAt = nowTs;
        else if (h == keccak256("delay-48h")) rec.delay48hDoneAt = nowTs;
        else rec.rotation48hDoneAt = nowTs;
        _saveRecord();
    }

    function _workFile(string memory name) internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/", _workDir(), "/", name);
    }

    function _receiptJson(string memory id) internal view returns (string memory) {
        string memory path = _workFile(string.concat("receipts/", phaseName, ".", id, ".json"));
        require(vm.exists(path), string.concat("no receipt saved for ", id, ": the stage that sends it did not finish"));
        return vm.readFile(path);
    }

    function _receiptHash(string memory id) internal view returns (bytes32) {
        return vm.parseJsonBytes32(_receiptJson(id), ".hash");
    }

    function _deployedAt(string memory id) internal view returns (address a) {
        a = vm.parseJsonAddress(_receiptJson(id), ".contractAddress");
        require(a.code.length > 0, string.concat("no code where ", id, " deployed"));
    }

    /// @dev The first indexed argument of the first log in the receipt whose event is `topic0`.
    function _receiptTopic(string memory id, bytes32 topic0) internal view returns (bytes32) {
        string[] memory logs = vm.parseJsonStringArray(_receiptJson(id), ".logTopics");
        for (uint256 i = 0; i < logs.length; ++i) {
            string[] memory topics = vm.split(logs[i], ",");
            if (topics.length > 1 && vm.parseBytes32(topics[0]) == topic0) return vm.parseBytes32(topics[1]);
        }
        revert(string.concat("no matching event in the receipt of ", id));
    }

    function _who(string memory label) internal view returns (address) {
        return _whoIn(runId, label);
    }

    function _whoIn(uint256 run, string memory label) internal view returns (address) {
        return vm.addr(_runKey(run, string.concat("who:", label)));
    }

    function _keyOf(uint256 run, string memory label) internal view returns (uint256) {
        return _runKey(run, string.concat("key:", label));
    }

    function _walletKey(string memory label) internal view returns (uint256) {
        return _runKey(runId, string.concat("wallet:", label));
    }

    function _listedPair() internal view returns (address[] memory list) {
        list = new address[](2);
        list[0] = d.moistc;
        list[1] = d.moistbc;
    }

    function _setBlocked(string memory id, string memory what, uint64 list, address account, bool blocked) internal {
        require(REGISTRY.policyAdmin(list) == deployer, "the audit edits only block lists the deployer administers");
        require(blocked || account != blockedAddr, "the recorded blocked address stays on MOISTc's list");
        address[] memory accounts = new address[](1);
        accounts[0] = account;
        _asOwner(id, "set-up", what, "SUCCESS", address(REGISTRY), abi.encodeCall(IPolicyLists.updateBlocklist, (list, blocked, accounts)));
        _viewAt(
            id, blocked ? "the list now refuses the account" : "the list accepts the account again", address(REGISTRY),
            abi.encodeCall(IPolicyLists.isAuthorized, (list, account)), abi.encode(!blocked)
        );
    }

    function _setPaused(string memory id, string memory what, address token, bool paused) internal {
        uint8[] memory transfers = new uint8[](1);
        _asOwner(
            id, "set-up", what, "SUCCESS", token,
            paused ? abi.encodeCall(IStandInToken.pause, (transfers)) : abi.encodeCall(IStandInToken.unpause, (transfers))
        );
        _viewAt(id, paused ? "the token reports transfers paused" : "the token reports transfers running", token, abi.encodeCall(IStandInToken.isPaused, (uint8(0))), abi.encode(paused));
    }

    function _approveFor(uint256 pk, IGiftVault v, address token, uint256 amount, string memory id) internal {
        address owner = pk == 0 ? me : vm.addr(pk);
        if (allowanceLeft[owner][address(v)][token] == 0) approvals.push([owner, address(v), token]);
        allowanceLeft[owner][address(v)][token] = amount;
        uint256 gas = pk == 0 ? GAS_SMALL : GAS_APPROVE;
        _send(pk, id, "set-up", "approve the vault for exactly what this stage's gifts need", "SUCCESS", token, abi.encodeCall(IStandInToken.approve, (address(v), amount)), gas, 0);
    }

    function _spec(string memory label, IGiftVault v, uint32 slots, uint64 lifetime) internal view returns (Spec memory s) {
        s.label = label;
        s.v = v;
        s.token = d.moistc;
        s.amount = UNIT;
        s.slots = slots;
        s.expiry = nowTs + lifetime;
    }

    function _createData(Spec memory s) internal view returns (bytes memory) {
        uint256 pk = _keyOf(runId, s.label);
        IGiftVault.CreateParams memory p;
        p.token = s.token;
        p.amountPerSlot = s.amount;
        p.slots = s.slots;
        p.claimKey = vm.addr(pk);
        p.opensAt = s.opensAt;
        p.expiry = s.expiry;
        p.gateToken = s.gate;
        p.gateMin = s.gateMin;
        address sender = s.senderPk == 0 ? me : vm.addr(s.senderPk);
        return abi.encodeCall(IGiftVault.createGift, (p, _signWith(pk, s.v.keyProofDigest(sender))));
    }

    /// @dev Plans createGift for `s` from its sender, then a GUARD that stops the stage unless the gift is on
    ///      chain at the predicted id with exactly these fields.
    function _fundGift(Spec memory s, string memory id, string memory rule, string memory what) internal returns (Tracked storage g) {
        address sender = s.senderPk == 0 ? me : vm.addr(s.senderPk);
        uint256 giftId = _nextId(s.v);
        _send(s.senderPk, id, rule, what, "SUCCESS", address(s.v), _createData(s), GAS_CREATE, 0);
        plannedNextId[address(s.v)] = giftId + 1;
        g = _track(s, giftId, sender);
        uint256 total = s.amount * s.slots;
        uint256 left = allowanceLeft[sender][address(s.v)][s.token];
        require(left >= total, "the stage approved less than its gifts need");
        allowanceLeft[sender][address(s.v)][s.token] = left - total;
        _addOwed(s.v, s.token, total);
        _moveBal(s.token, sender, address(s.v), total);
        _guardGift(id, g);
        _remember(s.label, giftId);
    }

    function _track(Spec memory s, uint256 giftId, address sender) internal returns (Tracked storage g) {
        g = tracked[keccak256(abi.encode(runId, s.label))];
        g.vault = s.v;
        g.id = giftId;
        g.keyPk = _keyOf(runId, s.label);
        g.senderPk = s.senderPk;
        g.claimKey = vm.addr(g.keyPk);
        g.token = s.token;
        g.sender = sender;
        g.amount = s.amount;
        g.slots = s.slots;
        g.claimed = 0;
        g.state = 1;
        g.opensAt = s.opensAt;
        g.expiry = s.expiry;
        g.gate = s.gate;
        g.gateMin = s.gateMin;
    }

    function _nextId(IGiftVault v) internal returns (uint256) {
        if (plannedNextId[address(v)] == 0) plannedNextId[address(v)] = v.nextGiftId();
        return plannedNextId[address(v)];
    }

    function _remember(string memory label, uint256 giftId) internal {
        vm.writeFile(_workFile(string.concat("gifts/", vm.toString(runId), ".", label)), vm.toString(giftId));
    }

    /// @dev A gift an earlier stage created: its id comes from the file that stage wrote, and the claim key on
    ///      chain must be the one this run derives for the label.
    function _find(string memory label, IGiftVault v, uint256 run) internal returns (Tracked storage g) {
        g = tracked[keccak256(abi.encode(run, label))];
        if (g.id != 0) return g;
        string memory path = _workFile(string.concat("gifts/", vm.toString(run), ".", label));
        require(vm.exists(path), string.concat("no record of gift ", label, ": run the stage that creates it first"));
        uint256 giftId = vm.parseUint(vm.readFile(path));
        uint256 keyPk = _keyOf(run, label);
        IGiftVault.Gift memory onChain = v.getGift(giftId);
        require(onChain.claimKey == vm.addr(keyPk), string.concat("gift ", label, " is not on chain where the plan recorded it"));
        g.vault = v;
        g.id = giftId;
        g.keyPk = keyPk;
        g.senderPk = onChain.sender == me ? 0 : (onChain.sender == vm.addr(_walletKey("I5-sender")) ? _walletKey("I5-sender") : 0);
        g.claimKey = onChain.claimKey;
        g.token = onChain.token;
        g.sender = onChain.sender;
        g.amount = onChain.amountPerSlot;
        g.slots = onChain.slots;
        g.claimed = onChain.claimed;
        g.state = onChain.state;
        g.opensAt = onChain.opensAt;
        g.expiry = onChain.expiry;
        g.gate = onChain.gateToken;
        g.gateMin = onChain.gateMin;
    }

    function _expected(Tracked storage g) internal view returns (bytes memory) {
        IGiftVault.Gift memory e;
        e.token = g.token;
        e.sender = g.sender;
        e.claimKey = g.claimKey;
        e.gateToken = g.gate;
        e.amountPerSlot = g.amount;
        e.gateMin = g.gateMin;
        e.opensAt = g.opensAt;
        e.expiry = g.expiry;
        e.slots = g.slots;
        e.claimed = g.claimed;
        e.state = g.state;
        return abi.encode(e);
    }

    function _checkGift(string memory id, string memory what, Tracked storage g) internal {
        _viewAt(id, what, address(g.vault), abi.encodeCall(IGiftVault.getGift, (g.id)), _expected(g));
    }

    function _guardGift(string memory id, Tracked storage g) internal {
        Row memory r = _row("GUARD", id, "", string.concat("gift ", vm.toString(g.id), " is on chain exactly as planned"), vm.toString(_expected(g)));
        r.to = address(g.vault);
        r.data = abi.encodeCall(IGiftVault.getGift, (g.id));
        _write(r);
    }

    function _owed(IGiftVault v, address token) internal returns (uint256) {
        if (!owedLoaded[address(v)][token]) {
            owedModel[address(v)][token] = v.liabilities(token);
            owedLoaded[address(v)][token] = true;
        }
        return owedModel[address(v)][token];
    }

    function _addOwed(IGiftVault v, address token, uint256 amount) internal {
        owedModel[address(v)][token] = _owed(v, token) + amount;
    }

    function _bal(address token, address account) internal returns (uint256) {
        if (!balLoaded[token][account]) {
            balModel[token][account] = IStandInToken(token).balanceOf(account);
            balLoaded[token][account] = true;
        }
        return balModel[token][account];
    }

    function _moveBal(address token, address from, address to, uint256 amount) internal {
        _bal(token, from);
        _bal(token, to);
        balModel[token][from] -= amount;
        balModel[token][to] += amount;
    }

    function _payout(Tracked storage g, address to, uint256 amount) internal {
        owedModel[address(g.vault)][g.token] = _owed(g.vault, g.token) - amount;
        _moveBal(g.token, address(g.vault), to, amount);
    }

    function _checkBal(string memory id, string memory what, address token, address account) internal {
        _viewAt(id, what, token, abi.encodeCall(IStandInToken.balanceOf, (account)), abi.encode(_bal(token, account)));
    }

    function _checkBooks(string memory id, IGiftVault v, address token) internal {
        _viewAt(id, "liabilities are exactly what the open gifts owe", address(v), abi.encodeCall(IGiftVault.liabilities, (token)), abi.encode(_owed(v, token)));
        _viewAt(id, "the vault's balance is exactly the modelled one", token, abi.encodeCall(IStandInToken.balanceOf, (address(v))), abi.encode(_bal(token, address(v))));
    }

    function _keySig(Tracked storage g, address recipient) internal view returns (bytes memory) {
        return _signWith(g.keyPk, g.vault.claimDigest(g.id, recipient));
    }

    function _claimData(Tracked storage g, address recipient, uint256 signerPk, uint64 dl) internal view returns (bytes memory) {
        bytes memory approval = _signWith(signerPk, g.vault.approvalDigest(g.id, recipient, dl));
        return abi.encodeCall(IGiftVault.claim, (g.id, recipient, _keySig(g, recipient), dl, approval));
    }

    function _claimPaid(string memory id, string memory rule, string memory what, Tracked storage g, address recipient, uint256 signerPk)
        internal
    {
        _claimPaidData(id, rule, what, g, recipient, _claimData(g, recipient, signerPk, deadline));
    }

    function _claimPaidData(string memory id, string memory rule, string memory what, Tracked storage g, address recipient, bytes memory data)
        internal
    {
        _attack(id, rule, what, "SUCCESS", address(g.vault), data, GAS_CLAIM);
        g.claimed += 1;
        if (g.claimed == g.slots) g.state = 2;
        _payout(g, recipient, g.amount);
        _checkBal(id, "the recipient received exactly one slot", g.token, recipient);
    }

    function _decline(string memory id, string memory rule, string memory what, Tracked storage g) internal {
        _attack(id, rule, what, "SUCCESS", address(g.vault), abi.encodeCall(IGiftVault.decline, (g.id, _signWith(g.keyPk, g.vault.declineDigest(g.id)))), GAS_CLAIM);
        g.state = 3;
        _payout(g, g.sender, g.amount);
        _checkBal(id, "the stored sender got the gift back", g.token, g.sender);
    }

    function _close(string memory id, string memory rule, string memory what, Tracked storage g) internal {
        uint256 amount = uint256(g.slots - g.claimed) * g.amount;
        _send(g.senderPk, id, rule, what, "SUCCESS", address(g.vault), abi.encodeCall(IGiftVault.close, (g.id)), GAS_CLAIM, 0);
        g.state = 4;
        _payout(g, g.sender, amount);
        _checkBal(id, "the sender got exactly the unclaimed slots back", g.token, g.sender);
    }

    function _refund(string memory id, string memory rule, string memory what, Tracked storage g) internal {
        uint256 amount = uint256(g.slots - g.claimed) * g.amount;
        _attack(id, rule, what, "SUCCESS", address(g.vault), abi.encodeCall(IGiftVault.refund, (g.id)), GAS_CLAIM);
        g.state = 5;
        _payout(g, g.sender, amount);
        _checkBal(id, "the stored sender got the unclaimed slots back, and the caller nothing", g.token, g.sender);
    }

    function _recordPath() internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/", vm.envOr("AUDIT_RECORD", string("deployments.json")));
    }

    function _readRecord() internal {
        string memory path = _recordPath();
        if (!vm.exists(path)) return;
        string memory j = vm.readFile(path);
        rec.delayStartRunId = _u(j, "delayStartRunId");
        rec.erc1271Helper = _a(j, "erc1271Helper");
        rec.erc1271HelperTx = _h(j, "erc1271HelperTx");
        rec.rotationVault = _a(j, "rotationVault");
        rec.rotationVaultTx = _h(j, "rotationVaultTx");
        rec.rotationVaultSourcify = _s(j, "rotationVaultSourcify");
        rec.contractApproverVault = _a(j, "contractApproverVault");
        rec.contractApproverVaultTx = _h(j, "contractApproverVaultTx");
        rec.contractApproverVaultSourcify = _s(j, "contractApproverVaultSourcify");
        rec.t0 = uint64(_u(j, "t0"));
        rec.delay47hDueAt = uint64(_u(j, "delay47hDueAt"));
        rec.delay48hDueAt = uint64(_u(j, "delay48hDueAt"));
        rec.t1 = uint64(_u(j, "t1"));
        rec.rotation48hDueAt = uint64(_u(j, "rotation48hDueAt"));
        rec.delayStartDoneAt = uint64(_u(j, "delayStartDoneAt"));
        rec.revertingGate = _a(j, "revertingGate");
        rec.revertingGateTx = _h(j, "revertingGateTx");
        rec.longAnswerGate = _a(j, "longAnswerGate");
        rec.longAnswerGateTx = _h(j, "longAnswerGateTx");
        rec.burnerGate = _a(j, "burnerGate");
        rec.burnerGateTx = _h(j, "burnerGateTx");
        rec.reenteringGate = _a(j, "reenteringGate");
        rec.reenteringGateTx = _h(j, "reenteringGateTx");
        rec.senderGate = _a(j, "senderGate");
        rec.senderGateTx = _h(j, "senderGateTx");
        rec.plainToken = _a(j, "plainToken");
        rec.plainTokenTx = _h(j, "plainTokenTx");
        rec.moistsc = _a(j, "tokenMOISTSc");
        rec.moistscTx = _h(j, "tokenMOISTScTx");
        rec.moistscSalt = _h(j, "moistscSalt");
        rec.moistscBlockList = uint64(_u(j, "moistscBlockListPolicyId"));
        rec.moistscBlockListTx = _h(j, "moistscBlockListTx");
        rec.moistscSeizeExempt = uint64(_u(j, "moistscSeizeExemptPolicyId"));
        rec.moistscSeizeExemptTx = _h(j, "moistscSeizeExemptTx");
        rec.delay47hDoneAt = uint64(_u(j, "delay47hDoneAt"));
        rec.delay48hDoneAt = uint64(_u(j, "delay48hDoneAt"));
        rec.rotation48hDoneAt = uint64(_u(j, "rotation48hDoneAt"));
    }

    function _saveRecord() internal {
        string memory o = string.concat("auditRecord", vm.toString(++saves));
        vm.serializeString(
            o, "about",
            "Contracts the security audit deployed on Base Sepolia for its live attacks (chains/base/security/run-sepolia-attacks.sh), with their creation transactions, and the 48 hour approver clocks the E attacks wait on. The rotation and contract-approver vaults exist only for E2 and A17."
        );
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "mainVault", d.vault);
        vm.serializeAddress(o, "policyRegistry", address(REGISTRY));
        string memory j = vm.serializeAddress(o, "b20Factory", address(FACTORY));
        j = _wu(o, j, "delayStartRunId", rec.delayStartRunId);
        j = _wa(o, j, "erc1271Helper", rec.erc1271Helper);
        j = _wh(o, j, "erc1271HelperTx", rec.erc1271HelperTx);
        j = _wa(o, j, "rotationVault", rec.rotationVault);
        j = _wh(o, j, "rotationVaultTx", rec.rotationVaultTx);
        j = _ws(o, j, "rotationVaultSourcify", rec.rotationVaultSourcify);
        if (rec.rotationVault != address(0)) {
            j = vm.serializeAddress(o, "rotationVaultApprover", approverAddr);
            j = vm.serializeAddress(o, "rotationVaultNextApprover", nextApprover);
        }
        j = _wa(o, j, "contractApproverVault", rec.contractApproverVault);
        j = _wh(o, j, "contractApproverVaultTx", rec.contractApproverVaultTx);
        j = _ws(o, j, "contractApproverVaultSourcify", rec.contractApproverVaultSourcify);
        j = _wu(o, j, "t0", rec.t0);
        j = _wu(o, j, "delay47hDueAt", rec.delay47hDueAt);
        j = _wu(o, j, "delay48hDueAt", rec.delay48hDueAt);
        j = _wu(o, j, "t1", rec.t1);
        j = _wu(o, j, "rotation48hDueAt", rec.rotation48hDueAt);
        j = _wu(o, j, "delayStartDoneAt", rec.delayStartDoneAt);
        j = _saveGatesAndTokens(o, j);
        j = _wu(o, j, "delay47hDoneAt", rec.delay47hDoneAt);
        j = _wu(o, j, "delay48hDoneAt", rec.delay48hDoneAt);
        j = _wu(o, j, "rotation48hDoneAt", rec.rotation48hDoneAt);
        vm.writeJson(j, _recordPath());
    }

    function _saveGatesAndTokens(string memory o, string memory j) internal returns (string memory) {
        j = _wa(o, j, "revertingGate", rec.revertingGate);
        j = _wh(o, j, "revertingGateTx", rec.revertingGateTx);
        j = _wa(o, j, "longAnswerGate", rec.longAnswerGate);
        j = _wh(o, j, "longAnswerGateTx", rec.longAnswerGateTx);
        j = _wa(o, j, "burnerGate", rec.burnerGate);
        j = _wh(o, j, "burnerGateTx", rec.burnerGateTx);
        j = _wa(o, j, "reenteringGate", rec.reenteringGate);
        j = _wh(o, j, "reenteringGateTx", rec.reenteringGateTx);
        j = _wa(o, j, "senderGate", rec.senderGate);
        j = _wh(o, j, "senderGateTx", rec.senderGateTx);
        j = _wa(o, j, "plainToken", rec.plainToken);
        j = _wh(o, j, "plainTokenTx", rec.plainTokenTx);
        j = _wa(o, j, "tokenMOISTSc", rec.moistsc);
        j = _wh(o, j, "tokenMOISTScTx", rec.moistscTx);
        j = _wh(o, j, "moistscSalt", rec.moistscSalt);
        j = _wu(o, j, "moistscBlockListPolicyId", rec.moistscBlockList);
        j = _wh(o, j, "moistscBlockListTx", rec.moistscBlockListTx);
        j = _wu(o, j, "moistscSeizeExemptPolicyId", rec.moistscSeizeExempt);
        return _wh(o, j, "moistscSeizeExemptTx", rec.moistscSeizeExemptTx);
    }

    function _a(string memory j, string memory key) internal view returns (address) {
        string memory k = string.concat(".", key);
        return vm.keyExistsJson(j, k) ? vm.parseJsonAddress(j, k) : address(0);
    }

    function _h(string memory j, string memory key) internal view returns (bytes32) {
        string memory k = string.concat(".", key);
        return vm.keyExistsJson(j, k) ? vm.parseJsonBytes32(j, k) : bytes32(0);
    }

    function _u(string memory j, string memory key) internal view returns (uint256) {
        string memory k = string.concat(".", key);
        return vm.keyExistsJson(j, k) ? vm.parseJsonUint(j, k) : 0;
    }

    function _s(string memory j, string memory key) internal view returns (string memory) {
        string memory k = string.concat(".", key);
        return vm.keyExistsJson(j, k) ? vm.parseJsonString(j, k) : "";
    }

    function _wa(string memory o, string memory j, string memory key, address v) internal returns (string memory) {
        return v == address(0) ? j : vm.serializeAddress(o, key, v);
    }

    function _wh(string memory o, string memory j, string memory key, bytes32 v) internal returns (string memory) {
        return v == bytes32(0) ? j : vm.serializeBytes32(o, key, v);
    }

    function _wu(string memory o, string memory j, string memory key, uint256 v) internal returns (string memory) {
        return v == 0 ? j : vm.serializeUint(o, key, v);
    }

    function _ws(string memory o, string memory j, string memory key, string memory v) internal returns (string memory) {
        return bytes(v).length == 0 ? j : vm.serializeString(o, key, v);
    }

    function _state(bool ok, string memory what, string memory detail) internal pure {
        console2.log(string.concat("STATE|", ok ? "PASS" : "FAIL", "|", what, "|", detail));
    }

    function _endStatePending(IGiftVault v) internal view {
        (address pending, uint64 at) = v.pendingApprover();
        if (rec.t0 == 0) {
            _state(pending == address(0), "no approver change waiting (delay-start has not run)", vm.toString(pending));
        } else if (rec.delay47hDoneAt == 0) {
            _state(
                pending == me && at == rec.t0 + APPROVER_DELAY,
                "pendingApprover is the security wallet at T0 + 48 hours (E is still running)",
                string.concat(vm.toString(pending), " at ", vm.toString(uint256(at)))
            );
        } else {
            _state(pending == address(0), "no approver change waiting (delay-47h cancelled it)", vm.toString(pending));
        }
    }

    function _endStateTokens(IGiftVault v) internal view {
        address[3] memory tokens = [d.moistc, d.moistbc, rec.moistsc];
        for (uint256 i = 0; i < tokens.length; ++i) {
            if (tokens[i] == address(0)) continue;
            IStandInToken t = IStandInToken(tokens[i]);
            string memory sym = t.symbol();
            bool anyPaused = t.isPaused(0) || t.isPaused(1) || t.isPaused(2) || t.isPaused(3);
            if (i < 2) _state(!anyPaused, string.concat(sym, " unpaused"), anyPaused ? "a feature is paused" : "no feature paused");
            uint256 held = t.balanceOf(address(v));
            uint256 owed = v.liabilities(tokens[i]);
            _state(
                held >= owed, string.concat("vault balance covers liabilities in ", sym),
                string.concat("balance ", vm.toString(held), ", liabilities ", vm.toString(owed), ", surplus ", vm.toString(held >= owed ? held - owed : 0))
            );
        }
        if (rec.moistsc != address(0)) {
            _state(v.liabilities(rec.moistsc) == 0, "liabilities(MOISTSc) is 0", vm.toString(v.liabilities(rec.moistsc)));
        }
        _state(
            IStandInToken(d.moistc).balanceOf(address(v)) == v.liabilities(d.moistc), "MOISTc surplus is 0 (the stray unit was rescued)",
            vm.toString(IStandInToken(d.moistc).balanceOf(address(v)) - v.liabilities(d.moistc))
        );
    }

    function _endStateLists(IGiftVault v) internal view {
        address[] memory listed = v.listedTokens();
        _state(
            listed.length == 2 && listed[0] == d.moistc && listed[1] == d.moistbc, "listedTokens is [MOISTc, MOISTBc]",
            string.concat(vm.toString(listed.length), " tokens listed")
        );
        uint256 next = v.nextGiftId();
        address[] memory senders = new address[](next);
        uint256 count;
        for (uint256 id = 1; id < next; ++id) {
            address s = v.getGift(id).sender;
            bool seen;
            for (uint256 k = 0; k < count; ++k) {
                if (senders[k] == s) seen = true;
            }
            if (!seen) senders[count++] = s;
        }
        bytes32[5] memory scopes = [
            keccak256("TRANSFER_SENDER_POLICY"), keccak256("TRANSFER_RECEIVER_POLICY"), keccak256("TRANSFER_EXECUTOR_POLICY"),
            keccak256("MINT_RECEIVER_POLICY"), keccak256("SEIZE_EXEMPT_POLICY")
        ];
        address[3] memory tokens = [d.moistc, d.moistbc, rec.moistsc];
        uint256 refused;
        for (uint256 t = 0; t < tokens.length; ++t) {
            if (tokens[t] == address(0)) continue;
            for (uint256 s = 0; s < scopes.length; ++s) {
                uint64 list = IStandInToken(tokens[t]).policyId(scopes[s]);
                if (!REGISTRY.isAuthorized(list, address(v))) ++refused;
                for (uint256 k = 0; k < count; ++k) {
                    if (!REGISTRY.isAuthorized(list, senders[k])) ++refused;
                }
            }
        }
        _state(
            refused == 0, "the vault and every original sender are on no block list of MOISTc, MOISTBc or MOISTSc",
            string.concat(vm.toString(count), " senders checked, ", vm.toString(refused), " refusals")
        );
    }
}
