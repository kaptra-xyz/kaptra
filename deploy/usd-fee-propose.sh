#!/usr/bin/env bash
# Proposes the "v9-usd-fee" upgrade on the FIRST server ($10 token creation fee).
# The fee may be paid in the launchpad's 6-decimal stablecoins and, when the
# USDT gateway is set up, in its KUSDT (factory/<gateway>/kusdt).
#   bash deploy/usd-fee-propose.sh            # $10
#   USD_FEE=5000000 bash deploy/usd-fee-propose.sh   # $5
set -euo pipefail
cd "$(dirname "$0")/.."
K=/usr/local/bin/kaptrad; HOME_DIR=/var/lib/kaptra/node0; NODE=tcp://127.0.0.1:26657
Q=$(sudo -u kaptra $K q launchpad params -o json --node $NODE | jq -c '[.params.quotes[]? | select((.decimals|tonumber) == 6) | .denom]')
OP=$(sudo -u kaptra $K keys show gateway -a --keyring-backend test --home $HOME_DIR 2>/dev/null || true)
if [ -n "$OP" ] && sudo -u kaptra $K q tokenfactory token "factory/$OP/kusdt" --node $NODE -o json >/dev/null 2>&1; then
  Q=$(echo "$Q" | jq -c --arg t "factory/$OP/kusdt" '. + [$t] | unique')
fi
INFO=$(jq -cn --arg f "${USD_FEE:-10000000}" --argjson d "$Q" '{usd_fee: $f, usd_denoms: $d}')
echo "==> v9-usd-fee: $INFO"
bash deploy/server-upgrade.sh propose v9-usd-fee "$INFO"
