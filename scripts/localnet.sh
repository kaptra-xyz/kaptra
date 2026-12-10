#!/usr/bin/env bash
# A local Kaptra network of several validators, all on this computer.
#   ./scripts/localnet.sh start [N]   - create a fresh network of N validators (default 4) and start it
#   ./scripts/localnet.sh init [N]    - only create the configs (used by deploy/ for servers)
#   ./scripts/localnet.sh stop        - stop all nodes
#   ./scripts/localnet.sh status      - show block height of every node
# Data and logs live in $BASE_DIR (default ~/.kaptra-localnet).
# Node i listens on RPC 26657+10*i, P2P 26656+10*i, gRPC 9090+10*i, REST 1317+10*i.
source "$(dirname "$0")/common.sh"

BASE_DIR="${BASE_DIR:-$HOME/.kaptra-localnet}"

port() { echo $(( $1 + 10 * $2 )); }

set_ports() {
  local home="$1" i="$2"
  local cfg="$home/config/config.toml" app="$home/config/app.toml"
  sedi "s#^laddr = \"tcp://127.0.0.1:26657\"#laddr = \"tcp://127.0.0.1:$(port 26657 "$i")\"#" "$cfg"
  sedi "s#^laddr = \"tcp://0.0.0.0:26656\"#laddr = \"tcp://0.0.0.0:$(port 26656 "$i")\"#" "$cfg"
  sedi "s#^pprof_laddr = .*#pprof_laddr = \"localhost:$(port 6060 "$i")\"#" "$cfg"
  sedi 's#^allow_duplicate_ip = .*#allow_duplicate_ip = true#' "$cfg"
  sedi 's#^addr_book_strict = .*#addr_book_strict = false#' "$cfg"
  sedi "s#^address = \"localhost:9090\"#address = \"localhost:$(port 9090 "$i")\"#" "$app"
  sedi "s#^address = \"tcp://localhost:1317\"#address = \"tcp://localhost:$(port 1317 "$i")\"#" "$app"
  # enable REST API on every node
  awk 'BEGIN{s=0} /^\[api\]/{s=1} s==1 && /^enable = /{sub(/false/,"true"); s=0} {print}' "$app" > "$app.tmp" && mv "$app.tmp" "$app"
}

# make_public opens node0 to the internet: RPC, REST and gRPC on all
# interfaces, CORS for browser wallets, and the external P2P address.
make_public() {
  local home="$1" cfg="$1/config/config.toml" app="$1/config/app.toml"
  sedi 's#^laddr = "tcp://127.0.0.1:26657"#laddr = "tcp://0.0.0.0:26657"#' "$cfg"
  sedi 's#^cors_allowed_origins = .*#cors_allowed_origins = ["*"]#' "$cfg"
  if [ -n "${EXTERNAL_IP:-}" ]; then
    sedi "s#^external_address = .*#external_address = \"$EXTERNAL_IP:26656\"#" "$cfg"
  fi
  sedi 's#^address = "tcp://localhost:1317"#address = "tcp://0.0.0.0:1317"#' "$app"
  sedi 's#^enabled-unsafe-cors = .*#enabled-unsafe-cors = true#' "$app"
  sedi 's#^address = "localhost:9090"#address = "0.0.0.0:9090"#' "$app"
}

cmd_stop() {
  if [ -d "$BASE_DIR" ]; then
    for f in "$BASE_DIR"/node*/kaptrad.pid; do
      [ -f "$f" ] || continue
      kill "$(cat "$f")" 2>/dev/null || true
      rm -f "$f"
    done
  fi
  echo "localnet stopped"
}

cmd_status() {
  for home in "$BASE_DIR"/node*; do
    [ -d "$home" ] || continue
    i="${home##*node}"
    h=$($BIN status --node "tcp://127.0.0.1:$(port 26657 "$i")" 2>/dev/null | sed -n 's/.*"latest_block_height":"\([0-9]*\)".*/\1/p')
    echo "node$i  rpc=tcp://127.0.0.1:$(port 26657 "$i")  height=${h:-down}"
  done
}

cmd_start() {
  cmd_init "$@"
  launch_nodes
  wait_first_blocks
}

cmd_init() {
  require_bin
  local n="${1:-4}"
  cmd_stop >/dev/null
  rm -rf "$BASE_DIR"/node* "$BASE_DIR/nodes"   # keep the folder itself: it may be a home directory in a root-owned parent
  mkdir -p "$BASE_DIR"
  local g="$BASE_DIR/node0"

  echo "==> Initialising $n validators in $BASE_DIR"
  for i in $(seq 0 $((n - 1))); do
    local home="$BASE_DIR/node$i"
    $BIN init "node$i" --chain-id "$CHAIN_ID" --home "$home" >/dev/null 2>&1
    $BIN keys add "val$i" $KEYRING --home "$home" >/dev/null 2>&1
  done

  # node0 holds the shared keys
  $BIN keys add council $KEYRING --home "$g" >/dev/null 2>&1
  $BIN keys add treasury $KEYRING --home "$g" >/dev/null 2>&1
  $BIN keys add applicant $KEYRING --home "$g" >/dev/null 2>&1
  $BIN keys add faucet $KEYRING --home "$g" >/dev/null 2>&1

  local spent=0
  for i in $(seq 0 $((n - 1))); do
    local addr
    addr=$($BIN keys show "val$i" -a $KEYRING --home "$BASE_DIR/node$i")
    $BIN genesis add-genesis-account "$addr" "${VALIDATOR_BALANCE}${DENOM}" --home "$g"
    $BIN genesis allow-validator "$addr" "node$i (local test validator)" --home "$g"
    spent=$((spent + VALIDATOR_BALANCE))
  done
  local council applicant treasury
  council=$($BIN keys show council -a $KEYRING --home "$g")
  applicant=$($BIN keys show applicant -a $KEYRING --home "$g")
  treasury=$($BIN keys show treasury -a $KEYRING --home "$g")
  spent=$((spent + COUNCIL_BALANCE + APPLICANT_BALANCE + FAUCET_BALANCE + RESERVE))
  $BIN genesis add-genesis-account "$($BIN keys show faucet -a $KEYRING --home "$g")" "${FAUCET_BALANCE}${DENOM}" --home "$g"
  $BIN genesis add-genesis-account "$council" "${COUNCIL_BALANCE}${DENOM}" --home "$g"
  $BIN genesis add-genesis-account "$applicant" "${APPLICANT_BALANCE}${DENOM}" --home "$g"
  $BIN genesis add-genesis-account "$treasury" "$((TOTAL_SUPPLY - spent))${DENOM}" --home "$g"
  $BIN genesis fund-reserve "${RESERVE}${DENOM}" --home "$g"
  $BIN genesis set-permissions-admin "$council" --home "$g"
  tune_genesis "$g/config/genesis.json"
  # optional extra genesis setup, e.g. GENESIS_HOOK=./scripts/launchpad-genesis.sh (test USDC + launchpad)
  if [ -n "${GENESIS_HOOK:-}" ]; then "$GENESIS_HOOK" "$g"; fi

  echo "==> Collecting genesis transactions"
  mkdir -p "$g/config/gentx"
  for i in $(seq 0 $((n - 1))); do
    local home="$BASE_DIR/node$i"
    [ "$i" -eq 0 ] || cp "$g/config/genesis.json" "$home/config/genesis.json"
    $BIN genesis gentx "val$i" "${VALIDATOR_STAKE}${DENOM}" --chain-id "$CHAIN_ID" --moniker "node$i" \
      $KEYRING --home "$home" --output-document "$g/config/gentx/gentx-node$i.json" >/dev/null 2>&1
  done
  $BIN genesis collect-gentxs --home "$g" >/dev/null 2>&1
  $BIN genesis validate --home "$g" >/dev/null

  local peers=""
  for i in $(seq 0 $((n - 1))); do
    local id
    id=$($BIN comet show-node-id --home "$BASE_DIR/node$i")
    peers="${peers:+$peers,}$id@127.0.0.1:$(port 26656 "$i")"
  done

  for i in $(seq 0 $((n - 1))); do
    local home="$BASE_DIR/node$i"
    [ "$i" -eq 0 ] || cp "$g/config/genesis.json" "$home/config/genesis.json"
    tune_node "$home"
    set_ports "$home" "$i"
    sedi "s#^persistent_peers = .*#persistent_peers = \"$peers\"#" "$home/config/config.toml"
  done
  if [ "${PUBLIC:-0}" = "1" ]; then make_public "$g"; fi
  echo "$n" > "$BASE_DIR/nodes"
}

launch_nodes() {
  local n
  n=$(cat "$BASE_DIR/nodes")
  echo "==> Starting nodes"
  for i in $(seq 0 $((n - 1))); do
    local home="$BASE_DIR/node$i"
    nohup $BIN start --home "$home" > "$home/kaptrad.log" 2>&1 &
    echo $! > "$home/kaptrad.pid"
    echo "    node$i: rpc tcp://127.0.0.1:$(port 26657 "$i")  log $home/kaptrad.log"
  done
}

wait_first_blocks() {
  local g="$BASE_DIR/node0"
  echo "==> Waiting for the first blocks..."
  for _ in $(seq 1 30); do
    if $BIN status --node tcp://127.0.0.1:26657 2>/dev/null | grep -q '"latest_block_height":"[1-9]'; then
      break
    fi
    sleep 1
  done
  cmd_status
  echo
  echo "Keys (keyring 'test') are in $g: council (allowlist admin), treasury, applicant, faucet."
  echo "Try: ./scripts/demo.sh    Stop: ./scripts/localnet.sh stop"
}

case "${1:-start}" in
  start) shift || true; cmd_start "${1:-4}" ;;
  init) shift || true; cmd_init "${1:-4}" ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  *) echo "usage: $0 start [N] | init [N] | stop | status" >&2; exit 1 ;;
esac
