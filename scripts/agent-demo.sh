#!/usr/bin/env bash
# Shows spending grants for AI agents on a running localnet:
# the owner lets an agent key pay up to 30 KPTR per payment and 100 KPTR a day,
# only to one recipient, and pays the agent's gas through a fee grant, so the
# agent key holds no money at all.
source "$(dirname "$0")/common.sh"
require_bin
BASE_DIR="${BASE_DIR:-$HOME/.kaptra-localnet}"
G="--home $BASE_DIR/node0"
K="$KEYRING $G"
TX="$K --chain-id $CHAIN_ID $GAS_FLAGS -y -o json"
jget() { grep -o "\"$1\": *\"\{0,1\}[^\",}]*" | head -1 | sed 's/.*: *"\{0,1\}//'; }
run_tx() { # prints OK or the reason it was refused
  local res hash code
  res=$("$@" $TX 2>&1) || { echo "  refused: $(echo "$res" | grep -o 'message index: 0: [^[]*' | sed 's/message index: 0: //')"; return 0; }
  hash=$(echo "$res" | jget txhash); sleep 3
  code=$($BIN query tx "$hash" -o json 2>/dev/null | jget code)
  if [ "${code:-0}" = "0" ]; then echo "  OK"; else echo "  refused: $($BIN query tx "$hash" -o json | jget raw_log)"; fi
}

$BIN keys show agent $K >/dev/null 2>&1 || $BIN keys add agent $K >/dev/null 2>&1
OWNER=$($BIN keys show treasury -a $K)
AGENT=$($BIN keys show agent -a $K)
SHOP=$($BIN keys show applicant -a $K)
OTHER=$($BIN keys show council -a $K)
KPTR=000000ukptr   # append to a number of KPTR

echo "owner $OWNER"; echo "agent $AGENT (holds no tokens)"; echo "shop  $SHOP"
echo; echo "=== 1. Owner grants the agent: 30 KPTR per payment, 100 KPTR a day, only to the shop, valid 1 day"
run_tx $BIN tx agent grant "$AGENT" --daily-limit 100${KPTR} --per-payment-limit 30${KPTR} \
  --allowed-recipients "$SHOP" --expires-at $(( $(date +%s) + 86400 )) --label demo-agent --from treasury
echo "=== 2. Owner pays the agent's gas (fee grant), so the agent key needs no money"
run_tx $BIN tx feegrant grant "$OWNER" "$AGENT" --spend-limit 5${KPTR} --from treasury
AG="--from agent --fee-granter $OWNER"
echo "=== 3. Agent pays the shop 20 KPTR"; run_tx $BIN tx agent pay "$OWNER" "$SHOP" 20${KPTR} $AG
echo "=== 4. Agent tries 40 KPTR in one payment"; run_tx $BIN tx agent pay "$OWNER" "$SHOP" 40${KPTR} $AG
echo "=== 5. Agent pays 30 + 30 KPTR, then tries 30 more (daily limit 100)"
run_tx $BIN tx agent pay "$OWNER" "$SHOP" 30${KPTR} $AG
run_tx $BIN tx agent pay "$OWNER" "$SHOP" 30${KPTR} $AG
run_tx $BIN tx agent pay "$OWNER" "$SHOP" 30${KPTR} $AG
echo "=== 6. Agent tries to pay someone not on the list"; run_tx $BIN tx agent pay "$OWNER" "$OTHER" 1${KPTR} $AG
echo "=== 7. Grant status"; $BIN query agent grant "$OWNER" "$AGENT" | grep -A3 -E 'spent_today|remaining_today'
echo "=== 8. Owner revokes the agent, and the agent tries again"
run_tx $BIN tx agent revoke "$AGENT" --from treasury
run_tx $BIN tx agent pay "$OWNER" "$SHOP" 1${KPTR} $AG
echo; echo "agent balance: $($BIN query bank balances "$AGENT" -o json | jget amount | grep . || echo 0)"
