#!/usr/bin/env bash
# Rehearses the "v4-stop-orders" upgrade on a local one-validator chain: starts
# the chain with the OLD binary, rests an order, passes the software-upgrade
# proposal, restarts with the NEW binary and checks that the old order is still
# there and that a stop-loss waits, then fires when the price falls to it.
#   OLD=/path/kaptrad-old NEW=/path/kaptrad-new ./scripts/stop-orders-upgrade-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OLD="${OLD:?path to the running binary}"; NEW="${NEW:?path to the binary with v4-stop-orders}"
HOME_DIR="${HOME_DIR:-/tmp/kaptra-stop-test}"
H="--home $HOME_DIR"; KR="--keyring-backend test"; CHAIN_ID=kaptra-local-1
TX="--chain-id $CHAIN_ID $KR $H --gas 600000 --gas-prices 0.0025ukptr -y -o json"
LOG="$HOME_DIR.log"

BIN="$OLD" HOME_DIR="$HOME_DIR" GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
height() { curl -s localhost:26657/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
until [ "$(height)" -ge 2 ]; do sleep 1; done

TREAS=$($OLD keys show treasury -a $KR $H)
VAL=$($OLD keys show validator -a $KR $H)
$OLD tx bank send "$TREAS" "$VAL" 100000000uusdc $TX | grep -q '"code":0'; sleep 3
# history from before the upgrade: a resting bid at 0.3 USDC
$OLD tx orderbook place ukptr uusdc buy 0.3 5000000 --from treasury $TX | grep -q '"code":0'; sleep 3

GOV=$($OLD query auth module-account gov -o json $H | python3 -c 'import json,sys;d=json.load(sys.stdin)["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
UP=$(( $(height) + 30 ))
cat > "$HOME_DIR/upgrade.json" <<JSON
{"messages":[{"@type":"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade","authority":"$GOV",
  "plan":{"name":"v4-stop-orders","height":"$UP","info":""}}],
 "deposit":"50000000ukptr","title":"Stop orders","summary":"stop-loss and take-profit in the order book","expedited":true}
JSON
$OLD tx gov submit-proposal "$HOME_DIR/upgrade.json" --from validator $TX | grep -q "\"code\":0" || { echo "proposal rejected"; exit 1; }; sleep 3
PROP=$($OLD query gov proposals -o json $H | python3 -c 'import json,sys;print(json.load(sys.stdin)["proposals"][-1]["id"])')
$OLD tx gov vote "$PROP" yes --from validator $TX >/dev/null
echo "proposal $PROP, upgrade at height $UP"
until grep -q 'UPGRADE "v4-stop-orders" NEEDED' "$LOG"; do sleep 2; done
kill $PID; wait $PID 2>/dev/null || true
echo "chain halted for the upgrade, starting the new binary"
$NEW start $H --api.enable >>"$LOG" 2>&1 &
PID=$!
until [ "$(height)" -gt "$UP" ]; do sleep 1; done

$NEW query orderbook orders "$TREAS" -o json $H | grep -q '"0.300000000000000000"' && echo "OK: the order from before the upgrade is kept"
# a trade at 0.5 sets the last price
$NEW tx orderbook place ukptr uusdc sell 0.5 1000000 --from treasury $TX | grep -q '"code":0'; sleep 3
$NEW tx orderbook place ukptr uusdc buy 0.5 1000000 --time-in-force ioc --from validator $TX | grep -q '"code":0'; sleep 3
# validator's stop-loss: sell 2 KPTR when the price falls to 0.4, at 0.3 or better
$NEW tx orderbook stop ukptr uusdc sell 0.4 0.3 2000000 --time-in-force ioc --from validator $TX | grep -q '"code":0'; sleep 3
$NEW query orderbook stop-orders "$VAL" -o json $H | tee /dev/stderr | grep -q '"0.400000000000000000"'
echo "OK: the stop waits"
# the price falls to 0.4
$NEW tx orderbook place ukptr uusdc buy 0.4 1000000 --from validator $TX | grep -q '"code":0'; sleep 3
$NEW tx orderbook place ukptr uusdc sell 0.4 1000000 --time-in-force ioc --from treasury $TX | grep -q '"code":0'; sleep 4
LEFT=$($NEW query orderbook stop-orders "$VAL" -o json $H)
echo "$LEFT" | python3 -c 'import json,sys;assert not json.load(sys.stdin).get("stop_orders")'
echo "OK: the stop fired"
$NEW query orderbook book ukptr uusdc -o json $H | python3 -c 'import json,sys;m=json.load(sys.stdin)["market"];print("last price",m["last_price"]);assert m["last_price"].startswith("0.3")'
echo "OK: the stop sold into the 0.3 bid"
