#!/bin/sh
# Read-only proof of the Base Sepolia rehearsal recorded in deployments/base-sepolia.json.
# Every line comes from a live `cast call` against Base Sepolia; nothing is signed or sent, and no key is
# read. The three refusals at the end are eth_call simulations against the latest block. Sepolia runs
# Denim's token rules, which local Foundry does not, so (c) is only provable here.
# BASE_SEPOLIA_RPC overrides the public node; the chain id must still be 84532.
set -u

cd "$(dirname "$0")"
DEPLOYMENT="deployments/base-sepolia.json"
RPC="${BASE_SEPOLIA_RPC:-https://sepolia.base.org}"
FACTORY=0xB20f000000000000000000000000000000000000
REGISTRY=0x8453000000000000000000000000000000000002

CAST=""
for candidate in "$HOME/.foundry/bin/cast.exe" "$HOME/.foundry/bin/cast" cast; do
    if command -v "$candidate" >/dev/null 2>&1; then
        CAST="$candidate"
        break
    fi
done
if [ -z "$CAST" ]; then
    echo "prove-sepolia: cast not found. Install Foundry from https://getfoundry.sh and run foundryup." >&2
    exit 1
fi

if [ ! -f "$DEPLOYMENT" ]; then
    echo "prove-sepolia: no deployment yet. $(pwd)/$DEPLOYMENT does not exist." >&2
    echo "Broadcast the rehearsal first: the command is at the top of script/RehearseSepolia.s.sol." >&2
    exit 1
fi

# field <key>: one top-level scalar from the deployment record, quotes removed.
field() {
    value=$(tr -d '\r' < "$DEPLOYMENT" | grep -o "\"$1\": *[^,}]*" | head -n 1 \
        | sed -e "s/^\"$1\": *//" -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//')
    if [ -z "$value" ]; then
        echo "prove-sepolia: $DEPLOYMENT has no \"$1\" field." >&2
        exit 1
    fi
    printf '%s' "$value"
}

# call <address> <signature> [args...]: a decoded read, with cast's "[1.5e8]" hints removed.
call() {
    "$CAST" call --rpc-url "$RPC" "$@" | tr -d '\r' | sed 's/ \[[^]]*\]//g'
}

FAILURES=0
fail() {
    echo "  FAIL: $1"
    FAILURES=$((FAILURES + 1))
}

# Addresses come back checksummed from cast and from forge; compare them in one case.
lower() {
    printf '%s' "$1" | tr 'A-F' 'a-f'
}

# expect_revert <label> <error signature> <expected decoded values, space separated> <cast call args...>
expect_revert() {
    label=$1
    signature=$2
    want=$3
    shift 3
    if out=$("$CAST" call --rpc-url "$RPC" "$@" 2>&1); then
        fail "$label did not revert; it returned $out"
        return
    fi
    data=$(printf '%s' "$out" | tr -d '\r' | grep -o 'data: "0x[0-9a-fA-F]*"' | head -n 1 \
        | sed -e 's/^data: "//' -e 's/"$//')
    if [ -z "$data" ]; then
        fail "$label reverted with no error data: $(printf '%s' "$out" | tr -d '\r' | head -n 1)"
        return
    fi
    selector=$("$CAST" sig "$signature" | tr -d '\r')
    if [ "$(printf '%s' "$data" | cut -c1-10)" != "$selector" ]; then
        fail "$label reverted with $data, expected $signature"
        return
    fi
    got=$("$CAST" decode-error --sig "$signature" "$data" | tr -d '\r' | sed 's/ \[[^]]*\]//g' | tr '\n' ' ' \
        | sed 's/ *$//')
    echo "  $label"
    echo "    reverted ${signature%%(*}($(printf '%s' "$got" | sed 's/ /, /g'))"
    if [ "$(lower "$got")" != "$(lower "$want")" ]; then
        fail "expected ${signature%%(*}($(printf '%s' "$want" | sed 's/ /, /g'))"
    fi
}

state_name() {
    case "$1" in
        0) echo "None" ;;
        1) echo "Open" ;;
        2) echo "Claimed" ;;
        3) echo "Refunded" ;;
        *) echo "unknown ($1)" ;;
    esac
}

CHAIN_ID=$("$CAST" chain-id --rpc-url "$RPC" | tr -d '\r')
if [ "$CHAIN_ID" != "84532" ]; then
    echo "prove-sepolia: $RPC reports chain id $CHAIN_ID, not Base Sepolia (84532)." >&2
    exit 1
fi

if [ "$(field simulationOnly)" != "false" ]; then
    echo "prove-sepolia: $DEPLOYMENT was written by a dry run, not a broadcast." >&2
    exit 1
fi
TOKEN=$(field standInToken) || exit 1
VAULT=$(field vault) || exit 1
OWNER=$(field owner) || exit 1
APPROVER=$(field approver) || exit 1
RECIPIENT=$(field recipient) || exit 1
BAD=$(field blockedAddress) || exit 1
LIST_B=$(field blockListPolicyId) || exit 1
LIST_S=$(field seizeExemptPolicyId) || exit 1
GIFT=$(field claimedGiftId) || exit 1
GIFT_AMOUNT=$(field claimedGiftAmount) || exit 1
DEADLINE=$(field claimApprovalDeadline) || exit 1
KEY_SIGNATURE=$(field claimReplayKeySignature) || exit 1
APPROVAL=$(field claimReplayApproval) || exit 1
REFUND_GIFT=$(field refundGiftId) || exit 1
REFUND_AMOUNT=$(field refundGiftAmount) || exit 1

if [ "$("$CAST" code --rpc-url "$RPC" "$VAULT" | tr -d '\r')" = "0x" ]; then
    echo "prove-sepolia: no contract at the recorded vault $VAULT. The broadcast did not complete." >&2
    exit 1
fi
if [ "$(call "$FACTORY" "isB20Initialized(address)(bool)" "$TOKEN")" != "true" ]; then
    echo "prove-sepolia: the factory does not report $TOKEN as a live B20 token. The broadcast did not complete." >&2
    exit 1
fi

echo "Moi rehearsal on Base Sepolia: read-only proof"
echo "RPC $RPC, chain id $CHAIN_ID, latest block $("$CAST" block-number --rpc-url "$RPC" | tr -d '\r')"
echo "Record $DEPLOYMENT, simulated at block $(field startBlock), timestamp $(field startTimestamp)"
echo

LIVE_OWNER=$(call "$VAULT" "owner()(address)")
LIVE_APPROVER=$(call "$VAULT" "approver()(address)")
echo "Vault $VAULT"
echo "  owner     $LIVE_OWNER"
echo "  approver  $LIVE_APPROVER"
echo "  listed tokens $(call "$VAULT" "listedTokens()(address[])")"
[ "$(lower "$LIVE_OWNER")" = "$(lower "$OWNER")" ] || fail "vault owner is not the recorded $OWNER"
[ "$(lower "$LIVE_APPROVER")" = "$(lower "$APPROVER")" ] || fail "vault approver is not the recorded $APPROVER"

GIFT_FIELDS=$(call "$VAULT" "getGift(uint256)((address,address,address,uint64,uint8,uint256))" "$GIFT" | tr -d '() ')
GIFT_STATE=$(printf '%s' "$GIFT_FIELDS" | cut -d, -f5)
GIFT_LIVE_AMOUNT=$(printf '%s' "$GIFT_FIELDS" | cut -d, -f6)
echo "Rehearsal gift $GIFT"
echo "  state      $(state_name "$GIFT_STATE")"
echo "  amount     $GIFT_LIVE_AMOUNT raw units"
echo "  giftShares $(call "$VAULT" "giftShares(uint256)(uint256)" "$GIFT")"
[ "$GIFT_STATE" = "2" ] || fail "gift $GIFT is not Claimed"
[ "$GIFT_LIVE_AMOUNT" = "$GIFT_AMOUNT" ] || fail "gift $GIFT amount is not the recorded $GIFT_AMOUNT"
echo "Recipient $RECIPIENT"
echo "  balance    $(call "$TOKEN" "balanceOf(address)(uint256)" "$RECIPIENT") raw units"
REFUND_FIELDS=$(call "$VAULT" "getGift(uint256)((address,address,address,uint64,uint8,uint256))" "$REFUND_GIFT" \
    | tr -d '() ')
echo "Refund gift $REFUND_GIFT: $(state_name "$(printf '%s' "$REFUND_FIELDS" | cut -d, -f5)"), expiry $(printf '%s' "$REFUND_FIELDS" | cut -d, -f4)"
echo

echo "Stand-in token $TOKEN ($(call "$TOKEN" "symbol()(string)" | tr -d '"'))"
echo "  policy id per scope (B = $LIST_B, S = $LIST_S in the record):"
for scope in TRANSFER_SENDER_POLICY TRANSFER_RECEIVER_POLICY TRANSFER_EXECUTOR_POLICY MINT_RECEIVER_POLICY \
    SEIZE_EXEMPT_POLICY SEIZE_RECEIVER_POLICY; do
    id=$(call "$TOKEN" "policyId(bytes32)(uint64)" "$("$CAST" keccak "$scope" | tr -d '\r')")
    case "$scope" in
        SEIZE_EXEMPT_POLICY) want=$LIST_S ;;
        SEIZE_RECEIVER_POLICY) want=0 ;;
        *) want=$LIST_B ;;
    esac
    printf '    %-26s %s\n' "$scope" "$id"
    [ "$id" = "$want" ] || fail "$scope is $id, expected $want"
done
echo "  list B admin $(call "$REGISTRY" "policyAdmin(uint64)(address)" "$LIST_B"), list S admin $(call "$REGISTRY" "policyAdmin(uint64)(address)" "$LIST_S")"
echo "  blocked address $BAD authorised by list B: $(call "$REGISTRY" "isAuthorized(uint64,address)(bool)" "$LIST_B" "$BAD")"
echo "  pause bits: TRANSFER $(call "$TOKEN" "isPaused(uint8)(bool)" 0), MINT $(call "$TOKEN" "isPaused(uint8)(bool)" 1), BURN $(call "$TOKEN" "isPaused(uint8)(bool)" 2), SEIZE $(call "$TOKEN" "isPaused(uint8)(bool)" 3)"
echo "  uiMultiplier    $(call "$TOKEN" "uiMultiplier()(uint256)")"
echo "  newUIMultiplier $(call "$TOKEN" "newUIMultiplier()(uint256)")"
echo "  effectiveAt     $(call "$TOKEN" "effectiveAt()(uint256)")"
echo

echo "Live simulations against the latest Sepolia block (eth_call, nothing is sent)"
RECEIVER_SCOPE=$("$CAST" keccak TRANSFER_RECEIVER_POLICY | tr -d '\r')
expect_revert "(a) claim to the blocked address: the payout claim makes for gift $REFUND_GIFT, called from the vault" \
    "PolicyForbids(bytes32,uint64)" "$RECEIVER_SCOPE $LIST_B" \
    "$TOKEN" "transferWithMemo(address,uint256,bytes32)" "$BAD" "$REFUND_AMOUNT" \
    "$("$CAST" to-uint256 "$REFUND_GIFT" | tr -d '\r')" --from "$VAULT"
expect_revert "(b) second claim of gift $GIFT, replaying the claim's own signatures" \
    "GiftNotOpen()" "" \
    "$VAULT" "claim(uint256,address,bytes,uint64,bytes)" "$GIFT" "$RECIPIENT" "$KEY_SIGNATURE" "$DEADLINE" \
    "$APPROVAL" --from "$OWNER"
expect_revert "(c) transfer of the stand-in token to its own address (Denim rule)" \
    "InvalidReceiver(address)" "$TOKEN" \
    "$TOKEN" "transfer(address,uint256)" "$TOKEN" 1 --from "$OWNER"
echo

if [ "$FAILURES" -ne 0 ]; then
    echo "prove-sepolia: $FAILURES check(s) failed."
    exit 1
fi
echo "prove-sepolia: every check passed."
