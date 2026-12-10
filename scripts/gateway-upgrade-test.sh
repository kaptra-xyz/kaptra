#!/usr/bin/env bash
# Rehearses the "v2-gateway" chain upgrade on a local one-validator chain:
# starts the chain with the OLD binary, passes a software-upgrade proposal,
# lets the chain halt, restarts it with the NEW binary and checks that the
# gateway module is there with its operator. Then runs a deposit/withdrawal.
#   OLD=/path/kaptrad-old NEW=/path/kaptrad-new ./scripts/gateway-upgrade-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OLD="${OLD:?path to the binary without x/gateway}"; NEW="${NEW:?path to the binary with x/gateway}"
HOME_DIR="${HOME_DIR:-/tmp/kaptra-upgrade-test}"
H="--home $HOME_DIR"; KR="--keyring-backend test"; CHAIN_ID=kaptra-local-1
TX="--chain-id $CHAIN_ID $KR $H --gas 400000 --gas-prices 0.0025ukptr -y -o json"
LOG="$HOME_DIR.log"

BIN="$OLD" HOME_DIR="$HOME_DIR" GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
height() { curl -s localhost:26657/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
until [ "$(height)" -ge 2 ]; do sleep 1; done
wait_tx() { sleep 3; }

VAL=$($OLD keys show validator -a $KR $H)
OPERATOR=$($OLD keys show treasury -a $KR $H)
GOV=$($OLD query auth module-account gov -o json $H | python3 -c 'import json,sys;d=json.load(sys.stdin)["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
UP=$(( $(height) + 40 ))
cat > "$HOME_DIR/upgrade.json" <<JSON
{"messages":[{"@type":"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade","authority":"$GOV",
  "plan":{"name":"v2-gateway","height":"$UP","info":"{\"gateway_operators\":[\"$OPERATOR\"],\"gateway_chains\":[\"base\",\"stripe-test\"]}"}}],
 "deposit":"50000000ukptr","title":"Add the USDC gateway","summary":"x/gateway","expedited":true}
JSON
$OLD tx gov submit-proposal "$HOME_DIR/upgrade.json" --from validator $TX | grep -q "\"code\":0" || { echo "proposal rejected"; exit 1; }; wait_tx
PROP=$($OLD query gov proposals -o json $H | python3 -c 'import json,sys;print(json.load(sys.stdin)["proposals"][-1]["id"])')
$OLD tx gov vote "$PROP" yes --from validator $TX >/dev/null
echo "proposal $PROP, upgrade at height $UP"
until grep -q 'UPGRADE "v2-gateway" NEEDED' "$LOG"; do sleep 2; done
kill $PID; wait $PID 2>/dev/null || true
echo "chain halted for the upgrade, starting the new binary"
$NEW start $H --api.enable >>"$LOG" 2>&1 &
PID=$!
until [ "$(height)" -gt "$UP" ]; do sleep 1; done

$NEW query gateway params -o json $H | tee /dev/stderr | grep -q "$OPERATOR"
echo "OK: gateway is live, operator $OPERATOR"

$NEW tx gateway confirm-deposit base 0xfeed:0 "$VAL" 5000000 cos_test --from treasury $TX >/dev/null; wait_tx
$NEW tx gateway confirm-deposit base 0xFEED:0 "$VAL" 5000000 again --from treasury $TX >/dev/null || true  # must fail in the block: stats below stay at 5 USDC
wait_tx
$NEW tx gateway withdraw 2000000 base 0x1111111111111111111111111111111111111111 --from validator $TX >/dev/null; wait_tx
$NEW tx gateway complete-withdrawal 1 0xpaid --from treasury $TX >/dev/null; wait_tx
$NEW query gateway stats -o json $H | tee /dev/stderr | python3 -c '
import json,sys; s=json.load(sys.stdin)["stats"]
assert s["deposited"]=="5000000" and s["withdrawn"]=="2000000", s
print("OK: deposit, duplicate refused, withdrawal paid")'
curl -sf "localhost:1317/kaptra/gateway/v1/withdrawal/1" | grep -q COMPLETED && echo "OK: REST works"
