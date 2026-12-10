#!/usr/bin/env bash
# Shows the Kaptra rules on a running localnet (./scripts/localnet.sh start):
#   1. the supply cap and the reward reserve;
#   2. part of every fee is burned;
#   3. an address that is not on the allowlist can not become a validator;
#   4. the licensing council allows it, and then it can;
#   5. revoking it jails the validator.
source "$(dirname "$0")/common.sh"
require_bin

BASE_DIR="${BASE_DIR:-$HOME/.kaptra-localnet}"
G="--home $BASE_DIR/node0"
NODE="--node tcp://127.0.0.1:26657"
TX="$KEYRING $G $NODE --chain-id $CHAIN_ID $GAS_FLAGS -y -o json"

step() { echo; echo "=== $*"; }
# jget KEY: print the first value of KEY from JSON on stdin (no jq needed)
jget() { grep -o "\"$1\": *\"\{0,1\}[^\",}]*" | head -1 | sed 's/.*: *"\{0,1\}//'; }
wait_tx() { # wait until a tx is in a block, print its result code and log
  local hash="$1"
  for _ in $(seq 1 20); do
    if out=$($BIN query tx "$hash" $NODE -o json 2>/dev/null); then
      code=$(echo "$out" | jget code)
      if [ "${code:-0}" = "0" ]; then echo "result: OK (block $(echo "$out" | jget height))"
      else echo "result: FAILED - $(echo "$out" | jget raw_log)"; fi
      return 0
    fi
    sleep 1
  done
  echo "tx $hash not found" >&2; return 1
}
send_tx() { # run a tx command, print the hash, wait for inclusion
  local res hash
  res=$("$@" $TX 2>&1) || { echo "rejected: $(echo "$res" | grep -o 'message index: 0: .*\[' | sed 's/message index: 0: //; s/ \[$//')"; return 0; }
  hash=$(echo "$res" | jget txhash)
  if [ -z "$hash" ]; then echo "$res"; return 0; fi
  echo "tx $hash"
  wait_tx "$hash"
}
status() { $BIN query emission status $NODE; }

APPLICANT=$($BIN keys show applicant -a $KEYRING $G)
TREASURY=$($BIN keys show treasury -a $KEYRING $G)

step "1. Supply cap and reward reserve (amounts in ukptr, 1 KPTR = 1,000,000 ukptr)"
status

step "2. Sending 100 KPTR from treasury to applicant; half of the fee is burned"
BURNED_BEFORE=$($BIN query emission status $NODE -o json | jget total_burned)
send_tx $BIN tx bank send treasury "$APPLICANT" 100000000ukptr
sleep 3
BURNED_AFTER=$($BIN query emission status $NODE -o json | jget total_burned)
echo "total_burned: $BURNED_BEFORE -> $BURNED_AFTER ukptr"

step "3. The applicant tries to become a validator without a licence"
TMP_HOME=$(mktemp -d)
$BIN init applicant-node --chain-id "$CHAIN_ID" --home "$TMP_HOME" >/dev/null 2>&1
PUBKEY=$($BIN comet show-validator --home "$TMP_HOME")
cat > "$TMP_HOME/validator.json" <<JSON
{
  "pubkey": $PUBKEY,
  "amount": "1000000000ukptr",
  "moniker": "applicant",
  "commission-rate": "0.10",
  "commission-max-rate": "0.20",
  "commission-max-change-rate": "0.01",
  "min-self-delegation": "1"
}
JSON
send_tx $BIN tx staking create-validator "$TMP_HOME/validator.json" --from applicant
echo "is the applicant allowed? $($BIN query permissions is-allowed "$APPLICANT" $NODE -o json | jget allowed | grep . || echo false)"

step "4. The licensing council adds the applicant to the allowlist"
send_tx $BIN tx permissions allow-validator "$APPLICANT" "Demo Validator LLC, licence #001" --from council
echo "is the applicant allowed? $($BIN query permissions is-allowed "$APPLICANT" $NODE -o json | jget allowed | grep . || echo false)"
echo "--- now create-validator succeeds:"
send_tx $BIN tx staking create-validator "$TMP_HOME/validator.json" --from applicant
VALOPER=$($BIN keys show applicant --bech val -a $KEYRING $G)
OUT=$($BIN query staking validator "$VALOPER" $NODE -o json)
echo "validator 'applicant': status=$(echo "$OUT" | jget status) jailed=$(echo "$OUT" | jget jailed | grep . || echo false)"

step "5. The council revokes the licence; the validator is jailed at the end of the block"
send_tx $BIN tx permissions revoke-validator "$APPLICANT" --from council
sleep 3
OUT=$($BIN query staking validator "$VALOPER" $NODE -o json)
echo "validator 'applicant': status=$(echo "$OUT" | jget status) jailed=$(echo "$OUT" | jget jailed | grep . || echo false)"

rm -rf "$TMP_HOME"
echo
echo "Demo finished."
