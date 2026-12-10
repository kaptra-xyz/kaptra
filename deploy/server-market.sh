#!/usr/bin/env bash
# Builds and starts the exchange services next to node0 on this server:
#   kaptra-market  market data API (REST /api/v1 and WebSocket /ws) on 127.0.0.1:8090
#   kaptra-mm      market-making bot for the TEST network (KPTR/USDC), funded by the faucet key
# Run as root from the repository root (server-bootstrap.sh does it):
#   bash deploy/server-market.sh [chain-id]
# Set MM=0 to skip the bot. MM_FLAGS adds bot flags; by default the test bot
# runs KPTR/USDC copying the bitcoin price moves (btc option, refused outside test
# chains) and the stablecoin pairs USDT/USDC and USDE/USDC near 0.9995.
MM_FLAGS="${MM_FLAGS---follow-beta 1}"
# nginx forwards /api/v1 and /ws (web/deploy/nginx-kaptra.conf).
set -euo pipefail
cd "$(dirname "$0")/.."
CHAIN="${1:-kaptra-testnet-1}"
# KPTR against test BTC/ETH/BNB/SOL/HYPE at the real cross rates (coins from the
# v3-cross-pairs upgrade; until it runs the bot just skips these markets)
CROSS="--market ukptr,tbtc,1,x=BTC,qdec=8,fund=200000000,vol=0.0005 --market ukptr,teth,1,x=ETH,qdec=9,fund=50000000000,vol=0.0005 --market ukptr,tbnb,1,x=BNB,qdec=8,fund=20000000000,vol=0.0005 --market ukptr,tsol,1,x=SOL,qdec=9,fund=1000000000000,vol=0.0005 --market ukptr,thype,1,x=HYPE,qdec=8,fund=500000000000,vol=0.0005"
export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

echo "==> Building kaptra-market and kaptra-mm"
CGO_ENABLED=0 go build -o /tmp/kaptra-market ./cmd/kaptra-market
CGO_ENABLED=0 go build -o /tmp/kaptra-mm ./cmd/kaptra-mm
install -m 0755 /tmp/kaptra-market /usr/local/bin/kaptra-market
install -m 0755 /tmp/kaptra-mm /usr/local/bin/kaptra-mm

install -d -o kaptra -g kaptra /var/lib/kaptra-market /var/lib/kaptra-mm

cat > /etc/systemd/system/kaptra-market.service <<UNIT
[Unit]
Description=Kaptra exchange market data API
After=network-online.target kaptrad@0.service

[Service]
User=kaptra
ExecStart=/usr/local/bin/kaptra-market --rpc http://127.0.0.1:26657 --rest http://127.0.0.1:1317 --listen 127.0.0.1:8090 --data /var/lib/kaptra-market
Restart=always
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/kaptra-mm.service <<UNIT
[Unit]
Description=Kaptra market-making bot (test network only)
After=network-online.target kaptrad@0.service kaptra-market.service

[Service]
User=kaptra
ExecStart=/usr/local/bin/kaptra-mm --node tcp://127.0.0.1:26657 --chain-id $CHAIN --home /var/lib/kaptra-mm --funder-home /var/lib/kaptra/node0 --funder faucet --market ukptr,uusdc,0.10,btc --market uusdt,uusdc,0.9995,vol=0.00003,spread=0.0001,step=0.0001 --market uusde,uusdc,0.9993,vol=0.00004,spread=0.00015,step=0.0001 $CROSS --every 6s $MM_FLAGS
Restart=always
RestartSec=10
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable kaptra-market >/dev/null 2>&1 && systemctl restart kaptra-market
if [ "${MM:-1}" = 1 ]; then
  systemctl enable kaptra-mm >/dev/null 2>&1 && systemctl restart kaptra-mm
else
  systemctl disable --now kaptra-mm >/dev/null 2>&1 || true
fi

echo "==> Waiting for the market API"
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:8090/api/v1/status >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:8090/api/v1/status && echo
echo "market API: http://127.0.0.1:8090/api/v1 (public: <site>/api/v1, <site>/ws)"
