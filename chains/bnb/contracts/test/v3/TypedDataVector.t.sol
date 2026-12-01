// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Writes test/vectors/v3-bnb.json, the fixed typed-data cases Moi's server and site must reproduce for the BNB
// version 3 vault (V3-C12: one set of type definitions, proven by shared vectors). The vault sits at a fixed CREATE
// address on chain id 56. Every hash is rebuilt here from the type strings, independently of the vault, and must
// equal the vault's own view for it. Each digest is signed by the fixed test key of the role that signs it in
// production (payer, claim key, approver); a key is keccak256 of its label in the file and must never hold funds.
// The approval is signed for the vault's approvalEpoch() after three stops and the two approver changes that lifted
// the first two, so it is 5, not zero.
// A separate check outside this suite recomputes every value in the file with viem, from the file's own inputs, and
// compares Permit2's domain separator with real Permit2 on BNB Chain in one read-only call.
// Does NOT cover: the vault accepting these signatures inside buyAndGift, claim or decline (the unit and fork suites
// do), real Permit2 checking its digest (the fork suite and the live simulation do), other chain ids or vault
// addresses, or the TypeScript tests that read the file.

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {BStockGiftVault} from "../../src/BStockGiftVault.sol";

contract TypedDataVectorTest is Test {
    struct Vector {
        address vault;
        bytes32 moiDomainSeparator;
        bytes32 permit2DomainSeparator;
        GiftEscrow.GiftTerms t;
        bytes note;
        bytes routerCallData;
        BStockGiftVault.Buy b;
        uint256 permitNonce;
        uint256 giftId;
        address recipient;
        uint64 approvalDeadline;
        uint64 approvalEpoch;
        bytes32 noteHash;
        bytes32 termsHash;
        bytes32 route;
        bytes32 witness;
        bytes32 permit2Digest;
        bytes32 serverOkDigest;
        bytes32 keyProofDigest;
        bytes32 claimDigest;
        bytes32 declineDigest;
        bytes32 approvalDigest;
        bytes permit2Signature;
        bytes serverOkSignature;
        bytes keyProofSignature;
        bytes claimSignature;
        bytes declineSignature;
        bytes approvalSignature;
        bytes payment;
    }

    string internal constant VECTOR_PATH = "./test/vectors/v3-bnb.json";
    string internal constant PAYER_LABEL = "moi v3 bnb vector payer";
    string internal constant CLAIM_KEY_LABEL = "moi v3 bnb vector claim key";
    string internal constant APPROVER_LABEL = "moi v3 bnb vector approver";
    string internal constant NOTE_TEXT = unicode"Happy birthday! வாழ்த்துகள்";

    address internal constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant NVDAB = 0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436;
    address internal constant AAPLB = 0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A;
    bytes4 internal constant TRADE_SELECTOR = 0xad43f73d;
    /// @dev The pin the mainnet vault is deployed with. It is in no hash here, so the vector does not depend on it.
    bytes32 internal constant BSTOCK_PROXY_CODEHASH =
        0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9;

    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    /// @dev Permit2's domain has no version field.
    bytes32 internal constant PERMIT2_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,uint256 chainId,address verifyingContract)");
    string internal constant WITNESS_TYPE_STRING =
        "MoiBuy witness)MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)TokenPermissions(address token,uint256 amount)";

    /// @dev 15 Nov 2026, the unit suite's clock.
    uint256 internal constant START = 1_794_700_000;
    /// @dev 30 June 2027 23:59:59 UTC.
    uint64 internal constant SERVICE_END = 1_814_399_999;

    uint256 internal payerPk = uint256(keccak256(bytes(PAYER_LABEL)));
    uint256 internal claimKeyPk = uint256(keccak256(bytes(CLAIM_KEY_LABEL)));
    uint256 internal approverPk = uint256(keccak256(bytes(APPROVER_LABEL)));

    function test_writesV3BnbVectorMatchingVault() public {
        Vector memory v;
        _deploy(v);
        _inputs(v);
        _hashPurchase(v);
        _hashClaimSide(v);
        _signAll(v);
        vm.writeFile(VECTOR_PATH, _json(v));
        _readBack(v);
    }

    function _deploy(Vector memory v) internal {
        vm.chainId(56);
        vm.warp(START);
        address deployer = makeAddr("moi v3 bnb vector deployer");
        vm.prank(deployer);
        BStockGiftVault vault = new BStockGiftVault(
            makeAddr("moi v3 bnb vector owner"),
            vm.addr(approverPk),
            SERVICE_END,
            BSTOCK_PROXY_CODEHASH,
            new address[](0)
        );
        assertEq(address(vault), vm.computeCreateAddress(deployer, 0));
        v.vault = address(vault);
        _stopThreeTimes(vault, makeAddr("moi v3 bnb vector owner"));
        v.approvalEpoch = vault.approvalEpoch();
        assertEq(v.approvalEpoch, 5, "three stops and the two changes that lifted a stop each moved the epoch");

        v.moiDomainSeparator =
            keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("Moi"), keccak256("3"), uint256(56), v.vault));
        (, string memory name, string memory version, uint256 chainId, address verifyingContract,,) =
            vault.eip712Domain();
        assertEq(name, "Moi");
        assertEq(version, "3");
        assertEq(chainId, 56);
        assertEq(verifyingContract, v.vault);
        v.permit2DomainSeparator =
            keccak256(abi.encode(PERMIT2_DOMAIN_TYPEHASH, keccak256("Permit2"), uint256(56), PERMIT2));
    }

    /// @dev Not zero, so an encoder that always signs epoch zero fails against this vector. Each stop after the first
    ///      needs a change scheduled after the one before to have lifted it, a full APPROVER_DELAY later (V3-C80),
    ///      and each such change starts a new epoch too, so the three stops leave the epoch at 5. The clock goes back
    ///      to START afterwards, so every other value is as before.
    function _stopThreeTimes(BStockGiftVault vault, address owner) internal {
        address approver = vault.approver();
        for (uint256 i = 0; i < 3; ++i) {
            if (i != 0) {
                vm.prank(owner);
                vault.scheduleApprover(approver);
                vm.warp(block.timestamp + vault.APPROVER_DELAY());
            }
            vm.prank(owner);
            vault.stopApprover();
        }
        vm.warp(START);
    }

    /// @dev Every field is non-zero and every number is odd-sized, so a swapped field or a lost digit changes a hash.
    function _inputs(Vector memory v) internal {
        v.t = GiftEscrow.GiftTerms({
            token: NVDAB,
            slots: 3,
            opensAt: uint64(START + 1 hours),
            expiry: uint64(START + 7 days),
            gateToken: AAPLB,
            gateMin: 1_234_567_890_123,
            claimKey: vm.addr(claimKeyPk)
        });
        v.note = bytes(NOTE_TEXT);
        v.routerCallData = abi.encodeWithSelector(
            TRADE_SELECTOR, USDT, NVDAB, uint256(10e18), uint256(61_234_567_890_123_456), START + 20 minutes
        );
        v.b = BStockGiftVault.Buy({
            payer: vm.addr(payerPk),
            amountIn: 10e18,
            minStockOut: 61_234_567_890_123_456,
            deadline: uint64(START + 5 minutes)
        });
        // Above 2^53, so a client that parses it as a JavaScript number gets a different digest.
        v.permitNonce = uint256(keccak256("moi v3 bnb vector permit2 nonce"));
        v.giftId = 7;
        v.recipient = makeAddr("moi v3 bnb vector recipient");
        v.approvalDeadline = uint64(START + 10 minutes);
    }

    function _hashPurchase(Vector memory v) internal view {
        BStockGiftVault vault = BStockGiftVault(payable(v.vault));
        v.noteHash = keccak256(v.note);
        v.termsHash = keccak256(
            abi.encode(
                keccak256(
                    "GiftTerms(address token,uint32 slots,uint64 opensAt,uint64 expiry,address gateToken,uint256 gateMin,bytes32 noteHash,address claimKey)"
                ),
                v.t.token,
                v.t.slots,
                v.t.opensAt,
                v.t.expiry,
                v.t.gateToken,
                v.t.gateMin,
                v.noteHash,
                v.t.claimKey
            )
        );
        assertEq(vault.termsHash(v.t, v.note), v.termsHash, "termsHash");
        v.route = keccak256(v.routerCallData);

        bytes32 moiBuyTypehash = keccak256("MoiBuy(bytes32 terms,uint256 minStockOut,bytes32 route,uint64 deadline)");
        assertEq(vault.MOI_BUY_TYPEHASH(), moiBuyTypehash, "MoiBuy type");
        assertEq(vault.WITNESS_TYPE_STRING(), WITNESS_TYPE_STRING, "witness type string");
        v.witness = keccak256(abi.encode(moiBuyTypehash, v.termsHash, v.b.minStockOut, v.route, v.b.deadline));

        bytes32 permitTypehash = keccak256(
            abi.encodePacked(
                "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,",
                WITNESS_TYPE_STRING
            )
        );
        bytes32 permitted =
            keccak256(abi.encode(keccak256("TokenPermissions(address token,uint256 amount)"), USDT, v.b.amountIn));
        bytes32 permitStruct =
            keccak256(abi.encode(permitTypehash, permitted, v.vault, v.permitNonce, uint256(v.b.deadline), v.witness));
        v.permit2Digest = _digest(v.permit2DomainSeparator, permitStruct);

        bytes32 serverOkStruct = keccak256(
            abi.encode(
                keccak256(
                    "ServerOk(address sender,bytes32 terms,uint256 amountIn,uint256 minStockOut,bytes32 route,uint64 deadline)"
                ),
                v.b.payer,
                v.termsHash,
                v.b.amountIn,
                v.b.minStockOut,
                v.route,
                v.b.deadline
            )
        );
        v.serverOkDigest = _digest(v.moiDomainSeparator, serverOkStruct);
        assertEq(
            vault.serverOkDigest(v.b.payer, v.termsHash, v.b.amountIn, v.b.minStockOut, v.route, v.b.deadline),
            v.serverOkDigest,
            "ServerOk digest"
        );
    }

    function _hashClaimSide(Vector memory v) internal view {
        BStockGiftVault vault = BStockGiftVault(payable(v.vault));
        v.keyProofDigest =
            _digest(v.moiDomainSeparator, keccak256(abi.encode(keccak256("KeyProof(address sender)"), v.b.payer)));
        assertEq(vault.keyProofDigest(v.b.payer), v.keyProofDigest, "KeyProof digest");

        v.claimDigest = _digest(
            v.moiDomainSeparator,
            keccak256(abi.encode(keccak256("Claim(uint256 giftId,address recipient)"), v.giftId, v.recipient))
        );
        assertEq(vault.claimDigest(v.giftId, v.recipient), v.claimDigest, "Claim digest");

        v.declineDigest =
            _digest(v.moiDomainSeparator, keccak256(abi.encode(keccak256("Decline(uint256 giftId)"), v.giftId)));
        assertEq(vault.declineDigest(v.giftId), v.declineDigest, "Decline digest");

        v.approvalDigest = _digest(
            v.moiDomainSeparator,
            keccak256(
                abi.encode(
                    keccak256("Approval(uint256 giftId,address recipient,uint64 deadline,uint64 epoch)"),
                    v.giftId,
                    v.recipient,
                    v.approvalDeadline,
                    v.approvalEpoch
                )
            )
        );
        assertEq(
            vault.approvalDigest(v.giftId, v.recipient, v.approvalDeadline, v.approvalEpoch),
            v.approvalDigest,
            "Approval digest"
        );
    }

    /// @dev OpenZeppelin's recover refuses high-s and malformed signatures, as the vault does, so each signature
    ///      here is one the vault and Permit2 would accept from that key.
    function _signAll(Vector memory v) internal view {
        v.permit2Signature = _signed(payerPk, v.permit2Digest);
        v.serverOkSignature = _signed(approverPk, v.serverOkDigest);
        v.keyProofSignature = _signed(claimKeyPk, v.keyProofDigest);
        v.claimSignature = _signed(claimKeyPk, v.claimDigest);
        v.declineSignature = _signed(claimKeyPk, v.declineDigest);
        v.approvalSignature = _signed(approverPk, v.approvalDigest);
        v.payment = abi.encode(v.permitNonce, v.permit2Signature);
    }

    function _signed(uint256 pk, bytes32 digest) internal pure returns (bytes memory signature) {
        (uint8 sv, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        signature = abi.encodePacked(r, s, sv);
        assertEq(ECDSA.recover(digest, signature), vm.addr(pk), "signature recovers to its key");
    }

    function _digest(bytes32 domainSeparator, bytes32 structHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    function _json(Vector memory v) internal view returns (string memory json) {
        json = string.concat(
            "{\n  ",
            _num("chainId", "56"),
            ",\n  ",
            _str("vault", vm.toString(v.vault)),
            ",\n  ",
            _obj(
                "moiDomain",
                string.concat(
                    _str("name", "Moi"),
                    ", ",
                    _str("version", "3"),
                    ", ",
                    _num("chainId", "56"),
                    ", ",
                    _str("verifyingContract", vm.toString(v.vault))
                )
            ),
            ",\n  "
        );
        json = string.concat(
            json,
            _str("moiDomainSeparator", vm.toString(v.moiDomainSeparator)),
            ",\n  ",
            _obj(
                "permit2Domain",
                string.concat(
                    _str("name", "Permit2"),
                    ", ",
                    _num("chainId", "56"),
                    ", ",
                    _str("verifyingContract", vm.toString(PERMIT2))
                )
            ),
            ",\n  ",
            _str("permit2DomainSeparator", vm.toString(v.permit2DomainSeparator)),
            ",\n  "
        );
        json = string.concat(json, _signers(v), ",\n  ", _terms(v), ",\n  ", _purchase(v), ",\n  ");
        json = string.concat(json, _permit2(v), ",\n  ", _claimSide(v), "\n}\n");
    }

    function _signers(Vector memory v) internal view returns (string memory) {
        return string.concat(
            _obj(
                "signers",
                string.concat(
                    _str("payer", vm.toString(v.b.payer)),
                    ", ",
                    _str("claimKey", vm.toString(v.t.claimKey)),
                    ", ",
                    _str("approver", vm.toString(vm.addr(approverPk)))
                )
            ),
            ",\n  ",
            _obj(
                "signerKeyLabels",
                string.concat(
                    _str("note", "test keys only, never fund them: key = keccak256(utf8(label))"),
                    ", ",
                    _str("payer", PAYER_LABEL),
                    ", ",
                    _str("claimKey", CLAIM_KEY_LABEL),
                    ", ",
                    _str("approver", APPROVER_LABEL)
                )
            )
        );
    }

    function _terms(Vector memory v) internal pure returns (string memory) {
        string memory fields = string.concat(
            _str("token", vm.toString(v.t.token)),
            ", ",
            _str("slots", vm.toString(uint256(v.t.slots))),
            ", ",
            _str("opensAt", vm.toString(uint256(v.t.opensAt))),
            ", ",
            _str("expiry", vm.toString(uint256(v.t.expiry))),
            ", "
        );
        fields = string.concat(
            fields,
            _str("gateToken", vm.toString(v.t.gateToken)),
            ", ",
            _str("gateMin", vm.toString(v.t.gateMin)),
            ", ",
            _str("claimKey", vm.toString(v.t.claimKey))
        );
        return string.concat(
            _obj("terms", fields),
            ",\n  ",
            _str("noteText", NOTE_TEXT),
            ",\n  ",
            _str("note", vm.toString(v.note)),
            ",\n  ",
            _str("noteHash", vm.toString(v.noteHash)),
            ",\n  ",
            _str("termsHash", vm.toString(v.termsHash))
        );
    }

    function _purchase(Vector memory v) internal pure returns (string memory) {
        string memory buy = string.concat(
            _str("payer", vm.toString(v.b.payer)),
            ", ",
            _str("amountIn", vm.toString(v.b.amountIn)),
            ", ",
            _str("minStockOut", vm.toString(v.b.minStockOut)),
            ", ",
            _str("deadline", vm.toString(uint256(v.b.deadline)))
        );
        return string.concat(
            _str("routerCallData", vm.toString(v.routerCallData)),
            ",\n  ",
            _str("route", vm.toString(v.route)),
            ",\n  ",
            _obj("buy", buy),
            ",\n  ",
            _str("witnessTypeString", WITNESS_TYPE_STRING),
            ",\n  ",
            _str("witness", vm.toString(v.witness))
        );
    }

    function _permit2(Vector memory v) internal pure returns (string memory) {
        string memory fields = string.concat(
            _str("token", vm.toString(USDT)),
            ", ",
            _str("amount", vm.toString(v.b.amountIn)),
            ", ",
            _str("spender", vm.toString(v.vault)),
            ", ",
            _str("nonce", vm.toString(v.permitNonce)),
            ", ",
            _str("deadline", vm.toString(uint256(v.b.deadline))),
            ", "
        );
        fields = string.concat(
            fields,
            _str("digest", vm.toString(v.permit2Digest)),
            ", ",
            _str("signature", vm.toString(v.permit2Signature)),
            ", ",
            _str("payment", vm.toString(v.payment))
        );
        return string.concat(
            _obj("permit2", fields),
            ",\n  ",
            _obj(
                "serverOk",
                string.concat(
                    _str("digest", vm.toString(v.serverOkDigest)),
                    ", ",
                    _str("signature", vm.toString(v.serverOkSignature))
                )
            )
        );
    }

    function _claimSide(Vector memory v) internal pure returns (string memory) {
        string memory keyProof = string.concat(
            _str("sender", vm.toString(v.b.payer)),
            ", ",
            _str("digest", vm.toString(v.keyProofDigest)),
            ", ",
            _str("signature", vm.toString(v.keyProofSignature))
        );
        string memory claimFields = string.concat(
            _str("giftId", vm.toString(v.giftId)),
            ", ",
            _str("recipient", vm.toString(v.recipient)),
            ", ",
            _str("digest", vm.toString(v.claimDigest)),
            ", ",
            _str("signature", vm.toString(v.claimSignature))
        );
        string memory declineFields = string.concat(
            _str("giftId", vm.toString(v.giftId)),
            ", ",
            _str("digest", vm.toString(v.declineDigest)),
            ", ",
            _str("signature", vm.toString(v.declineSignature))
        );
        string memory approvalFields = string.concat(
            _str("giftId", vm.toString(v.giftId)),
            ", ",
            _str("recipient", vm.toString(v.recipient)),
            ", ",
            _str("deadline", vm.toString(uint256(v.approvalDeadline))),
            ", ",
            _str("epoch", vm.toString(uint256(v.approvalEpoch))),
            ", ",
            _str("digest", vm.toString(v.approvalDigest)),
            ", ",
            _str("signature", vm.toString(v.approvalSignature))
        );
        return string.concat(
            _obj("keyProof", keyProof),
            ",\n  ",
            _obj("claim", claimFields),
            ",\n  ",
            _obj("decline", declineFields),
            ",\n  ",
            _obj("approval", approvalFields)
        );
    }

    function _str(string memory key, string memory value) internal pure returns (string memory) {
        return string.concat('"', key, '": "', value, '"');
    }

    function _num(string memory key, string memory value) internal pure returns (string memory) {
        return string.concat('"', key, '": ', value);
    }

    function _obj(string memory key, string memory fields) internal pure returns (string memory) {
        return string.concat('"', key, '": { ', fields, " }");
    }

    function _readBack(Vector memory v) internal view {
        string memory written = vm.readFile(VECTOR_PATH);
        assertEq(vm.parseJsonKeys(written, "$").length, 24, "top-level keys");
        assertEq(vm.parseJsonUint(written, ".chainId"), 56);
        assertEq(vm.parseJsonAddress(written, ".vault"), v.vault);
        assertEq(vm.parseJsonBytes(written, ".note"), v.note);
        assertEq(vm.parseJsonString(written, ".noteText"), NOTE_TEXT);
        assertEq(vm.parseJsonBytes32(written, ".termsHash"), v.termsHash);
        assertEq(vm.parseJsonBytes(written, ".routerCallData"), v.routerCallData);
        assertEq(vm.parseJsonBytes32(written, ".route"), v.route);
        assertEq(vm.parseJsonBytes32(written, ".witness"), v.witness);
        assertEq(vm.parseJsonString(written, ".permit2.nonce"), vm.toString(v.permitNonce));
        assertEq(vm.parseJsonBytes32(written, ".permit2.digest"), v.permit2Digest);
        assertEq(vm.parseJsonBytes(written, ".permit2.signature"), v.permit2Signature);
        assertEq(vm.parseJsonBytes(written, ".permit2.payment"), v.payment);
        assertEq(vm.parseJsonBytes32(written, ".serverOk.digest"), v.serverOkDigest);
        assertEq(vm.parseJsonBytes32(written, ".keyProof.digest"), v.keyProofDigest);
        assertEq(vm.parseJsonBytes32(written, ".claim.digest"), v.claimDigest);
        assertEq(vm.parseJsonBytes32(written, ".decline.digest"), v.declineDigest);
        assertEq(vm.parseJsonString(written, ".approval.epoch"), vm.toString(uint256(v.approvalEpoch)));
        assertEq(vm.parseJsonBytes32(written, ".approval.digest"), v.approvalDigest);
        assertEq(vm.parseJsonBytes(written, ".approval.signature"), v.approvalSignature);
    }
}
