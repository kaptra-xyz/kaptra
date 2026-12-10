#!/usr/bin/env bash
# Rehearses the "v6-launch-supply" upgrade on a local one-validator chain:
# starts the chain with the OLD binary, launches a token the old way (1 billion)
# and buys some, passes the software-upgrade proposal, restarts with the NEW
# binary and checks that the old launch still trades and graduates, then
# launches a game coin with its own supply and a 20% creator share.
#   OLD=/path/kaptrad-old NEW=/path/kaptrad-new ./scripts/launch-supply-upgrade-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OLD="${OLD:?path to the running binary}"; NEW="${NEW:?path to the binary with v6-launch-supply}"
HOME_DIR="${HOME_DIR:-/tmp/kaptra-supply-test}"
H="--home $HOME_DIR"; KR="--keyring-backend test"; CHAIN_ID=kaptra-local-1
TX="--chain-id $CHAIN_ID $KR $H --gas 900000 --gas-prices 0.0025ukptr -y -o json"
LOG="$HOME_DIR.log"
J='import json,sys;d=json.load(sys.stdin)'

BIN="$OLD" HOME_DIR="$HOME_DIR" GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
height() { curl -s localhost:26657/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
until [ "$(height)" -ge 2 ]; do sleep 1; done
ok() { grep -q '"code":0' || { echo "tx failed: $1"; exit 1; }; sleep 3; }

TREAS=$($OLD keys show treasury -a $KR $H)
VAL=$($OLD keys show validator -a $KR $H)
$OLD tx bank send "$TREAS" "$VAL" 100000000uusdc $TX | ok fund
# history from before the upgrade: a default launch (1 billion) with a buy
$OLD tx launchpad launch oldcoin "Old Coin" OLD uusdc --initial-buy 1000000000 --from treasury $TX | ok "old launch"
OLDD="factory/$TREAS/oldcoin"

GOV=$($OLD query auth module-account gov -o json $H | python3 -c "$J"'["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
UP=$(( $(height) + 30 ))
cat > "$HOME_DIR/upgrade.json" <<JSON
{"messages":[{"@type":"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade","authority":"$GOV",
  "plan":{"name":"v6-launch-supply","height":"$UP","info":""}}],
 "deposit":"50000000ukptr","title":"Launch supply","summary":"creators choose the supply of their token","expedited":true}
JSON
$OLD tx gov submit-proposal "$HOME_DIR/upgrade.json" --from validator $TX | grep -q '"code":0' || { echo "proposal rejected"; exit 1; }; sleep 3
PROP=$($OLD query gov proposals -o json $H | python3 -c "$J;print(d['proposals'][-1]['id'])")
$OLD tx gov vote "$PROP" yes --from validator $TX >/dev/null
echo "proposal $PROP, upgrade at height $UP"
until grep -q 'UPGRADE "v6-launch-supply" NEEDED' "$LOG"; do sleep 2; done
kill $PID; wait $PID 2>/dev/null || true
echo "chain halted for the upgrade, starting the new binary"
$NEW start $H --api.enable >>"$LOG" 2>&1 &
PID=$!
until [ "$(height)" -gt "$UP" ]; do sleep 1; done

$NEW query launchpad launch "$OLDD" -o json $H | python3 -c "$J"'["launch"]["launch"];assert d["total_supply"]=="1000000000000000",d;assert d.get("creator_tokens","0") in ("0",""),d'
echo "OK: the launch from before the upgrade is kept (1 billion, no creator share)"
$NEW tx launchpad buy "$OLDD" 50000000000 --from treasury $TX | ok "old graduation"
$NEW query launchpad launch "$OLDD" -o json $H | python3 -c "$J"'["launch"]["launch"];assert d["graduated"],d'
echo "OK: the old launch sells out and moves to the exchange"

# a game coin: 10 million coins, 20% to the studio
$NEW tx launchpad launch gold "Game Gold" GOLD uusdc --total-supply 10000000000000 --creator-share 0.2 --from validator $TX | ok "game launch"
G="factory/$VAL/gold"
$NEW query bank balance "$VAL" "$G" -o json $H | python3 -c "$J;assert d['balance']['amount']=='2000000000000',d"
$NEW query launchpad launch "$G" -o json $H | python3 -c "$J"'["launch"]["launch"];assert d["curve_supply"]=="6344800000000",d;assert d["creator_tokens"]=="2000000000000",d'
echo "OK: the studio got 2,000,000 GOLD, 6,344,800 are on the curve"
if $NEW tx launchpad launch big "Too big" BIG uusdc --total-supply 10 --from validator $TX | grep -q '"code":0'; then
  sleep 3; $NEW query launchpad launch "factory/$VAL/big" -o json $H >/dev/null 2>&1 && { echo "a 10-unit launch was accepted"; exit 1; }
fi
echo "OK: a supply below 1,000 coins is refused"
$NEW tx launchpad buy "$G" 50000000000 --from treasury $TX | ok "game graduation"
$NEW query launchpad launch "$G" -o json $H | python3 -c "$J"'["launch"]["launch"];assert d["graduated"],d'
echo "OK: the game coin sells out and moves to the exchange"
