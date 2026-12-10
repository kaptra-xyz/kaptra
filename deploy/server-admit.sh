#!/usr/bin/env bash
# Runs ON THE FIRST SERVER: allowlists an operator address (council key) and
# sends it test tokens for its stake (treasury key).
#   sudo ./server-admit.sh <operator address> [note] [amount in ukptr]
set -euo pipefail
ADDR="$1"; NOTE="${2:-testnet validator}"; AMOUNT="${3:-1000000000000}"
BIN=/usr/local/bin/kaptrad
G=/var/lib/kaptra/node0
CHAIN_ID=$(sed -n 's/.*"chain_id": *"\([^"]*\)".*/\1/p' "$G/config/genesis.json" | head -1)
TX="--keyring-backend test --home $G --chain-id $CHAIN_ID --gas auto --gas-adjustment 1.5 --gas-prices 0.0025ukptr -y"
run() { sudo -u kaptra "$BIN" "$@"; }
run tx permissions allow-validator "$ADDR" "$NOTE" --from council $TX >/dev/null
sleep 6
run tx bank send treasury "$ADDR" "${AMOUNT}ukptr" $TX >/dev/null
sleep 6
echo "allowed: $(run query permissions is-allowed "$ADDR" -o json)"
run query bank balances "$ADDR"
