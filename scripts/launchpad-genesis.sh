#!/usr/bin/env bash
# Genesis hook for a local launchpad playground (used by launchpad-demo.sh):
#   GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh
# Adds a test stablecoin "uusdc" (stands in for USDC that arrives over IBC on
# the real network), gives it to the treasury and the council, and turns the
# launchpad on with it. The council address receives the treasury share.
source "$(dirname "$0")/common.sh"
HOME_DIR="$1"
H="--home $HOME_DIR"
TREASURY=$($BIN keys show treasury -a $KEYRING $H)
COUNCIL=$($BIN keys show council -a $KEYRING $H)
$BIN keys add trader $KEYRING $H >/dev/null 2>&1
TRADER=$($BIN keys show trader -a $KEYRING $H)

# test USDC, USDT and USDe (6 decimals; USDT/USDC and USDE/USDC are test stablecoin markets): 1,000,000 to the treasury, 100,000 to a trader.
# No extra KPTR here: the 1 billion cap is enforced from the first block.
$BIN genesis add-genesis-account "$TREASURY" "1000000000000uusdc,1000000000000uusde,1000000000000uusdt" $H --append
$BIN genesis add-genesis-account "$TRADER" "100000000000uusdc" $H
# on a public testnet the faucet hands out test USDC too
if FAUCET=$($BIN keys show faucet -a $KEYRING $H 2>/dev/null); then
  $BIN genesis add-genesis-account "$FAUCET" "10000000000000uusdc,10000000000000uusde,10000000000000uusdt" $H --append
fi

python3 - "$HOME_DIR/config/genesis.json" "$COUNCIL" <<'PY'
import json, sys
path, council = sys.argv[1], sys.argv[2]
g = json.load(open(path))
p = g["app_state"]["launchpad"]["params"]
p["quotes"] = [{
    "denom": "uusdc", "symbol": "USDC", "decimals": 6,
    "virtual_reserve": "5000000000", "creation_fee": "2000000", "graduation_fee": "300000000",
}]
p["treasury"] = council
# the order book quotes in USDC first, then KPTR (so KPTR/USDC, TOKEN/USDC, TOKEN/KPTR)
if "orderbook" in g["app_state"]:
    g["app_state"]["orderbook"]["params"]["quote_denoms"] = ["uusdc", "ukptr"]
for base, sym, name in [("uusdc", "USDC", "USD Coin (test)"), ("uusdt", "USDT", "Tether USD (test)"), ("uusde", "USDE", "Ethena USDe (test)")]:
    disp = base[1:]
    g["app_state"]["bank"]["denom_metadata"].append({
        "description": "Test stablecoin for the test network", "base": base, "display": disp,
        "name": name, "symbol": sym,
        "denom_units": [{"denom": base, "exponent": 0}, {"denom": disp, "exponent": 6}],
    })
json.dump(g, open(path, "w"), indent=1)
PY
echo "launchpad: test USDC added, treasury share goes to the council $COUNCIL"

# USDC gateway (x/gateway): a "gateway" key operates it; on a test network it
# also credits Stripe test-mode card payments ("stripe-test"). deploy/server-gateway.sh
# runs the service with this key.
$BIN keys show gateway $KEYRING $H >/dev/null 2>&1 || $BIN keys add gateway $KEYRING $H >/dev/null 2>&1
GATEWAY=$($BIN keys show gateway -a $KEYRING $H)
python3 - "$HOME_DIR/config/genesis.json" "$GATEWAY" <<'PY'
import json, sys
path, op = sys.argv[1], sys.argv[2]
g = json.load(open(path))
if "gateway" in g["app_state"]:
    p = g["app_state"]["gateway"]["params"]
    p["operators"] = [op]
    p["chains"] = ["base", "stripe-test"]
    json.dump(g, open(path, "w"), indent=1)
PY
echo "gateway: operator $GATEWAY (chains base, stripe-test)"
