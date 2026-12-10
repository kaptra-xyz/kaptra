#!/usr/bin/env bash
# Turns a clean Ubuntu server into a node of an EXISTING Kaptra network.
# Runs ON THE NEW SERVER as root (deploy/deploy.sh join does it for you).
#
#   sudo ./server-join.sh --main <ip of the first server> [--moniker name]   - sync a full node
#   sudo ./server-join.sh --become-validator [--stake 900000000000]          - after the council allowed and funded it
#
# Step 1 prints the operator address. The council then allowlists and funds it
# (deploy/deploy.sh join does that on the first server), then step 2 creates the validator.
set -euo pipefail

MAIN=""; MONIKER="$(hostname)"; BECOME=0; STAKE=900000000000
while [ $# -gt 0 ]; do
  case "$1" in
    --main) MAIN="$2"; shift 2 ;;
    --moniker) MONIKER="$2"; shift 2 ;;
    --become-validator) BECOME=1; shift ;;
    --stake) STAKE="$2"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

BIN=/usr/local/bin/kaptrad
HOME_DIR=/var/lib/kaptra/node
K="--keyring-backend test --home $HOME_DIR"
run() { sudo -u kaptra "$BIN" "$@"; }

if [ "$BECOME" -eq 1 ]; then
  CHAIN_ID=$(sed -n 's/.*"chain_id": *"\([^"]*\)".*/\1/p' "$HOME_DIR/config/genesis.json" | head -1)
  echo "==> Waiting for the node to catch up"
  until curl -fsS http://127.0.0.1:26657/status | grep -q '"catching_up":false'; do sleep 5; done
  PUBKEY=$(run comet show-validator --home "$HOME_DIR")
  cat > /tmp/validator.json <<JSON
{"pubkey": $PUBKEY, "amount": "${STAKE}ukptr", "moniker": "$(cat "$HOME_DIR/moniker")",
 "commission-rate": "0.10", "commission-max-rate": "0.20", "commission-max-change-rate": "0.01", "min-self-delegation": "1"}
JSON
  chmod 644 /tmp/validator.json
  run tx staking create-validator /tmp/validator.json --from operator $K --chain-id "$CHAIN_ID" \
    --gas auto --gas-adjustment 1.5 --gas-prices 0.0025ukptr -y
  sleep 8
  run query staking validator "$(run keys show operator --bech val -a $K)" | grep -E 'moniker|status|jailed' || true
  exit 0
fi

[ -n "$MAIN" ] || { echo "--main <ip> is required" >&2; exit 1; }
[ -x "$BIN" ] || { echo "$BIN not found" >&2; exit 1; }

echo "==> System packages and firewall"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq ufw curl python3 ca-certificates >/dev/null
ufw allow OpenSSH >/dev/null; ufw allow 26656/tcp >/dev/null; ufw --force enable >/dev/null
id kaptra >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/kaptra --shell /usr/sbin/nologin kaptra

echo "==> Fetching genesis and peer from $MAIN"
STATUS=$(curl -fsS "http://$MAIN:26657/status")
CHAIN_ID=$(echo "$STATUS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["node_info"]["network"])')
PEER_ID=$(echo "$STATUS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["node_info"]["id"])')

if [ ! -f "$HOME_DIR/config/genesis.json" ]; then
  run init "$MONIKER" --chain-id "$CHAIN_ID" --home "$HOME_DIR" >/dev/null 2>&1
  echo "$MONIKER" > "$HOME_DIR/moniker"
  run keys add operator $K >/dev/null 2>&1
fi
curl -fsS "http://$MAIN:26657/genesis" | python3 -c 'import json,sys; json.dump(json.load(sys.stdin)["result"]["genesis"], sys.stdout, indent=1)' > /tmp/genesis.json
install -o kaptra -m 0644 /tmp/genesis.json "$HOME_DIR/config/genesis.json"

CFG="$HOME_DIR/config/config.toml"; APP="$HOME_DIR/config/app.toml"
EXTERNAL_IP="${EXTERNAL_IP:-$(curl -fsS https://api.ipify.org || hostname -I | awk '{print $1}')}"
sed -i "s#^persistent_peers = .*#persistent_peers = \"$PEER_ID@$MAIN:26656\"#" "$CFG"
sed -i "s#^external_address = .*#external_address = \"$EXTERNAL_IP:26656\"#" "$CFG"
sed -i 's/^timeout_commit = .*/timeout_commit = "2s"/' "$CFG"
sed -i 's/^minimum-gas-prices = .*/minimum-gas-prices = "0.0025ukptr"/' "$APP"

cat > /etc/systemd/system/kaptrad.service <<UNIT
[Unit]
Description=Kaptra node
After=network-online.target
Wants=network-online.target

[Service]
User=kaptra
ExecStart=$BIN start --home $HOME_DIR
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now kaptrad >/dev/null 2>&1
systemctl restart kaptrad

echo "==> Node started (chain $CHAIN_ID). Operator address:"
run keys show operator -a $K
