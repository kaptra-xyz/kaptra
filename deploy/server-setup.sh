#!/usr/bin/env bash
# Turns a clean Ubuntu 22.04/24.04 server into a public Kaptra test network.
# Runs ON THE SERVER as root. Normally started by deploy/deploy.sh, which
# uploads the kaptrad binary and the scripts first.
#
#   sudo ./server-setup.sh [--validators N] [--reset]
#
# Result: N validators as systemd services (kaptrad@0 ... kaptrad@N-1).
# Node 0 is public: P2P 26656, RPC 26657, REST 1317, gRPC 9090.
set -euo pipefail

VALIDATORS=4
RESET=0
while [ $# -gt 0 ]; do
  case "$1" in
    --validators) VALIDATORS="$2"; shift 2 ;;
    --reset) RESET=1; shift ;;
    --replace-binary) shift ;; # handled by server-bootstrap.sh
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
BIN=/usr/local/bin/kaptrad
BASE_DIR=/var/lib/kaptra
CHAIN_ID="${CHAIN_ID:-kaptra-testnet-1}"

[ -x "$BIN" ] || { echo "$BIN not found: upload the binary first (deploy/deploy.sh does it)" >&2; exit 1; }

echo "==> System packages and firewall"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ufw curl ca-certificates >/dev/null
ufw allow OpenSSH >/dev/null
for p in 26656 26657 1317 9090; do ufw allow "$p/tcp" >/dev/null; done
ufw --force enable >/dev/null

id kaptra >/dev/null 2>&1 || useradd --system --create-home --home-dir "$BASE_DIR" --shell /usr/sbin/nologin kaptra

EXTERNAL_IP="${EXTERNAL_IP:-$(curl -fsS https://api.ipify.org || hostname -I | awk '{print $1}')}"
echo "    external IP: $EXTERNAL_IP"

if [ -f "$BASE_DIR/nodes" ] && [ "$RESET" -eq 0 ]; then
  echo "==> Network already exists in $BASE_DIR, keeping it (use --reset to start over)"
else
  echo "==> Creating a fresh test network: $VALIDATORS validators, chain $CHAIN_ID"
  systemctl stop 'kaptrad@*' 2>/dev/null || true
  rm -rf "${BASE_DIR:?}"/node* "$BASE_DIR/nodes"
  sudo -u kaptra env HOME="$BASE_DIR" BIN="$BIN" BASE_DIR="$BASE_DIR" CHAIN_ID="$CHAIN_ID" GENESIS_HOOK="${GENESIS_HOOK:-}" \
    PUBLIC=1 EXTERNAL_IP="$EXTERNAL_IP" bash "$ROOT/scripts/localnet.sh" init "$VALIDATORS"
fi

echo "==> systemd services"
cat > /etc/systemd/system/kaptrad@.service <<UNIT
[Unit]
Description=Kaptra validator node %i
After=network-online.target
Wants=network-online.target

[Service]
User=kaptra
ExecStart=$BIN start --home $BASE_DIR/node%i
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
N=$(cat "$BASE_DIR/nodes")
for i in $(seq 0 $((N - 1))); do
  systemctl enable --now "kaptrad@$i" >/dev/null 2>&1
done

echo "==> Waiting for blocks"
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:26657/status 2>/dev/null | grep -q '"latest_block_height":"[1-9]'; then break; fi
  sleep 2
done
H=$(curl -fsS http://127.0.0.1:26657/status | sed -n 's/.*"latest_block_height":"\([0-9]*\)".*/\1/p')
NODE_ID=$(sudo -u kaptra $BIN comet show-node-id --home "$BASE_DIR/node0")

cat <<INFO

Kaptra test network is running.
  chain id : $CHAIN_ID
  height   : ${H:-unknown}
  RPC      : http://$EXTERNAL_IP:26657
  REST     : http://$EXTERNAL_IP:1317
  gRPC     : $EXTERNAL_IP:9090
  peer     : $NODE_ID@$EXTERNAL_IP:26656
  genesis  : $BASE_DIR/node0/config/genesis.json
Logs: journalctl -u kaptrad@0 -f
Test keys (council, treasury, applicant, faucet) are in $BASE_DIR/node0, keyring "test".
They are for the TEST network only.
INFO
