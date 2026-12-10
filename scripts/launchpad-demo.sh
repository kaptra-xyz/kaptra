#!/usr/bin/env bash
# Shows the launchpad on a local node started with test USDC:
#   GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh
#   ./scripts/launchpad-demo.sh
#  1. the treasury lists KPTR/USDC on the exchange (needed for the buyback);
#  2. the trader launches DOGGO for 2 USDC and buys first;
#  3. the treasury buys, the trader sells: price moves along the curve;
#  4. a big buy sells out the curve: DOGGO moves to a locked exchange pool;
#  5. fees: half went to the council treasury, half buys back KPTR and burns it.
source "$(dirname "$0")/common.sh"
require_bin

HOME_DIR="${HOME_DIR:-$HOME/.kaptra-single}"
H="--home $HOME_DIR"
NODE="--node ${NODE_URL:-tcp://127.0.0.1:26657}"
TX="$KEYRING $H $NODE --chain-id $CHAIN_ID $GAS_FLAGS -y -o json"

step() { echo; echo "=== $*"; }
jget() { grep -o "\"$1\": *\"\{0,1\}[^\",}]*" | head -1 | sed 's/.*: *"\{0,1\}//'; }
wait_tx() {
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
send_tx() {
  local res hash
  res=$("$@" $TX 2>&1) || { echo "rejected: $(echo "$res" | grep -o 'message index: 0: .*' | head -1 | sed 's/ \[cosmos.*//')"; return 0; }
  hash=$(echo "$res" | jget txhash)
  if [ -z "$hash" ]; then echo "$res"; return 0; fi
  wait_tx "$hash"
}
launch() { $BIN query launchpad launch DOGGO $NODE -o json; }
show() { launch | python3 -c '
import json,sys
v=json.load(sys.stdin)["launch"]; l=v["launch"]
print("  price %.8f USDC | market cap %.0f USDC | sold %.1f%% | raised %.2f USDC | graduated %s" % (
  float(v["price"]), float(v["market_cap"]), float(v["progress"])*100, int(l["quote_reserve"])/1e6, l.get("graduated", False)))'; }
usdc() { $BIN query bank balance "$1" uusdc $NODE -o json | jget amount; }

TREASURY=$($BIN keys show treasury -a $KEYRING $H)
TRADER=$($BIN keys show trader -a $KEYRING $H)
COUNCIL=$($BIN keys show council -a $KEYRING $H)
DOGGO="factory/$TRADER/doggo"

step "0. Gas money for the trader (10 KPTR)"
send_tx $BIN tx bank send treasury "$TRADER" 10000000ukptr

step "1. Treasury lists KPTR/USDC: 100,000 KPTR + 50,000 USDC"
send_tx $BIN tx dex create-pool ukptr 100000000000 uusdc 50000000000 --from treasury

step "2. Trader launches DOGGO (fee 2 USDC) and buys for 100 USDC in the same tx"
COUNCIL_BEFORE=$(usdc "$COUNCIL")
send_tx $BIN tx launchpad launch doggo "Doggo" DOGGO uusdc --initial-buy 100000000 \
  --description "A test meme coin" --from trader
show
$BIN query tokenfactory token DOGGO $NODE -o json | python3 -c 'import json,sys; t=json.load(sys.stdin)["token"]; print("  supply locked:", t.get("supply_locked"), "| admin renounced:", t.get("admin_renounced"))'

step "3. Treasury buys for 2,000 USDC, trader sells half of their DOGGO"
send_tx $BIN tx launchpad buy "$DOGGO" 2000000000 --from treasury
show
HALF=$(( $($BIN query bank balance "$TRADER" "$DOGGO" $NODE -o json | jget amount) / 2 ))
send_tx $BIN tx launchpad sell "$DOGGO" "$HALF" --from trader
show

step "4. Treasury buys for 20,000 USDC: the curve sells out, the rest is refunded"
send_tx $BIN tx launchpad buy "$DOGGO" 20000000000 --from treasury
show
POOL=$(launch | jget pool_id)
echo "  exchange pool $POOL:"; $BIN query dex pool "$POOL" $NODE 2>/dev/null | sed 's/^/    /' || true
send_tx $BIN tx launchpad buy "$DOGGO" 1000000 --from trader

step "5. Fees: half to the council treasury, half buys back KPTR (a few blocks)"
sleep 6
echo "  council received $(( $(usdc "$COUNCIL") - ${COUNCIL_BEFORE:-0} )) uusdc"
$BIN query launchpad stats $NODE
