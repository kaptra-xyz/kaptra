#!/usr/bin/env bash
# Payment node (USDT via our own node) end to end on a fresh local chain: the
# KUSDT token, a signed deposit callback mints once, a withdrawal with a memo
# is paid and burned, a bad memo is refunded. The node's API is faked.
#   make install && ./scripts/node-e2e.sh
set -euo pipefail
cd "$(dirname "$0")/.."
BIN="${BIN:-kaptrad}"; HOME_DIR=/tmp/kaptra-node-e2e; H="--home $HOME_DIR"; KR="--keyring-backend test"
(cd gateway && { [ -d node_modules ] || npm ci --no-audit --no-fund; })
BIN="$BIN" HOME_DIR=$HOME_DIR ./scripts/single-node.sh >/tmp/node-e2e.log 2>&1 &
PID=$!; trap 'kill $PID 2>/dev/null || true' EXIT
until curl -sf localhost:1317/cosmos/base/tendermint/v1beta1/blocks/latest >/dev/null 2>&1; do sleep 1; done; sleep 3
GW_ADDR=$($BIN keys show treasury -a $KR $H)
USER_ADDR=$($BIN keys show validator -a $KR $H)
$BIN tx tokenfactory create kusdt "Tether USD (Kaptra node)" KUSDT 6 0 --description "e2e" --from treasury $KR $H \
  --chain-id kaptra-local-1 --gas 400000 --gas-prices 0.0025ukptr -y -o json | jq -r .raw_log; sleep 5
$BIN q tokenfactory token "factory/$GW_ADDR/kusdt" -o json | jq -c '.token | {symbol, decimals}'
KAPTRA_BIN=$BIN KAPTRA_HOME=$HOME_DIR USER_ADDR=$USER_ADDR GW_ADDR=$GW_ADDR node gateway/test/node-localnet.mjs
