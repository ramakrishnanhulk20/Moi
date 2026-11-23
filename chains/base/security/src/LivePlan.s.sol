// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Plans one phase of the live attack run against the GiftVault recorded in
// chains/base/contracts/deployments/base-sepolia-vault.json. It sends nothing. It writes one line per attack to
// results/work/<phase>.plan, each with the calldata and, for a real transaction, the signed raw transaction;
// run-sepolia-attacks.sh publishes them one at a time and reads the receipts.
//
// Safety rails, all in _load, _loadRoleKeys and _write:
//   - the RPC's chain id must equal the record's, and the record's must be Base Sepolia (84532);
//   - every address a transaction or call is sent to must pass _allowed: here the vault and its two stand-in
//     tokens, and in RolePlan.s.sol also the contracts in chains/base/security/deployments.json;
//   - private keys are read only inside forge, by name, and are never logged or written. The phases in this
//     file read only SECURITY_TESTNET_KEY. _loadRoleKeys adds the owner, approver and next approver keys for the
//     phases in RolePlan.s.sol, and checks each one against its live role before anything is planned.
// In these phases the security wallet is the one-time claim key of a single personal gift per vault, because
// they sign with no other key. Every other gift they make uses a keyless claim key (see _keyless).
//
// Run from the project root so forge loads .env, and never with -vvvv. run-sepolia-attacks.sh runs it through
// RolePlan.s.sol, which inherits every phase here.

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {IGiftVault, IStandInToken, Deployment} from "./Targets.sol";

contract LivePlan is Script {
    uint256 internal constant BASE_SEPOLIA = 84532;
    string internal constant RECORD = "/../contracts/deployments/base-sepolia-vault.json";
    uint256 internal constant CURVE_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    /// @dev Fixed gas limits, so a refused transaction is still mined and shows as failed.
    uint256 internal constant GAS_CREATE = 600_000;
    uint256 internal constant GAS_CLAIM = 350_000;
    uint256 internal constant GAS_SMALL = 200_000;
    /// @dev 0.1 stand-in token at 8 decimals.
    uint256 internal constant UNIT = 1e7;
    /// @dev Inside the vault's 10-minute cap from the moment of planning, so it is still inside when mined.
    uint64 internal constant DEADLINE_IN = 9 minutes;
    /// @dev Why some rows run only in the first audit of a vault: a claim key works once, and the audit has one key.
    string internal constant ONCE_PER_VAULT =
        "needs an open personal gift whose claim key is the security wallet, and that one-time claim key is spent on this vault";

    struct Row {
        string kind;
        string id;
        string rule;
        string what;
        string expect;
        address from;
        address to;
        uint256 gas;
        uint256 blockTime;
        uint256 value;
        bytes data;
        bytes raw;
    }

    Deployment internal d;
    IGiftVault internal vault;
    uint256 private _key;
    address internal me;
    /// @dev The next nonce of every wallet this plan signs for, read from the chain the first time it signs.
    mapping(address account => uint256) internal nonceOf;
    mapping(address account => bool) internal nonceRead;
    uint256 internal tip;
    uint256 internal maxFee;
    string internal planPath;
    uint256 internal rows;
    uint256 internal keylessSeed;
    uint64 internal nowTs;

    /// @dev The audit's own open gifts and the values most rows of a phase share.
    uint256 internal gift;
    uint256 internal drop;
    uint256 internal later;
    uint64 internal deadline;
    bytes internal keySig;
    bytes internal ownApproval;

    function plan(string calldata phase) external {
        _load(phase);
        bytes32 h = keccak256(bytes(phase));
        if (h == keccak256("create")) _phaseCreate();
        else if (h == keccak256("signatures")) _phaseSignatures();
        else if (h == keccak256("roles")) _phaseRoles();
        else if (h == keccak256("state")) _phaseState();
        else if (h == keccak256("extras")) _phaseExtras();
        else if (h == keccak256("expiry")) _phaseExpiry();
        else revert("unknown phase: use create, signatures, roles, state, extras or expiry");
        console2.log("PLANNED_ROWS", rows);
    }

    // ------------------------------------------------------------------ phase: create (groups F, A key proofs, I)

    function _phaseCreate() internal {
        (address spare, bytes memory spareProof) = _keyless(vault.keyProofDigest(me));
        _createNoAllowance(spare, spareProof);
        _createBounds(spare, spareProof);
        _createTimeBounds(spare, spareProof);
        _createNoteGateAndEncoding(spare, spareProof);
        _createKeyProofs(spare, spareProof);
        _createGifts();
    }

    function _createNoAllowance(address spare, bytes memory spareProof) internal {
        if (IStandInToken(d.moistc).allowance(me, address(vault)) != 0) {
            _skip("F22", "C3, C4", "createGift with no token allowance", "the wallet already has an allowance");
            return;
        }
        _create(
            "F22", "C3, C4", "createGift with no token allowance: the pull must fail and undo the record",
            "InsufficientAllowance(address,uint256,uint256)", _base(spare), spareProof
        );
        _view("F22", "the claim key is still unused", abi.encodeCall(IGiftVault.claimKeyUsed, (spare)), abi.encode(false));
        _view("F22", "no gift id was consumed", abi.encodeCall(IGiftVault.nextGiftId, ()), abi.encode(vault.nextGiftId()));
    }

    function _createBounds(address spare, bytes memory spareProof) internal {
        IGiftVault.CreateParams memory p = _base(spare);
        p.token = me;
        _create("F1", "C13", "createGift with an unlisted token address (an ordinary account)", "TokenNotListed()", p, spareProof);

        p = _base(spare);
        p.amountPerSlot = 0;
        _create("F3", "C7", "createGift with a zero amount per slot", "ZeroAmount()", p, spareProof);

        p = _base(spare);
        p.slots = 0;
        _create("F4", "C7", "createGift with zero slots", "BadSlotCount()", p, spareProof);

        p = _base(spare);
        p.slots = 501;
        _create("F5", "C7", "createGift with 501 slots", "BadSlotCount()", p, spareProof);

        p = _base(spare);
        p.amountPerSlot = 1 << 255;
        p.slots = 2;
        _create("F6", "C7", "createGift whose amount times slots overflows", "AmountTooLarge()", p, spareProof);

        p = _base(address(0));
        _create("F7", "C7", "createGift with the zero address as claim key", "ZeroClaimKey()", p, spareProof);

        p = _base(vault.getGift(d.giftG).claimKey);
        _create("F8", "C7", "createGift reusing the claim key of rehearsal gift 7", "ClaimKeyAlreadyUsed()", p, spareProof);
    }

    function _createTimeBounds(address spare, bytes memory spareProof) internal {
        IGiftVault.CreateParams memory p = _base(spare);
        p.opensAt = p.expiry;
        _create("F9", "C7", "createGift whose open time equals its expiry", "OpensAtNotBeforeExpiry()", p, spareProof);

        p = _base(spare);
        p.opensAt = p.expiry + 1 hours;
        _create("F10", "C7", "createGift whose open time is after its expiry", "OpensAtNotBeforeExpiry()", p, spareProof);

        p = _base(spare);
        p.expiry = nowTs + 50 minutes;
        _create("F11", "C7", "createGift with a 50 minute claim window", "ClaimWindowTooShort()", p, spareProof);

        p = _base(spare);
        p.opensAt = nowTs + 2 hours;
        p.expiry = p.opensAt + 59 minutes;
        _create("F12", "C7", "createGift opening in 2 hours with a 59 minute window after that", "ClaimWindowTooShort()", p, spareProof);

        p = _base(spare);
        p.expiry = nowTs + 91 days;
        _create("F13", "C7", "createGift with a 91 day lifetime", "LifetimeTooLong()", p, spareProof);

        p = _base(spare);
        p.expiry = (nowTs + 2 hours) * 1000;
        _create("F14", "C7", "createGift with its expiry written in milliseconds", "LifetimeTooLong()", p, spareProof);

        p = _base(spare);
        p.expiry = vault.serviceEnd() + 1;
        _create(
            "F15", "C7", "createGift expiring 1 second after the service end (today the 90 day cap answers first)",
            "LifetimeTooLong()", p, spareProof
        );
        _callAt(
            "F15b", "C7",
            "the same createGift simulated with the block time set 30 days before the service end, where the 90 day cap passes",
            "ExpiryAfterServiceEnd()", abi.encodeCall(IGiftVault.createGift, (p, spareProof)), vault.serviceEnd() - 30 days
        );
    }

    function _createNoteGateAndEncoding(address spare, bytes memory spareProof) internal {
        IGiftVault.CreateParams memory p = _base(spare);
        p.sealedNote = new bytes(513);
        _create("F16", "C7", "createGift with a 513 byte note", "NoteTooLong()", p, spareProof);

        p = _base(spare);
        p.gateToken = d.moistbc;
        _create("F17", "C7", "createGift with a gate token and a gate minimum of zero", "BadGate()", p, spareProof);

        p = _base(spare);
        p.gateMin = 1;
        _create("F18", "C7", "createGift with a gate minimum and no gate token", "BadGate()", p, spareProof);

        // The slot count is the third word of the tuple, which starts at byte 4 + 0x40 of the calldata.
        bytes memory dirty = abi.encodeCall(IGiftVault.createGift, (_base(spare), spareProof));
        dirty[4 + 0x40 + 2 * 32 + 27] = 0x01;
        _tx("F21", "C7", "createGift with the slot count word set to 2^32 + 1 (dirty high bits)", "EMPTY", address(vault), dirty, GAS_CREATE);
    }

    function _createKeyProofs(address spare, bytes memory spareProof) internal {
        // The front-run of C18: a proof the claim key made for another sender, lifted from that sender's pending
        // transaction and used from this wallet. The key is the one that proof recovers to for the victim.
        (address victimKey, bytes memory victimProof) = _keyless(vault.keyProofDigest(d.owner));
        _create(
            "A12", "C18", "createGift with a key proof copied from another sender (made for the vault owner's address)",
            "BadKeyProof()", _base(victimKey), victimProof
        );
        _view("A12", "the victim's claim key is still unused", abi.encodeCall(IGiftVault.claimKeyUsed, (victimKey)), abi.encode(false));

        _create("A13", "C16", "createGift with the high-s twin of a valid key proof", "BadKeyProof()", _base(spare), _highS(spareProof));
        _create("A15", "C16", "createGift with a valid key proof in 64 byte compact form", "BadKeyProof()", _base(spare), _compact(spareProof));
        _create("A15b", "C16", "createGift with an empty key proof", "BadKeyProof()", _base(spare), "");

        if (vault.claimKeyUsed(me)) {
            string memory spent = "the security wallet's one-time claim key is spent on this vault";
            _skip("A14", "C15", "createGift with a Claim-type signature as key proof", spent);
            _skip("A14b", "C15", "createGift with a Decline-type signature as key proof", spent);
            return;
        }
        uint256 next = vault.nextGiftId();
        _create(
            "A14", "C15", "createGift with a Claim-type signature by the claim key presented as its key proof",
            "BadKeyProof()", _base(me), _sign(vault.claimDigest(next, me))
        );
        _create(
            "A14b", "C15", "createGift with a Decline-type signature by the claim key presented as its key proof",
            "BadKeyProof()", _base(me), _sign(vault.declineDigest(next))
        );
    }

    function _createGifts() internal {
        _findGifts();
        bool makePersonal = gift == 0 && !vault.claimKeyUsed(me);
        uint256 total = (makePersonal ? UNIT : 0) + 4 * UNIT;
        require(IStandInToken(d.moistc).balanceOf(me) >= total + 1, "the security wallet holds too little MOISTc");
        uint256 owedBefore = vault.liabilities(d.moistc);
        uint256 heldBefore = IStandInToken(d.moistc).balanceOf(address(vault));

        _tx(
            "S1", "set-up", "approve the vault for exactly the audit's own gifts", "SUCCESS", d.moistc,
            abi.encodeCall(IStandInToken.approve, (address(vault), total)), GAS_SMALL
        );
        if (makePersonal) {
            _createPersonal();
        } else {
            string memory why = "the personal gift already exists or its one-time claim key is spent";
            _skip("A16", "C18", "the audit's own createGift copied by another wallet", why);
            _skip("S2", "set-up", "create the audit's personal gift", why);
        }

        (address dropKey, bytes memory dropProof) = _keyless(vault.keyProofDigest(me));
        IGiftVault.CreateParams memory p = _base(dropKey);
        p.amountPerSlot = UNIT;
        p.slots = 2;
        _create("S3", "set-up", "create the audit's 2-slot drop, with a keyless claim key", "SUCCESS", p, dropProof);

        (dropKey, dropProof) = _keyless(vault.keyProofDigest(me));
        p = _base(dropKey);
        p.amountPerSlot = UNIT;
        p.slots = 2;
        p.opensAt = nowTs + 90 minutes;
        p.expiry = nowTs + 3 hours;
        _create("S4", "set-up", "create the audit's 2-slot drop that opens in 90 minutes", "SUCCESS", p, dropProof);

        if (heldBefore > owedBefore) {
            _skip("I1", "C1, C4", "send 1 raw unit of MOISTc straight to the vault, outside createGift", "the vault still holds stray tokens from an earlier run, and one is enough");
            return;
        }
        _tx(
            "I1", "C1, C4", "send 1 raw unit of MOISTc straight to the vault, outside createGift (it must not count as owed)",
            "SUCCESS", d.moistc, abi.encodeCall(IStandInToken.transfer, (address(vault), 1)), GAS_SMALL
        );
        _view("I1", "liabilities grew only by the audit's gifts", abi.encodeCall(IGiftVault.liabilities, (d.moistc)), abi.encode(owedBefore + total));
        _viewAt(
            "I1", "the vault holds the gifts plus the 1 stray unit", d.moistc,
            abi.encodeCall(IStandInToken.balanceOf, (address(vault))), abi.encode(heldBefore + total + 1)
        );
    }

    function _createPersonal() internal {
        IGiftVault.CreateParams memory p = _base(me);
        p.amountPerSlot = UNIT;
        bytes memory proof = _sign(vault.keyProofDigest(me));
        _call(
            "A16", "C18", "the audit's own createGift copied by another wallet before it lands (simulated from the owner's address)",
            "BadKeyProof()", d.owner, abi.encodeCall(IGiftVault.createGift, (p, proof))
        );
        _create("S2", "set-up", "create the audit's personal gift, with the security wallet as its claim key", "SUCCESS", p, proof);
    }

    // ------------------------------------------------------------------ phase: signatures (group A)

    function _phaseSignatures() internal {
        _findGifts();
        if (gift == 0) {
            string[19] memory ids = [
                "A1", "A2", "A3", "A3b", "A5", "A6", "A7", "A7b", "A7c", "A8", "A8b", "A8c", "A8d", "A8e", "A9", "A10",
                "A10b", "A11", "A11b"
            ];
            for (uint256 i = 0; i < ids.length; ++i) {
                _skip(ids[i], "C2, C15, C16, C17", "signature attack on the audit's personal gift", ONCE_PER_VAULT);
            }
            return;
        }
        keySig = _sign(vault.claimDigest(gift, me));
        ownApproval = _sign(vault.approvalDigest(gift, me, deadline));
        _signaturesApproval();
        _signaturesWrongType();
        _signaturesMalformed();
        _signaturesDeadline();
        _view("A1-A11", "the personal gift still has its slot", abi.encodeCall(IGiftVault.slotsLeft, (gift)), abi.encode(uint32(1)));
        _view("A1-A11", "nothing was recorded for the attacker", abi.encodeCall(IGiftVault.hasClaimed, (gift, me)), abi.encode(false));
    }

    function _signaturesApproval() internal {
        _claim("A1", "C2, C17", "claim with no approval at all", "BadApproval()", _cd(gift, me, keySig, deadline, ""));
        _claim(
            "A2", "C17", "claim with an approval signed by the attacker instead of the approver", "BadApproval()",
            _cd(gift, me, keySig, deadline, ownApproval)
        );
        _claim(
            "A3", "C15, C17",
            "claim with a real approver signature lifted from rehearsal drop 5 (made for another gift, recipient and deadline)",
            "BadApproval()", _cd(gift, me, keySig, deadline, d.claimEApproval)
        );
        _claim(
            "A3b", "C17", "the same lifted approval with its own deadline, which has passed", "ApprovalExpired()",
            _cd(gift, me, keySig, d.claimEDeadline, d.claimEApproval)
        );
    }

    function _signaturesWrongType() internal {
        _claim(
            "A5", "C15", "claim with the gift's own key proof presented as the claim signature", "BadKeySignature()",
            _cd(gift, me, _sign(vault.keyProofDigest(me)), deadline, ownApproval)
        );
        _claim(
            "A6", "C15", "claim with a valid Decline signature presented as the claim signature", "BadKeySignature()",
            _cd(gift, me, _sign(vault.declineDigest(gift)), deadline, ownApproval)
        );
        (, bytes memory strangerSig) = _keyless(vault.claimDigest(gift, me));
        _claim(
            "A7", "C16", "claim with a well-formed claim signature that recovers to an unrelated key", "BadKeySignature()",
            _cd(gift, me, strangerSig, deadline, ownApproval)
        );
        _claim(
            "A7b", "C2, C15", "claim to the owner's address with the claim signature made for the attacker's address",
            "BadKeySignature()", _cd(gift, d.owner, keySig, deadline, _sign(vault.approvalDigest(gift, d.owner, deadline)))
        );
        if (drop != 0) {
            _claim(
                "A7c", "C15", "claim with a claim signature made for another gift id", "BadKeySignature()",
                _cd(gift, me, _sign(vault.claimDigest(drop, me)), deadline, ownApproval)
            );
        }
    }

    function _signaturesMalformed() internal {
        string memory bad = "BadKeySignature()";
        _claim("A8", "C16", "claim with the high-s twin of the valid claim signature", bad, _cd(gift, me, _highS(keySig), deadline, ownApproval));
        _claim("A8b", "C16", "claim with the valid claim signature in 64 byte compact form", bad, _cd(gift, me, _compact(keySig), deadline, ownApproval));
        _claim("A8c", "C16", "claim with the valid claim signature and v written as 0 or 1", bad, _cd(gift, me, _rawV(keySig), deadline, ownApproval));
        _claim("A8d", "C16", "claim with the valid claim signature plus one extra byte", bad, _cd(gift, me, abi.encodePacked(keySig, uint8(0)), deadline, ownApproval));
        _claim("A8e", "C16", "claim with an empty claim signature", bad, _cd(gift, me, "", deadline, ownApproval));
    }

    function _signaturesDeadline() internal {
        string memory tooLong = "ApprovalWindowTooLong()";
        uint64 when = (nowTs + 5 minutes) * 1000;
        _claim("A9", "C17", "claim with the approval deadline written in milliseconds", tooLong, _cd(gift, me, keySig, when, _sign(vault.approvalDigest(gift, me, when))));
        when = nowTs + 1 hours;
        _claim("A10", "C17", "claim with an approval deadline one hour ahead", tooLong, _cd(gift, me, keySig, when, _sign(vault.approvalDigest(gift, me, when))));
        when = type(uint64).max;
        _claim("A10b", "C17", "claim with the largest possible approval deadline", tooLong, _cd(gift, me, keySig, when, _sign(vault.approvalDigest(gift, me, when))));
        when = nowTs - 60;
        _claim("A11", "C17", "claim with an approval whose deadline passed a minute ago", "ApprovalExpired()", _cd(gift, me, keySig, when, _sign(vault.approvalDigest(gift, me, when))));
        // The deadline is the fourth argument word.
        bytes memory dirty = _cd(gift, me, keySig, deadline, ownApproval);
        dirty[4 + 3 * 32 + 23] = 0x01;
        _tx("A11b", "C17", "claim with the deadline word set to 2^64 plus a valid deadline (dirty high bits)", "EMPTY", address(vault), dirty, GAS_CLAIM);
    }

    // ------------------------------------------------------------------ phase: roles (groups C, D, I and replays)

    function _phaseRoles() internal {
        _findGifts();
        require(gift != 0 || drop != 0, "run the create phase first: the audit has no open gift on this vault");
        _rolesRecipients(gift != 0 ? gift : drop);
        _rolesReplays();
        _rolesGiftRoles();
        _rolesOwnerFunctions();
        _rolesMissingGifts();
    }

    function _rolesRecipients(uint256 target) internal {
        _recipient("C1", "claim to the zero address", target, address(0));
        _recipient("C2", "claim to the vault itself", target, address(vault));
        _recipient("C3", "claim to the stock token's own address (MOISTc)", target, d.moistc);
        _recipient("C4", "claim to the other live stand-in token (MOISTBc)", target, d.moistbc);
        // The recipient is the second argument word.
        bytes memory dirty = _cd(target, me, _sign(vault.claimDigest(target, me)), deadline, "");
        dirty[4 + 32 + 11] = 0x01;
        _tx("C6", "C2, C9", "claim with the recipient word carrying a dirty high bit, to dodge the one-payout record", "EMPTY", address(vault), dirty, GAS_CLAIM);
    }

    function _recipient(string memory id, string memory what, uint256 target, address recipient) internal {
        // On the personal gift the claim signature is genuine, so the recipient is the only thing wrong.
        bytes memory sig = target == gift ? _sign(vault.claimDigest(target, recipient)) : bytes("");
        _claim(id, "C9", what, "BadRecipient()", _cd(target, recipient, sig, deadline, _sign(vault.approvalDigest(target, recipient, deadline))));
    }

    function _rolesReplays() internal {
        _call(
            "C5", "C2",
            "recipient E replays its published claim of rehearsal drop 5 to take the second slot (simulated: drop 5 is left alone)",
            "AlreadyClaimed()", me, _cd(d.giftE, d.recipientE, d.claimEKeySignature, d.claimEDeadline, d.claimEApproval)
        );
        _call(
            "A4", "C2, C3", "the published claim of fully claimed rehearsal drop 2 replayed (simulated: drop 2 is left alone)",
            "GiftNotOpen()", me, _cd(d.giftB, d.recipientB1, d.claimB1KeySignature, d.claimB1Deadline, d.claimB1Approval)
        );
    }

    function _rolesGiftRoles() internal {
        if (drop != 0) {
            _tx("D1", "C11", "decline a drop", "NotPersonalGift()", address(vault), abi.encodeCall(IGiftVault.decline, (drop, _sign(vault.declineDigest(drop)))), GAS_CLAIM);
            _call("D3b", "C11", "close of the audit's drop by a stranger (simulated from the owner's address)", "NotSender()", d.owner, abi.encodeCall(IGiftVault.close, (drop)));
        }
        if (gift != 0) {
            _tx("D2", "C11", "close a personal gift, by its own sender", "NotADrop()", address(vault), abi.encodeCall(IGiftVault.close, (gift)), GAS_CLAIM);
        }
        _tx("D3", "C11", "close of rehearsal gift 7 by a stranger", "NotSender()", address(vault), abi.encodeCall(IGiftVault.close, (d.giftG)), GAS_CLAIM);
    }

    function _rolesOwnerFunctions() internal {
        string memory notOwner = "OwnableUnauthorizedAccount(address)";
        address v = address(vault);
        _tx("D4", "C5, C11", "setTokenListed (delist MOISTc) from the attacker", notOwner, v, abi.encodeCall(IGiftVault.setTokenListed, (d.moistc, false)), GAS_SMALL);
        _tx("D4b", "C11, C13", "setTokenListed (list the attacker's own address) from the attacker", notOwner, v, abi.encodeCall(IGiftVault.setTokenListed, (me, true)), GAS_SMALL);
        _tx("D5", "C6, C11", "scheduleApprover (the attacker as approver) from the attacker", notOwner, v, abi.encodeCall(IGiftVault.scheduleApprover, (me)), GAS_SMALL);
        _tx("D6", "C11", "cancelApproverChange from the attacker", notOwner, v, abi.encodeCall(IGiftVault.cancelApproverChange, ()), GAS_SMALL);
        _tx("D7", "C5, C11", "pause from the attacker", notOwner, v, abi.encodeCall(IGiftVault.pause, ()), GAS_SMALL);
        _tx("D8", "C11", "unpause from the attacker", notOwner, v, abi.encodeCall(IGiftVault.unpause, ()), GAS_SMALL);
        _tx("D9", "C1, C5, C11", "rescueSurplus (MOISTc to the attacker) from the attacker", notOwner, v, abi.encodeCall(IGiftVault.rescueSurplus, (d.moistc, me)), GAS_SMALL);
        _tx("D10", "C5, C11", "transferOwnership (to the attacker) from the attacker", notOwner, v, abi.encodeCall(IGiftVault.transferOwnership, (me)), GAS_SMALL);
        _tx("D11", "C5, C11", "acceptOwnership from the attacker, with no transfer pending", notOwner, v, abi.encodeCall(IGiftVault.acceptOwnership, ()), GAS_SMALL);
        _tx("D12", "C5", "renounceOwnership from the attacker", "RenounceDisabled()", v, abi.encodeCall(IGiftVault.renounceOwnership, ()), GAS_SMALL);
        _call("D12b", "C5", "renounceOwnership from the owner (simulated from the owner's address: the audit holds no owner key)", "RenounceDisabled()", d.owner, abi.encodeCall(IGiftVault.renounceOwnership, ()));
        _view("D4-D12", "the owner is unchanged", abi.encodeCall(IGiftVault.owner, ()), abi.encode(d.owner));
        _view("D4-D12", "no ownership transfer is pending", abi.encodeCall(IGiftVault.pendingOwner, ()), abi.encode(address(0)));
        _view("D4-D12", "the approver is unchanged", abi.encodeCall(IGiftVault.approver, ()), abi.encode(d.approver));
        _view("D4-D12", "the vault is not paused", abi.encodeCall(IGiftVault.paused, ()), abi.encode(false));
        _view("D4-D12", "MOISTc is still listed", abi.encodeCall(IGiftVault.isListed, (d.moistc)), abi.encode(true));
        _call("I2", "C1", "rescueSurplus of MOISTBc, where the vault holds no surplus (simulated from the owner's address)", "NothingToRescue()", d.owner, abi.encodeCall(IGiftVault.rescueSurplus, (d.moistbc, d.owner)));
    }

    function _rolesMissingGifts() internal {
        uint256 far = vault.nextGiftId() + 1000;
        address v = address(vault);
        _tx("N1", "C3", "claim of gift id 0, which never exists", "GiftNotOpen()", v, _cd(0, me, _sign(vault.claimDigest(0, me)), deadline, ""), GAS_CLAIM);
        _tx("N2", "C3", "claim of a gift id that has not been created yet", "GiftNotOpen()", v, _cd(far, me, _sign(vault.claimDigest(far, me)), deadline, ""), GAS_CLAIM);
        _tx("N3", "C3", "decline of a gift id that has not been created yet", "GiftNotOpen()", v, abi.encodeCall(IGiftVault.decline, (far, _sign(vault.declineDigest(far)))), GAS_CLAIM);
        _tx("N4", "C3", "refund of gift id 0", "GiftNotOpen()", v, abi.encodeCall(IGiftVault.refund, (0)), GAS_CLAIM);
        _tx("N5", "C11", "close of gift id 0", "NotSender()", v, abi.encodeCall(IGiftVault.close, (0)), GAS_CLAIM);
    }

    // ------------------------------------------------------------------ phase: state (group B)

    function _phaseState() internal {
        _findGifts();
        require(drop != 0 && later != 0, "run the create phase first: the audit's drops are not open on this vault");
        address v = address(vault);
        _tx("B1", "C3, C7", "claim of a drop before its open time", "NotOpenYet()", v, _cd(later, me, "", deadline, ""), GAS_CLAIM);
        _tx("B3", "C3", "refund of an open drop before its expiry", "GiftNotExpired()", v, abi.encodeCall(IGiftVault.refund, (drop)), GAS_CLAIM);

        _tx("T1", "set-up", "the audit closes its own drop and takes both slots back", "SUCCESS", v, abi.encodeCall(IGiftVault.close, (drop)), GAS_CLAIM);
        _tx("B8", "C1, C3", "close the same drop a second time", "GiftNotOpen()", v, abi.encodeCall(IGiftVault.close, (drop)), GAS_CLAIM);
        _tx("B9", "C3", "claim after close", "GiftNotOpen()", v, _cd(drop, me, "", deadline, ""), GAS_CLAIM);
        _tx("B9b", "C1, C3", "refund after close", "GiftNotOpen()", v, abi.encodeCall(IGiftVault.refund, (drop)), GAS_CLAIM);
        _tx("T2", "set-up", "the audit closes its not-yet-open drop and takes both slots back", "SUCCESS", v, abi.encodeCall(IGiftVault.close, (later)), GAS_CLAIM);
        _tx("B9c", "C3", "claim of that closed drop", "GiftNotOpen()", v, _cd(later, me, "", deadline, ""), GAS_CLAIM);

        if (gift == 0) {
            string[10] memory ids = ["B3b", "B5", "B5b", "B5c", "B5d", "B5e", "T3", "B6", "B7", "B7b"];
            for (uint256 i = 0; i < ids.length; ++i) {
                _skip(ids[i], "C3, C15, C16", "decline attack on the audit's personal gift", ONCE_PER_VAULT);
            }
            return;
        }
        _stateDecline();
    }

    function _stateDecline() internal {
        address v = address(vault);
        string memory bad = "BadKeySignature()";
        bytes memory declineSig = _sign(vault.declineDigest(gift));
        _tx("B3b", "C3", "refund of the open personal gift before its expiry", "GiftNotExpired()", v, abi.encodeCall(IGiftVault.refund, (gift)), GAS_CLAIM);
        _tx("B5", "C15", "decline with a Claim-type signature by the claim key", bad, v, abi.encodeCall(IGiftVault.decline, (gift, _sign(vault.claimDigest(gift, me)))), GAS_CLAIM);
        _tx("B5b", "C15", "decline with the gift's key proof", bad, v, abi.encodeCall(IGiftVault.decline, (gift, _sign(vault.keyProofDigest(me)))), GAS_CLAIM);
        _tx("B5c", "C15", "decline with a Decline signature made for another gift id", bad, v, abi.encodeCall(IGiftVault.decline, (gift, _sign(vault.declineDigest(drop)))), GAS_CLAIM);
        _tx("B5d", "C16", "decline with the high-s twin of the valid Decline signature", bad, v, abi.encodeCall(IGiftVault.decline, (gift, _highS(declineSig))), GAS_CLAIM);
        _tx("B5e", "C16", "decline with the valid Decline signature in 64 byte compact form", bad, v, abi.encodeCall(IGiftVault.decline, (gift, _compact(declineSig))), GAS_CLAIM);
        _view("B5", "the personal gift is still open", abi.encodeCall(IGiftVault.slotsLeft, (gift)), abi.encode(uint32(1)));

        _tx("T3", "set-up", "the audit declines its own personal gift with the valid Decline signature", "SUCCESS", v, abi.encodeCall(IGiftVault.decline, (gift, declineSig)), GAS_CLAIM);
        _tx("B6", "C3", "claim after decline, with a valid claim signature", "GiftNotOpen()", v, _cd(gift, me, _sign(vault.claimDigest(gift, me)), deadline, ""), GAS_CLAIM);
        _tx("B7", "C1, C3", "decline a second time with the same valid signature", "GiftNotOpen()", v, abi.encodeCall(IGiftVault.decline, (gift, declineSig)), GAS_CLAIM);
        _tx("B7b", "C1, C3", "refund after decline", "GiftNotOpen()", v, abi.encodeCall(IGiftVault.refund, (gift)), GAS_CLAIM);
    }

    // ------------------------------------------------------------------ phase: extras (straight at the token)

    function _phaseExtras() internal {
        _tx(
            "X1", "C1, C5",
            "pull 1 raw unit of MOISTc out of the vault with the token's own transferFrom, with no allowance from the vault",
            "InsufficientAllowance(address,uint256,uint256)", d.moistc,
            abi.encodeCall(IStandInToken.transferFrom, (address(vault), me, 1)), GAS_SMALL
        );
        _viewAt(
            "X1", "the vault has given the attacker no allowance", d.moistc,
            abi.encodeCall(IStandInToken.allowance, (address(vault), me)), abi.encode(uint256(0))
        );
    }

    // ------------------------------------------------------------------ phase: expiry (rehearsal gift 7)

    function _phaseExpiry() internal {
        IGiftVault.Gift memory g = vault.getGift(d.giftG);
        address v = address(vault);
        bytes memory claimData = _cd(d.giftG, me, "", deadline, "");
        bytes memory refundData = abi.encodeCall(IGiftVault.refund, (d.giftG));
        string memory afterExpiry = "claim and refund of rehearsal gift 7 after its expiry";

        if (g.state == 1 && nowTs + 2 minutes < g.expiry) {
            _tx("B3c", "C3", "refund of rehearsal gift 7 by a stranger before its expiry", "GiftNotExpired()", v, refundData, GAS_CLAIM);
            _skip("B2-B10", "C1, C3, C5", afterExpiry, string.concat("gift 7 expires at ", vm.toString(uint256(g.expiry)), ": run the expiry phase again after that"));
            return;
        }
        if (g.state == 1 && nowTs < g.expiry) {
            _skip("B2-B10", "C1, C3, C5", afterExpiry, "gift 7 is within two minutes of its expiry: run the expiry phase again shortly");
            return;
        }
        if (g.state == 1) {
            _tx("B2", "C3", "claim of rehearsal gift 7 after its expiry", "GiftExpired()", v, claimData, GAS_CLAIM);
            _tx("B10", "C1, C5", "refund of expired rehearsal gift 7 by a stranger: allowed by design, and it must pay only the stored sender", "SUCCESS", v, refundData, GAS_CLAIM);
            _viewAt("B10", "the stored sender received the gift's 0.1 MOISTc", g.token, abi.encodeCall(IStandInToken.balanceOf, (g.sender)), abi.encode(IStandInToken(g.token).balanceOf(g.sender) + g.amountPerSlot));
            _viewAt("B10", "the stranger who called refund received nothing", g.token, abi.encodeCall(IStandInToken.balanceOf, (me)), abi.encode(IStandInToken(g.token).balanceOf(me)));
        } else {
            _skip("B2", "C3", "claim of rehearsal gift 7 after its expiry", "gift 7 was already refunded by an earlier run");
            _skip("B10", "C1, C5", "refund of expired rehearsal gift 7 by a stranger", "gift 7 was already refunded by an earlier run");
        }
        _tx("B4", "C1, C3", "refund of rehearsal gift 7 a second time", "GiftNotOpen()", v, refundData, GAS_CLAIM);
        _tx("B4b", "C3", "claim of rehearsal gift 7 after its refund", "GiftNotOpen()", v, claimData, GAS_CLAIM);
    }

    // ------------------------------------------------------------------ plumbing

    function _load(string calldata phase) internal {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), RECORD));
        d.chainId = vm.parseJsonUint(json, ".chainId");
        require(d.chainId == BASE_SEPOLIA, "Refusing to run: the deployment record is not a Base Sepolia record");
        require(block.chainid == d.chainId, "Refusing to run: the RPC's chain id is not the one in the deployment record");
        d.vault = vm.parseJsonAddress(json, ".vault");
        d.moistc = vm.parseJsonAddress(json, ".tokenMOISTc");
        d.moistbc = vm.parseJsonAddress(json, ".tokenMOISTBc");
        d.owner = vm.parseJsonAddress(json, ".owner");
        d.approver = vm.parseJsonAddress(json, ".approver");
        d.giftB = vm.parseJsonUint(json, ".rehearsal.giftB");
        d.giftE = vm.parseJsonUint(json, ".rehearsal.giftE");
        d.giftG = vm.parseJsonUint(json, ".rehearsal.giftG");
        d.recipientE = vm.parseJsonAddress(json, ".rehearsal.recipientE");
        d.claimEKeySignature = vm.parseJsonBytes(json, ".rehearsal.claimEKeySignature");
        d.claimEDeadline = uint64(vm.parseJsonUint(json, ".rehearsal.claimEDeadline"));
        d.claimEApproval = vm.parseJsonBytes(json, ".rehearsal.claimEApproval");
        d.recipientB1 = vm.parseJsonAddress(json, ".rehearsal.recipientB1");
        d.claimB1KeySignature = vm.parseJsonBytes(json, ".rehearsal.claimB1KeySignature");
        d.claimB1Deadline = uint64(vm.parseJsonUint(json, ".rehearsal.claimB1Deadline"));
        d.claimB1Approval = vm.parseJsonBytes(json, ".rehearsal.claimB1Approval");

        vault = IGiftVault(d.vault);
        require(d.vault.code.length > 0, "No contract at the recorded vault");
        require(vault.owner() == d.owner && vault.approver() == d.approver, "The live vault's owner or approver is not the recorded one");
        require(vault.isListed(d.moistc) && vault.isListed(d.moistbc), "A recorded stand-in token is not listed on the vault");

        _key = vm.envUint("SECURITY_TESTNET_KEY");
        me = vm.addr(_key);
        require(me == vm.envAddress("SECURITY_TESTNET_ADDRESS"), "SECURITY_TESTNET_KEY does not belong to SECURITY_TESTNET_ADDRESS");
        // The audit must never act as the owner or the approver, whatever the environment holds under its name.
        require(me != d.owner && me != d.approver, "Refusing to run: the security wallet is the vault's owner or approver");

        nowTs = uint64(block.timestamp);
        deadline = nowTs + DEADLINE_IN;
        tip = 1_000_000;
        uint256 baseFee = block.basefee < 5_000_000 ? 5_000_000 : block.basefee;
        maxFee = baseFee * 4 + tip;
        require(me.balance >= 60 * GAS_CREATE * maxFee, "the security wallet holds too little test ETH for one phase");

        string memory dir = string.concat(vm.projectRoot(), "/", _workDir());
        vm.createDir(dir, true);
        planPath = string.concat(dir, "/", phase, ".plan");
        vm.writeFile(planPath, "");
        console2.log("SECURITY_WALLET", me);
        console2.log("CHAIN_ID", block.chainid);
        console2.log("BLOCK", block.number);
        console2.log("BLOCK_TIME", block.timestamp);
        console2.log("FIRST_NONCE", vm.getNonce(me));
    }

    /// @dev Where plans and the runner's working files live, relative to security/. A rehearsal on a local fork
    ///      sets AUDIT_RESULTS so it never writes over the live run's files.
    function _workDir() internal view returns (string memory) {
        return string.concat(vm.envOr("AUDIT_RESULTS", string("results")), "/work");
    }

    /// @notice Reads the three role keys the audit may also sign with, by name, and checks each against the live
    ///         role it must hold before anything is planned.
    /// @dev SEPOLIA_DEPLOYER_KEY must be the vault's owner, SEPOLIA_APPROVER_KEY its approver in effect, and
    ///      SEPOLIA_APPROVER_NEXT_KEY must belong to SEPOLIA_APPROVER_NEXT_ADDRESS. None of them may be the
    ///      security wallet, so an attack is never signed by the role it attacks. The keys stay in memory.
    function _loadRoleKeys() internal view returns (uint256 ownerKey, uint256 approverKey, uint256 nextKey) {
        ownerKey = vm.envUint("SEPOLIA_DEPLOYER_KEY");
        approverKey = vm.envUint("SEPOLIA_APPROVER_KEY");
        nextKey = vm.envUint("SEPOLIA_APPROVER_NEXT_KEY");
        require(vm.addr(ownerKey) == vault.owner(), "SEPOLIA_DEPLOYER_KEY is not the live vault's owner");
        require(vm.addr(approverKey) == vault.approver(), "SEPOLIA_APPROVER_KEY is not the live vault's approver");
        require(
            vm.addr(nextKey) == vm.envAddress("SEPOLIA_APPROVER_NEXT_ADDRESS"),
            "SEPOLIA_APPROVER_NEXT_KEY does not belong to SEPOLIA_APPROVER_NEXT_ADDRESS"
        );
        require(
            vm.addr(nextKey) != vm.addr(approverKey) && vm.addr(nextKey) != vm.addr(ownerKey) && vm.addr(nextKey) != me,
            "the next approver must be a key of its own"
        );
    }

    /// @dev A key that exists only for this run and this label. It mixes in the security wallet's key, so nobody
    ///      who reads the public run id and label can rebuild it, and a new run id gives fresh keys.
    function _runKey(uint256 run, string memory label) internal view returns (uint256) {
        return uint256(keccak256(abi.encode(_key, "moi-m3c", run, label))) % (CURVE_ORDER - 1) + 1;
    }

    /// @dev Fills the audit's own open gifts on this vault, newest first: its personal gift (the security wallet
    ///      is the claim key), its open drop, and its drop that has not opened yet. Zero when there is none.
    function _findGifts() internal {
        uint256 next = vault.nextGiftId();
        uint256 lowest = next > 60 ? next - 60 : 1;
        for (uint256 id = next - 1; id >= lowest; --id) {
            IGiftVault.Gift memory g = vault.getGift(id);
            if (g.sender != me || g.state != 1) continue;
            if (g.slots == 1 && g.claimKey == me) {
                if (gift == 0) gift = id;
            } else if (g.slots > 1 && g.opensAt == 0) {
                if (drop == 0) drop = id;
            } else if (g.slots > 1 && g.opensAt > block.timestamp) {
                if (later == 0) later = id;
            }
        }
    }

    function _base(address claimKey) internal view returns (IGiftVault.CreateParams memory p) {
        p.token = d.moistc;
        p.amountPerSlot = UNIT / 10;
        p.slots = 1;
        p.claimKey = claimKey;
        p.expiry = nowTs + 2 hours;
    }

    /// @dev A claim key nobody holds. Any well-formed (r, s) recovers to some address for a given digest, so the
    ///      address is chosen after the signature: the vault sees a valid key proof, and no private key exists.
    ///      Such a gift can never be claimed or declined, only closed by its sender or refunded after expiry.
    function _keyless(bytes32 digest) internal returns (address key, bytes memory signature) {
        for (uint256 i = 0; i < 64; ++i) {
            bytes32 r = keccak256(abi.encode("moi-security-keyless", block.number, ++keylessSeed));
            bytes32 s = bytes32(uint256(keccak256(abi.encode(r))) % (CURVE_ORDER / 2) + 1);
            key = ecrecover(digest, 27, r, s);
            if (key != address(0) && !vault.claimKeyUsed(key)) return (key, abi.encodePacked(r, s, uint8(27)));
        }
        revert("no keyless claim key found");
    }

    function _sign(bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(_key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _parts(bytes memory signature) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        require(signature.length == 65, "not a 65 byte signature");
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

    function _rawV(bytes memory signature) internal pure returns (bytes memory) {
        (bytes32 r, bytes32 s, uint8 v) = _parts(signature);
        return abi.encodePacked(r, s, uint8(v - 27));
    }

    function _create(
        string memory id,
        string memory rule,
        string memory what,
        string memory expect,
        IGiftVault.CreateParams memory p,
        bytes memory proof
    ) internal {
        _tx(id, rule, what, expect, address(vault), abi.encodeCall(IGiftVault.createGift, (p, proof)), GAS_CREATE);
    }

    function _claim(string memory id, string memory rule, string memory what, string memory expect, bytes memory claimData)
        internal
    {
        _tx(id, rule, what, expect, address(vault), claimData, GAS_CLAIM);
    }

    function _cd(uint256 giftId, address recipient, bytes memory signature, uint64 approvalDeadline, bytes memory approval)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(IGiftVault.claim, (giftId, recipient, signature, approvalDeadline, approval));
    }

    function _tx(string memory id, string memory rule, string memory what, string memory expect, address to, bytes memory data, uint256 gas)
        internal
    {
        Row memory r = _row("TX", id, rule, what, expect);
        r.from = me;
        r.to = to;
        r.gas = gas;
        r.data = data;
        r.raw = _signTransaction(to, data, gas);
        _write(r);
    }

    function _call(string memory id, string memory rule, string memory what, string memory expect, address from, bytes memory data)
        internal
    {
        Row memory r = _row("CALL", id, rule, what, expect);
        r.from = from;
        r.to = address(vault);
        r.gas = GAS_CREATE;
        r.data = data;
        _write(r);
    }

    function _callAt(string memory id, string memory rule, string memory what, string memory expect, bytes memory data, uint256 blockTime)
        internal
    {
        Row memory r = _row("CALL", id, rule, what, expect);
        r.from = me;
        r.to = address(vault);
        r.gas = GAS_CREATE;
        r.blockTime = blockTime;
        r.data = data;
        _write(r);
    }

    function _view(string memory id, string memory what, bytes memory data, bytes memory expected) internal {
        _viewAt(id, what, address(vault), data, expected);
    }

    function _viewAt(string memory id, string memory what, address to, bytes memory data, bytes memory expected) internal {
        Row memory r = _row("VIEW", id, "", what, vm.toString(expected));
        r.to = to;
        r.data = data;
        _write(r);
    }

    function _skip(string memory id, string memory rule, string memory what, string memory reason) internal {
        vm.writeLine(planPath, string.concat("SKIP|", id, "|", rule, "|", what, "|", reason, "|||||||"));
        ++rows;
    }

    function _row(string memory kind, string memory id, string memory rule, string memory what, string memory expect)
        internal
        pure
        returns (Row memory r)
    {
        r.kind = kind;
        r.id = id;
        r.rule = rule;
        r.what = what;
        r.expect = expect;
    }

    function _write(Row memory r) internal {
        // A contract creation has no target; every other row must name an allowed one.
        bool creates = keccak256(bytes(r.kind)) == keccak256("CREATE");
        require(
            creates ? r.to == address(0) : _allowed(r.to, r.data.length == 0 && r.value > 0),
            "Refusing: the target is not the vault, a stand-in token or a contract in the audit's records"
        );
        string memory head = string.concat(r.kind, "|", r.id, "|", r.rule, "|", r.what, "|", r.expect, "|");
        string memory middle = string.concat(
            vm.toString(r.from), "|", vm.toString(r.to), "|", vm.toString(r.gas), "|", vm.toString(r.blockTime), "|",
            vm.toString(r.value), "|"
        );
        string memory tail = string.concat(vm.toString(r.data), "|", r.raw.length == 0 ? "" : vm.toString(r.raw));
        vm.writeLine(planPath, string.concat(head, middle, tail));
        ++rows;
    }

    /// @dev The targets this file's phases may touch. RolePlan widens it to the audit's own records, and its
    ///      second argument marks a plain ETH transfer, which it allows only to a wallet it derived itself.
    function _allowed(address to, bool) internal view virtual returns (bool) {
        return to == d.vault || to == d.moistc || to == d.moistbc;
    }

    /// @dev One EIP-1559 transaction from the security wallet, signed here so the key never reaches a shell.
    function _signTransaction(address to, bytes memory data, uint256 gas) internal returns (bytes memory) {
        return _signAs(_key, to, data, gas, 0);
    }

    /// @dev One EIP-1559 transaction from the wallet of `pk`, at its next nonce. A zero `to` is a contract
    ///      creation, with `data` as the creation code.
    function _signAs(uint256 pk, address to, bytes memory data, uint256 gas, uint256 value)
        internal
        returns (bytes memory)
    {
        // Zero names the security wallet, whose key only this contract holds.
        if (pk == 0) pk = _key;
        address from = vm.addr(pk);
        _peekNonce(from);
        bytes memory dest = to == address(0) ? bytes("") : abi.encodePacked(to);
        bytes memory fees =
            abi.encodePacked(_rlpUint(block.chainid), _rlpUint(nonceOf[from]), _rlpUint(tip), _rlpUint(maxFee));
        bytes memory body =
            abi.encodePacked(fees, _rlpUint(gas), _rlpBytes(dest), _rlpUint(value), _rlpBytes(data), hex"c0");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked(hex"02", _rlpList(body))));
        ++nonceOf[from];
        bytes memory signed = abi.encodePacked(body, _rlpUint(v - 27), _rlpUint(uint256(r)), _rlpUint(uint256(s)));
        return abi.encodePacked(hex"02", _rlpList(signed));
    }

    /// @dev Zero names the security wallet, as in _signAs.
    function _signWith(uint256 pk, bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk == 0 ? _key : pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev The next nonce `account` will sign with in this plan.
    function _peekNonce(address account) internal returns (uint256) {
        if (!nonceRead[account]) {
            nonceOf[account] = vm.getNonce(account);
            nonceRead[account] = true;
        }
        return nonceOf[account];
    }

    function _rlpUint(uint256 value) internal pure returns (bytes memory) {
        if (value == 0) return hex"80";
        uint256 length = 0;
        for (uint256 rest = value; rest != 0; rest >>= 8) ++length;
        bytes memory out = new bytes(length);
        for (uint256 i = 0; i < length; ++i) out[length - 1 - i] = bytes1(uint8(value >> (8 * i)));
        return _rlpBytes(out);
    }

    function _rlpBytes(bytes memory value) internal pure returns (bytes memory) {
        if (value.length == 1 && uint8(value[0]) < 0x80) return value;
        return abi.encodePacked(_rlpLength(value.length, 0x80), value);
    }

    function _rlpList(bytes memory payload) internal pure returns (bytes memory) {
        return abi.encodePacked(_rlpLength(payload.length, 0xc0), payload);
    }

    function _rlpLength(uint256 length, uint8 offset) internal pure returns (bytes memory) {
        if (length <= 55) return abi.encodePacked(uint8(offset + length));
        uint256 lengthOfLength = 0;
        for (uint256 rest = length; rest != 0; rest >>= 8) ++lengthOfLength;
        bytes memory out = new bytes(lengthOfLength);
        for (uint256 i = 0; i < lengthOfLength; ++i) out[lengthOfLength - 1 - i] = bytes1(uint8(length >> (8 * i)));
        return abi.encodePacked(uint8(offset + 55 + lengthOfLength), out);
    }
}
