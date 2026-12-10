#!/usr/bin/env bash
# x/gateway + gateway service end to end on a fresh local chain: a card
# purchase webhook credits dollars once, a withdrawal is paid and recorded.
# Stripe and Base are simulated; kaptrad transactions are real.
#   make install && ./scripts/gateway-e2e.sh
set -euo pipefail
cd "$(dirname "$0")/.."
BIN="${BIN:-kaptrad}"; HOME_DIR=/tmp/kaptra-gateway-e2e; H="--home $HOME_DIR"; KR="--keyring-backend test"
(cd gateway && { [ -d node_modules ] || npm ci --no-audit --no-fund; })
hook() { # genesis: the treasury key is the gateway operator, test card credits allowed
  ./scripts/launchpad-genesis.sh "$1"
  OP=$($BIN keys show treasury -a $KR --home "$1")
  python3 - "$1/config/genesis.json" "$OP" <<'PY'
import json, sys
p, op = sys.argv[1], sys.argv[2]
g = json.load(open(p)); g["app_state"]["gateway"]["params"]["operators"] = [op]
g["app_state"]["gateway"]["params"]["chains"] = ["base", "stripe-test"]
json.dump(g, open(p, "w"))
PY
}
export -f hook; export BIN KR
printf '#!/usr/bin/env bash\nhook "$1"\n' > /tmp/gateway-e2e-hook.sh; chmod +x /tmp/gateway-e2e-hook.sh
BIN="$BIN" HOME_DIR=$HOME_DIR GENESIS_HOOK=/tmp/gateway-e2e-hook.sh ./scripts/single-node.sh >/tmp/gateway-e2e.log 2>&1 &
PID=$!; trap 'kill $PID 2>/dev/null || true' EXIT
until curl -sf localhost:1317/kaptra/gateway/v1/params >/dev/null 2>&1; do sleep 1; done; sleep 3
USER_ADDR=$($BIN keys show validator -a $KR $H)
# the user first needs gateway dollars to withdraw: a test-card credit
$BIN tx gateway confirm-deposit stripe-test checkout:cs_seed "$USER_ADDR" 3000000 seed --from treasury $KR $H --chain-id kaptra-local-1 --gas 300000 --gas-prices 0.0025ukptr -y >/dev/null; sleep 4
$BIN tx gateway withdraw 2000000 base 0x1111111111111111111111111111111111111111 --from validator $KR $H --chain-id kaptra-local-1 --gas 300000 --gas-prices 0.0025ukptr -y >/dev/null; sleep 4
KAPTRA_BIN=$BIN KAPTRA_HOME=$HOME_DIR USER_ADDR=$USER_ADDR node gateway/test/localnet.mjs
