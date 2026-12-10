#!/usr/bin/env bash
# Rehearses the "v3-cross-pairs" upgrade on a local one-validator chain: starts
# the chain with the OLD binary, passes the software-upgrade proposal, restarts
# with the NEW binary and checks the test coins, the faucet balance, the order
# book quotes and a KPTR/BTC order.
#   OLD=/path/kaptrad-old NEW=/path/kaptrad-new ./scripts/cross-pairs-upgrade-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OLD="${OLD:?path to the running binary}"; NEW="${NEW:?path to the binary with v3-cross-pairs}"
HOME_DIR="${HOME_DIR:-/tmp/kaptra-cross-test}"
H="--home $HOME_DIR"; KR="--keyring-backend test"; CHAIN_ID=kaptra-local-1
TX="--chain-id $CHAIN_ID $KR $H --gas 400000 --gas-prices 0.0025ukptr -y -o json"
LOG="$HOME_DIR.log"

BIN="$OLD" HOME_DIR="$HOME_DIR" GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
height() { curl -s localhost:26657/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
until [ "$(height)" -ge 2 ]; do sleep 1; done

FAUCET=$($OLD keys show treasury -a $KR $H)
GOV=$($OLD query auth module-account gov -o json $H | python3 -c 'import json,sys;d=json.load(sys.stdin)["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
UP=$(( $(height) + 30 ))
cat > "$HOME_DIR/upgrade.json" <<JSON
{"messages":[{"@type":"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade","authority":"$GOV",
  "plan":{"name":"v3-cross-pairs","height":"$UP","info":"{\"faucet\":\"$FAUCET\"}"}}],
 "deposit":"50000000ukptr","title":"Test BTC ETH BNB SOL HYPE","summary":"cross pairs","expedited":true}
JSON
$OLD tx gov submit-proposal "$HOME_DIR/upgrade.json" --from validator $TX | grep -q "\"code\":0" || { echo "proposal rejected"; exit 1; }; sleep 3
PROP=$($OLD query gov proposals -o json $H | python3 -c 'import json,sys;print(json.load(sys.stdin)["proposals"][-1]["id"])')
$OLD tx gov vote "$PROP" yes --from validator $TX >/dev/null
echo "proposal $PROP, upgrade at height $UP"
until grep -q 'UPGRADE "v3-cross-pairs" NEEDED' "$LOG"; do sleep 2; done
kill $PID; wait $PID 2>/dev/null || true
echo "chain halted for the upgrade, starting the new binary"
$NEW start $H --api.enable >>"$LOG" 2>&1 &
PID=$!
until [ "$(height)" -gt "$UP" ]; do sleep 1; done

$NEW query orderbook params -o json $H | tee /dev/stderr | grep -q '"tbtc"'
$NEW query bank balances "$FAUCET" -o json $H | grep -q '"thype"'
curl -sf "localhost:1317/cosmos/bank/v1beta1/denoms_metadata/tbtc" | grep -q '"BTC"'
echo "OK: test coins, metadata and quotes"
$NEW tx orderbook place ukptr tbtc sell 0.000103 2000000000 --from treasury $TX >/dev/null; sleep 3
$NEW query orderbook book ukptr tbtc -o json $H | tee /dev/stderr | grep -q '"price"'
echo "OK: a KPTR/BTC order rests in the book"
