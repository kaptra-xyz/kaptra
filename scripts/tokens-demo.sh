#!/usr/bin/env bash
# Shows the token factory on a running single node (./scripts/single-node.sh):
#   1. the treasury creates COFFEE with a cap of 10,000,000 and pays 100 KPTR;
#   2. it mints more, up to the cap, and the cap holds;
#   3. it freezes the supply forever and renounces the admin role;
#   4. a fixed-supply token is created in one step;
#   5. a reserved symbol (KPTR, USDC...) is refused.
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
  res=$("$@" $TX 2>&1) || { echo "rejected: $(echo "$res" | grep -o 'message index: 0: .*' | head -1)"; return 0; }
  hash=$(echo "$res" | jget txhash)
  if [ -z "$hash" ]; then echo "$res"; return 0; fi
  echo "tx $hash"
  wait_tx "$hash"
}

ME=$($BIN keys show treasury -a $KEYRING $H)
COFFEE="factory/$ME/coffee"
kptr() { $BIN query bank balance "$ME" ukptr $NODE -o json | jget amount; }

step "Creation fee"
$BIN query tokenfactory params $NODE

step "1. Create COFFEE: 6 decimals, 1,000,000 now, cap 10,000,000 (amounts in base units)"
BEFORE=$(kptr)
send_tx $BIN tx tokenfactory create coffee "Coffee Coin" COFFEE 6 1000000000000 \
  --max-supply 10000000000000 --description "Pay for coffee" --uri https://example.org/coffee.png --from treasury
AFTER=$(kptr)
echo "treasury paid $((BEFORE - AFTER)) ukptr (fee 100 KPTR + gas)"
$BIN query tokenfactory token "$COFFEE" $NODE

step "2. Mint 9,000,000 more (reaches the cap), then 1 more (refused)"
send_tx $BIN tx tokenfactory mint "9000000000000$COFFEE" --from treasury
send_tx $BIN tx tokenfactory mint "1$COFFEE" --from treasury

step "3. Burn 500,000, freeze the supply, renounce the admin role"
send_tx $BIN tx tokenfactory burn "500000000000$COFFEE" --from treasury
send_tx $BIN tx tokenfactory freeze-supply "$COFFEE" --from treasury
send_tx $BIN tx tokenfactory change-admin "$COFFEE" "" --from treasury
$BIN query tokenfactory token COFFEE $NODE

step "4. Fixed-supply token in one step"
send_tx $BIN tx tokenfactory create meme "Meme" MEME 0 21000000 --fixed-supply --from treasury
send_tx $BIN tx tokenfactory mint "1factory/$ME/meme" --from treasury

step "5. Reserved symbol"
send_tx $BIN tx tokenfactory create fake "Fake Kaptra" KPTR 6 1 --from treasury

step "All tokens (newest first)"
$BIN query tokenfactory tokens $NODE
echo
echo "REST: curl 'http://localhost:1317/kaptra/tokenfactory/v1/token?denom=COFFEE'"
