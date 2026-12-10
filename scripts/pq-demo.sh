#!/usr/bin/env bash
# Shows a post-quantum account on a running localnet: creates an ML-DSA-44 key,
# funds it, sends two payments signed with it, and shows that a payment changed
# after signing is refused.
source "$(dirname "$0")/common.sh"
require_bin
BASE_DIR="${BASE_DIR:-$HOME/.kaptra-localnet}"
G="--home $BASE_DIR/node0"
K="$KEYRING $G"
C="--chain-id $CHAIN_ID"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
code_of() { grep -o '"code":[0-9]*' | head -1 | cut -d: -f2; }
log_of() { grep -o '"raw_log":"[^"]*"' | head -1 | cut -d'"' -f4; }

NAME="${1:-pq-demo}"
if PQ=$($BIN pq show "$NAME" $G 2>/dev/null); then :; else PQ=$($BIN pq keygen "$NAME" $G); fi
SHOP=$($BIN keys show applicant -a $K)
echo "post-quantum address $PQ (ML-DSA-44, key in $BASE_DIR/node0/pq-keys/$NAME.json)"

echo; echo "=== 1. Treasury sends 1000 KPTR to the post-quantum address"
$BIN tx bank send treasury "$PQ" 1000000000ukptr $K $C $GAS_FLAGS -y >/dev/null 2>&1; sleep 4

pay() { # amount [tamper]
  $BIN tx bank send "$PQ" "$SHOP" "$1" $C --gas 300000 --fees 1000ukptr --generate-only $G > "$TMP/u.json" 2>/dev/null
  $BIN pq sign "$TMP/u.json" "$NAME" $G $C > "$TMP/s.json"
  [ -n "${2:-}" ] && sed -i.bak "s/\"amount\":\"${1%ukptr}\"/\"amount\":\"$2\"/" "$TMP/s.json"
  local res; res=$($BIN tx broadcast "$TMP/s.json" $G -o json 2>&1)
  if [ "$(echo "$res" | code_of)" = "0" ]; then echo "  OK (signed tx is $(wc -c < "$TMP/s.json") bytes)"; else echo "  refused: $(echo "$res" | log_of)"; fi
  sleep 4
}
echo; echo "=== 2. Two payments of 1 KPTR to the shop, signed with ML-DSA"
pay 1000000ukptr; pay 1000000ukptr
echo; echo "=== 3. Someone changes the amount to 9 KPTR after signing"
pay 1000000ukptr 9000000
echo; echo "=== Account key type and balance"
echo "key type: $($BIN query auth account "$PQ" -o json | grep -o "kaptra.crypto.mldsa44.PubKey" | head -1)"
$BIN query bank balance "$PQ" ukptr | grep amount
