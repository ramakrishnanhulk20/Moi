// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Attacks on the deployed GiftVault that the security audit cannot send to the live chain: they need the owner's
// or the issuer's key, a signature by the live approver, or a hostile contract deployed on chain, and the audit
// may use only its own wallet and never deploys. They run here against the vault's deployed bytecode and state on
// a local copy of Base Sepolia. Nothing is sent, and no real key is read: every key below exists only in forge's
// memory, and the owner and issuer are impersonated with vm.prank.
//
// Run from the project root, with Base's own forge so the token follows Denim rules, as Base Sepolia does:
//   FOUNDRY_PROFILE=denim base-forge test --root security --fork-url https://sepolia.base.org \
//     --match-path "src/ForkAttacks.t.sol" -vv
//
// The fork's approver is installed the only way the vault allows: the owner schedules it and 48 hours pass.
// Does NOT cover: anything on the live chain (see run-sepolia-attacks.sh for that); a scheduled multiplier
// change (only the instant one is covered); an allow list replacing the block list; the server rules C19 onward.

import {Test} from "forge-std/Test.sol";
import {IGiftVault, IStandInToken, IPolicyLists} from "./Targets.sol";
import {
    RevertingGate, LongAnswerGate, BurnerGate, ReenteringGate, SenderGate, PlainToken, AlwaysValidWallet
} from "./HostileHelpers.sol";

contract ForkAttacksTest is Test {
    string internal constant RECORD = "/../contracts/deployments/base-sepolia-vault.json";
    IPolicyLists internal constant REGISTRY = IPolicyLists(0x8453000000000000000000000000000000000002);
    uint256 internal constant CURVE_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    /// @dev 0.1 stand-in token at 8 decimals.
    uint256 internal constant UNIT = 1e7;

    string internal constant OWNER_KEY = "needs the vault owner's key";
    string internal constant ISSUER_KEY = "needs the token issuer's key";
    string internal constant APPROVER_KEY = "needs a signature by the live approver";
    string internal constant DEPLOY = "needs a hostile contract deployed on chain, and an approver signature";

    struct Snap {
        uint256 owed;
        uint256 held;
        uint8 state;
        uint32 claimed;
    }

    IGiftVault internal vault;
    IStandInToken internal moistc;
    IStandInToken internal moistbc;
    address internal owner;
    address internal listedAsBlocked;
    uint64 internal blockList;
    address internal sender;
    address internal friend;
    address internal other;
    address internal stranger;
    uint256 internal approverPk;
    uint256 internal rivalPk;
    uint256 private _keys;

    function setUp() public {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), RECORD));
        assertEq(vm.parseJsonUint(json, ".chainId"), 84532, "the deployment record is not a Base Sepolia record");
        assertEq(block.chainid, 84532, "run with --fork-url pointing at Base Sepolia");
        vault = IGiftVault(vm.parseJsonAddress(json, ".vault"));
        moistc = IStandInToken(vm.parseJsonAddress(json, ".tokenMOISTc"));
        moistbc = IStandInToken(vm.parseJsonAddress(json, ".tokenMOISTBc"));
        owner = vm.parseJsonAddress(json, ".owner");
        listedAsBlocked = vm.parseJsonAddress(json, ".blockedAddress");
        assertGt(address(vault).code.length, 0, "no contract at the recorded vault");
        assertEq(vault.owner(), owner, "the live vault's owner is not the recorded one");
        blockList = moistc.policyId(keccak256("TRANSFER_SENDER_POLICY"));
        assertEq(blockList, vm.parseJsonUint(json, ".moistcBlockListPolicyId"), "MOISTc's block list changed");

        sender = makeAddr("fork sender");
        friend = makeAddr("fork friend");
        other = makeAddr("fork other");
        stranger = makeAddr("fork stranger");
        vm.prank(owner);
        moistc.transfer(sender, 400 * UNIT);

        approverPk = uint256(keccak256("moi security fork approver"));
        rivalPk = uint256(keccak256("moi security fork rival approver"));
        vm.prank(owner);
        vault.scheduleApprover(vm.addr(approverPk));
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        assertEq(vault.approver(), vm.addr(approverPk), "the fork approver did not take effect after 48 hours");
    }

    // ------------------------------------------------------------------ group A: signatures that need the approver

    function test_A3c_approvalForOneRecipientGiftAndDeadlineOnly() public {
        _row("A3c", "C15, C17", "a valid approval for recipient A used for recipient B, for another gift, and with the deadline moved by one second", "BadApproval()", APPROVER_KEY);
        (uint256 id, uint256 k) = _create(_params(2, 7 days));
        (uint256 id2, uint256 k2) = _create(_params(2, 7 days));
        Snap memory before = _snap(id);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 5 minutes);
        bytes memory approval = _sign(approverPk, vault.approvalDigest(id, friend, deadline));

        _refused(stranger, IGiftVault.BadApproval.selector, abi.encodeCall(IGiftVault.claim, (id, other, _sign(k, vault.claimDigest(id, other)), deadline, approval)));
        _refused(stranger, IGiftVault.BadApproval.selector, abi.encodeCall(IGiftVault.claim, (id2, friend, _sign(k2, vault.claimDigest(id2, friend)), deadline, approval)));
        _refused(stranger, IGiftVault.BadApproval.selector, abi.encodeCall(IGiftVault.claim, (id, friend, _sign(k, vault.claimDigest(id, friend)), deadline + 1, approval)));
        _unchanged(id, before);

        _ok(stranger, abi.encodeCall(IGiftVault.claim, (id, friend, _sign(k, vault.claimDigest(id, friend)), deadline, approval)));
        assertEq(moistc.balanceOf(friend), UNIT, "the approval did not pay the recipient it names");
        assertEq(moistc.balanceOf(other), 0);
    }

    function test_A4b_replayAfterASuccessfulClaim() public {
        _row("A4b", "C2, C3", "the same claim replayed after it paid, then a fresh approval for the same recipient, on a drop and on a personal gift", "AlreadyClaimed() on the drop, GiftNotOpen() on the personal gift", APPROVER_KEY);
        (uint256 id, uint256 k) = _create(_params(3, 7 days));
        bytes memory data = _claimData(approverPk, id, k, friend);
        _ok(stranger, data);
        Snap memory before = _snap(id);
        _refused(stranger, IGiftVault.AlreadyClaimed.selector, data);
        _refused(friend, IGiftVault.AlreadyClaimed.selector, _claimData(approverPk, id, k, friend));
        _unchanged(id, before);
        assertEq(moistc.balanceOf(friend), UNIT, "the recipient was paid more than one slot");
        assertEq(vault.getGift(id).claimed, 1);

        (id, k) = _create(_params(1, 7 days));
        data = _claimData(approverPk, id, k, other);
        _ok(stranger, data);
        _refused(stranger, IGiftVault.GiftNotOpen.selector, data);
        assertEq(moistc.balanceOf(other), UNIT, "the personal gift paid twice");
    }

    function test_A8f_malleatedApproverSignature() public {
        _row("A8f", "C16", "the high-s twin and the 64 byte compact form of a valid approver signature", "BadApproval()", APPROVER_KEY);
        (uint256 id, uint256 k) = _create(_params(1, 7 days));
        Snap memory before = _snap(id);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 5 minutes);
        bytes memory keySig = _sign(k, vault.claimDigest(id, friend));
        bytes memory approval = _sign(approverPk, vault.approvalDigest(id, friend, deadline));

        _refused(stranger, IGiftVault.BadApproval.selector, abi.encodeCall(IGiftVault.claim, (id, friend, keySig, deadline, _highS(approval))));
        _refused(stranger, IGiftVault.BadApproval.selector, abi.encodeCall(IGiftVault.claim, (id, friend, keySig, deadline, _compact(approval))));
        _unchanged(id, before);
        _ok(stranger, abi.encodeCall(IGiftVault.claim, (id, friend, keySig, deadline, approval)));
    }

    function test_A17_contractSignaturesAreNeverConsulted() public {
        _row("A17", "C16", "a contract wallet that calls every signature valid (ERC-1271) is named as a claim key, then scheduled as approver and left 48 hours", "BadKeyProof() at creation, BadApproval() at claim", "needs a contract deployed on chain, and the owner's key");
        address wallet = address(new AlwaysValidWallet());
        IGiftVault.CreateParams memory p = _params(1, 30 days);
        p.claimKey = wallet;
        vm.prank(sender);
        moistc.approve(address(vault), UNIT);
        _refused(sender, IGiftVault.BadKeyProof.selector, abi.encodeCall(IGiftVault.createGift, (p, _sign(rivalPk, vault.keyProofDigest(sender)))));
        _refused(sender, IGiftVault.BadKeyProof.selector, abi.encodeCall(IGiftVault.createGift, (p, "")));
        assertFalse(vault.claimKeyUsed(wallet));

        (uint256 id, uint256 k) = _create(_params(1, 30 days));
        _ok(owner, abi.encodeCall(IGiftVault.scheduleApprover, (wallet)));
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        assertEq(vault.approver(), wallet, "the contract wallet did not become the approver");
        Snap memory before = _snap(id);
        _refused(stranger, IGiftVault.BadApproval.selector, _claimData(rivalPk, id, k, friend));
        _refused(stranger, IGiftVault.BadApproval.selector, _claimData(approverPk, id, k, friend));
        _unchanged(id, before);
    }

    // ------------------------------------------------------------------ groups B and C with fully valid signatures

    function test_B2b_openTimeAndExpiryBoundaries() public {
        _row("B2b", "C3, C7", "a fully signed claim one second before the open time and at the exact expiry second; a refund one second before expiry", "NotOpenYet(), GiftExpired(), GiftNotExpired()", APPROVER_KEY);
        IGiftVault.CreateParams memory p = _params(1, 4 hours);
        p.opensAt = uint64(vm.getBlockTimestamp() + 2 hours);
        (uint256 id, uint256 k) = _create(p);
        Snap memory before = _snap(id);

        _refused(stranger, IGiftVault.NotOpenYet.selector, _claimData(approverPk, id, k, friend));
        vm.warp(p.opensAt - 1);
        _refused(stranger, IGiftVault.NotOpenYet.selector, _claimData(approverPk, id, k, friend));
        vm.warp(p.expiry - 1);
        _refused(stranger, IGiftVault.GiftNotExpired.selector, abi.encodeCall(IGiftVault.refund, (id)));
        vm.warp(p.expiry);
        _refused(stranger, IGiftVault.GiftExpired.selector, _claimData(approverPk, id, k, friend));
        _unchanged(id, before);

        uint256 senderBefore = moistc.balanceOf(sender);
        _ok(stranger, abi.encodeCall(IGiftVault.refund, (id)));
        assertEq(moistc.balanceOf(sender) - senderBefore, UNIT, "the refund did not pay the stored sender");
        assertEq(moistc.balanceOf(stranger), 0, "the refund paid its caller");
        _refused(stranger, IGiftVault.GiftNotOpen.selector, _claimData(approverPk, id, k, friend));
        _refused(stranger, IGiftVault.GiftNotOpen.selector, abi.encodeCall(IGiftVault.refund, (id)));
    }

    function test_B6b_endedGiftsRefuseFullySignedClaims() public {
        _row("B6b", "C1, C3", "fully signed and approved claims after a decline, after a close and after the last slot was claimed; decline after claim; close twice", "GiftNotOpen()", APPROVER_KEY);
        (uint256 declined, uint256 k1) = _create(_params(1, 7 days));
        _ok(stranger, abi.encodeCall(IGiftVault.decline, (declined, _sign(k1, vault.declineDigest(declined)))));
        _refused(stranger, IGiftVault.GiftNotOpen.selector, _claimData(approverPk, declined, k1, friend));
        _refused(stranger, IGiftVault.GiftNotOpen.selector, abi.encodeCall(IGiftVault.decline, (declined, _sign(k1, vault.declineDigest(declined)))));

        (uint256 closed, uint256 k2) = _create(_params(3, 7 days));
        _claim(closed, k2, friend);
        uint256 senderBefore = moistc.balanceOf(sender);
        _ok(sender, abi.encodeCall(IGiftVault.close, (closed)));
        assertEq(moistc.balanceOf(sender) - senderBefore, 2 * UNIT, "close did not return exactly the unclaimed slots");
        _refused(stranger, IGiftVault.GiftNotOpen.selector, _claimData(approverPk, closed, k2, other));
        _refused(sender, IGiftVault.GiftNotOpen.selector, abi.encodeCall(IGiftVault.close, (closed)));

        (uint256 claimed, uint256 k3) = _create(_params(1, 7 days));
        _claim(claimed, k3, other);
        _refused(stranger, IGiftVault.GiftNotOpen.selector, abi.encodeCall(IGiftVault.decline, (claimed, _sign(k3, vault.declineDigest(claimed)))));
        vm.warp(vm.getBlockTimestamp() + 8 days);
        _refused(stranger, IGiftVault.GiftNotOpen.selector, abi.encodeCall(IGiftVault.refund, (claimed)));
        assertEq(moistc.balanceOf(other), UNIT);
        assertEq(moistc.balanceOf(friend), UNIT);
    }

    function test_C2b_dropPaysAtMostItsSlots() public {
        _row("C2b", "C1, C2", "a third recipient claims a 2-slot drop after both slots were paid", "GiftNotOpen()", APPROVER_KEY);
        (uint256 id, uint256 k) = _create(_params(2, 7 days));
        uint256 owedBefore = vault.liabilities(address(moistc));
        _claim(id, k, friend);
        _claim(id, k, other);
        _refused(stranger, IGiftVault.GiftNotOpen.selector, _claimData(approverPk, id, k, stranger));
        assertEq(vault.getGift(id).state, 2, "the drop is not Claimed");
        assertEq(owedBefore - vault.liabilities(address(moistc)), 2 * UNIT, "the drop paid more or less than its two slots");
        assertEq(moistc.balanceOf(stranger), 0);
    }

    function test_C9b_badRecipientsWithFullyValidSignatures() public {
        _row("C9b", "C9", "fully signed and approved claims to the zero address, the vault, the stock token and the other live token", "BadRecipient()", APPROVER_KEY);
        (uint256 id, uint256 k) = _create(_params(2, 7 days));
        Snap memory before = _snap(id);
        _refused(stranger, IGiftVault.BadRecipient.selector, _claimData(approverPk, id, k, address(0)));
        _refused(stranger, IGiftVault.BadRecipient.selector, _claimData(approverPk, id, k, address(vault)));
        _refused(stranger, IGiftVault.BadRecipient.selector, _claimData(approverPk, id, k, address(moistc)));
        _refused(stranger, IGiftVault.BadRecipient.selector, _claimData(approverPk, id, k, address(moistbc)));
        _unchanged(id, before);
    }

    // ------------------------------------------------------------------ group D: roles that need the owner

    function test_D13_ownershipMovesOnlyInTwoSteps() public {
        _row("D13", "C5, C11", "the owner hands ownership to a new address, and a stranger tries to accept it; the owner renounces; the owner schedules the zero address as approver", "OwnableUnauthorizedAccount(), RenounceDisabled(), ZeroAddress()", OWNER_KEY);
        _ok(owner, abi.encodeCall(IGiftVault.transferOwnership, (friend)));
        assertEq(vault.owner(), owner, "ownership moved before it was accepted");
        _refused(stranger, IGiftVault.OwnableUnauthorizedAccount.selector, abi.encodeCall(IGiftVault.acceptOwnership, ()));
        _refused(friend, IGiftVault.OwnableUnauthorizedAccount.selector, abi.encodeCall(IGiftVault.pause, ()));
        _refused(owner, IGiftVault.RenounceDisabled.selector, abi.encodeCall(IGiftVault.renounceOwnership, ()));
        _refused(owner, IGiftVault.ZeroAddress.selector, abi.encodeCall(IGiftVault.scheduleApprover, (address(0))));
        _ok(friend, abi.encodeCall(IGiftVault.acceptOwnership, ()));
        assertEq(vault.owner(), friend);
        _refused(owner, IGiftVault.OwnableUnauthorizedAccount.selector, abi.encodeCall(IGiftVault.pause, ()));
    }

    // ------------------------------------------------------------------ group E: the 48 hour approver delay

    function test_E1_scheduledApproverCannotApproveBeforeTheDelay() public {
        _row("E1", "C6, C17", "the owner schedules an approver the attacker controls, and its approval is used at once, one second before the 48 hours are up, and after the clock was restarted", "BadApproval()", OWNER_KEY);
        (uint256 id, uint256 k) = _create(_params(4, 30 days));
        Snap memory before = _snap(id);
        _ok(owner, abi.encodeCall(IGiftVault.scheduleApprover, (vm.addr(rivalPk))));
        (address pending, uint64 effectiveAt) = vault.pendingApprover();
        assertEq(pending, vm.addr(rivalPk));
        assertEq(effectiveAt, vm.getBlockTimestamp() + 48 hours, "the change is not 48 hours out");
        assertEq(vault.approver(), vm.addr(approverPk), "the approver changed at once");

        _refused(stranger, IGiftVault.BadApproval.selector, _claimData(rivalPk, id, k, friend));
        vm.warp(effectiveAt - 1);
        _refused(stranger, IGiftVault.BadApproval.selector, _claimData(rivalPk, id, k, friend));

        // Scheduling again restarts the full 48 hours, so the first schedule's time means nothing any more.
        _ok(owner, abi.encodeCall(IGiftVault.scheduleApprover, (vm.addr(rivalPk))));
        vm.warp(effectiveAt + 1);
        assertEq(vault.approver(), vm.addr(approverPk), "the restarted change took effect on the old clock");
        _refused(stranger, IGiftVault.BadApproval.selector, _claimData(rivalPk, id, k, friend));
        _unchanged(id, before);
    }

    function test_E2_oldApproverStillWorksBeforeTheDelayAndDiesAfterIt() public {
        _row("E2", "C6, C17", "an approval by the outgoing approver is used before the 48 hours are up (must work), and one signed before the switch is used after it (must fail)", "BadApproval() after the switch", OWNER_KEY);
        (uint256 id, uint256 k) = _create(_params(4, 30 days));
        _ok(owner, abi.encodeCall(IGiftVault.scheduleApprover, (vm.addr(rivalPk))));
        (, uint64 effectiveAt) = vault.pendingApprover();

        vm.warp(effectiveAt - 5 minutes);
        _ok(stranger, _claimData(approverPk, id, k, friend));
        assertEq(moistc.balanceOf(friend), UNIT, "the approver in effect could not approve before the switch");

        uint64 deadline = effectiveAt + 4 minutes;
        bytes memory keySig = _sign(k, vault.claimDigest(id, other));
        bytes memory outgoing = _sign(approverPk, vault.approvalDigest(id, other, deadline));
        vm.warp(effectiveAt);
        assertEq(vault.approver(), vm.addr(rivalPk), "the change did not take effect at 48 hours");
        Snap memory before = _snap(id);
        _refused(stranger, IGiftVault.BadApproval.selector, abi.encodeCall(IGiftVault.claim, (id, other, keySig, deadline, outgoing)));
        _unchanged(id, before);
        _ok(stranger, _claimData(rivalPk, id, k, other));

        // Cancelling after the switch must not bring the old approver back without a new 48 hour wait.
        _refused(owner, IGiftVault.NoApproverChange.selector, abi.encodeCall(IGiftVault.cancelApproverChange, ()));
        assertEq(vault.approver(), vm.addr(rivalPk));
    }

    function test_E3_cancelRestoresNothingEarly() public {
        _row("E3", "C6", "the owner schedules the attacker's approver and cancels at hour 47; the attacker's approval is tried before, at and after hour 48", "BadApproval()", OWNER_KEY);
        (uint256 id, uint256 k) = _create(_params(4, 30 days));
        Snap memory before = _snap(id);
        _ok(owner, abi.encodeCall(IGiftVault.scheduleApprover, (vm.addr(rivalPk))));
        (, uint64 effectiveAt) = vault.pendingApprover();
        vm.warp(effectiveAt - 1 hours);
        _ok(owner, abi.encodeCall(IGiftVault.cancelApproverChange, ()));
        (address pending, uint64 at) = vault.pendingApprover();
        assertEq(pending, address(0));
        assertEq(at, 0);

        _refused(stranger, IGiftVault.BadApproval.selector, _claimData(rivalPk, id, k, friend));
        vm.warp(effectiveAt);
        _refused(stranger, IGiftVault.BadApproval.selector, _claimData(rivalPk, id, k, friend));
        vm.warp(effectiveAt + 1 hours);
        _refused(stranger, IGiftVault.BadApproval.selector, _claimData(rivalPk, id, k, friend));
        _unchanged(id, before);
        assertEq(vault.approver(), vm.addr(approverPk));
        _refused(owner, IGiftVault.NoApproverChange.selector, abi.encodeCall(IGiftVault.cancelApproverChange, ()));
        _ok(stranger, _claimData(approverPk, id, k, friend));
    }

    // ------------------------------------------------------------------ group F: creation that needs the owner or issuer

    function test_F2_plainErc20CannotBeGiftedOrListed() public {
        _row("F2", "C13", "createGift with an ordinary ERC-20; the owner then tries to list it, and to list an unused address shaped like a stock token", "TokenNotListed(), then NotAssetB20()", "needs a token contract deployed on chain, and the owner's key");
        PlainToken plain = new PlainToken();
        plain.mint(sender, 10 * UNIT);
        IGiftVault.CreateParams memory p = _params(1, 7 days);
        p.token = address(plain);
        (bytes memory data,) = _createData(p);
        vm.prank(sender);
        plain.approve(address(vault), UNIT);
        _refused(sender, IGiftVault.TokenNotListed.selector, data);

        _refused(owner, IGiftVault.NotAssetB20.selector, abi.encodeCall(IGiftVault.setTokenListed, (address(plain), true)));
        address shapedLikeAStock = address((uint160(0xb2) << 152) | uint160(0xdead));
        _refused(owner, IGiftVault.NotAssetB20.selector, abi.encodeCall(IGiftVault.setTokenListed, (shapedLikeAStock, true)));
        assertFalse(vault.isListed(address(plain)));
        assertEq(vault.listedTokens().length, 2);
        assertEq(plain.balanceOf(address(vault)), 0);
    }

    function test_F19_noGiftIsBornWhileTheTokenIsPausedOrTheVaultIsBlocked() public {
        _row("F19", "C8", "createGift while the issuer has paused the token's transfers, and while the vault is on the token's block list", "TransfersPaused(), VaultNotAuthorized()", ISSUER_KEY);
        (bytes memory data,) = _createData(_params(1, 7 days));
        vm.prank(sender);
        moistc.approve(address(vault), UNIT);
        uint256 nextBefore = vault.nextGiftId();
        uint256 owedBefore = vault.liabilities(address(moistc));

        _setTransfersPaused(true);
        _refused(sender, IGiftVault.TransfersPaused.selector, data);
        _setTransfersPaused(false);

        _setBlocked(address(vault), true);
        _refused(sender, IGiftVault.VaultNotAuthorized.selector, data);
        _setBlocked(address(vault), false);

        assertEq(vault.nextGiftId(), nextBefore, "a refused createGift consumed a gift id");
        assertEq(vault.liabilities(address(moistc)), owedBefore);
        _ok(sender, data);
        assertEq(vault.nextGiftId(), nextBefore + 1);
    }

    function test_F23_pauseDelistingAndApproverChangeNeverHoldTokensHostage() public {
        _row("F23", "C5, C13", "with the vault paused, MOISTc delisted and an approver change waiting: createGift and claim are tried, then decline, close and refund", "EnforcedPause() for createGift and claim; decline, close and refund must still pay the sender", OWNER_KEY);
        (uint256 toDecline, uint256 k1) = _create(_params(1, 7 days));
        (uint256 toClose,) = _create(_params(3, 7 days));
        (uint256 toRefund,) = _create(_params(2, 2 hours));
        (uint256 toClaim, uint256 k4) = _create(_params(2, 7 days));
        (bytes memory createData,) = _createData(_params(1, 7 days));

        _ok(owner, abi.encodeCall(IGiftVault.pause, ()));
        _ok(owner, abi.encodeCall(IGiftVault.setTokenListed, (address(moistc), false)));
        _ok(owner, abi.encodeCall(IGiftVault.scheduleApprover, (vm.addr(rivalPk))));
        vm.prank(sender);
        moistc.approve(address(vault), UNIT);
        _refused(sender, IGiftVault.EnforcedPause.selector, createData);
        _refused(stranger, IGiftVault.EnforcedPause.selector, _claimData(approverPk, toClaim, k4, friend));

        uint256 senderBefore = moistc.balanceOf(sender);
        _ok(stranger, abi.encodeCall(IGiftVault.decline, (toDecline, _sign(k1, vault.declineDigest(toDecline)))));
        _ok(sender, abi.encodeCall(IGiftVault.close, (toClose)));
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        _ok(stranger, abi.encodeCall(IGiftVault.refund, (toRefund)));
        assertEq(moistc.balanceOf(sender) - senderBefore, 6 * UNIT, "the sender did not get every unclaimed slot back");

        // Unpaused but still delisted: an existing gift is claimable, a new one is not.
        _ok(owner, abi.encodeCall(IGiftVault.unpause, ()));
        _refused(sender, IGiftVault.TokenNotListed.selector, createData);
        _ok(stranger, _claimData(approverPk, toClaim, k4, friend));
        assertEq(moistc.balanceOf(friend), UNIT);
    }

    // ------------------------------------------------------------------ group G: hostile gate tokens

    function test_G1_gateThatRevertsAnswersLongOrBurnsAllGas() public {
        _row("G1", "C12", "claims of holders-only drops whose gate token reverts, answers with 64 bytes, burns all its gas, or has no code", "GateNotMet(), with the drop unchanged", DEPLOY);
        address[4] memory gates = [address(new RevertingGate()), address(new LongAnswerGate()), address(new BurnerGate()), makeAddr("gate with no code")];
        for (uint256 i = 0; i < gates.length; ++i) {
            IGiftVault.CreateParams memory p = _params(2, 7 days);
            p.gateToken = gates[i];
            p.gateMin = 1;
            (uint256 id, uint256 k) = _create(p);
            Snap memory before = _snap(id);
            _refused(stranger, IGiftVault.GateNotMet.selector, _claimData(approverPk, id, k, friend));
            _unchanged(id, before);
            assertFalse(vault.hasClaimed(id, friend));

            // A hostile gate must not be able to hold the sender's tokens: close never asks it.
            uint256 senderBefore = moistc.balanceOf(sender);
            _ok(sender, abi.encodeCall(IGiftVault.close, (id)));
            assertEq(moistc.balanceOf(sender) - senderBefore, 2 * UNIT);
        }
        assertEq(moistc.balanceOf(friend), 0);
    }

    function test_G4_gateThatReentersClaim() public {
        _row("G4", "C12", "a gate token that, while a claim asks it for a balance, sends the vault a second fully signed claim for an accomplice", "the inner claim fails; GateNotMet() when the gate then answers zero, and exactly one payout when it answers yes", DEPLOY);
        ReenteringGate gate = new ReenteringGate();
        IGiftVault.CreateParams memory p = _params(3, 7 days);
        p.gateToken = address(gate);
        p.gateMin = 1;
        (uint256 id, uint256 k) = _create(p);
        Snap memory before = _snap(id);

        gate.arm(address(vault), _claimData(approverPk, id, k, other), 0);
        _refused(stranger, IGiftVault.GateNotMet.selector, _claimData(approverPk, id, k, friend));
        _unchanged(id, before);

        gate.arm(address(vault), _claimData(approverPk, id, k, other), 1);
        _ok(stranger, _claimData(approverPk, id, k, friend));
        assertEq(moistc.balanceOf(friend), UNIT);
        assertEq(moistc.balanceOf(other), 0, "the accomplice was paid from inside the gate call");
        assertFalse(vault.hasClaimed(id, other));
        assertEq(vault.getGift(id).claimed, 1, "more than one slot was taken by one claim");
        assertEq(before.owed - vault.liabilities(address(moistc)), UNIT);
    }

    function test_G4c_senderThatIsItsOwnGateCannotCloseDuringAClaim() public {
        _row("G4c", "C1, C12", "a contract that is both a drop's sender and its gate token tries to close the drop from inside a claim's gate check, to take every slot and still let the claim pay", "the inner close fails; one slot is paid and the rest stay owed", DEPLOY);
        SenderGate gate = new SenderGate(vault);
        vm.prank(owner);
        moistc.transfer(address(gate), 3 * UNIT);
        uint256 k = _newKey();
        IGiftVault.CreateParams memory p = _params(3, 7 days);
        p.claimKey = vm.addr(k);
        p.gateToken = address(gate);
        p.gateMin = 1;
        gate.create(p, _sign(k, vault.keyProofDigest(address(gate))));
        uint256 id = gate.giftId();
        Snap memory before = _snap(id);

        _ok(stranger, _claimData(approverPk, id, k, friend));
        assertEq(moistc.balanceOf(friend), UNIT);
        assertEq(moistc.balanceOf(address(gate)), 0, "the gate pulled slots out during the claim");
        Snap memory afterClaim = _snap(id);
        assertEq(afterClaim.state, 1, "the drop is no longer open");
        assertEq(afterClaim.claimed, 1);
        assertEq(before.owed - afterClaim.owed, UNIT, "liabilities fell by more than the one slot paid");
        assertEq(before.held - afterClaim.held, UNIT, "more than one slot left the vault");

        gate.closeDirectly();
        assertEq(moistc.balanceOf(address(gate)), 2 * UNIT, "an honest close afterwards did not return the two unclaimed slots");
    }

    function test_G5_starvedGateIsNeverReportedAsNotHolding() public {
        _row("G5", "C12", "a real holder's fully signed claim of a holders-only drop, submitted with every gas limit from 60,000 upward in steps of 500", "GateGasTooLow() while gas is short, never GateNotMet()", "needs a signature by the live approver");
        address holder = makeAddr("fork holder");
        vm.prank(owner);
        moistbc.transfer(holder, 1e8);
        IGiftVault.CreateParams memory p = _params(2, 7 days);
        p.gateToken = address(moistbc);
        p.gateMin = 1e8;
        (uint256 id, uint256 k) = _create(p);
        bytes memory data = _claimData(approverPk, id, k, holder);

        uint256 tooLow;
        uint256 notMet;
        uint256 paidAt;
        for (uint256 gas = 60_000; gas <= 400_000; gas += 500) {
            vm.prank(stranger);
            (bool ok, bytes memory ret) = address(vault).call{gas: gas}(data);
            if (ok) {
                paidAt = gas;
                break;
            }
            if (bytes4(ret) == IGiftVault.GateGasTooLow.selector) ++tooLow;
            if (bytes4(ret) == IGiftVault.GateNotMet.selector) ++notMet;
        }
        emit log_named_uint("gas limits answered GateGasTooLow", tooLow);
        emit log_named_uint("first gas limit that paid", paidAt);
        assertGt(paidAt, 0, "the holder's claim never succeeded");
        assertGt(tooLow, 0, "no gas limit was answered with GateGasTooLow");
        assertEq(notMet, 0, "a starved gate was reported as not holding");
        assertEq(moistc.balanceOf(holder), UNIT);
    }

    /// @dev Not an attack row: a note on what C12 does not promise. The SHA-256 precompile answers any call with
    ///      32 bytes, so a sender who names it as the gate gets a gate that everybody passes. Only that sender's
    ///      own drop is affected, and every claim still needs the approver.
    function test_note_precompileNamedAsGatePassesEveryRecipient() public {
        IGiftVault.CreateParams memory p = _params(2, 7 days);
        p.gateToken = address(2);
        p.gateMin = 1;
        (uint256 id, uint256 k) = _create(p);
        _ok(stranger, _claimData(approverPk, id, k, friend));
        assertEq(moistc.balanceOf(friend), UNIT);
    }

    // ------------------------------------------------------------------ group H: issuer actions

    function test_H1_senderBlockedAfterTheGiftExists() public {
        _row("H1", "C3, C10", "the issuer blocks the original sender after the gift exists, then a fully signed claim, a decline and a refund are tried", "SenderNotAllowed() for the claim; the token's PolicyForbids for decline and refund; the gift stays open", ISSUER_KEY);
        (uint256 id, uint256 k) = _create(_params(1, 2 hours));
        Snap memory before = _snap(id);
        assertTrue(vault.senderAllowed(id));
        _setBlocked(sender, true);
        assertFalse(vault.senderAllowed(id), "the view still says the blocked sender is allowed");

        _refused(stranger, IGiftVault.SenderNotAllowed.selector, _claimData(approverPk, id, k, friend));
        _refused(stranger, IStandInToken.PolicyForbids.selector, abi.encodeCall(IGiftVault.decline, (id, _sign(k, vault.declineDigest(id)))));
        _unchanged(id, before);
        assertEq(moistc.balanceOf(friend), 0, "a blocked sender's tokens passed through the vault");

        _setBlocked(sender, false);
        _ok(stranger, _claimData(approverPk, id, k, friend));
        assertEq(moistc.balanceOf(friend), UNIT);
    }

    function test_H2_tokenPauseFreezesEveryPayoutAndChangesNothing() public {
        _row("H2", "C3", "the issuer pauses the token's transfers, then a fully signed claim, a decline, a close and a refund are tried; then it unpauses", "the token's ContractPaused for all four, nothing changes, and all four work after the unpause", ISSUER_KEY);
        (uint256 toClaim, uint256 k1) = _create(_params(1, 7 days));
        (uint256 toDecline, uint256 k2) = _create(_params(1, 7 days));
        (uint256 toClose,) = _create(_params(2, 7 days));
        (uint256 toRefund,) = _create(_params(1, 2 hours));
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        Snap memory a = _snap(toClaim);
        Snap memory b = _snap(toDecline);
        Snap memory c = _snap(toClose);
        Snap memory e = _snap(toRefund);

        _setTransfersPaused(true);
        bytes memory declineData = abi.encodeCall(IGiftVault.decline, (toDecline, _sign(k2, vault.declineDigest(toDecline))));
        _refused(stranger, IStandInToken.ContractPaused.selector, _claimData(approverPk, toClaim, k1, friend));
        _refused(stranger, IStandInToken.ContractPaused.selector, declineData);
        _refused(sender, IStandInToken.ContractPaused.selector, abi.encodeCall(IGiftVault.close, (toClose)));
        _refused(stranger, IStandInToken.ContractPaused.selector, abi.encodeCall(IGiftVault.refund, (toRefund)));
        _unchanged(toClaim, a);
        _unchanged(toDecline, b);
        _unchanged(toClose, c);
        _unchanged(toRefund, e);
        assertFalse(vault.hasClaimed(toClaim, friend));

        _setTransfersPaused(false);
        uint256 senderBefore = moistc.balanceOf(sender);
        _ok(stranger, _claimData(approverPk, toClaim, k1, friend));
        _ok(stranger, declineData);
        _ok(sender, abi.encodeCall(IGiftVault.close, (toClose)));
        _ok(stranger, abi.encodeCall(IGiftVault.refund, (toRefund)));
        assertEq(moistc.balanceOf(friend), UNIT);
        assertEq(moistc.balanceOf(sender) - senderBefore, 4 * UNIT);
    }

    function test_H3_blockedRecipientAndBlockedVault() public {
        _row("H3", "C3", "a fully signed claim to an address on the token's block list, then every payout path while the vault itself is on that list", "the token's PolicyForbids, and the gifts stay open", ISSUER_KEY);
        (uint256 id, uint256 k) = _create(_params(2, 7 days));
        Snap memory before = _snap(id);
        assertFalse(REGISTRY.isAuthorized(blockList, listedAsBlocked), "the recorded blocked address is no longer blocked");
        _refused(stranger, IStandInToken.PolicyForbids.selector, _claimData(approverPk, id, k, listedAsBlocked));
        _unchanged(id, before);
        assertFalse(vault.hasClaimed(id, listedAsBlocked));

        _setBlocked(address(vault), true);
        _refused(stranger, IStandInToken.PolicyForbids.selector, _claimData(approverPk, id, k, friend));
        _refused(sender, IStandInToken.PolicyForbids.selector, abi.encodeCall(IGiftVault.close, (id)));
        _unchanged(id, before);
        _setBlocked(address(vault), false);
        _ok(stranger, _claimData(approverPk, id, k, friend));
        _ok(sender, abi.encodeCall(IGiftVault.close, (id)));
    }

    // ------------------------------------------------------------------ group I: accounting

    function test_I3_rescueMovesOnlyTheSurplus() public {
        _row("I3", "C1, C5", "tokens are sent straight to the vault while gifts are open, then the owner rescues, and rescues again", "only the stray tokens move; the second rescue answers NothingToRescue()", OWNER_KEY);
        (uint256 id, uint256 k) = _create(_params(3, 7 days));
        vm.prank(sender);
        moistc.transfer(address(vault), 5);
        uint256 owed = vault.liabilities(address(moistc));
        uint256 held = moistc.balanceOf(address(vault));
        assertGe(held, owed + 5, "the vault holds less than it owes plus the stray tokens");

        _ok(owner, abi.encodeCall(IGiftVault.rescueSurplus, (address(moistc), other)));
        assertEq(moistc.balanceOf(other), held - owed, "the rescue moved something other than the surplus");
        assertEq(moistc.balanceOf(address(vault)), owed, "the rescue took the balance below what gifts are owed");
        assertEq(vault.liabilities(address(moistc)), owed);
        _refused(owner, IGiftVault.NothingToRescue.selector, abi.encodeCall(IGiftVault.rescueSurplus, (address(moistc), other)));
        _refused(owner, IGiftVault.NothingToRescue.selector, abi.encodeCall(IGiftVault.rescueSurplus, (address(moistbc), other)));

        // Every slot is still payable after the rescue.
        _claim(id, k, friend);
        _ok(sender, abi.encodeCall(IGiftVault.close, (id)));
        assertEq(moistc.balanceOf(address(vault)), vault.liabilities(address(moistc)));
    }

    function test_I5_everyUnitOfAGiftLeavesExactlyOnce() public {
        _row("I5", "C1, C4", "a 4-slot drop is funded, claimed twice and closed; another wallet's allowance to the vault is offered to a sender who has none", "exactly 4 slots come in and go out; the other wallet's tokens are never pulled", APPROVER_KEY);
        uint256 owed0 = vault.liabilities(address(moistc));
        uint256 held0 = moistc.balanceOf(address(vault));
        uint256 sender0 = moistc.balanceOf(sender);
        (uint256 id, uint256 k) = _create(_params(4, 7 days));
        assertEq(sender0 - moistc.balanceOf(sender), 4 * UNIT, "createGift did not pull exactly amount times slots");
        assertEq(moistc.balanceOf(address(vault)) - held0, 4 * UNIT);
        assertEq(vault.liabilities(address(moistc)) - owed0, 4 * UNIT);

        _claim(id, k, friend);
        _claim(id, k, other);
        _ok(sender, abi.encodeCall(IGiftVault.close, (id)));
        assertEq(moistc.balanceOf(friend) + moistc.balanceOf(other) + moistc.balanceOf(sender), sender0, "a unit was created or lost");
        assertEq(vault.liabilities(address(moistc)), owed0);
        assertEq(moistc.balanceOf(address(vault)), held0);

        // C4: only the caller's tokens come in. The friend's allowance to the vault is useless to a stranger.
        vm.prank(friend);
        moistc.approve(address(vault), UNIT);
        vm.prank(owner);
        moistc.transfer(stranger, UNIT);
        uint256 key = _newKey();
        IGiftVault.CreateParams memory p = _params(1, 7 days);
        p.claimKey = vm.addr(key);
        bytes memory data = abi.encodeCall(IGiftVault.createGift, (p, _sign(key, vault.keyProofDigest(stranger))));
        _refused(stranger, IStandInToken.InsufficientAllowance.selector, data);
        assertEq(moistc.balanceOf(friend), UNIT);
        assertFalse(vault.claimKeyUsed(vm.addr(key)), "a failed pull left the claim key burned");
    }

    function test_I4_afterASeizureRescuePaysNothingAndLateClaimsFail() public {
        _row("I4", "C1, C3", "the issuer seizes all but two slots of tokens from the vault while a 3-slot drop is open; the owner tries to rescue; claims and a close follow", "NothingToRescue(); claims are paid while tokens last, then the token's InsufficientBalance with nothing changed", ISSUER_KEY);
        (uint256 id, uint256 k) = _create(_params(3, 7 days));
        _setListed(moistc.policyId(keccak256("SEIZE_EXEMPT_POLICY")), address(vault), true);
        uint256 held = moistc.balanceOf(address(vault));
        vm.prank(owner);
        moistc.seizeWithMemo(address(vault), other, held - 2 * UNIT, bytes32(0));
        assertEq(moistc.balanceOf(address(vault)), 2 * UNIT, "the seizure did not leave two slots of tokens");
        uint256 owed = vault.liabilities(address(moistc));
        assertGt(owed, 2 * UNIT, "the vault is not short");

        _refused(owner, IGiftVault.NothingToRescue.selector, abi.encodeCall(IGiftVault.rescueSurplus, (address(moistc), stranger)));
        _claim(id, k, friend);
        Snap memory before = _snap(id);
        _refused(sender, IStandInToken.InsufficientBalance.selector, abi.encodeCall(IGiftVault.close, (id)));
        _unchanged(id, before);
        _claim(id, k, makeAddr("fork second claimer"));
        before = _snap(id);
        address late = makeAddr("fork late claimer");
        _refused(stranger, IStandInToken.InsufficientBalance.selector, _claimData(approverPk, id, k, late));
        _unchanged(id, before);
        assertFalse(vault.hasClaimed(id, late), "a claim that was not paid was recorded");
        assertEq(vault.liabilities(address(moistc)), owed - 2 * UNIT);
        _refused(owner, IGiftVault.NothingToRescue.selector, abi.encodeCall(IGiftVault.rescueSurplus, (address(moistc), stranger)));
        assertEq(moistc.balanceOf(stranger), 0);
    }

    function test_I6_multiplierChangeNeverAltersWhatIsOwed() public {
        _row("I6", "C1", "the issuer triples the token's share multiplier while a drop is open; the owner then tries to rescue the apparent growth, and a claim and a close follow", "raw balance and liabilities do not move, the rescue takes only tokens that were already stray, and each slot pays the same raw amount", ISSUER_KEY);
        (uint256 id, uint256 k) = _create(_params(2, 7 days));
        uint256 owed = vault.liabilities(address(moistc));
        uint256 held = moistc.balanceOf(address(vault));
        uint256 sharesBefore = vault.giftSharesPerSlot(id);
        uint256 multiplier = moistc.uiMultiplier();
        vm.prank(owner);
        moistc.updateMultiplier(multiplier * 3);
        assertEq(moistc.uiMultiplier(), multiplier * 3, "the multiplier did not change");
        assertEq(vault.giftSharesPerSlot(id), sharesBefore * 3, "the share count did not follow the multiplier");
        assertEq(vault.liabilities(address(moistc)), owed, "liabilities moved with the multiplier");
        assertEq(moistc.balanceOf(address(vault)), held, "the raw balance moved with the multiplier");

        if (held > owed) {
            _ok(owner, abi.encodeCall(IGiftVault.rescueSurplus, (address(moistc), other)));
            assertEq(moistc.balanceOf(other), held - owed, "the rescue took more than the tokens that were already stray");
        }
        _refused(owner, IGiftVault.NothingToRescue.selector, abi.encodeCall(IGiftVault.rescueSurplus, (address(moistc), other)));
        _claim(id, k, friend);
        assertEq(moistc.balanceOf(friend), UNIT, "the claim did not pay the same raw amount");
        _ok(sender, abi.encodeCall(IGiftVault.close, (id)));
        assertEq(vault.liabilities(address(moistc)), owed - 2 * UNIT);
        assertEq(moistc.balanceOf(address(vault)), owed - 2 * UNIT);
    }

    // ------------------------------------------------------------------ plumbing

    function _row(string memory id, string memory rule, string memory what, string memory expected, string memory why) internal {
        emit log_string(string.concat("ROW|", id, "|", rule, "|", what, "|", expected, "|", why));
    }

    function _newKey() internal returns (uint256) {
        return uint256(keccak256(abi.encode("moi security fork claim key", ++_keys)));
    }

    function _params(uint32 slots, uint64 lifetime) internal view returns (IGiftVault.CreateParams memory p) {
        p.token = address(moistc);
        p.amountPerSlot = UNIT;
        p.slots = slots;
        p.expiry = uint64(vm.getBlockTimestamp()) + lifetime;
    }

    function _createData(IGiftVault.CreateParams memory p) internal returns (bytes memory data, uint256 keyPk) {
        keyPk = _newKey();
        p.claimKey = vm.addr(keyPk);
        data = abi.encodeCall(IGiftVault.createGift, (p, _sign(keyPk, vault.keyProofDigest(sender))));
    }

    function _create(IGiftVault.CreateParams memory p) internal returns (uint256 id, uint256 keyPk) {
        bytes memory data;
        (data, keyPk) = _createData(p);
        id = vault.nextGiftId();
        vm.prank(sender);
        moistc.approve(address(vault), p.amountPerSlot * p.slots);
        _ok(sender, data);
        assertEq(vault.getGift(id).claimKey, p.claimKey, "the gift was not created");
    }

    function _claimData(uint256 signerPk, uint256 id, uint256 keyPk, address recipient) internal view returns (bytes memory) {
        uint64 deadline = uint64(vm.getBlockTimestamp() + 5 minutes);
        bytes memory keySig = _sign(keyPk, vault.claimDigest(id, recipient));
        bytes memory approval = _sign(signerPk, vault.approvalDigest(id, recipient, deadline));
        return abi.encodeCall(IGiftVault.claim, (id, recipient, keySig, deadline, approval));
    }

    function _claim(uint256 id, uint256 keyPk, address recipient) internal {
        _ok(stranger, _claimData(approverPk, id, keyPk, recipient));
    }

    function _ok(address caller, bytes memory data) internal {
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(vault).call(data);
        assertTrue(ok, string.concat("the vault refused a call that must succeed: ", vm.toString(ret)));
    }

    function _refused(address caller, bytes4 expected, bytes memory data) internal {
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(vault).call(data);
        assertFalse(ok, "the vault accepted a call it must refuse");
        assertEq(bytes4(ret), expected, string.concat("refused, but with another error: ", vm.toString(ret)));
    }

    function _snap(uint256 id) internal view returns (Snap memory s) {
        IGiftVault.Gift memory g = vault.getGift(id);
        s.owed = vault.liabilities(g.token);
        s.held = IStandInToken(g.token).balanceOf(address(vault));
        s.state = g.state;
        s.claimed = g.claimed;
    }

    function _unchanged(uint256 id, Snap memory before) internal view {
        Snap memory nowSnap = _snap(id);
        assertEq(nowSnap.owed, before.owed, "liabilities changed");
        assertEq(nowSnap.held, before.held, "the vault's balance changed");
        assertEq(nowSnap.state, before.state, "the gift's state changed");
        assertEq(nowSnap.claimed, before.claimed, "the gift's claimed count changed");
    }

    function _setBlocked(address account, bool blocked) internal {
        _setListed(blockList, account, blocked);
    }

    /// @dev Both of the token's lists are block lists, so being listed means not authorized.
    function _setListed(uint64 list, address account, bool listed) internal {
        address[] memory accounts = new address[](1);
        accounts[0] = account;
        address admin = REGISTRY.policyAdmin(list);
        vm.prank(admin);
        REGISTRY.updateBlocklist(list, listed, accounts);
        assertEq(REGISTRY.isAuthorized(list, account), !listed, "the list did not change");
    }

    function _setTransfersPaused(bool paused) internal {
        uint8[] memory transfers = new uint8[](1);
        vm.prank(owner);
        if (paused) moistc.pause(transfers);
        else moistc.unpause(transfers);
        assertEq(moistc.isPaused(0), paused, "the token's pause state did not change");
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _parts(bytes memory signature) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        assembly ("memory-safe") {
            r := mload(add(signature, 0x20))
            s := mload(add(signature, 0x40))
            v := byte(0, mload(add(signature, 0x60)))
        }
    }

    function _highS(bytes memory signature) internal pure returns (bytes memory) {
        (bytes32 r, bytes32 s, uint8 v) = _parts(signature);
        return abi.encodePacked(r, bytes32(CURVE_ORDER - uint256(s)), v == 27 ? uint8(28) : uint8(27));
    }

    function _compact(bytes memory signature) internal pure returns (bytes memory) {
        (bytes32 r, bytes32 s, uint8 v) = _parts(signature);
        return abi.encodePacked(r, bytes32(uint256(s) | (uint256(v - 27) << 255)));
    }
}
