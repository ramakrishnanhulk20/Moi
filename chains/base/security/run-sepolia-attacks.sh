#!/bin/sh
# Security self-audit of the live GiftVault on Base Sepolia. One command runs every attack and rebuilds the table:
#   sh chains/base/security/run-sepolia-attacks.sh
# Phases can be named to run only some. The default order is
#   fork create signatures roles state extras expiry delay-start approved issuer gates accounting
#   delay-47h delay-48h rotation-48h
# The phase name table sends nothing and only rebuilds the table from the rows saved by earlier runs.
# DRY=1 simulates the first stage of every live phase with eth_call and sends nothing.
#
# What it touches: the vault and the two stand-in tokens in chains/base/contracts/deployments/base-sepolia-vault.json,
# the contracts the audit itself deployed (chains/base/security/deployments.json), Base's Policy Registry and B20 factory for
# lists and a token the audit's deployer key administers, and wallets the plan derives for one run. It runs only on
# chain id 84532 and refuses any other target. Transactions are signed inside forge by src/RolePlan.s.sol, which
# loads the keys from the project's .env by name; this script never reads .env and never sees a key. Each attack
# that should be refused is simulated first and is sent only if the simulation is refused too, so a real hole is
# reported, not exploited. The fork phase runs src/ForkAttacks.t.sol on a local copy of Base Sepolia.
#
# The phases delay-47h, delay-48h and rotation-48h wait on the 48 hour approver clocks that delay-start starts.
# Run early, each prints when it is due and sends nothing. delay-47h must run between T0 + 47 h and T0 + 48 h:
# after that the security wallet becomes the main vault's approver.
#
# Rehearsal on a local fork, which never touches the live run's files:
#   base-anvil --fork-url https://sepolia.base.org &
#   LOCAL_FORK=1 BASE_SEPOLIA_RPC=http://127.0.0.1:8545 AUDIT_RESULTS=results/rehearsal \
#     AUDIT_RECORD=results/rehearsal/deployments.json sh chains/base/security/run-sepolia-attacks.sh delay-start
set -u

cd "$(dirname "$0")/../../.." || exit 1
SEC=chains/base/security
RECORD=chains/base/contracts/deployments/base-sepolia-vault.json
AUDIT_RESULTS="${AUDIT_RESULTS:-results}"
AUDIT_RECORD="${AUDIT_RECORD:-deployments.json}"
export AUDIT_RESULTS AUDIT_RECORD
AUDIT_FILE="$SEC/$AUDIT_RECORD"
RESULTS="$SEC/$AUDIT_RESULTS"
WORK="$RESULTS/work"
TABLE="$RESULTS/sepolia-attacks.md"
LOG="$RESULTS/sepolia-attacks.log"
RPC="${BASE_SEPOLIA_RPC:-https://sepolia.base.org}"
EXPLORER=https://base-sepolia.blockscout.com/tx
EXPLORER_ADDRESS=https://base-sepolia.blockscout.com/address
EXPECTED_CHAIN=84532
DRY="${DRY:-0}"
LOCAL_FORK="${LOCAL_FORK:-0}"
PLAN_SCRIPT="$SEC/src/RolePlan.s.sol"
OLD_PHASES="create signatures roles state extras expiry"
ROLE_PHASES="delay-start approved issuer gates accounting delay-47h delay-48h rotation-48h"
PHASES="${*:-fork $OLD_PHASES $ROLE_PHASES}"
LIVE_ORDER="create signatures roles state extras before-expiry expiry $ROLE_PHASES"
# 0.02 test ETH, the cap across every wallet the audit signs for.
SPEND_CAP=20000000000000000

find_tool() {
    for candidate in "$HOME/.foundry/bin/$1.exe" "$HOME/.foundry/bin/$1" "$1"; do
        if command -v "$candidate" >/dev/null 2>&1; then
            printf '%s' "$candidate"
            return 0
        fi
    done
    return 1
}
CAST=$(find_tool cast) || { echo "run-sepolia-attacks: cast not found. Install Foundry from https://getfoundry.sh." >&2; exit 1; }
FORGE=$(find_tool forge) || { echo "run-sepolia-attacks: forge not found. Install Foundry from https://getfoundry.sh." >&2; exit 1; }
BASE_FORGE=$(find_tool base-forge) || BASE_FORGE=""

[ -f "$RECORD" ] || { echo "run-sepolia-attacks: $RECORD does not exist." >&2; exit 1; }

# field_in <file> <key>: one scalar from a JSON record, quotes removed. Every key in these records is unique.
field_in() {
    [ -f "$1" ] || return 0
    tr -d '\r' < "$1" | grep -o "\"$2\": *[^,}]*" | head -n 1 \
        | sed -e "s/^\"$2\": *//" -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//'
}
field() { field_in "$RECORD" "$1"; }
afield() { field_in "$AUDIT_FILE" "$1"; }

lower() {
    printf '%s' "$1" | tr 'A-F' 'a-f'
}

utc() {
    date -u -d "@$1" '+%Y-%m-%d %H:%M:%S UTC'
}

rpc() {
    "$CAST" rpc --rpc-url "$RPC" "$@" 2>&1 | tr -d '\r'
}

# jrpc <method> <params as JSON>: one JSON-RPC call through curl with the body in a file, because a vault's creation
# code is longer than a Windows command line may be. Prints the response with no spaces after its colons.
jrpc() {
    printf '{"jsonrpc":"2.0","id":1,"method":"%s","params":%s}' "$1" "$2" > "$WORK/rpc-body.json"
    curl -s -m 60 -X POST -H 'Content-Type: application/json' --data-binary @"$WORK/rpc-body.json" "$RPC" \
        | tr -d '\r' | sed 's/": *"/":"/g'
}

chain_time() {
    "$CAST" block latest --field timestamp --rpc-url "$RPC" | tr -d '\r'
}

CHAIN_ID=$("$CAST" chain-id --rpc-url "$RPC" | tr -d '\r')
RECORD_CHAIN=$(field chainId)
if [ "$CHAIN_ID" != "$EXPECTED_CHAIN" ] || [ "$RECORD_CHAIN" != "$EXPECTED_CHAIN" ]; then
    echo "run-sepolia-attacks: refusing to run. The RPC reports chain id $CHAIN_ID and the record says $RECORD_CHAIN; both must be $EXPECTED_CHAIN (Base Sepolia)." >&2
    exit 1
fi
if [ -f "$AUDIT_FILE" ] && [ "$(afield chainId)" != "$EXPECTED_CHAIN" ]; then
    echo "run-sepolia-attacks: refusing to run. $AUDIT_FILE is not a Base Sepolia record." >&2
    exit 1
fi
VAULT=$(field vault)
MOISTC=$(field tokenMOISTc)
MOISTBC=$(field tokenMOISTBc)
for address in "$VAULT" "$MOISTC" "$MOISTBC"; do
    case "$address" in
        0x????????????????????????????????????????) ;;
        *) echo "run-sepolia-attacks: the record is missing the vault or a stand-in token address." >&2; exit 1 ;;
    esac
done

mkdir -p "$WORK/receipts"
STAGE_WALLETS="$WORK/stage-wallets"
: > "$STAGE_WALLETS"

# allowed <address> [funds]: the vault, a stand-in token, or a contract in the audit's own record. A plain ETH
# transfer may also go to a wallet the current plan derived and declared.
allowed() {
    target=$(lower "$1")
    if [ "$target" = "$(lower "$VAULT")" ] || [ "$target" = "$(lower "$MOISTC")" ] || [ "$target" = "$(lower "$MOISTBC")" ]; then
        return 0
    fi
    [ "$target" = 0x0000000000000000000000000000000000000000 ] && return 1
    if [ -f "$AUDIT_FILE" ] && tr -d '\r' < "$AUDIT_FILE" | grep -o '"0x[0-9a-fA-F]\{40\}"' | tr 'A-F' 'a-f' | grep -q -x "\"$target\""; then
        return 0
    fi
    [ "${2:-}" = funds ] && grep -q -x "$target" "$STAGE_WALLETS"
}

# Error selectors the vault, the tokens and the registry can answer with, so an unexpected refusal still gets a name.
SELECTORS="$WORK/selectors.txt"
LAST_SIGNATURE="AccessControlUnauthorizedAccount(address,bytes32)"
if ! grep -q -F "$LAST_SIGNATURE" "$SELECTORS" 2>/dev/null; then
    for signature in "ZeroAddress()" "TokenNotListed()" "ZeroAmount()" "BadSlotCount()" "AmountTooLarge()" \
        "ZeroClaimKey()" "ClaimKeyAlreadyUsed()" "OpensAtNotBeforeExpiry()" "ClaimWindowTooShort()" \
        "LifetimeTooLong()" "ExpiryAfterServiceEnd()" "NoteTooLong()" "BadGate()" "TransfersPaused()" \
        "VaultNotAuthorized()" "BadKeyProof()" "AmountMismatch()" "GiftNotOpen()" "NotOpenYet()" "GiftExpired()" \
        "GiftNotExpired()" "BadRecipient()" "AlreadyClaimed()" "BadKeySignature()" "ApprovalExpired()" \
        "ApprovalWindowTooLong()" "BadApproval()" "GateGasTooLow()" "GateNotMet()" "SenderNotAllowed()" \
        "TransferFailed()" "NotSender()" "NotADrop()" "NotPersonalGift()" "NotAssetB20()" "TooManyTokens()" \
        "NoApproverChange()" "NothingToRescue()" "RenounceDisabled()" "OwnableUnauthorizedAccount(address)" \
        "OwnableInvalidOwner(address)" "EnforcedPause()" "ExpectedPause()" "ReentrancyGuardReentrantCall()" \
        "SafeERC20FailedOperation(address)" "ContractPaused(uint8)" \
        "InsufficientAllowance(address,uint256,uint256)" "InsufficientBalance(address,uint256,uint256)" \
        "InvalidReceiver(address)" "InvalidSender(address)" "PolicyForbids(bytes32,uint64)" \
        "AccountNotSeizable(address)" "PolicyNotFound(uint64)" "Unauthorized()" "$LAST_SIGNATURE"; do
        printf '%s %s\n' "$("$CAST" sig "$signature" | tr -d '\r')" "$signature"
    done > "$SELECTORS"
fi
GATE_GAS_TOO_LOW=$("$CAST" sig "GateGasTooLow()" | tr -d '\r')
GATE_NOT_MET=$("$CAST" sig "GateNotMet()" | tr -d '\r')

# reason <revert data>: the error's name with its decoded arguments, or the raw data when it is not a known error.
reason() {
    if [ -z "$1" ] || [ "$1" = "0x" ]; then
        printf 'reverted with no data (the ABI decoder refused the calldata)'
        return
    fi
    signature=$(grep -i "^$(printf '%s' "$1" | cut -c1-10) " "$SELECTORS" | head -n 1 | cut -d' ' -f2-)
    if [ -z "$signature" ]; then
        printf 'unknown error %s' "$1"
        return
    fi
    arguments=$("$CAST" decode-error --sig "$signature" "$1" 2>/dev/null | tr -d '\r' | sed 's/ \[[^]]*\]//g' | tr '\n' ' ' | sed 's/ *$//')
    printf '%s(%s)' "${signature%%(*}" "$(printf '%s' "$arguments" | sed 's/ /, /g')"
}

# matches <revert data> <expected>: expected is an error signature, or EMPTY for a revert that carries no data.
matches() {
    if [ "$2" = "EMPTY" ]; then
        [ -z "$1" ] || [ "$1" = "0x" ]
        return
    fi
    [ "$(printf '%s' "$1" | cut -c1-10)" = "$("$CAST" sig "$2" | tr -d '\r')" ]
}

# simulate <from> <to> <data> <gas> <block> <time> [value]: sets SIM to OK, REVERT or ERROR and SIM_DATA to the
# return or revert data. An empty <to> simulates a contract creation. A node that is behind is asked again.
simulate() {
    call="{\"data\":\"$3\""
    [ -n "$2" ] && call="$call,\"to\":\"$2\""
    [ -n "$1" ] && call="$call,\"from\":\"$1\""
    [ "$4" != 0 ] && call="$call,\"gas\":\"$(printf '0x%x' "$4")\""
    [ "${7:-0}" != 0 ] && call="$call,\"value\":\"$(printf '0x%x' "$7")\""
    call="$call}"
    attempt=0
    while :; do
        if [ "$6" != 0 ]; then
            out=$(jrpc eth_call "[$call,\"$5\",{},{\"time\":\"$(printf '0x%x' "$6")\"}]")
        else
            out=$(jrpc eth_call "[$call,\"$5\"]")
        fi
        case "$out" in
            *'"result":"0x'*)
                SIM=OK
                SIM_DATA=$(printf '%s' "$out" | grep -o '"result":"0x[0-9a-fA-F]*"' | sed -e 's/^"result":"//' -e 's/"$//')
                return
                ;;
            *'"error"'*"execution reverted"*)
                SIM=REVERT
                SIM_DATA=$(printf '%s' "$out" | grep -o '"data":"0x[0-9a-fA-F]*"' | head -n 1 | sed -e 's/^"data":"//' -e 's/"$//')
                return
                ;;
        esac
        attempt=$((attempt + 1))
        if [ "$attempt" -ge 20 ]; then
            SIM=ERROR
            SIM_DATA=$(printf '%s' "$out" | head -n 1)
            return
        fi
        sleep 1
    done
}

# key <name>: one top-level field of the receipt in RECEIPT, quotes removed. Its logs carry none of these names.
key() {
    printf '%s' "$RECEIPT" | grep -o "\"$1\":[^,}]*" | head -n 1 | sed -e "s/^\"$1\"://" -e 's/"//g'
}

# save_receipt <id> <hash>: what the next stage's plan reads back: the hash, the contract a creation made, and the
# topics of every log, so an id the chain assigned (a new policy list) comes from the receipt itself.
save_receipt() {
    created=$(key contractAddress)
    case "$created" in 0x*) ;; *) created=0x0000000000000000000000000000000000000000 ;; esac
    topics=$(printf '%s' "$RECEIPT" | grep -o '"topics":\[[^]]*\]' | sed -e 's/"topics":\[//' -e 's/\]$//' -e 's/"//g' \
        | sed -e 's/^/"/' -e 's/$/"/' | paste -sd, -)
    printf '{"hash":"%s","status":"%s","blockNumber":"%s","contractAddress":"%s","logTopics":[%s]}\n' \
        "$2" "$(key status)" "$(key blockNumber)" "$created" "$topics" > "$WORK/receipts/$phase.$1.json"
}

PENDING=""
PENDING_FAILED=""
# flush: writes the row that was waiting for its state checks.
flush() {
    [ -z "$PENDING" ] && return
    if [ -n "$PENDING_FAILED" ]; then
        PENDING_VERDICT="BROKE THE RULE: $PENDING_FAILED"
        BROKEN=$((BROKEN + 1))
    fi
    printf '%s | %s | %s | %s | %s |\n' "$PENDING" "$PENDING_ACTUAL" "$PENDING_REASON" "$PENDING_LINK" "$PENDING_VERDICT" >> "$ROWS"
    PENDING=""
    PENDING_FAILED=""
}

# hold <id> <rule> <what> <expected> <actual> <reason> <link> <verdict>: keeps one table row until its state
# checks, which follow it in the plan, have run.
hold() {
    flush
    PENDING="| $1 | $2 | $3 | $4"
    PENDING_ACTUAL=$5
    PENDING_REASON=$6
    PENDING_LINK=$7
    PENDING_VERDICT=$8
    echo "  [$1] $3"
    echo "        expected $4; $5; $6; $8 ($(date -u '+%H:%M:%S'))"
}

# balances <when>: vault balance against liabilities for every token each of the three vaults ever listed.
balances() {
    rotation=$(afield rotationVault)
    contract_approver=$(afield contractApproverVault)
    moistsc=$(afield tokenMOISTSc)
    for pair in "$VAULT main $MOISTC" "$VAULT main $MOISTBC" "$VAULT main $moistsc" \
        "$rotation rotation $MOISTC" "$contract_approver contract-approver $MOISTC"; do
        set -- $pair
        [ $# -eq 3 ] || continue
        symbol=$("$CAST" call --rpc-url "$RPC" "$3" "symbol()(string)" | tr -d '\r"')
        owed=$("$CAST" call --rpc-url "$RPC" "$1" "liabilities(address)(uint256)" "$3" | tr -d '\r' | sed 's/ \[[^]]*\]//g')
        held=$("$CAST" call --rpc-url "$RPC" "$3" "balanceOf(address)(uint256)" "$1" | tr -d '\r' | sed 's/ \[[^]]*\]//g')
        if [ "$held" -ge "$owed" ]; then verdict="covered"; else verdict="SHORT: the vault holds less than it owes"; fi
        echo "  $symbol in the $2 vault: balance $held, liabilities $owed, surplus $((held - owed)): $verdict"
        printf '| after %s | %s, %s vault | %s | %s | %s | %s |\n' "$WHEN" "$symbol" "$2" "$held" "$owed" "$((held - owed))" "$verdict" >> "$BALANCES"
    done
}

wallet_total() {
    total=0
    while read -r wallet; do
        [ -n "$wallet" ] || continue
        total=$((total + $("$CAST" balance --rpc-url "$RPC" "$wallet" | tr -d '\r')))
    done < "$STAGE_WALLETS"
    printf '%s' "$total"
}

# wait_until <unix time>: polls the chain's own clock. On a local fork it moves the clock instead.
wait_until() {
    now=$(chain_time)
    if [ "$now" -ge "$1" ]; then return; fi
    if [ "$LOCAL_FORK" = 1 ]; then
        rpc evm_setNextBlockTimestamp "$1" >/dev/null
        rpc evm_mine >/dev/null
        echo "        local fork: moved the clock to $(utc "$1")"
        return
    fi
    echo "        waiting until $(utc "$1"), $(($1 - now)) seconds from now"
    while [ "$now" -lt "$1" ]; do
        sleep 15
        now=$(chain_time)
        left=$(($1 - now))
        [ $((left % 300)) -lt 15 ] && [ "$left" -gt 0 ] && echo "        $left seconds left ($(date -u '+%H:%M:%S'))"
    done
}

# sweep <id> <from> <to> <first gas> <last gas> <step> <data>: the same call by eth_call at each gas limit, stopping
# at the first that succeeds. Writes the counts for the next stage's plan.
sweep() {
    gas=$4
    too_low=0
    not_met=0
    other=0
    paid=0
    lowest=0
    highest=0
    while [ "$gas" -le "$5" ]; do
        out=$(jrpc eth_call "[{\"from\":\"$2\",\"to\":\"$3\",\"data\":\"$7\",\"gas\":\"$(printf '0x%x' "$gas")\"},\"latest\"]")
        case "$out" in
            *'"result":"0x'*) paid=$gas; break ;;
            *'"error"'*"execution reverted"*)
                selector=$(printf '%s' "$out" | grep -o '"data":"0x[0-9a-fA-F]\{8\}' | head -n 1 | sed 's/^"data":"//')
                if [ "$selector" = "$GATE_GAS_TOO_LOW" ]; then
                    too_low=$((too_low + 1))
                    [ "$lowest" = 0 ] && lowest=$gas
                    highest=$gas
                elif [ "$selector" = "$GATE_NOT_MET" ]; then
                    not_met=$((not_met + 1))
                else
                    other=$((other + 1))
                fi
                ;;
            *) other=$((other + 1)) ;;
        esac
        gas=$((gas + $6))
    done
    printf '{"tooLow":%s,"notMet":%s,"other":%s,"firstPaid":%s,"lowestTooLow":%s,"highestTooLow":%s}\n' \
        "$too_low" "$not_met" "$other" "$paid" "$lowest" "$highest" > "$WORK/$phase.sweep.$1.json"
    echo "  [$1] gas sweep by eth_call from $4: $too_low answered GateGasTooLow ($lowest to $highest), $not_met GateNotMet, $other gave another answer (out of gas past the gate check), first paying limit $paid"
}

# send_tx <id> <rule> <what> <expect> <from> <to> <gas> <value> <data> <raw> <created>: one transaction row,
# simulated first. <to> is empty and <created> is the predicted address for a contract creation.
send_tx() {
    simulate "$5" "$6" "$9" "$7" "$at" 0 "$8"
    if [ "$SIM" = ERROR ]; then
        hold "$1" "$2" "$3" "$4" "the node gave no answer: $SIM_DATA" "-" "-" "NOT RUN"
        flush
        echo "run-sepolia-attacks: stopping phase $phase, the node did not answer." >&2
        return 1
    fi
    if [ "$4" = SUCCESS ] && [ "$SIM" != OK ]; then
        hold "$1" "$2" "$3" "success" "simulation reverted, not sent" "$(reason "$SIM_DATA")" "-" "NOT RUN"
        if [ "$DRY" = 1 ]; then return 0; fi
        flush
        echo "run-sepolia-attacks: stopping phase $phase, a step that must succeed would fail." >&2
        return 1
    fi
    if [ "$4" != SUCCESS ] && [ "$SIM" = OK ]; then
        hold "$1" "$2" "$3" "$4" "simulation SUCCEEDED, so the transaction was not sent" "none" "-" "BROKE THE RULE"
        BROKEN=$((BROKEN + 1))
        if [ "$DRY" = 1 ]; then return 0; fi
        flush
        echo "run-sepolia-attacks: stopping phase $phase, an attack would have succeeded. Nothing more was sent." >&2
        return 1
    fi
    if [ "$DRY" = 1 ]; then
        if [ "$4" = SUCCESS ]; then
            hold "$1" "$2" "$3" "success" "simulation succeeded" "-" "dry run" "DRY RUN"
        elif matches "$SIM_DATA" "$4"; then
            hold "$1" "$2" "$3" "$4" "simulation reverted" "$(reason "$SIM_DATA")" "dry run" "DRY RUN: REFUSED AS EXPECTED"
        else
            hold "$1" "$2" "$3" "$4" "simulation reverted" "$(reason "$SIM_DATA")" "dry run" "DRY RUN: REFUSED, BUT NOT FOR THE EXPECTED REASON"
        fi
        return 0
    fi

    published=$(jrpc eth_sendRawTransaction "[\"${10}\"]")
    hash=$(printf '%s' "$published" | grep -o '"result":"0x[0-9a-fA-F]\{64\}"' | head -n 1 | sed -e 's/^"result":"//' -e 's/"$//')
    if [ -z "$hash" ]; then
        hold "$1" "$2" "$3" "$4" "the node refused the transaction: $(printf '%s' "$published" | grep -o '"message":"[^"]*"' | head -n 1)" "-" "-" "NOT RUN"
        flush
        echo "run-sepolia-attacks: stopping phase $phase, the node refused to take a transaction." >&2
        return 1
    fi
    # Asked once a second: cast's own receipt wait polls far less often than Base makes blocks.
    RECEIPT=""
    attempt=0
    while [ "$attempt" -lt 90 ]; do
        RECEIPT=$(rpc eth_getTransactionReceipt "$hash")
        case "$RECEIPT" in
            *'"blockNumber"'*) break ;;
        esac
        RECEIPT=""
        attempt=$((attempt + 1))
        sleep 1
    done
    status=$(key status)
    block=$(key blockNumber)
    used=$(key gasUsed)
    price=$(key effectiveGasPrice)
    l1=$(key l1Fee)
    if [ -z "$status" ] || [ -z "$block" ]; then
        hold "$1" "$2" "$3" "$4" "sent, but no receipt came back" "-" "[$hash]($EXPLORER/$hash)" "NOT RUN"
        flush
        echo "run-sepolia-attacks: stopping phase $phase, no receipt for $hash." >&2
        return 1
    fi
    case "$l1" in 0x*) ;; *) l1=0 ;; esac
    LAST_BLOCK=$((block))
    SENT=$((SENT + 1))
    SPENT=$((SPENT + used * price + l1))
    save_receipt "$1" "$hash"
    link="[$hash]($EXPLORER/$hash)"
    mined="mined in block $LAST_BLOCK, gas used $((used))"
    if [ "$4" = SUCCESS ]; then
        if [ "$status" = "0x1" ] && [ -n "${11}" ] && [ "$(lower "$(key contractAddress)")" != "$(lower "${11}")" ]; then
            hold "$1" "$2" "$3" "a contract at ${11}" "$mined, but the contract is at $(key contractAddress)" "-" "$link" "NOT RUN"
            flush
            echo "run-sepolia-attacks: stopping phase $phase, a contract landed at an address the plan did not predict." >&2
            return 1
        fi
        if [ "$status" = "0x1" ]; then
            [ -n "${11}" ] && mined="$mined, contract at [${11}]($EXPLORER_ADDRESS/${11})"
            case "$1" in
                S* | T*) hold "$1" "$2" "$3" "success" "$mined, status 1 (success)" "-" "$link" "SET-UP DONE" ;;
                *) hold "$1" "$2" "$3" "success, by design" "$mined, status 1 (success)" "-" "$link" "AS DESIGNED" ;;
            esac
            return 0
        fi
        hold "$1" "$2" "$3" "success" "$mined, status 0 (failed)" "-" "$link" "NOT RUN"
        flush
        echo "run-sepolia-attacks: stopping phase $phase, a step that must succeed failed on chain." >&2
        return 1
    fi
    if [ "$status" = "0x1" ]; then
        hold "$1" "$2" "$3" "$4" "$mined, status 1 (SUCCESS)" "none" "$link" "BROKE THE RULE"
        BROKEN=$((BROKEN + 1))
        flush
        echo "run-sepolia-attacks: stopping phase $phase, an attack succeeded on chain: $hash" >&2
        return 1
    fi
    # A refused transaction changes nothing, so the same call at its own block repeats its refusal.
    simulate "$5" "$6" "$9" "$7" "$(printf '0x%x' "$LAST_BLOCK")" 0 "$8"
    if [ "$SIM" = REVERT ] && matches "$SIM_DATA" "$4"; then
        hold "$1" "$2" "$3" "$4" "$mined, status 0 (failed)" "$(reason "$SIM_DATA")" "$link" "REFUSED AS EXPECTED"
    elif [ "$SIM" = REVERT ]; then
        hold "$1" "$2" "$3" "$4" "$mined, status 0 (failed)" "$(reason "$SIM_DATA")" "$link" "REFUSED, BUT NOT FOR THE EXPECTED REASON"
        BROKEN=$((BROKEN + 1))
    else
        hold "$1" "$2" "$3" "$4" "$mined, status 0 (failed)" "the reason could not be read back ($SIM)" "$link" "REFUSED, REASON NOT READ"
        BROKEN=$((BROKEN + 1))
    fi
}

# forge_plan <args>: runs the plan script. A local base-anvil fork reports an Ethereum hardfork name that stock
# forge refuses for Base, so a rehearsal plans with base-forge, the build that pairs with base-anvil.
forge_plan() {
    if [ "$LOCAL_FORK" = 1 ]; then
        FOUNDRY_PROFILE=denim "$BASE_FORGE" script "$PLAN_SCRIPT" --root "$SEC" --rpc-url "$RPC" --non-interactive "$@"
    else
        "$FORGE" script "$PLAN_SCRIPT" --root "$SEC" --rpc-url "$RPC" --hardfork base:Cobalt --non-interactive "$@"
    fi
}

# run_stage: plans one stage and works through its rows. Sets NEXT_STAGE when the plan asks for another stage.
run_stage() {
    NEXT_STAGE=""
    if [ "$ROLE" = 1 ]; then
        planned=$(forge_plan --sig "planStage(string,uint256,uint256)" "$phase" "$stage" "$RUN_ID" 2>&1)
    else
        planned=$(forge_plan --sig "plan(string)" "$phase" 2>&1)
    fi
    status_code=$?
    PLAN="$WORK/$phase.plan"
    if [ "$status_code" -ne 0 ]; then
        echo "run-sepolia-attacks: planning phase $phase stage $stage failed:" >&2
        printf '%s\n' "$planned" | tr -d '\r' | grep -i -E "error|revert|refus" | head -n 5 >&2
        return 1
    fi
    WALLET=$(printf '%s\n' "$planned" | tr -d '\r' | awk '$1 == "SECURITY_WALLET" { print $2; exit }')
    LAST_BLOCK=$(printf '%s\n' "$planned" | tr -d '\r' | awk '$1 == "BLOCK" { print $2; exit }')
    printf '%s\n' "$WALLET" > "$WORK/wallet"
    tr -d '\r' < "$PLAN" > "$PLAN.unix"
    { printf '%s\n' "$WALLET"; grep '^WALLET|' "$PLAN.unix" | cut -d'|' -f2; } | tr 'A-F' 'a-f' | sort -u > "$STAGE_WALLETS"
    echo "  stage $stage: planned at block $LAST_BLOCK, $(grep -c -v -E '^(WALLET|NEXT)\|' "$PLAN.unix") rows"
    [ "$DRY" = 1 ] || STAGE_ETH_BEFORE=$(wallet_total)

    # The plan is read on descriptor 3, so no tool called in the loop can swallow its lines.
    while IFS='|' read -r kind id rule what expect from to gas btime value data raw <&3; do
        at=$(printf '0x%x' "$LAST_BLOCK")
        case "$kind" in
            SKIP)
                # Some attacks can run once per vault. If an earlier run did run this one, its row is the evidence.
                earlier=$(grep -F -- "| $id | " "$PREVIOUS" | grep -v -F -- "| NOT RUN |" | head -n 1)
                if [ -n "$earlier" ]; then
                    flush
                    printf '%s\n' "$earlier" >> "$ROWS"
                    echo "  [$id] not run again ($expect): kept the row of the earlier run"
                else
                    hold "$id" "$rule" "$what" "-" "not run" "$expect" "-" "NOT RUN"
                fi
                ;;
            KEEP)
                flush
                cat "$PREVIOUS" >> "$ROWS"
                echo "  $what: kept the rows of the earlier run"
                ;;
            VIEW | GUARD)
                allowed "$to" || { echo "run-sepolia-attacks: $to is not in the deployment records." >&2; return 1; }
                simulate "" "$to" "$data" 0 "$at" 0
                if [ "$SIM" = OK ] && [ "$(lower "$SIM_DATA")" = "$(lower "$expect")" ]; then
                    if [ "$kind" = VIEW ]; then
                        echo "        state check passed: $what"
                        PENDING_ACTUAL="$PENDING_ACTUAL; checked: $what"
                    fi
                elif [ "$kind" = GUARD ]; then
                    flush
                    echo "run-sepolia-attacks: stopping phase $phase, the plan's assumption failed: $what (got $SIM $SIM_DATA)" >&2
                    return 1
                else
                    echo "        STATE CHECK FAILED: $what (expected $expect, got $SIM $SIM_DATA)"
                    PENDING_FAILED="state check failed: $what"
                fi
                ;;
            CALL)
                allowed "$to" || { echo "run-sepolia-attacks: $to is not in the deployment records." >&2; return 1; }
                simulate "$from" "$to" "$data" "$gas" "$at" "$btime"
                where="eth_call at block $LAST_BLOCK, nothing sent"
                [ "$btime" != 0 ] && where="eth_call at block $LAST_BLOCK with block time $btime ($(utc "$btime")), nothing sent"
                if [ "$SIM" = REVERT ] && matches "$SIM_DATA" "$expect"; then
                    hold "$id" "$rule" "$what" "$expect" "simulation reverted" "$(reason "$SIM_DATA")" "$where" "REFUSED AS EXPECTED"
                elif [ "$SIM" = REVERT ]; then
                    hold "$id" "$rule" "$what" "$expect" "simulation reverted" "$(reason "$SIM_DATA")" "$where" "REFUSED, BUT NOT FOR THE EXPECTED REASON"
                    BROKEN=$((BROKEN + 1))
                elif [ "$SIM" = OK ]; then
                    hold "$id" "$rule" "$what" "$expect" "simulation SUCCEEDED" "none" "$where" "BROKE THE RULE"
                    BROKEN=$((BROKEN + 1))
                else
                    hold "$id" "$rule" "$what" "$expect" "the node gave no answer: $SIM_DATA" "-" "$where" "NOT RUN"
                fi
                ;;
            TX)
                if [ -z "$data" ] || [ "$data" = 0x ]; then
                    allowed "$to" funds || { echo "run-sepolia-attacks: $to is not a wallet this plan derived." >&2; return 1; }
                else
                    allowed "$to" || { echo "run-sepolia-attacks: $to is not in the deployment records." >&2; return 1; }
                fi
                send_tx "$id" "$rule" "$what" "$expect" "$from" "$to" "$gas" "$value" "$data" "$raw" "" || return 1
                ;;
            CREATE)
                send_tx "$id" "$rule" "$what" SUCCESS "$from" "" "$gas" 0 "$data" "$raw" "$expect" || return 1
                ;;
            CREATEDRY)
                # forge create builds the vault's deploy transaction from chains/base/contracts with no key, as a dry run.
                created=$(cd chains/base/contracts && "$FORGE" create "$expect" --root . --rpc-url "$RPC" --unlocked --from "$from" \
                    --json --constructor-args $data 2>&1 | tr -d '\r')
                input=$(printf '%s' "$created" | grep -o '"input": *"0x[0-9a-fA-F]*"' | head -n 1 | sed 's/.*"\(0x[0-9a-fA-F]*\)"$/\1/')
                if [ -z "$input" ]; then
                    echo "run-sepolia-attacks: forge create gave no transaction for $id:" >&2
                    printf '%s\n' "$created" | grep -i error | head -n 3 >&2
                    return 1
                fi
                printf '%s' "$input" > "$WORK/forge-create.$id.input"
                echo "  [$id] $what: $(((${#input} - 2) / 2)) bytes, kept for the next stage"
                ;;
            VERIFY)
                if [ "$DRY" = 1 ] || [ "$LOCAL_FORK" = 1 ]; then
                    hold "$id" "$rule" "$what" "verified on Sourcify" "not verified: this run has no live contract to verify" "-" "-" "NOT RUN"
                    continue
                fi
                verified=$(cd chains/base/contracts && "$FORGE" verify-contract "$to" "$expect" --root . --chain "$EXPECTED_CHAIN" \
                    --verifier sourcify --constructor-args "$data" --watch 2>&1 | tr -d '\r')
                match=""
                attempt=0
                while [ -z "$match" ] && [ "$attempt" -lt 12 ]; do
                    match=$(curl -s -m 20 "https://sourcify.dev/server/v2/contract/$EXPECTED_CHAIN/$to" | grep -o '"match":"[a-z_]*"' | head -n 1 | sed 's/.*:"\(.*\)"/\1/')
                    [ -n "$match" ] || sleep 5
                    attempt=$((attempt + 1))
                done
                printf '%s' "$match" > "$WORK/sourcify.$to.txt"
                if [ "$match" = exact_match ] || [ "$match" = match ]; then
                    hold "$id" "$rule" "$what" "verified on Sourcify" "Sourcify reports $match" "-" "[Sourcify: $to](https://repo.sourcify.dev/$EXPECTED_CHAIN/$to)" "SET-UP DONE"
                else
                    hold "$id" "$rule" "$what" "verified on Sourcify" "Sourcify reports no match: $(printf '%s' "$verified" | grep -i -E 'error|fail' | head -n 1)" "-" "-" "VERIFY FAILED"
                    BROKEN=$((BROKEN + 1))
                fi
                ;;
            SWEEP)
                [ "$DRY" = 1 ] && continue
                allowed "$to" || { echo "run-sepolia-attacks: $to is not in the deployment records." >&2; return 1; }
                sweep "$id" "$from" "$to" "$gas" "$btime" "$value" "$data"
                ;;
            WAIT)
                [ "$DRY" = 1 ] && continue
                flush
                echo "  [$id] $what"
                wait_until "$expect"
                LAST_BLOCK=$("$CAST" block-number --rpc-url "$RPC" | tr -d '\r')
                ;;
            NEXT)
                [ "$DRY" = 1 ] || NEXT_STAGE=$id
                ;;
        esac
    done 3< "$PLAN.unix"
    flush
    if [ "$DRY" != 1 ]; then
        STAGE_ETH_AFTER=$(wallet_total)
        CHANGE=$((CHANGE + STAGE_ETH_BEFORE - STAGE_ETH_AFTER))
    fi
}

run_live() {
    phase=$1
    ROLE=0
    case " $ROLE_PHASES " in *" $phase "*) ROLE=1 ;; esac
    if ! due "$phase"; then
        return 0
    fi
    BROKEN=0
    SPENT=0
    SENT=0
    CHANGE=0
    RUN_ID=$(date -u '+%s')
    echo
    echo "Phase $phase (run id $RUN_ID)"
    # Before gift 7 expires the expiry phase can only try an early refund. That row is kept under its own name,
    # so running the phase again after the expiry adds to the table instead of replacing it.
    saved=$phase
    if [ "$phase" = expiry ] && [ "$(date -u '+%s')" -lt "$(field giftGExpiry)" ]; then saved=before-expiry; fi
    ROWS="$WORK/$saved.rows"
    PREVIOUS="$WORK/$saved.previous-rows"
    if [ -f "$ROWS" ]; then cp "$ROWS" "$PREVIOUS"; else : > "$PREVIOUS"; fi
    [ "$DRY" = 1 ] && ROWS="$WORK/$saved.dry-rows"
    : > "$ROWS"
    BALANCES="$WORK/$saved.balances"
    [ "$DRY" = 1 ] && BALANCES="$WORK/$saved.dry-balances"
    : > "$BALANCES"
    stage=1
    result=0
    while :; do
        run_stage || result=1
        # A plan, and the last request body, hold signed transactions. Whatever was not sent must not be left lying around.
        rm -f "$WORK/$phase.plan" "$WORK/$phase.plan.unix" "$WORK/rpc-body.json"
        [ "$result" = 0 ] && [ -n "$NEXT_STAGE" ] || break
        stage=$NEXT_STAGE
    done
    echo "  vault balance against liabilities after phase $phase"
    WHEN=$saved
    balances
    if [ "$DRY" != 1 ]; then
        printf '%s %s %s\n' "$SENT" "$SPENT" "$CHANGE" > "$WORK/$saved.spent"
        echo "  transactions sent $SENT, fees from receipts $SPENT wei (L1 data fee included), balance change across the stage wallets $CHANGE wei"
        RAN_ROLE=$((RAN_ROLE + ROLE))
    fi
    echo "  rows that need a second look in phase $phase: $BROKEN"
    return "$result"
}

# due <phase>: true unless a time-gated phase's clock has not reached its due time.
due() {
    case "$1" in
        delay-47h) due_key=delay47hDueAt ;;
        delay-48h) due_key=delay48hDueAt ;;
        rotation-48h) due_key=rotation48hDueAt ;;
        *) return 0 ;;
    esac
    due_at=$(afield "$due_key")
    echo
    if [ -z "$due_at" ]; then
        echo "Phase $1 not due: delay-start has not recorded its due time yet"
        return 1
    fi
    if [ "$(chain_time)" -lt "$due_at" ]; then
        echo "Phase $1 not due until $(utc "$due_at")"
        return 1
    fi
    return 0
}

run_fork() {
    ROWS="$WORK/fork.rows"
    : > "$ROWS"
    echo
    echo "Phase fork (a local copy of Base Sepolia at its latest block, nothing is sent)"
    if [ -n "$BASE_FORGE" ]; then
        echo "  runner: base-forge with Denim token rules, the rules Base Sepolia runs"
        out=$(FOUNDRY_PROFILE=denim "$BASE_FORGE" test --root "$SEC" --fork-url "$RPC" --match-path "src/ForkAttacks.t.sol" -vv 2>&1 | tr -d '\r')
    else
        echo "  runner: stock forge with Cobalt token rules (base-forge is not installed, so Denim-only rules are not exercised)"
        out=$("$FORGE" test --root "$SEC" --fork-url "$RPC" --hardfork base:Cobalt --match-path "src/ForkAttacks.t.sol" -vv 2>&1 | tr -d '\r')
    fi
    printf '%s\n' "$out" | grep -v "^Warning: Found unknown"
    printf '%s\n' "$out" | awk -F'|' '
        /^\[PASS\]/ { status = "PASS"; name = $0; sub(/^\[PASS\] /, "", name); sub(/\(.*/, "", name) }
        /^\[FAIL/ { status = "FAIL"; name = $0; sub(/^\[FAIL[^]]*\] /, "", name); sub(/\(.*/, "", name) }
        /^  ROW\|/ {
            verdict = status == "PASS" ? "REFUSED ON THE FORK" : "FORK TEST FAILED"
            printf "| %s | %s | %s | %s | fork test %s: %s | %s | %s |\n", $2, $3, $4, $5, name, status, $6, verdict
        }' >> "$ROWS"
    if printf '%s\n' "$out" | grep -q "^\[FAIL"; then
        echo "  a fork attack test FAILED: read the output above"
    fi
}

# end_state: the main vault's required end state, read live, one PASS or FAIL line per check.
end_state() {
    echo
    echo "Main vault state, read live at block $("$CAST" block-number --rpc-url "$RPC" | tr -d '\r')"
    forge_plan --sig "endState()" 2>&1 | tr -d '\r' | grep -o 'STATE|.*' > "$WORK/endstate.txt"
    awk -F'|' '{ printf "  %s: %s (%s)\n", $2, $3, $4 }' "$WORK/endstate.txt"
    date -u '+%Y-%m-%d %H:%M:%S UTC' > "$WORK/endstate.time"
}

RAN_ROLE=0
{
    echo "Moi GiftVault security self-audit on Base Sepolia"
    echo "RPC $RPC, chain id $CHAIN_ID, block $("$CAST" block-number --rpc-url "$RPC" | tr -d '\r'), $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
    echo "Vault $VAULT, MOISTc $MOISTC, MOISTBc $MOISTBC"
    [ "$DRY" = 1 ] && echo "DRY RUN: the first stage of every live phase is simulated with eth_call and nothing is sent."
    [ "$LOCAL_FORK" = 1 ] && echo "LOCAL FORK REHEARSAL: results go to $RESULTS."
    for phase in $PHASES; do
        case "$phase" in
            fork) run_fork ;;
            create | signatures | roles | state | extras | expiry | delay-start | approved | issuer | gates | accounting \
                | delay-47h | delay-48h | rotation-48h)
                run_live "$phase" || echo "  phase $phase stopped early"
                ;;
            table) echo "Rebuilding the table from the rows saved by earlier runs" ;;
            *) echo "run-sepolia-attacks: unknown phase $phase" >&2 ;;
        esac
        # The spend cap counts fees from receipts across every phase this order added.
        total=0
        for p in $ROLE_PHASES; do
            [ -f "$WORK/$p.spent" ] && total=$((total + $(cut -d' ' -f2 "$WORK/$p.spent")))
        done
        if [ "$total" -gt "$SPEND_CAP" ]; then
            echo "run-sepolia-attacks: the role phases have spent $total wei, over the 0.02 test ETH cap. Stopping." >&2
            break
        fi
    done
    if [ "$DRY" != 1 ] && { [ "$RAN_ROLE" -gt 0 ] || [ "$PHASES" = table ]; }; then
        end_state
    fi
} 2>&1 | tee "$WORK/last-run.log"
[ "$DRY" = 1 ] && exit 0
cat "$WORK/last-run.log" >> "$LOG"

# The table is rebuilt from every phase's saved rows, so running one phase again still gives the whole picture.
LIVE="$WORK/live.rows"
: > "$LIVE"
for phase in $LIVE_ORDER; do
    [ -f "$WORK/$phase.rows" ] || continue
    # Once gift 7 has expired and its rows exist, the earlier "come back later" note is out of date.
    if [ "$phase" = before-expiry ] && [ -s "$WORK/expiry.rows" ]; then
        grep -v '^| B2-B10 |' "$WORK/$phase.rows" >> "$LIVE"
    else
        cat "$WORK/$phase.rows" >> "$LIVE"
    fi
done
[ -f "$WORK/fork.rows" ] || : > "$WORK/fork.rows"

# A live row whose attack also has a fork test carries that test as a second line in its result cell. E1, E2 and
# E3 each run live in two parts, a and b.
ANNOTATED="$WORK/live-annotated.rows"
awk -F'|' -v OFS='|' '
    FILENAME == ARGV[1] { id = $2; gsub(/ /, "", id); t = $6; sub(/^ *fork test /, "", t); sub(/ *$/, "", t); sub(/: /, " ", t); fork[id] = t; next }
    { id = $2; gsub(/ /, "", id); base = id; if (id ~ /^E[123][ab]$/) base = substr(id, 1, 2)
      if (base in fork) $6 = $6 "<br>also on the fork: " fork[base] " "
      print }' "$WORK/fork.rows" "$LIVE" > "$ANNOTATED"

# The fork-only table keeps a fork test until every live part of it has run, with the due time of what is left.
D47=$(afield delay47hDueAt)
D48=$(afield delay48hDueAt)
DROT=$(afield rotation48hDueAt)
FORK_ONLY="$WORK/fork-only.rows"
awk -F'|' -v OFS='|' -v d47="${D47:+$(utc "${D47:-0}")}" -v d48="${D48:+$(utc "${D48:-0}")}" -v drot="${DROT:+$(utc "${DROT:-0}")}" '
    function due(part) {
        if (part == "E1b" || part == "E3a") return "waits for phase delay-47h, due " (d47 == "" ? "after delay-start runs" : d47)
        if (part == "E3b") return "waits for phase delay-48h, due " (d48 == "" ? "after delay-start runs" : d48)
        if (part == "E2b") return "waits for phase rotation-48h, due " (drot == "" ? "after delay-start runs" : drot)
        return "not sent live yet"
    }
    FILENAME == ARGV[1] { id = $2; gsub(/ /, "", id); live[id] = 1; next }
    { id = $2; gsub(/ /, "", id)
      parts = id; if (id == "E1") parts = "E1a E1b"; if (id == "E2") parts = "E2a E2b"; if (id == "E3") parts = "E3a E3b"
      n = split(parts, p, " "); missing = ""; why = ""
      for (i = 1; i <= n; i++) if (!(p[i] in live)) { missing = missing (missing == "" ? "" : ", ") p[i]; why = why (why == "" ? "" : "; ") p[i] " " due(p[i]) }
      if (missing == "") next
      $2 = " " (missing == "E3a, E3b" ? "E3" : missing) " "; $7 = " " why " "
      print }' "$LIVE" "$WORK/fork.rows" > "$FORK_ONLY"

# count <file> <text> [<text>]: rows of the file that hold every given text.
count() {
    if [ -n "${3:-}" ]; then
        grep -F -- "$2" "$1" | grep -c -F -- "$3"
    else
        grep -c -F -- "$2" "$1"
    fi
}
SENT_TOTAL=0
FEES_TOTAL=0
SENT_ROLE=0
FEES_ROLE=0
for phase in $LIVE_ORDER; do
    [ -f "$WORK/$phase.spent" ] || continue
    read -r sent fees change < "$WORK/$phase.spent"
    SENT_TOTAL=$((SENT_TOTAL + sent))
    FEES_TOTAL=$((FEES_TOTAL + fees))
    case " $ROLE_PHASES " in *" $phase "*) SENT_ROLE=$((SENT_ROLE + sent)); FEES_ROLE=$((FEES_ROLE + fees)) ;; esac
done
WALLET=$(cat "$WORK/wallet" 2>/dev/null)
{
    echo "# GiftVault attacks on Base Sepolia"
    echo
    echo "Re-run everything and rebuild this table, from the project root: \`sh chains/base/security/run-sepolia-attacks.sh\`"
    echo
    echo "- Built $(date -u '+%Y-%m-%d %H:%M:%S UTC') by chains/base/security/run-sepolia-attacks.sh. Full output: chains/base/security/results/sepolia-attacks.log."
    echo "- Target: GiftVault $VAULT on Base Sepolia (chain id $CHAIN_ID), with stand-in tokens MOISTc $MOISTC and MOISTBc $MOISTBC, plus the audit's own contracts listed below."
    echo "- Attacker: the security wallet $WALLET, and wallets derived from it for one run. Set-up and role actions are signed by the project's test owner and issuer key; approvals by its test approver keys."
    echo "- Transactions sent: $SENT_TOTAL, with fees from receipts of $FEES_TOTAL wei ($("$CAST" to-unit "$FEES_TOTAL" ether | tr -d '\r') test ETH), Base's L1 data fee included. The role phases sent $SENT_ROLE of them for $FEES_ROLE wei ($("$CAST" to-unit "$FEES_ROLE" ether | tr -d '\r') test ETH)."
    echo "- Live, mined and refused as expected: $(count "$LIVE" "| REFUSED AS EXPECTED |" "$EXPLORER"). Live, simulated with eth_call and refused as expected: $(count "$LIVE" "| REFUSED AS EXPECTED |" "eth_call at block"). Allowed by design and behaved as designed: $(count "$LIVE" "| AS DESIGNED |"). Set-up steps: $(count "$LIVE" "| SET-UP DONE |"), of which $(count "$LIVE" "| SET-UP DONE |" "$EXPLORER") are transactions and the rest checks that send nothing."
    echo "- Broke a rule: $(count "$LIVE" "BROKE THE RULE"). Refused for another reason than expected: $(count "$LIVE" "NOT FOR THE EXPECTED REASON"). Not run: $(count "$LIVE" "| NOT RUN |"). Verification failed: $(count "$LIVE" "| VERIFY FAILED |")."
    echo "- Proven on a local fork only, waiting for a live run: $(grep -c . "$FORK_ONLY"). Fork tests failed: $(count "$WORK/fork.rows" "| FORK TEST FAILED |")."
    echo
    echo "## Live attacks"
    echo
    echo "A row with a transaction link was mined on Base Sepolia with a fixed gas limit; status 0 means the vault or"
    echo "the token refused it. Its revert reason is read by repeating the same call on the state at the end of the block it was mined in, which is sound because each attack is sent on its own. A"
    echo "row marked eth_call was simulated against the live chain and nothing was sent: either it would touch a"
    echo "rehearsal gift that is to be left alone, or it sits on an exact second (an open time, an expiry) that a mined"
    echo "transaction cannot be aimed at, so the block time is set in the call. Rows whose id starts with S or T are"
    echo "the set-up and the undo around an attack: a pause, a block or a delisting is always undone in the same phase."
    echo
    echo "| id | rule | what it tries | expected refusal | actual result | revert reason | transaction | verdict |"
    echo "|---|---|---|---|---|---|---|---|"
    cat "$ANNOTATED"
    echo
    echo "## Attacks proven on a local fork, still waiting for their live run"
    echo
    echo "These ran in src/ForkAttacks.t.sol against the deployed vault's bytecode and state on a local copy of Base"
    echo "Sepolia. Their live parts wait on the 48 hour approver clocks that the delay-start phase started; each line says"
    echo "which phase runs it and when it is due."
    echo
    echo "| id | rule | what it tries | expected refusal | actual result | why it is not live yet | verdict |"
    echo "|---|---|---|---|---|---|---|"
    cat "$FORK_ONLY"
    if [ -f "$AUDIT_FILE" ]; then
        echo
        echo "## Contracts the audit deployed for these attacks"
        echo
        echo "From chains/base/security/deployments.json. The rotation and contract-approver vaults are copies of the verified GiftVault"
        echo "that exist only for E2 and A17; the gates and the plain token are the hostile contracts in src/HostileHelpers.sol."
        echo
        echo "| contract | address | creation transaction |"
        echo "|---|---|---|"
        for name in erc1271Helper rotationVault contractApproverVault revertingGate longAnswerGate burnerGate reenteringGate senderGate plainToken tokenMOISTSc; do
            address=$(afield "$name")
            [ -n "$address" ] || continue
            created=$(afield "${name}Tx")
            printf '| %s | [%s](%s/%s) | %s |\n' "$name" "$address" "$EXPLORER_ADDRESS" "$address" "${created:+[$created]($EXPLORER/$created)}"
        done
    fi
    if [ -s "$WORK/endstate.txt" ]; then
        echo
        echo "## Main vault state, read live at $(cat "$WORK/endstate.time")"
        echo
        echo "| check | result | value read |"
        echo "|---|---|---|"
        awk -F'|' '{ printf "| %s | %s | %s |\n", $3, $2, $4 }' "$WORK/endstate.txt"
    fi
    echo
    echo "## Vault balance against liabilities after each live phase"
    echo
    echo "| when | token and vault | vault balance | liabilities | surplus | verdict |"
    echo "|---|---|---|---|---|---|"
    for phase in $LIVE_ORDER; do
        [ -f "$WORK/$phase.balances" ] && sed -e 's/^| after \([^|]*\) | \(MOISTc\|MOISTBc\) |/| after \1 | \2, main vault |/' "$WORK/$phase.balances"
    done
} > "$TABLE"
echo
echo "Table written to $TABLE"
