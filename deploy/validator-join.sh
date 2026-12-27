#!/usr/bin/env bash
# Makes a clean Ubuntu server a VALIDATOR of the Kaptra testnet with one command
# and an invite code from the network operator (deploy/server-invite.sh new):
#
#   curl -fsSL https://kaptra.xyz/api/join/script | bash -s -- --invite <code> [--moniker name]
#
# Run as root. It downloads the source of what the network runs from the first
# server (with the invite code; no GitHub access needed), installs Go, builds
# kaptrad (once; --rebuild to build again), creates the operator
# key, redeems the invite (the network allowlists and funds the operator),
# syncs the node from a recent snapshot (state sync), then creates the
# validator, and puts the node under Cosmovisor with kaptra-autoupgrade, which
# fetch and switch the binary for every on-chain upgrade. Safe to run again: finished steps are skipped.
#
# Options: --api https://kaptra.xyz (the invite service)  --rpc <url,url> (state-sync RPC)
#          --no-build (use the kaptrad already installed)  --rebuild  --no-firewall
#          --release-key '<allowed-signers line>'  the network owner's release key: the
#             source must carry its signature, and kaptra-autoupgrade will require it for
#             every upgrade (the invite command checks this script with the same key first)
# Keys: the operator key is in /var/lib/kaptra/node (keyring "test"); the
# consensus key is /var/lib/kaptra/node/config/priv_validator_key.json. Back both up.
set -euo pipefail

# everything is in main() so that "curl | bash" reads the whole script before running it
main() {
INVITE=""; MONIKER="$(hostname)"; API="https://kaptra.xyz"; RPC=""; BUILD=auto
while [ $# -gt 0 ]; do
  case "$1" in
    --invite) INVITE="$2"; shift 2 ;;
    --ref) shift 2 ;;   # accepted for old invite commands; the source now comes from --api
    --moniker) MONIKER="$2"; shift 2 ;;
    --api) API="${2%/}"; shift 2 ;;
    --rpc) RPC="$2"; shift 2 ;;
    --no-build) BUILD=0; shift ;;
    --rebuild) BUILD=1; shift ;;
    --no-firewall) NO_FW=1; shift ;;
    --release-key) RELEASE_KEY="$2"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done
[ -n "$INVITE" ] || { echo "--invite <code> is required (ask the network operator)" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo -i)" >&2; exit 1; }

# test hooks (scripts/validator-join-test.sh): no packages/firewall/systemd, other paths
TEST="${KAPTRA_JOIN_TEST:-0}"
BIN="${KAPTRA_BIN:-/usr/local/bin/kaptrad}"
HOME_DIR="${KAPTRA_NODE_HOME:-/var/lib/kaptra/node}"
SRC=/opt/kaptra-src
GO_VERSION="${GO_VERSION:-1.25.5}"
K="--keyring-backend test --home $HOME_DIR"
if [ "$TEST" = 1 ]; then run() { "$BIN" "$@"; }; else run() { sudo -u kaptra "$BIN" "$@"; }; fi
step() { echo; echo "==> $*"; }
LOCAL=http://127.0.0.1:26657
[ "$TEST" = 1 ] && LOCAL="${KAPTRA_LOCAL_RPC:-http://127.0.0.1:36657}"

if [ "$TEST" != 1 ]; then
  step "Packages and firewall"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq make gcc curl ca-certificates jq ufw sudo tar >/dev/null
  if [ -n "${NO_FW:-}" ]; then
    echo "==> Firewall left as it is (--no-firewall): open TCP 26656 for the Kaptra peers yourself"
  elif ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow 26656/tcp >/dev/null; echo "==> Firewall already on: added TCP 26656 (Kaptra peers), nothing else changed"
  else
    # a server with other services would lose them when ufw switches on: say so
    echo "==> Turning the firewall (ufw) on: SSH and TCP 26656 stay open, EVERYTHING ELSE IS CLOSED."
    echo "    Other services on this server? Stop now (Ctrl+C, 15 s) and re-run with --no-firewall."
    sleep 15
    ufw allow OpenSSH >/dev/null; ufw allow 26656/tcp >/dev/null; ufw --force enable >/dev/null
  fi
  id kaptra >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/kaptra --shell /usr/sbin/nologin kaptra
fi

# a node that already has kaptrad keeps it: on a re-run during a scheduled upgrade a
# newer build would stop at once (kaptra-autoupgrade switches binaries)
[ "$BUILD" = auto ] && { [ -x "$BIN" ] && BUILD=0 || BUILD=1; }
if [ "$BUILD" = 1 ]; then
  step "Source from $API"
  curl -fsS --max-time 300 -H "X-Invite: $INVITE" "$API/api/join/source" -o /tmp/kaptra-src.tar.gz \
    || { echo "could not download the source: is the invite code right? ($API/api/join/source)" >&2; exit 1; }
  if [ -n "${RELEASE_KEY:-}" ]; then
    echo "$RELEASE_KEY" > /tmp/kaptra-release-signers
    curl -fsS --max-time 60 -H "X-Invite: $INVITE" "$API/api/join/source.sig" -o /tmp/kaptra-src.tar.gz.sig \
      && ssh-keygen -Y verify -f /tmp/kaptra-release-signers -I kaptra-release -n kaptra-upgrade -s /tmp/kaptra-src.tar.gz.sig < /tmp/kaptra-src.tar.gz >/dev/null \
      || { echo "the source is not signed by the release key: stopping (ask the network owner)" >&2; exit 1; }
    echo "source signature: OK"
  fi
  rm -rf $SRC.new && mkdir -p $SRC.new && tar -xzf /tmp/kaptra-src.tar.gz -C $SRC.new && rm -f /tmp/kaptra-src.tar.gz
  rm -rf $SRC && mv $SRC.new $SRC
  if ! /usr/local/go/bin/go version 2>/dev/null | grep -q "go$GO_VERSION "; then
    step "Go $GO_VERSION"
    curl -fsSL "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz" -o /tmp/go.tgz
    rm -rf /usr/local/go && tar -C /usr/local -xzf /tmp/go.tgz && rm /tmp/go.tgz
  fi
  step "Building kaptrad (a few minutes)"
  ( cd $SRC && export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local && \
    CGO_ENABLED=0 go build -ldflags "-X github.com/cosmos/cosmos-sdk/version.Name=kaptra -X github.com/cosmos/cosmos-sdk/version.AppName=kaptrad -X github.com/cosmos/cosmos-sdk/version.Version=testnet" \
      -o /tmp/kaptrad.new ./cmd/kaptrad )
  if [ -x "$BIN" ] && cmp -s /tmp/kaptrad.new "$BIN"; then :; else install -m 0755 /tmp/kaptrad.new "$BIN"; fi
fi
"$BIN" version

step "Operator key"
FRESH=0
if [ ! -f "$HOME_DIR/config/genesis.json" ]; then
  FRESH=1
  run init "$MONIKER" --chain-id tmp --home "$HOME_DIR" >/dev/null 2>&1
fi
[ -s "$HOME_DIR/moniker" ] || echo "$MONIKER" > "$HOME_DIR/moniker"
run keys show operator -a $K >/dev/null 2>&1 || run keys add operator $K >/dev/null 2>&1
OPERATOR=$(run keys show operator -a $K)
echo "operator: $OPERATOR"

step "Redeeming the invite at $API/api/join (allowlist + stake, up to 2 minutes)"
REQ=$(jq -n --arg i "$INVITE" --arg a "$OPERATOR" --arg m "$(cat "$HOME_DIR/moniker")" '{invite:$i,address:$a,moniker:$m}')
RES=""
for i in 1 2 3 4 5; do
  if RES=$(curl -sS --max-time 200 -H 'Content-Type: application/json' -d "$REQ" "$API/api/join") && \
     [ "$(echo "$RES" | jq -r .ok 2>/dev/null)" = true ]; then break; fi
  echo "   $(echo "$RES" | jq -r '.error // .' 2>/dev/null || echo "$RES")"
  case "$RES" in *"already used"*|*"unknown invite"*|*expired*|*"bad "*) exit 1 ;; esac
  sleep 30
done
[ "$(echo "$RES" | jq -r .ok)" = true ] || { echo "could not redeem the invite" >&2; exit 1; }
CHAIN_ID=$(echo "$RES" | jq -r .chain_id)
STAKE=$(echo "$RES" | jq -r .stake)
PEERS=$(echo "$RES" | jq -r .peers)
[ -n "$RPC" ] || RPC=$(echo "$RES" | jq -r '.rpc_servers | join(",")')
RPC1=${RPC%%,*}
TOKEN=$(echo "$RES" | jq -r '.update_token // empty')
if [ "$TEST" != 1 ] && [ -n "$TOKEN" ]; then
  umask 077; printf 'KAPTRA_API=%s\nKAPTRA_ADDRESS=%s\nKAPTRA_UPDATE_TOKEN=%s\n' "$API" "$OPERATOR" "$TOKEN" > /etc/kaptra-autoupgrade.env; umask 022
fi
echo "chain $CHAIN_ID, stake $STAKE, peers $PEERS"

CFG="$HOME_DIR/config/config.toml"; APP="$HOME_DIR/config/app.toml"
if [ "$FRESH" = 1 ] || ! grep -q "\"chain_id\": *\"$CHAIN_ID\"" "$HOME_DIR/config/genesis.json"; then
  step "Genesis and state sync from $RPC1"
  curl -fsS "$RPC1/genesis" | jq '.result.genesis' > /tmp/genesis.json
  [ "$(jq -r .chain_id /tmp/genesis.json)" = "$CHAIN_ID" ] || { echo "genesis from $RPC1 is not $CHAIN_ID" >&2; exit 1; }
  install -m 0644 /tmp/genesis.json "$HOME_DIR/config/genesis.json"
  [ "$TEST" = 1 ] || chown kaptra "$HOME_DIR/config/genesis.json"
  LATEST=$(curl -fsS "$RPC1/block" | jq -r .result.block.header.height)
  TRUST_H=$(( LATEST > 2000 ? LATEST - 2000 : 1 ))
  TRUST_HASH=$(curl -fsS "$RPC1/block?height=$TRUST_H" | jq -r .result.block_id.hash)
  # state sync wants two RPC servers; the same one twice is accepted
  case "$RPC" in *,*) RPCS="$RPC" ;; *) RPCS="$RPC,$RPC" ;; esac
  sed -i "/^\[statesync\]/,/^\[/{
    s#^enable = .*#enable = true#
    s#^rpc_servers = .*#rpc_servers = \"$RPCS\"#
    s#^trust_height = .*#trust_height = $TRUST_H#
    s#^trust_hash = .*#trust_hash = \"$TRUST_HASH\"#
    s#^trust_period = .*#trust_period = \"168h0m0s\"#
  }" "$CFG"
  echo "trust height $TRUST_H ($TRUST_HASH)"
fi
EXTERNAL_IP="${EXTERNAL_IP:-$(curl -fsS https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')}"
sed -i "s#^persistent_peers = .*#persistent_peers = \"$PEERS\"#" "$CFG"
[ "$TEST" = 1 ] || sed -i "s#^external_address = .*#external_address = \"$EXTERNAL_IP:26656\"#" "$CFG"
sed -i 's/^timeout_commit = .*/timeout_commit = "2s"/' "$CFG"
sed -i 's/^minimum-gas-prices = .*/minimum-gas-prices = "0.0025ukptr"/' "$APP"
# after a state-sync restore the IAVL fast-node index is not rebuilt, and reads through it
# miss state: the node stopped on the next block with "validator does not exist"
sed -i 's/^iavl-disable-fastnode = .*/iavl-disable-fastnode = true/' "$APP"

step "Starting the node"
if [ "$TEST" = 1 ]; then
  pgrep -f "kaptrad start --home $HOME_DIR" >/dev/null || \
    nohup "$BIN" start --home "$HOME_DIR" > "$HOME_DIR/node.log" 2>&1 &
else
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
  systemctl enable -q kaptrad
  systemctl restart kaptrad
fi

step "Syncing (state sync finds a snapshot, then catches up; usually 2-15 minutes)"
T0=$(date +%s)
until curl -fsS $LOCAL/status 2>/dev/null | jq -e '.result.sync_info.catching_up == false and (.result.sync_info.latest_block_height|tonumber) > 1' >/dev/null; do
  sleep 10
  H=$(curl -fsS $LOCAL/status 2>/dev/null | jq -r .result.sync_info.latest_block_height || echo -)
  echo "   $(( ($(date +%s) - T0) / 60 )) min, height ${H:-0}"
  if [ $(( $(date +%s) - T0 )) -gt 3600 ]; then echo "not synced after an hour; logs: journalctl -u kaptrad -n 50" >&2; exit 1; fi
done
# a synced node must not state-sync again after a restart
sed -i '/^\[statesync\]/,/^\[/s#^enable = .*#enable = false#' "$CFG"

N="--node tcp://127.0.0.1:${LOCAL##*:}"
VALOPER=$(run keys show operator --bech val -a $K)
if run query staking validator "$VALOPER" $N >/dev/null 2>&1; then
  step "Already a validator"
else
  step "Creating the validator with $STAKE"
  NEED=${STAKE%ukptr}
  until [ "$(run query bank balance "$OPERATOR" ukptr $N -o json | jq -r '.balance.amount // 0')" -ge "$NEED" ]; do
    echo "   waiting for the stake to arrive"; sleep 10
  done
  PUBKEY=$(run comet show-validator --home "$HOME_DIR")
  jq -n --argjson pk "$PUBKEY" --arg amt "$STAKE" --arg m "$(cat "$HOME_DIR/moniker")" \
    '{pubkey:$pk, amount:$amt, moniker:$m, "commission-rate":"0.10", "commission-max-rate":"0.20",
      "commission-max-change-rate":"0.01", "min-self-delegation":"1"}' > /tmp/validator.json
  chmod 644 /tmp/validator.json
  run tx staking create-validator /tmp/validator.json --from operator $K --chain-id "$CHAIN_ID" $N \
    --gas auto --gas-adjustment 1.5 --gas-prices 0.0025ukptr -y -o json | jq -r '"tx " + .txhash + " code " + (.code|tostring)'
  sleep 10
fi
run query staking validator "$VALOPER" $N -o json | jq '{moniker: .validator.description.moniker, status: .validator.status, jailed: (.validator.jailed // false), tokens: .validator.tokens}'
if [ "$TEST" != 1 ] && [ -f $SRC/deploy/validator-autoupgrade.sh ]; then
  step "Automatic upgrades (the node follows on-chain upgrades by itself)"
  [ -n "${RELEASE_KEY:-}" ] && bash $SRC/deploy/validator-autoupgrade.sh pin-key "$RELEASE_KEY"
  if [ -f $SRC/deploy/server-cosmovisor.sh ]; then
    # Cosmovisor swaps the binary at the upgrade height; kaptra-autoupgrade prepares it
    KAPTRA_NODE_HOME="$HOME_DIR" bash $SRC/deploy/server-cosmovisor.sh install
  else
    bash $SRC/deploy/validator-autoupgrade.sh install
  fi
fi
cat <<TXT

Done. This server is validator "$(cat "$HOME_DIR/moniker")" of $CHAIN_ID.
  status:  curl -s localhost:26657/status | jq .result.sync_info
  logs:    journalctl -u kaptrad -f
  BACK UP: $HOME_DIR/config/priv_validator_key.json and $HOME_DIR/keyring-test
TXT
}

main "$@"
