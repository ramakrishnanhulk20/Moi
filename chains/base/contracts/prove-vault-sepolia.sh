#!/bin/sh
# Reads SEPOLIA_DEPLOYER_KEY and SEPOLIA_APPROVER_KEY from the project's .env, through forge and in memory only, and only while refusal (ii), (iii) or (iv) can still run live or PROVE_FORCE_LIVE=1 is set: no public transaction carries the fresh claim signatures and approvals those need. It prints signatures, never a key.
#
# Read-only proof of the GiftVault rehearsal recorded in deployments/base-sepolia-vault.json. Every line comes
# from a live cast read, a transaction receipt or an eth_call simulation against Base Sepolia; nothing is sent.
# Reads and simulations run against one block picked at the start, so every number comes from one snapshot.
# Refusals (i) and (v) hold only while drop e stays open, and (ii), (iii), (iv) and (vii) only while a rehearsal
# gift waits to open or to expire. While that holds they run live. Once it no longer holds, each is proven by a
# failed transaction the security audit mined while it held: its own input is re-run from its sender at the
# block before it landed. PROVE_FORCE_LIVE=1 runs them live anyway, to show the switch reads the chain. (viii)
# runs twice: with the block time moved to 30 days before the service end, where the deployed code reaches
# ExpiryAfterServiceEnd, and at the pinned block, where the error follows the block time. BASE_SEPOLIA_RPC
# overrides the public node; the chain id must still be 84532, and the node must serve old state for those
# re-runs, which the public node does.
set -u

# Forge loads .env from the working directory. The project root has no foundry.toml, so cast prints no profile
# warnings there either.
cd "$(dirname "$0")/../../.." || exit 1
PKG=chains/base/contracts
RECORD="$PKG/deployments/base-sepolia-vault.json"
AUDIT_RECORD=chains/base/security/deployments.json
RPC="${BASE_SEPOLIA_RPC:-https://sepolia.base.org}"
EXPLORER=https://base-sepolia.blockscout.com/tx
ZERO=0x0000000000000000000000000000000000000000
STRANGER=0x000000000000000000000000000000000000dEaD
CLAIM_SIG="claim(uint256,address,bytes,uint64,bytes)"
GIFT_SIG="getGift(uint256)((address,address,address,address,uint256,uint256,uint64,uint64,uint32,uint32,uint8,bytes))"
CREATE_SIG="createGift((address,uint256,uint32,address,uint64,uint64,address,uint256,bytes),bytes)"
REFUND_SIG="refund(uint256)"
DECLINE_SIG="decline(uint256,bytes)"
FORCE_LIVE=${PROVE_FORCE_LIVE:-0}

# Failed transactions the security audit mined against this vault while each refusal still held, from the table
# in chains/base/security/results/sepolia-attacks.md: the A4b row that sends a paid claim's data again (AlreadyClaimed), row
# D1 (a decline of a drop), row B1 (a claim before its open time), the H3 row whose claim pays the address on
# MOISTc's block list, row C3 (a claim paid to MOISTc itself) and row B3c (a refund of rehearsal gift g before
# its expiry). The security wallet named at the top of that file sent all six.
SECURITY_WALLET=0xb5842D5C6388e2f33236eB9eE60AEBA68636bc30
MINED_REPLAYED_CLAIM=0x4210c6557d1074a161cbf4c5acf46d55286a4d8020d2992c2603c509eaba3bc8
MINED_DECLINE_OF_DROP=0x14f2aefff5023d923f870fae7f81cc88889ca390eb3ff667a43d6b8099c3f1fb
MINED_CLAIM_BEFORE_OPEN=0x7f4e5c99b6b6dea38a41faeb653ffd2f37445e21b8edd9a481af482525d23d40
MINED_CLAIM_TO_BLOCKED=0xadad3723ba6cf8aada2a1ad0c90dd2f84568b3d0d26f6bebbfc7d947a83ee4ad
MINED_CLAIM_TO_TOKEN=0x6995dde4387cf0e85b7261c527267b3c70a6199abb7c5c6b54b24e70bb556f5e
MINED_EARLY_REFUND=0x5343a4fb7b21847f33ad6551f510677c42f04780f436d242a747cfba5415f7ec

find_tool() {
    for candidate in "$HOME/.foundry/bin/$1.exe" "$HOME/.foundry/bin/$1" "$1"; do
        if command -v "$candidate" >/dev/null 2>&1; then
            printf '%s' "$candidate"
            return 0
        fi
    done
    echo "prove-vault-sepolia: $1 not found. Install Foundry from https://getfoundry.sh and run foundryup." >&2
    return 1
}
CAST=$(find_tool cast) || exit 1
FORGE=$(find_tool forge) || exit 1

if [ ! -f "$RECORD" ]; then
    echo "prove-vault-sepolia: no deployment yet. $(pwd)/$RECORD does not exist." >&2
    echo "Broadcast script/DeployVaultSepolia.s.sol, then script/RehearseVaultSepolia.s.sol (commands at their tops)." >&2
    exit 1
fi

# field <key> [file]: one scalar from the record, or from another JSON file, quotes removed. Every key in the
# record and in the audit record is unique.
field() {
    file=${2:-$RECORD}
    value=$(tr -d '\r' < "$file" | grep -o "\"$1\": *[^,}]*" | head -n 1 \
        | sed -e "s/^\"$1\": *//" -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//')
    if [ -z "$value" ]; then
        echo "prove-vault-sepolia: $file has no \"$1\" field." >&2
        exit 1
    fi
    printf '%s' "$value"
}

# array <key>: the elements of one array in the record, one per line. Forge writes one element per line.
array() {
    tr -d '\r' < "$RECORD" | sed -n "/\"$1\": \[/,/\]/p" | sed 1d | grep -o '"[^"]*"' | tr -d '"'
}

# call <address> <signature> [args...]: a decoded read at the pinned block, with cast's "[1.5e8]" hints removed.
call() {
    "$CAST" call --rpc-url "$RPC" --block "$BLOCK" "$@" | tr -d '\r' | sed 's/ \[[^]]*\]//g'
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

check() {
    if [ "$(lower "$2")" != "$(lower "$3")" ]; then
        fail "$1 is $2, expected $3"
    fi
}

# revert_matches <error signature> <expected decoded values, space separated> <cast call args...>: one eth_call
# that must revert with exactly that error and those values. RESULT says what happened, for either outcome.
revert_matches() {
    signature=$1
    want=$2
    shift 2
    if out=$("$CAST" call --rpc-url "$RPC" "$@" 2>&1); then
        RESULT="it did not revert; it returned $out"
        return 1
    fi
    data=$(printf '%s' "$out" | tr -d '\r' | grep -o 'data: "0x[0-9a-fA-F]*"' | head -n 1 \
        | sed -e 's/^data: "//' -e 's/"$//')
    if [ -z "$data" ]; then
        RESULT="it reverted with no error data: $(printf '%s' "$out" | tr -d '\r' | head -n 1)"
        return 1
    fi
    selector=$("$CAST" sig "$signature" | tr -d '\r')
    if [ "$(printf '%s' "$data" | cut -c1-10)" != "$selector" ]; then
        RESULT="it reverted with $data ($(printf '%s' "$out" | tr -d '\r' | head -n 1 | sed 's/^Error: //')), expected $signature"
        return 1
    fi
    got=$("$CAST" decode-error --sig "$signature" "$data" | tr -d '\r' | sed 's/ \[[^]]*\]//g' | tr '\n' ' ' \
        | sed 's/ *$//')
    RESULT="reverted ${signature%%(*}($(printf '%s' "$got" | sed 's/ /, /g'))"
    if [ "$(lower "$got")" != "$(lower "$want")" ]; then
        RESULT="it $RESULT, expected ${signature%%(*}($(printf '%s' "$want" | sed 's/ /, /g'))"
        return 1
    fi
}

# expect_revert <label> <error signature> <expected decoded values> <cast call args...>: a refusal that holds on
# any day, run live at the pinned block.
expect_revert() {
    echo "  $1"
    shift
    if revert_matches "$@" --block "$BLOCK"; then
        echo "    $RESULT, live at block $BLOCK"
    else
        fail "$RESULT"
    fi
}

# closed_why <letter> <live state> <time> <verb>: nothing while the gift is still Open and that time is still
# ahead of the pinned block, otherwise why the window has closed.
closed_why() {
    if [ "$2" != 1 ]; then
        printf 'gift %s is %s, not Open' "$1" "$(state_name "$2")"
        [ "$NOW" -lt "$3" ] || printf ', and it %s at %s, %s s before block %s' "$4" "$3" "$((NOW - $3))" "$BLOCK"
    elif [ "$NOW" -ge "$3" ]; then
        printf 'gift %s %s at %s, %s s before block %s' "$1" "$4" "$3" "$((NOW - $3))" "$BLOCK"
    fi
}

# live <why the window closed, or nothing>: true while the window is open, and always with PROVE_FORCE_LIVE=1.
live() {
    CLOSED=$1
    [ -z "$CLOSED" ] || [ "$FORCE_LIVE" = 1 ]
}

# live_refusal <error signature> <expected decoded values> <cast call args...>: a time-bound refusal run live at
# the pinned block. A live result counts only inside its window, so a forced run outside it always fails.
live_refusal() {
    if revert_matches "$@" --block "$BLOCK"; then
        if [ -n "$CLOSED" ]; then
            fail "precondition no longer holds: $CLOSED. Live at block $BLOCK it $RESULT, which outside its window proves nothing"
        else
            echo "    $RESULT, live at block $BLOCK, inside its window"
        fi
    elif [ -n "$CLOSED" ]; then
        fail "precondition no longer holds: $CLOSED. Live at block $BLOCK, $RESULT"
    else
        fail "$RESULT"
    fi
}

# mined_refusal <error signature> <expected decoded values> <hash> <function signature> [<argument position>
# <expected argument>]: the receipt must show a failed transaction from the security wallet to the vault that
# calls that function, and its own input, re-run from its sender at the block before it landed, must revert
# with exactly that error. The argument check ties the transaction to the refusal it stands for.
mined_refusal() {
    signature=$1
    want=$2
    hash=$3
    call_sig=$4
    position=${5:-}
    expected=${6:-}
    RECEIPT=$("$CAST" receipt --rpc-url "$RPC" "$hash" --json 2>/dev/null | tr -d '\r')
    status=$(key status)
    from=$(key from)
    to=$(key to)
    mined=$(key blockNumber)
    if [ "$status" != "0x0" ] || [ "$(lower "$from")" != "$(lower "$SECURITY_WALLET")" ] \
        || [ "$(lower "$to")" != "$(lower "$VAULT")" ] || [ -z "$mined" ]; then
        fail "$hash has status ${status:-none}, from ${from:-none}, to ${to:-none}; expected 0x0, $SECURITY_WALLET, $VAULT"
        return
    fi
    input=$("$CAST" tx --rpc-url "$RPC" "$hash" input 2>/dev/null | tr -d '\r')
    if [ "$(printf '%s' "$input" | cut -c1-10)" != "$("$CAST" sig "$call_sig" | tr -d '\r')" ]; then
        fail "$hash does not call $call_sig"
        return
    fi
    arguments=$("$CAST" decode-calldata "$call_sig" "$input" | tr -d '\r' | sed 's/ \[[^]]*\]//g')
    case $call_sig in
        claim*) what="claim of gift $(printf '%s\n' "$arguments" | sed -n 1p) to $(printf '%s\n' "$arguments" | sed -n 2p)" ;;
        *) what="${call_sig%%(*} of gift $(printf '%s\n' "$arguments" | sed -n 1p)" ;;
    esac
    echo "    mined in block $((mined)) with status 0, sent by the security wallet: $what"
    if [ -n "$position" ] \
        && [ "$(lower "$(printf '%s\n' "$arguments" | sed -n "${position}p")")" != "$(lower "$expected")" ]; then
        fail "$hash: argument $position of its $call_sig is not $expected"
        return
    fi
    before=$((mined - 1))
    if revert_matches "$signature" "$want" "$VAULT" "$input" --from "$from" --block "$before"; then
        echo "    $RESULT when its own input is re-run at block $before"
        echo "    proven by mined transaction $EXPLORER/$hash"
    else
        fail "$hash re-run at block $before: $RESULT"
    fi
}

# gift_field <id> <n>: field n of one gift row read at the pinned block. Field 1 is the id, then come getGift's
# fields in order: 2 token, 6 amountPerSlot, 8 opensAt, 9 expiry, 10 slots, 11 claimed, 12 state.
gift_field() {
    printf '%s\n' "$GIFTS" | awk -F, -v id="$1" -v n="$2" '$1 == id { print $n; exit }'
}

state_name() {
    case "$1" in
        0) echo "None" ;;
        1) echo "Open" ;;
        2) echo "Claimed" ;;
        3) echo "Declined" ;;
        4) echo "Closed" ;;
        5) echo "Refunded" ;;
        *) echo "unknown ($1)" ;;
    esac
}

# key <name>: one top-level field of the receipt in RECEIPT, quotes removed. Its logs carry none of these names,
# except blockNumber, which every log shares with its transaction.
key() {
    printf '%s' "$RECEIPT" | grep -o "\"$1\":[^,]*" | head -n 1 | sed -e "s/^\"$1\"://" -e 's/"//g'
}

SPENT_WEI=0
# receipts <steps key> <targets key> <hashes key>: every recorded transaction must have landed with status ok,
# sent by the owner to the contract the step names (a deploy's target is the contract it created).
receipts() {
    steps=$(array "$1")
    targets=$(array "$2")
    hashes=$(array "$3")
    count=$(printf '%s\n' "$steps" | grep -c .)
    if [ "$count" -eq 0 ] || [ "$(printf '%s\n' "$targets" | grep -c .)" != "$count" ] \
        || [ "$(printf '%s\n' "$hashes" | grep -c .)" != "$count" ]; then
        fail "$3 is missing or does not match $1: run recordTransactions (command at the top of the script)"
        return
    fi
    i=1
    while [ "$i" -le "$count" ]; do
        label=$(printf '%s\n' "$steps" | sed -n "${i}p")
        target=$(printf '%s\n' "$targets" | sed -n "${i}p")
        hash=$(printf '%s\n' "$hashes" | sed -n "${i}p")
        RECEIPT=$("$CAST" receipt --rpc-url "$RPC" "$hash" --json 2>/dev/null | tr -d '\r')
        status=$(key status)
        from=$(key from)
        to=$(key to)
        if [ -z "$to" ] || [ "$to" = "null" ]; then to=$(key contractAddress); fi
        gas=$(key gasUsed)
        price=$(key effectiveGasPrice)
        l1=$(key l1Fee)
        if [ "$status" = "0x1" ] && [ "$(lower "$from")" = "$(lower "$OWNER")" ] \
            && [ "$(lower "$to")" = "$(lower "$target")" ]; then
            printf '  ok %-62s %s gas %s\n' "$label" "$hash" "$((gas))"
            SPENT_WEI=$((SPENT_WEI + gas * price + ${l1:-0}))
        else
            fail "$label: $hash has status ${status:-none}, from ${from:-none}, to ${to:-none}; expected 0x1, $OWNER, $target"
        fi
        i=$((i + 1))
    done
}

# reachable <rehearsal state> <live state> <slots>: whether the vault can move a gift from the first state to the
# second. A finished gift never moves. An open personal gift (one slot) can be claimed, declined or refunded; an
# open drop can be fully claimed, closed or refunded.
reachable() {
    [ "$1" = "$2" ] && return 0
    [ "$1" = 1 ] || return 1
    case "$2" in
        2 | 5) return 0 ;;
        3) [ "$3" -eq 1 ] ;;
        4) [ "$3" -ge 2 ] ;;
        *) return 1 ;;
    esac
}

# gift <letter> <id> <rehearsal state> <slots> <claimed at the rehearsal>: only what holds on every day after the
# rehearsal, read at the pinned block.
gift() {
    state=$(gift_field "$2" 12)
    if [ -z "$state" ]; then
        fail "gift $1 (id $2) was not read"
        return
    fi
    token=$(gift_field "$2" 2)
    amount=$(gift_field "$2" 6)
    expiry=$(gift_field "$2" 9)
    slots=$(gift_field "$2" 10)
    claimed=$(gift_field "$2" 11)
    left=$(call "$VAULT" "slotsLeft(uint256)(uint32)" "$2")
    shares=$(call "$VAULT" "giftSharesPerSlot(uint256)(uint256)" "$2")
    printf '  gift %s (id %s) %-8s slots %s, claimed %s, slotsLeft %s, %s raw per slot, giftSharesPerSlot %s, live\n' \
        "$1" "$2" "$(state_name "$state")" "$slots" "$claimed" "$left" "$amount" "$shares"
    check "gift $1 slots" "$slots" "$4"
    [ "$claimed" -le "$slots" ] || fail "gift $1 has $claimed claimed of $slots slots"
    if ! reachable "$3" "$state" "$slots"; then
        fail "gift $1 is $(state_name "$state"), which the vault cannot reach from $(state_name "$3")"
    elif [ "$3" != 1 ]; then
        check "gift $1 claimed, which a finished gift never changes" "$claimed" "$5"
    elif [ "$claimed" -lt "$5" ]; then
        fail "gift $1 has $claimed claimed, fewer than the $5 it had at the rehearsal"
    elif [ "$state" = 2 ] && [ "$claimed" != "$slots" ]; then
        fail "gift $1 is Claimed with only $claimed of $slots slots taken"
    fi
    if [ "$state" = 1 ]; then open_left=$((slots - claimed)); else open_left=0; fi
    check "gift $1 slotsLeft" "$left" "$open_left"
    check "gift $1 giftSharesPerSlot against the token's own toUIAmount" "$shares" \
        "$(call "$token" "toUIAmount(uint256)(uint256)" "$amount")"
    if [ "$NOW" -ge "$expiry" ]; then
        # The vault checks the state, the open time and the expiry before any signature, so an unsigned claim
        # that stops there shows no signature could claim the gift either.
        if [ "$state" = 1 ]; then refusal="GiftExpired()"; else refusal="GiftNotOpen()"; fi
        if revert_matches "$refusal" "" "$VAULT" "$CLAIM_SIG" "$2" "$STRANGER" 0x 0 0x --from "$OWNER" \
            --block "$BLOCK"; then
            echo "    past its expiry $expiry: a claim $RESULT before any signature is read, so it cannot be claimed"
        else
            fail "gift $1 is past its expiry $expiry, and a claim gets past the vault's state and expiry checks: $RESULT"
        fi
    fi
}

# digits_ok <value>: a whole number shell arithmetic can add, which a 64-bit shell caps at 18 digits.
digits_ok() {
    case "$1" in
        '' | *[!0-9]*) return 1 ;;
    esac
    [ "${#1}" -le 18 ]
}

CHAIN_ID=$("$CAST" chain-id --rpc-url "$RPC" | tr -d '\r')
if [ "$CHAIN_ID" != "84532" ]; then
    echo "prove-vault-sepolia: $RPC reports chain id $CHAIN_ID, not Base Sepolia (84532)." >&2
    exit 1
fi
[ "$(field chainId)" = "84532" ] || { echo "prove-vault-sepolia: $RECORD is not a Base Sepolia record." >&2; exit 1; }

VAULT=$(field vault) || exit 1
OWNER=$(field owner) || exit 1
APPROVER=$(field approver) || exit 1
SERVICE_END=$(field serviceEnd) || exit 1
MOISTC=$(field tokenMOISTc) || exit 1
MOISTBC=$(field tokenMOISTBc) || exit 1
LIST_198=$(field moistcBlockListPolicyId) || exit 1
BLOCKED=$(field blockedAddress) || exit 1
GIFT_A=$(field giftA) || exit 1
GIFT_B=$(field giftB) || exit 1
GIFT_C=$(field giftC) || exit 1
GIFT_D=$(field giftD) || exit 1
GIFT_E=$(field giftE) || exit 1
GIFT_F=$(field giftF) || exit 1
GIFT_G=$(field giftG) || exit 1
RECIPIENT_B1=$(field recipientB1) || exit 1
RECIPIENT_E=$(field recipientE) || exit 1
B1_KEY_SIGNATURE=$(field claimB1KeySignature) || exit 1
B1_DEADLINE=$(field claimB1Deadline) || exit 1
B1_APPROVAL=$(field claimB1Approval) || exit 1
E_KEY_SIGNATURE=$(field claimEKeySignature) || exit 1
E_DEADLINE=$(field claimEDeadline) || exit 1
E_APPROVAL=$(field claimEApproval) || exit 1

if [ "$("$CAST" code --rpc-url "$RPC" "$VAULT" | tr -d '\r')" = "0x" ]; then
    echo "prove-vault-sepolia: no contract at the recorded vault $VAULT. The broadcast did not complete." >&2
    exit 1
fi

BLOCK=$("$CAST" block-number --rpc-url "$RPC" | tr -d '\r')
NOW=$("$CAST" block --rpc-url "$RPC" "$BLOCK" --field timestamp 2>/dev/null | tr -d '\r')
case "$BLOCK$NOW" in
    '' | *[!0-9]*)
        echo "prove-vault-sepolia: could not read the latest block and its timestamp from $RPC." >&2
        exit 1
        ;;
esac

# Eight reads at a time keeps the money check to seconds on the public node; a read that fails twice leaves its
# row out, and the count below refuses to go on without every gift.
NEXT_GIFT_ID=$(call "$VAULT" "nextGiftId()(uint256)")
if ! digits_ok "$NEXT_GIFT_ID" || [ "$NEXT_GIFT_ID" -lt 1 ]; then
    echo "prove-vault-sepolia: could not read the vault's next gift id at block $BLOCK." >&2
    exit 1
fi
GIFT_COUNT=$((NEXT_GIFT_ID - 1))
GIFTS=$(seq 1 "$GIFT_COUNT" | xargs -P 8 -I {} sh -c '
    for attempt in 1 2; do
        if row=$("$1" call --rpc-url "$2" --block "$3" "$4" "$5" "$6" 2>/dev/null); then
            printf "%s,%s\n" "$6" "$(printf "%s" "$row" | tr -d "\r() " | sed "s/\[[^]]*\]//g")"
            exit 0
        fi
    done' _ "$CAST" "$RPC" "$BLOCK" "$VAULT" "$GIFT_SIG" {} | sort -t, -k1,1n)
if [ "$(printf '%s\n' "$GIFTS" | grep -c '^[0-9][0-9]*,0x')" != "$GIFT_COUNT" ]; then
    echo "prove-vault-sepolia: could not read every gift from 1 to the vault's next gift id at block $BLOCK." >&2
    exit 1
fi

F_OPENS=$(gift_field "$GIFT_F" 8)
G_EXPIRES=$(gift_field "$GIFT_G" 9)
F_CLOSED=$(closed_why f "$(gift_field "$GIFT_F" 12)" "$F_OPENS" opened)
G_CLOSED=$(closed_why g "$(gift_field "$GIFT_G" 12)" "$G_EXPIRES" expired)
E_STATE=$(gift_field "$GIFT_E" 12)
E_EXPIRES=$(gift_field "$GIFT_E" 9)
E_CLAIM_CLOSED=$(closed_why e "$E_STATE" "$E_EXPIRES" expired)
if [ -z "$E_CLAIM_CLOSED" ] && [ "$(gift_field "$GIFT_E" 11)" -ge "$(gift_field "$GIFT_E" 10)" ]; then
    E_CLAIM_CLOSED="drop e has no slot left"
fi
E_OPEN_CLOSED=""
[ "$E_STATE" = 1 ] || E_OPEN_CLOSED="drop e is $(state_name "$E_STATE"), not Open"
echo "Moi GiftVault rehearsal on Base Sepolia: read-only proof"
echo "RPC $RPC, chain id $CHAIN_ID, every read at block $BLOCK, timestamp $NOW"
echo "Record $RECORD"
if [ -z "$E_CLAIM_CLOSED" ]; then
    echo "Window for (i): open, drop e is Open with a slot left and expires at $E_EXPIRES, in $((E_EXPIRES - NOW)) s"
else
    echo "Window for (i): closed, $E_CLAIM_CLOSED"
fi
if [ -z "$E_OPEN_CLOSED" ]; then
    echo "Window for (v): open, drop e is Open"
else
    echo "Window for (v): closed, $E_OPEN_CLOSED"
fi
if [ -z "$F_CLOSED" ]; then
    echo "Window for (ii): open, gift f opens at $F_OPENS, in $((F_OPENS - NOW)) s"
else
    echo "Window for (ii): closed, $F_CLOSED"
fi
if [ -z "$G_CLOSED" ]; then
    echo "Window for (iii), (iv) and (vii): open, gift g expires at $G_EXPIRES, in $((G_EXPIRES - NOW)) s"
else
    echo "Window for (iii), (iv) and (vii): closed, $G_CLOSED"
fi
if [ "$FORCE_LIVE" = 1 ]; then
    echo "PROVE_FORCE_LIVE=1: (i), (ii), (iii), (iv), (v) and (vii) run live whatever their windows say"
fi
echo

LIVE_OWNER=$(call "$VAULT" "owner()(address)")
LIVE_APPROVER=$(call "$VAULT" "approver()(address)")
LIVE_PENDING=$(call "$VAULT" "pendingApprover()(address,uint64)" | tr '\n' ' ' | sed 's/ *$//')
LIVE_SERVICE_END=$(call "$VAULT" "serviceEnd()(uint64)")
LIVE_TOKENS=$(call "$VAULT" "listedTokens()(address[])")
echo "Vault $VAULT, read live"
echo "  owner            $LIVE_OWNER"
echo "  approver         $LIVE_APPROVER"
echo "  pendingApprover  $LIVE_PENDING"
echo "  serviceEnd       $LIVE_SERVICE_END"
echo "  listed tokens    $LIVE_TOKENS"
check "owner" "$LIVE_OWNER" "$OWNER"
check "approver" "$LIVE_APPROVER" "$APPROVER"
if [ "$(lower "$LIVE_PENDING")" = "$(lower "$ZERO 0")" ]; then
    echo "  pendingApprover is zero: no approver change is waiting"
else
    # The audit records t0 as the moment its schedule started, so the change it made is due 48 hours later.
    AUDIT_T0=$(field t0 "$AUDIT_RECORD")
    AUDIT_VAULT=$(field mainVault "$AUDIT_RECORD")
    AUDIT_CHAIN=$(field chainId "$AUDIT_RECORD")
    if ! digits_ok "$AUDIT_T0" || [ "$AUDIT_CHAIN" != "84532" ] || [ "$(lower "$AUDIT_VAULT")" != "$(lower "$VAULT")" ]; then
        fail "pendingApprover is $LIVE_PENDING, and $AUDIT_RECORD records no security audit schedule on this vault"
    else
        echo "  pendingApprover is the security audit's schedule: the security wallet, due at t0 $AUDIT_T0 + 48 hours"
        check "pendingApprover" "$LIVE_PENDING" "$SECURITY_WALLET $((AUDIT_T0 + 48 * 3600))"
    fi
fi
check "serviceEnd" "$LIVE_SERVICE_END" "$SERVICE_END"
check "serviceEnd" "$LIVE_SERVICE_END" "1814399999"
check "listed tokens" "$LIVE_TOKENS" "[$MOISTC, $MOISTBC]"
echo

echo "Transactions, each receipt read live (status ok, from the owner, to the recorded contract)"
receipts deploySteps deployTargets deployTxHashes
receipts rehearsalSteps rehearsalTargets rehearsalTxHashes
echo "  test ETH spent by these transactions, in wei: $SPENT_WEI"
echo

echo "Rehearsal gifts, read live (state reachable from the rehearsal, claimed at most slots, none claimable past expiry)"
gift a "$GIFT_A" 2 1 1
gift b "$GIFT_B" 2 3 3
gift c "$GIFT_C" 3 1 0
gift d "$GIFT_D" 4 4 1
gift e "$GIFT_E" 1 2 1
gift f "$GIFT_F" 1 1 0
gift g "$GIFT_G" 1 1 0
echo

echo "What the vault owes against what it holds, per listed token, over all $GIFT_COUNT gifts (ids 1 to $GIFT_COUNT)"
for token in $(printf '%s' "$LIVE_TOKENS" | tr -d '[] ' | tr ',' ' '); do
    symbol=$(call "$token" "symbol()(string)" | tr -d '"')
    owed=$(call "$VAULT" "liabilities(address)(uint256)" "$token")
    held=$(call "$token" "balanceOf(address)(uint256)" "$VAULT")
    if ! digits_ok "$owed" || ! digits_ok "$held"; then
        fail "$symbol: liabilities '$owed' or balance '$held' is not a whole number of at most 18 digits"
        continue
    fi
    from_gifts=0
    open_count=0
    for row in $(printf '%s\n' "$GIFTS" | awk -F, -v t="$(lower "$token")" \
        'tolower($2) == t && $12 == 1 { print $6 "," $10 "," $11 }'); do
        amount=${row%%,*}
        rest=${row#*,}
        if ! digits_ok "$amount"; then
            fail "$symbol: an open gift's amount per slot '$amount' is not a whole number of at most 18 digits"
            continue 2
        fi
        from_gifts=$((from_gifts + (${rest%%,*} - ${rest#*,}) * amount))
        open_count=$((open_count + 1))
    done
    echo "  $symbol: liabilities $owed, sum over its $open_count open gifts of unclaimed slots times amount per slot $from_gifts, vault balance $held"
    [ "$held" -ge "$owed" ] || fail "$symbol: the vault holds $held, below its liabilities $owed"
    [ "$owed" = "$from_gifts" ] || fail "$symbol: liabilities $owed differ from the $from_gifts its open gifts owe"
done
echo

if live "$F_CLOSED" || live "$G_CLOSED"; then
    echo "Fresh signatures for the live runs of (ii) to (iv), signed in memory by forge"
    if ! SIGNED=$("$FORGE" script "$PKG/script/RehearseVaultSepolia.s.sol" --root "$PKG" --rpc-url "$RPC" \
        --hardfork base:Cobalt --non-interactive --sig "proofSignatures()" 2>&1); then
        echo "prove-vault-sepolia: proofSignatures() failed:" >&2
        printf '%s\n' "$SIGNED" | tr -d '\r' | grep -i -E "error|revert" | head -n 5 >&2
        exit 1
    fi
    signed() {
        printf '%s\n' "$SIGNED" | tr -d '\r' | awk -v k="$1" '$1 == k { print $2; exit }'
    }
    DEADLINE=$(signed PROVE_DEADLINE)
    PROBE=$(signed PROVE_PROBE)
    F_KEY_SIGNATURE=$(signed PROVE_F_PROBE_KEYSIG)
    F_APPROVAL=$(signed PROVE_F_PROBE_APPROVAL)
    G_BLOCKED_KEY_SIGNATURE=$(signed PROVE_G_BLOCKED_KEYSIG)
    G_BLOCKED_APPROVAL=$(signed PROVE_G_BLOCKED_APPROVAL)
    G_TOKEN_KEY_SIGNATURE=$(signed PROVE_G_TOKEN_KEYSIG)
    G_TOKEN_APPROVAL=$(signed PROVE_G_TOKEN_APPROVAL)
    for value in "$DEADLINE" "$PROBE" "$F_KEY_SIGNATURE" "$F_APPROVAL" "$G_BLOCKED_KEY_SIGNATURE" \
        "$G_BLOCKED_APPROVAL" "$G_TOKEN_KEY_SIGNATURE" "$G_TOKEN_APPROVAL"; do
        if [ -z "$value" ]; then
            echo "prove-vault-sepolia: proofSignatures() did not print every signature." >&2
            exit 1
        fi
    done
    echo "  approval deadline $DEADLINE, probe recipient $PROBE"
else
    echo "Fresh signatures: none needed, (ii) to (iv) are proven by mined transactions, so no key is read"
fi
echo

echo "Refusals at block $BLOCK (eth_call, nothing is sent)"
RECEIVER_SCOPE=$("$CAST" keccak TRANSFER_RECEIVER_POLICY | tr -d '\r')
echo "  (i) a recipient replays its own published claim to take a second slot: the vault refuses"
if live "$E_CLAIM_CLOSED"; then
    echo "    recipient e replays its claim of drop e"
    live_refusal "AlreadyClaimed()" "" \
        "$VAULT" "$CLAIM_SIG" "$GIFT_E" "$RECIPIENT_E" "$E_KEY_SIGNATURE" "$E_DEADLINE" "$E_APPROVAL" --from "$OWNER"
else
    mined_refusal "AlreadyClaimed()" "" "$MINED_REPLAYED_CLAIM" "$CLAIM_SIG"
fi
# Drop b is Claimed for good, and claim tests the state before the clock, so neither can change this answer.
expect_revert "    and drop b, fully claimed, refuses recipient b1 replaying its published claim: the vault refuses" \
    "GiftNotOpen()" "" \
    "$VAULT" "$CLAIM_SIG" "$GIFT_B" "$RECIPIENT_B1" "$B1_KEY_SIGNATURE" "$B1_DEADLINE" "$B1_APPROVAL" \
    --from "$OWNER"
echo "  (ii) claim before the gift's open time: the vault refuses"
if live "$F_CLOSED"; then
    echo "    fully signed claim of gift f to the probe recipient"
    live_refusal "NotOpenYet()" "" \
        "$VAULT" "$CLAIM_SIG" "$GIFT_F" "$PROBE" "$F_KEY_SIGNATURE" "$DEADLINE" "$F_APPROVAL" --from "$OWNER"
else
    mined_refusal "NotOpenYet()" "" "$MINED_CLAIM_BEFORE_OPEN" "$CLAIM_SIG"
fi
echo "  (iii) fully signed claim to $BLOCKED, on list $LIST_198: the vault passes it, the token (MOISTc) refuses the payout"
if live "$G_CLOSED"; then
    echo "    claim of gift g"
    live_refusal "PolicyForbids(bytes32,uint64)" "$RECEIVER_SCOPE $LIST_198" \
        "$VAULT" "$CLAIM_SIG" "$GIFT_G" "$BLOCKED" "$G_BLOCKED_KEY_SIGNATURE" "$DEADLINE" "$G_BLOCKED_APPROVAL" \
        --from "$OWNER"
else
    mined_refusal "PolicyForbids(bytes32,uint64)" "$RECEIVER_SCOPE $LIST_198" "$MINED_CLAIM_TO_BLOCKED" \
        "$CLAIM_SIG" 2 "$BLOCKED"
fi
echo "  (iv) claim paid to MOISTc's own address: the vault refuses"
if live "$G_CLOSED"; then
    echo "    fully signed claim of gift g"
    live_refusal "BadRecipient()" "" \
        "$VAULT" "$CLAIM_SIG" "$GIFT_G" "$MOISTC" "$G_TOKEN_KEY_SIGNATURE" "$DEADLINE" "$G_TOKEN_APPROVAL" \
        --from "$OWNER"
else
    mined_refusal "BadRecipient()" "" "$MINED_CLAIM_TO_TOKEN" "$CLAIM_SIG" 2 "$MOISTC"
fi
echo "  (v) decline of a drop: the vault refuses"
if live "$E_OPEN_CLOSED"; then
    echo "    decline of drop e"
    live_refusal "NotPersonalGift()" "" "$VAULT" "$DECLINE_SIG" "$GIFT_E" 0x --from "$OWNER"
else
    mined_refusal "NotPersonalGift()" "" "$MINED_DECLINE_OF_DROP" "$DECLINE_SIG"
fi
# close compares the caller with drop b's stored sender before anything else, and that sender never changes.
expect_revert "(vi) close of drop b by a stranger, $STRANGER: the vault refuses" \
    "NotSender()" "" \
    "$VAULT" "close(uint256)" "$GIFT_B" --from "$STRANGER"
echo "  (vii) refund of rehearsal gift g before its expiry: the vault refuses"
if live "$G_CLOSED"; then
    echo "    refund by a stranger, $STRANGER"
    live_refusal "GiftNotExpired()" "" "$VAULT" "$REFUND_SIG" "$GIFT_G" --from "$STRANGER"
else
    mined_refusal "GiftNotExpired()" "" "$MINED_EARLY_REFUND" "$REFUND_SIG" 1 "$GIFT_G"
fi
OVERRIDE_TIME=$((SERVICE_END - 30 * 86400))
LATE_GIFT="($MOISTC,1,1,$STRANGER,0,$((SERVICE_END + 1)),$ZERO,0,0x)"
expect_revert "(viii) createGift expiring 1 s after serviceEnd, block time set to $OVERRIDE_TIME (30 days before serviceEnd): the vault refuses" \
    "ExpiryAfterServiceEnd()" "" \
    "$VAULT" "$CREATE_SIG" "$LATE_GIFT" 0x --from "$OWNER" --block.time "$OVERRIDE_TIME"
# createGift tests the one-hour claim window, then the 90-day cap, then the service end, so for an expiry of
# serviceEnd + 1 the block time alone decides which of the three answers first.
if [ "$NOW" -gt $((SERVICE_END + 1 - 3600)) ]; then
    LATE_ERROR="ClaimWindowTooShort()"
    LATE_WHY="under an hour before that expiry, the claim window answers first"
elif [ "$NOW" -lt $((SERVICE_END + 1 - 90 * 86400)) ]; then
    LATE_ERROR="LifetimeTooLong()"
    LATE_WHY="the 90-day lifetime cap answers first"
else
    LATE_ERROR="ExpiryAfterServiceEnd()"
    LATE_WHY="within 90 days of serviceEnd, the service end answers"
fi
expect_revert "     the same createGift at the pinned block, no override: $LATE_WHY" \
    "$LATE_ERROR" "" \
    "$VAULT" "$CREATE_SIG" "$LATE_GIFT" 0x --from "$OWNER"
echo

echo "Explorer links: $EXPLORER/<hash>"
if [ "$FAILURES" -ne 0 ]; then
    echo "prove-vault-sepolia: $FAILURES check(s) failed."
    exit 1
fi
echo "prove-vault-sepolia: every check passed."
