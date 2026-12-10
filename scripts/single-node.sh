#!/usr/bin/env bash
# Starts a one-validator Kaptra chain on this computer.
#   ./scripts/single-node.sh          - create a fresh chain and start it
#   HOME_DIR=... ./scripts/single-node.sh
# Stop with Ctrl+C. Data lives in $HOME_DIR (default ~/.kaptra-single).
source "$(dirname "$0")/common.sh"
require_bin

HOME_DIR="${HOME_DIR:-$HOME/.kaptra-single}"
H="--home $HOME_DIR"

echo "==> Creating a fresh chain in $HOME_DIR"
rm -rf "$HOME_DIR"
$BIN init node0 --chain-id "$CHAIN_ID" $H >/dev/null 2>&1

$BIN keys add validator $KEYRING $H >/dev/null 2>&1
$BIN keys add council $KEYRING $H >/dev/null 2>&1
$BIN keys add treasury $KEYRING $H >/dev/null 2>&1
VAL=$($BIN keys show validator -a $KEYRING $H)
COUNCIL=$($BIN keys show council -a $KEYRING $H)
TREASURY=$($BIN keys show treasury -a $KEYRING $H)

TREASURY_BALANCE=$((TOTAL_SUPPLY - RESERVE - VALIDATOR_BALANCE - COUNCIL_BALANCE))
$BIN genesis add-genesis-account "$VAL" "${VALIDATOR_BALANCE}${DENOM}" $H
$BIN genesis add-genesis-account "$COUNCIL" "${COUNCIL_BALANCE}${DENOM}" $H
$BIN genesis add-genesis-account "$TREASURY" "${TREASURY_BALANCE}${DENOM}" $H
$BIN genesis fund-reserve "${RESERVE}${DENOM}" $H
$BIN genesis set-permissions-admin "$COUNCIL" $H
$BIN genesis allow-validator "$VAL" "node0 (local)" $H
tune_genesis "$HOME_DIR/config/genesis.json"
# optional extra genesis setup, e.g. GENESIS_HOOK=./scripts/launchpad-genesis.sh
if [ -n "${GENESIS_HOOK:-}" ]; then "$GENESIS_HOOK" "$HOME_DIR"; fi

$BIN genesis gentx validator "${VALIDATOR_STAKE}${DENOM}" --chain-id "$CHAIN_ID" --moniker node0 $KEYRING $H >/dev/null 2>&1
$BIN genesis collect-gentxs $H >/dev/null 2>&1
$BIN genesis validate $H
tune_node "$HOME_DIR"

echo
echo "==> Accounts (keyring: test, home: $HOME_DIR)"
echo "    validator : $VAL"
echo "    council   : $COUNCIL   (may add/remove validators)"
echo "    treasury  : $TREASURY"
echo
echo "==> Starting the node. RPC: http://localhost:26657  REST: http://localhost:1317"
echo "    In another terminal try:  $BIN query emission status --node tcp://localhost:26657"
echo
exec $BIN start $H --api.enable --api.enabled-unsafe-cors
