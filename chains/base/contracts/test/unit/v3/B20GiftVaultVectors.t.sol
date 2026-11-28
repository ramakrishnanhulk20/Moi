// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// The signed-message vectors Moi's server and site must match for the Base vault, written to
// test/vectors/v3-base.json on every run. Every value is built here by hand from the exact type strings in the
// design (EIP-712 section), then checked against the vault's own views with its code at a fixed address on chain id
// 8453, and signed by a fixed public test key whose signature must recover to that key. The pool route is the hash
// of NVDAc's listed tick spacing, written into the copied vault's storage so its own poolRoute answers for it. The
// TypeScript side recomputes every digest from the file's inputs with viem's hashTypedData.
// Does NOT cover: whether the live USDC, Moi's server or a wallet accept these signatures (the fork suites and the
// live simulation show that); smart wallet signatures (ERC-1271), whose bytes differ per wallet; the BNB vault's
// Permit2 vectors. The USDC domain separator is pinned to the value read from the live token, not read here.

import {Test, StdStorage, stdStorage} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {GiftEscrow} from "@moi/vault-core/GiftEscrow.sol";
import {B20GiftVault} from "../../../src/B20GiftVault.sol";

contract B20GiftVaultVectorsTest is Test {
    using stdStorage for StdStorage;

    struct Vectors {
        bytes32 moiDomain;
        bytes32 usdcDomain;
        bytes32 noteHash;
        bytes32 termsHash;
        bytes32 route;
        bytes32 buyNonce;
        bytes32 receiveWithAuthorization;
        bytes32 serverOk;
        bytes32 keyProof;
        bytes32 claim;
        bytes32 decline;
        bytes32 approval;
    }

    string internal constant VECTORS_FILE = "/test/vectors/v3-base.json";
    uint256 internal constant CHAIN_ID = 8453;
    /// @dev Made up, so the vectors never move. The compiled vault's code is placed here.
    address internal constant VAULT = 0x7a3B6D2f5C1e8A4D9B0C6e2f1A5D8c3b7E9f4a21;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant NVDA = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant TSLA = 0xb2000000000000000000001e800a7f5189430cD0;
    /// @dev USDC.DOMAIN_SEPARATOR() on Base mainnet, read on 28 Nov 2026.
    bytes32 internal constant LIVE_USDC_DOMAIN = 0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f;

    /// @dev Public test keys, small on purpose so nobody mistakes them for real ones. Never fund their addresses.
    uint256 internal constant PAYER_PK = 0xB0B;
    uint256 internal constant APPROVER_PK = 0xA770;
    uint256 internal constant CLAIM_KEY_PK = 0xC1A1;
    uint256 internal constant RECIPIENT_PK = 0xF00D;

    uint64 internal constant SERVICE_END = 1_814_399_999;
    /// @dev Every terms field is non-zero, so a field encoded in the wrong place or width changes the hash.
    uint32 internal constant SLOTS = 3;
    uint64 internal constant OPENS_AT = 1_795_000_000;
    uint64 internal constant EXPIRY = 1_795_604_800;
    uint256 internal constant GATE_MIN = 1e8;
    bytes internal constant NOTE = "for you, from Moi";
    uint256 internal constant AMOUNT_IN = 5e6;
    uint256 internal constant MIN_STOCK_OUT = 3_300_000;
    uint64 internal constant DEADLINE = 1_795_000_300;
    uint256 internal constant GIFT_ID = 42;
    uint64 internal constant APPROVAL_DEADLINE = 1_795_000_600;
    /// @dev Non-zero, as in the core's own vectors, so an epoch encoded in the wrong place changes the digest.
    uint64 internal constant APPROVAL_EPOCH = 3;
    /// @dev NVDAc's pinned Aero pool spacing (deployments/base-launch-stocks.json).
    int24 internal constant TICK_SPACING = 10;

    string internal constant DOMAIN_TYPE =
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
    string internal constant GIFT_TERMS_TYPE =
        "GiftTerms(address token,uint32 slots,uint64 opensAt,uint64 expiry,address gateToken,uint256 gateMin,bytes32 noteHash,address claimKey)";
    string internal constant RECEIVE_TYPE =
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)";
    string internal constant SERVER_OK_TYPE =
        "ServerOk(address sender,bytes32 terms,uint256 amountIn,uint256 minStockOut,bytes32 route,uint64 deadline)";
    string internal constant KEY_PROOF_TYPE = "KeyProof(address sender)";
    string internal constant CLAIM_TYPE = "Claim(uint256 giftId,address recipient)";
    string internal constant DECLINE_TYPE = "Decline(uint256 giftId)";
    string internal constant APPROVAL_TYPE = "Approval(uint256 giftId,address recipient,uint64 deadline,uint64 epoch)";

    B20GiftVault internal vault;
    address internal payer = vm.addr(PAYER_PK);
    address internal recipient = vm.addr(RECIPIENT_PK);

    function setUp() public {
        vm.chainId(CHAIN_ID);
        // No starting tokens, so the constructor makes no factory reads and needs no stand-ins. The digests read
        // only the chain id, this address and immutables, all of which the copied code carries.
        B20GiftVault built =
            new B20GiftVault(makeAddr("owner"), vm.addr(APPROVER_PK), SERVICE_END, new address[](0), new int24[](0));
        vm.etch(VAULT, address(built).code);
        vault = B20GiftVault(payable(VAULT));
        stdstore.target(VAULT)
            .sig(B20GiftVault.tickSpacingOf.selector)
            .with_key(NVDA)
            .checked_write(uint256(uint24(TICK_SPACING)));
        assertEq(vault.tickSpacingOf(NVDA), TICK_SPACING);
    }

    function test_typeStrings_areTheVaultsTypehashes() public view {
        assertEq(vault.GIFT_TERMS_TYPEHASH(), keccak256(bytes(GIFT_TERMS_TYPE)));
        assertEq(vault.SERVER_OK_TYPEHASH(), keccak256(bytes(SERVER_OK_TYPE)));
        assertEq(vault.KEY_PROOF_TYPEHASH(), keccak256(bytes(KEY_PROOF_TYPE)));
        assertEq(vault.CLAIM_TYPEHASH(), keccak256(bytes(CLAIM_TYPE)));
        assertEq(vault.DECLINE_TYPEHASH(), keccak256(bytes(DECLINE_TYPE)));
        assertEq(vault.APPROVAL_TYPEHASH(), keccak256(bytes(APPROVAL_TYPE)));
        assertEq(vault.BUY_TAG(), keccak256("Moi.buy.v3"));
    }

    function test_termsHashRouteAndBuyNonce_matchTheVault() public view {
        Vectors memory v = _vectors();
        assertEq(vault.termsHash(_terms(), NOTE), v.termsHash);
        assertEq(vault.poolRoute(NVDA), v.route);
        assertEq(vault.buyNonce(v.termsHash, AMOUNT_IN, MIN_STOCK_OUT, v.route, DEADLINE), v.buyNonce);
    }

    function test_moiDigests_matchTheVaultUnderItsDomain() public view {
        Vectors memory v = _vectors();
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = vault.eip712Domain();
        assertEq(name, "Moi");
        assertEq(version, "3");
        assertEq(chainId, CHAIN_ID);
        assertEq(verifying, VAULT);
        assertEq(vault.serverOkDigest(payer, v.termsHash, AMOUNT_IN, MIN_STOCK_OUT, v.route, DEADLINE), v.serverOk);
        assertEq(vault.keyProofDigest(payer), v.keyProof);
        assertEq(vault.claimDigest(GIFT_ID, recipient), v.claim);
        assertEq(vault.declineDigest(GIFT_ID), v.decline);
        assertEq(vault.approvalDigest(GIFT_ID, recipient, APPROVAL_DEADLINE, APPROVAL_EPOCH), v.approval);
    }

    /// @dev The vault never builds this digest; USDC does. It must carry the nonce the vault computes and the
    ///      domain the live token reports.
    function test_usdcDigest_carriesTheVaultsNonceUnderTheLiveUsdcDomain() public view {
        Vectors memory v = _vectors();
        assertEq(v.usdcDomain, LIVE_USDC_DOMAIN);
        bytes32 nonce =
            vault.buyNonce(vault.termsHash(_terms(), NOTE), AMOUNT_IN, MIN_STOCK_OUT, vault.poolRoute(NVDA), DEADLINE);
        bytes32 structHash = keccak256(
            abi.encode(keccak256(bytes(RECEIVE_TYPE)), payer, VAULT, AMOUNT_IN, uint256(0), uint256(DEADLINE), nonce)
        );
        assertEq(keccak256(abi.encodePacked("\x19\x01", LIVE_USDC_DOMAIN, structHash)), v.receiveWithAuthorization);
    }

    function test_everySignature_recoversToItsFixedKey() public pure {
        Vectors memory v = _vectors();
        _assertSignedBy(PAYER_PK, v.receiveWithAuthorization);
        _assertSignedBy(APPROVER_PK, v.serverOk);
        _assertSignedBy(CLAIM_KEY_PK, v.keyProof);
        _assertSignedBy(CLAIM_KEY_PK, v.claim);
        _assertSignedBy(CLAIM_KEY_PK, v.decline);
        _assertSignedBy(APPROVER_PK, v.approval);
    }

    /// @dev Writes the file, then reads it back, so a write that went wrong fails here and not in the server. The
    ///      permission is this test's alone and covers only the vectors folder; foundry.toml grants ./deployments.
    /// forge-config: default.fs_permissions = [{ access = "read-write", path = "./test/vectors" }]
    function test_writesTheVectorsFile() public {
        Vectors memory v = _vectors();
        string memory path = string.concat(vm.projectRoot(), VECTORS_FILE);
        vm.writeJson(_json(v), path);

        string memory json = vm.readFile(path);
        assertEq(vm.parseJsonAddress(json, ".vault"), VAULT);
        assertEq(vm.parseJsonBytes32(json, ".termsHash"), v.termsHash);
        assertEq(vm.parseJsonBytes32(json, ".inputs.route"), v.route);
        assertEq(vm.parseJsonUint(json, ".inputs.approvalEpoch"), APPROVAL_EPOCH);
        assertEq(vm.parseJsonBytes32(json, ".buyNonce"), v.buyNonce);
        assertEq(vm.parseJsonBytes32(json, ".digests.receiveWithAuthorization"), v.receiveWithAuthorization);
        assertEq(vm.parseJsonBytes32(json, ".digests.serverOk"), v.serverOk);
        assertEq(vm.parseJsonBytes32(json, ".digests.keyProof"), v.keyProof);
        assertEq(vm.parseJsonBytes32(json, ".digests.claim"), v.claim);
        assertEq(vm.parseJsonBytes32(json, ".digests.decline"), v.decline);
        assertEq(vm.parseJsonBytes32(json, ".digests.approval"), v.approval);
        assertEq(vm.parseJsonBytes(json, ".signatures.approval.signature"), _sign(APPROVER_PK, v.approval));
    }

    function _terms() internal pure returns (GiftEscrow.GiftTerms memory) {
        return GiftEscrow.GiftTerms({
            token: NVDA,
            slots: SLOTS,
            opensAt: OPENS_AT,
            expiry: EXPIRY,
            gateToken: TSLA,
            gateMin: GATE_MIN,
            claimKey: vm.addr(CLAIM_KEY_PK)
        });
    }

    /// @dev Built from the type strings above, never from the vault's constants or views.
    function _vectors() internal pure returns (Vectors memory v) {
        address from = vm.addr(PAYER_PK);
        address to = vm.addr(RECIPIENT_PK);
        GiftEscrow.GiftTerms memory t = _terms();
        v.moiDomain = _domain("Moi", "3", VAULT);
        v.usdcDomain = _domain("USD Coin", "2", USDC);
        v.noteHash = keccak256(NOTE);
        v.termsHash = keccak256(
            abi.encode(
                keccak256(bytes(GIFT_TERMS_TYPE)),
                t.token,
                t.slots,
                t.opensAt,
                t.expiry,
                t.gateToken,
                t.gateMin,
                v.noteHash,
                t.claimKey
            )
        );
        v.route = keccak256(abi.encode(TICK_SPACING));
        v.buyNonce = keccak256(
            abi.encode(
                keccak256("Moi.buy.v3"), CHAIN_ID, VAULT, v.termsHash, AMOUNT_IN, MIN_STOCK_OUT, v.route, DEADLINE
            )
        );
        v.receiveWithAuthorization = _digest(
            v.usdcDomain,
            abi.encode(
                keccak256(bytes(RECEIVE_TYPE)), from, VAULT, AMOUNT_IN, uint256(0), uint256(DEADLINE), v.buyNonce
            )
        );
        v.serverOk = _digest(
            v.moiDomain,
            abi.encode(keccak256(bytes(SERVER_OK_TYPE)), from, v.termsHash, AMOUNT_IN, MIN_STOCK_OUT, v.route, DEADLINE)
        );
        v.keyProof = _digest(v.moiDomain, abi.encode(keccak256(bytes(KEY_PROOF_TYPE)), from));
        v.claim = _digest(v.moiDomain, abi.encode(keccak256(bytes(CLAIM_TYPE)), GIFT_ID, to));
        v.decline = _digest(v.moiDomain, abi.encode(keccak256(bytes(DECLINE_TYPE)), GIFT_ID));
        v.approval = _digest(
            v.moiDomain, abi.encode(keccak256(bytes(APPROVAL_TYPE)), GIFT_ID, to, APPROVAL_DEADLINE, APPROVAL_EPOCH)
        );
    }

    function _domain(string memory name, string memory version, address verifying) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256(bytes(DOMAIN_TYPE)), keccak256(bytes(name)), keccak256(bytes(version)), CHAIN_ID, verifying
            )
        );
    }

    function _digest(bytes32 domain, bytes memory encodedStruct) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domain, keccak256(encodedStruct)));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev OpenZeppelin's recover refuses high-s and malformed signatures, as the vault's own check does.
    function _assertSignedBy(uint256 pk, bytes32 digest) internal pure {
        bytes memory signature = _sign(pk, digest);
        assertEq(signature.length, 65);
        assertEq(ECDSA.recover(digest, signature), vm.addr(pk));
    }

    /// @dev Every integer is a decimal string, so a reader in JavaScript never loses precision.
    function _json(Vectors memory v) internal returns (string memory) {
        string memory root = "v3-base";
        vm.serializeString(root, "chainId", vm.toString(CHAIN_ID));
        vm.serializeAddress(root, "vault", VAULT);
        vm.serializeAddress(root, "usdc", USDC);
        vm.serializeString(root, "publicTestKeys", _keysJson());
        vm.serializeString(root, "typeStrings", _typesJson());
        vm.serializeString(root, "domains", _domainsJson(v));
        vm.serializeString(root, "inputs", _inputsJson(v));
        vm.serializeBytes32(root, "termsHash", v.termsHash);
        vm.serializeBytes32(root, "buyNonce", v.buyNonce);
        vm.serializeString(
            root,
            "buyNonceFormula",
            "keccak256(abi.encode(keccak256(\"Moi.buy.v3\"), chainId, vault, termsHash, amountIn, minStockOut, bytes32 route, uint64 deadline))"
        );
        vm.serializeString(root, "poolRouteFormula", "keccak256(abi.encode(int24 tickSpacing))");
        vm.serializeString(root, "digests", _digestsJson(v));
        return vm.serializeString(root, "signatures", _signaturesJson(v));
    }

    function _keysJson() internal returns (string memory) {
        string memory o = "publicTestKeys";
        vm.serializeString(o, "note", "Public test keys for these vectors only. Never fund their addresses.");
        vm.serializeString(o, "payer", _keyJson("key.payer", PAYER_PK));
        vm.serializeString(o, "approver", _keyJson("key.approver", APPROVER_PK));
        vm.serializeString(o, "claimKey", _keyJson("key.claimKey", CLAIM_KEY_PK));
        return vm.serializeString(o, "recipient", _keyJson("key.recipient", RECIPIENT_PK));
    }

    function _keyJson(string memory o, uint256 pk) internal returns (string memory) {
        vm.serializeBytes32(o, "privateKey", bytes32(pk));
        return vm.serializeAddress(o, "address", vm.addr(pk));
    }

    function _typesJson() internal returns (string memory) {
        string memory o = "typeStrings";
        vm.serializeString(o, "EIP712Domain", DOMAIN_TYPE);
        vm.serializeString(o, "GiftTerms", GIFT_TERMS_TYPE);
        vm.serializeString(o, "ReceiveWithAuthorization", RECEIVE_TYPE);
        vm.serializeString(o, "ServerOk", SERVER_OK_TYPE);
        vm.serializeString(o, "KeyProof", KEY_PROOF_TYPE);
        vm.serializeString(o, "Claim", CLAIM_TYPE);
        vm.serializeString(o, "Decline", DECLINE_TYPE);
        return vm.serializeString(o, "Approval", APPROVAL_TYPE);
    }

    function _domainsJson(Vectors memory v) internal returns (string memory) {
        string memory o = "domains";
        vm.serializeString(o, "moi", _domainJson("domain.moi", "Moi", "3", VAULT, v.moiDomain));
        return vm.serializeString(o, "usdc", _domainJson("domain.usdc", "USD Coin", "2", USDC, v.usdcDomain));
    }

    function _domainJson(
        string memory o,
        string memory name,
        string memory version,
        address verifying,
        bytes32 separator
    ) internal returns (string memory) {
        vm.serializeString(o, "name", name);
        vm.serializeString(o, "version", version);
        vm.serializeString(o, "chainId", vm.toString(CHAIN_ID));
        vm.serializeAddress(o, "verifyingContract", verifying);
        return vm.serializeBytes32(o, "separator", separator);
    }

    function _inputsJson(Vectors memory v) internal returns (string memory) {
        string memory o = "inputs";
        vm.serializeString(o, "terms", _termsJson());
        vm.serializeBytes(o, "note", NOTE);
        vm.serializeBytes32(o, "noteHash", v.noteHash);
        vm.serializeAddress(o, "payer", payer);
        vm.serializeString(o, "amountIn", vm.toString(AMOUNT_IN));
        vm.serializeString(o, "minStockOut", vm.toString(MIN_STOCK_OUT));
        vm.serializeString(o, "tickSpacing", vm.toString(int256(TICK_SPACING)));
        vm.serializeBytes32(o, "route", v.route);
        vm.serializeString(o, "deadline", vm.toString(uint256(DEADLINE)));
        vm.serializeString(o, "validAfter", "0");
        vm.serializeString(o, "giftId", vm.toString(GIFT_ID));
        vm.serializeAddress(o, "recipient", recipient);
        vm.serializeString(o, "approvalDeadline", vm.toString(uint256(APPROVAL_DEADLINE)));
        return vm.serializeString(o, "approvalEpoch", vm.toString(uint256(APPROVAL_EPOCH)));
    }

    function _termsJson() internal returns (string memory) {
        GiftEscrow.GiftTerms memory t = _terms();
        string memory o = "inputs.terms";
        vm.serializeAddress(o, "token", t.token);
        vm.serializeString(o, "slots", vm.toString(uint256(t.slots)));
        vm.serializeString(o, "opensAt", vm.toString(uint256(t.opensAt)));
        vm.serializeString(o, "expiry", vm.toString(uint256(t.expiry)));
        vm.serializeAddress(o, "gateToken", t.gateToken);
        vm.serializeString(o, "gateMin", vm.toString(t.gateMin));
        return vm.serializeAddress(o, "claimKey", t.claimKey);
    }

    function _digestsJson(Vectors memory v) internal returns (string memory) {
        string memory o = "digests";
        vm.serializeBytes32(o, "receiveWithAuthorization", v.receiveWithAuthorization);
        vm.serializeBytes32(o, "serverOk", v.serverOk);
        vm.serializeBytes32(o, "keyProof", v.keyProof);
        vm.serializeBytes32(o, "claim", v.claim);
        vm.serializeBytes32(o, "decline", v.decline);
        return vm.serializeBytes32(o, "approval", v.approval);
    }

    function _signaturesJson(Vectors memory v) internal returns (string memory) {
        string memory o = "signatures";
        vm.serializeString(o, "receiveWithAuthorization", _sigJson("sig.receive", PAYER_PK, v.receiveWithAuthorization));
        vm.serializeString(o, "serverOk", _sigJson("sig.serverOk", APPROVER_PK, v.serverOk));
        vm.serializeString(o, "keyProof", _sigJson("sig.keyProof", CLAIM_KEY_PK, v.keyProof));
        vm.serializeString(o, "claim", _sigJson("sig.claim", CLAIM_KEY_PK, v.claim));
        vm.serializeString(o, "decline", _sigJson("sig.decline", CLAIM_KEY_PK, v.decline));
        return vm.serializeString(o, "approval", _sigJson("sig.approval", APPROVER_PK, v.approval));
    }

    function _sigJson(string memory o, uint256 pk, bytes32 digest) internal returns (string memory) {
        vm.serializeAddress(o, "signer", vm.addr(pk));
        return vm.serializeBytes(o, "signature", _sign(pk, digest));
    }
}
