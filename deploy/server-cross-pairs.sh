#!/usr/bin/env bash
# KPTR against test BTC, ETH, BNB, SOL and HYPE on the running test network,
# without a reset (upgrade v3-cross-pairs). Run as root from this checkout.
#
#   on BOTH servers:   bash deploy/server-upgrade.sh build
#   first server:      bash deploy/server-cross-pairs.sh propose
#   on BOTH servers:   bash deploy/server-upgrade.sh switch v3-cross-pairs
#   first server, once the upgrade height has passed (about 7 minutes):
#                      bash deploy/server-cross-pairs.sh finish
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
G=/var/lib/kaptra/node0
[ -d "$G" ] || { echo "run this on the first server" >&2; exit 1; }
case "${1:-}" in
propose)
  FAUCET=$(sudo -u kaptra /usr/local/bin/kaptrad keys show faucet -a --keyring-backend test --home "$G")
  bash deploy/server-upgrade.sh propose v3-cross-pairs "{\"faucet\":\"$FAUCET\"}"
  ;;
finish)
  BIN=/usr/local/bin/kaptrad
  sudo -u kaptra $BIN query orderbook params -o json --node tcp://127.0.0.1:26657 | grep -q '"tbtc"' \
    || { echo "the upgrade has not run yet: check 'bash deploy/server-upgrade.sh status'" >&2; exit 1; }
  EXTRA=$(sed -n 's/^Environment=FAUCET_EXTRA=//p' web/deploy/kaptra-faucet.service)
  sed -i "s/^Environment=FAUCET_EXTRA=.*/Environment=FAUCET_EXTRA=$EXTRA/" /etc/systemd/system/kaptra-faucet.service
  systemctl daemon-reload && systemctl restart kaptra-faucet
  echo "faucet: $EXTRA"
  CHAIN=$(curl -fsS 127.0.0.1:26657/status | jq -r .result.node_info.network)
  bash deploy/server-market.sh "$CHAIN"
  sleep 30
  journalctl -u kaptra-mm --since -1min --no-pager | tail -5
  curl -s http://127.0.0.1:8090/api/v1/markets | jq -r '.markets[] | "\(.market) \(.last_price) \(.best_bid) \(.best_ask)"'
  ;;
*) sed -n 2,10p "$0"; exit 1 ;;
esac
