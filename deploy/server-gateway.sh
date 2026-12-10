#!/usr/bin/env bash
# Installs the USDC gateway service on the FIRST server (next to node0).
# Run as root from the repository root:
#
#   bash deploy/server-gateway.sh install    # Node 22, the service, a Kaptra operator key,
#                                            # a Base hot wallet; prints both addresses
#   bash deploy/server-gateway.sh propose-upgrade   # the v2-gateway upgrade proposal with this
#                                            # server's gateway key as operator (test network:
#                                            # Stripe test payments allowed as "stripe-test")
#   bash deploy/server-gateway.sh stripe     # asks for the Stripe keys (input is hidden)
#   bash deploy/server-gateway.sh status     # service state, addresses, reserve, last log lines
#
# Our own payment node (USDT TRC20 / Solana / BEP20, gateway/src/nodepay.mjs):
#   bash deploy/server-gateway.sh node-setup # asks for the node's API key and secret (hidden),
#                                            # creates the KUSDT token, switches the service on
#   bash deploy/server-gateway.sh node-check # balances on the node, our callback URL, server IP
#   bash deploy/server-gateway.sh node-address trc20 kptr1...   # deposit address (trc20 sol bep20 polygon erc20)
#   bash deploy/server-gateway.sh node-fee bep20 0.6 [deposit]   # fee the client pays on a payout
#                                            # (or on a deposit), USD
#   bash deploy/server-gateway.sh node-list  # deposits and withdrawals the service handled
#   bash deploy/server-gateway.sh node-reserve  # KUSDT in circulation against USDT on the node (must be covered)
#   bash deploy/server-gateway.sh node-fee polygon 1 address   # what the node charges for a new deposit address
#   bash deploy/server-gateway.sh node-tolerance 3  # USD the operator covers out of pocket in the reserve check
#   bash deploy/server-gateway.sh node-approve|node-reject <kaptra tx hash>   # held payouts
#
# Real USDC on Base without Stripe (gateway/src/baseusdc.mjs), Base node from QuickNode or any provider:
#   bash deploy/server-gateway.sh usdc-setup [base|base-sepolia]  # asks for the Base node URL (hidden),
#                                            # creates the KUSDC token and the Base keys, switches it on
#   bash deploy/server-gateway.sh usdc-rpc   # replace the Base node URL (hidden input)
#   bash deploy/server-gateway.sh usdc-status   # hot wallet, ETH for gas, reserve against KUSDC
#   bash deploy/server-gateway.sh usdc-address kptr1...   # Base deposit address of a Kaptra account
#   bash deploy/server-gateway.sh usdc-list  # deposits and withdrawals
#   bash deploy/server-gateway.sh usdc-approve|usdc-reject <kaptra tx hash>   # held payouts
#   bash deploy/server-gateway.sh usdc-pause|usdc-resume   # stop or restart minting and payouts
#
# Settings live in /etc/kaptra/gateway.env (root and the kaptra user only).
# The Base private key is generated here and never leaves the server: back it
# up with   sudo grep BASE_PRIVATE_KEY /etc/kaptra/gateway.env   and keep it offline.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
ENVF=/etc/kaptra/gateway.env
DIR=/opt/kaptra-gateway
HOME_DIR=/var/lib/kaptra/node0
K="--keyring-backend test --home $HOME_DIR"
run() { sudo -u kaptra /usr/local/bin/kaptrad "$@"; }
setv() { # key value: replace or append a line in the env file
  local k="$1" v="$2"
  if grep -q "^$k=" "$ENVF"; then
    python3 - "$ENVF" "$k" "$v" <<'PY'
import sys
p, k, v = sys.argv[1:]
lines = open(p).read().splitlines()
open(p, "w").write("\n".join(f"{k}={v}" if l.startswith(k + "=") else l for l in lines) + "\n")
PY
  else echo "$k=$v" >> "$ENVF"; fi
}
getv() { sed -n "s/^$1=//p" "$ENVF" | tail -1; }

case "${1:-}" in
install)
  if ! node -v 2>/dev/null | grep -qE '^v(2[0-9]|[3-9][0-9])\.'; then
    echo "==> Node.js 22"
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  fi
  echo "==> Gateway service in $DIR"
  rm -rf "$DIR.new" && mkdir -p "$DIR.new" && cp -a gateway/package.json gateway/package-lock.json gateway/src "$DIR.new/"
  (cd "$DIR.new" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
  rm -rf "$DIR.old"; [ -d "$DIR" ] && mv "$DIR" "$DIR.old"; mv "$DIR.new" "$DIR"; rm -rf "$DIR.old"
  chmod -R a+rX "$DIR"

  echo "==> Kaptra operator key 'gateway' (keyring of node0)"
  run keys show gateway -a $K >/dev/null 2>&1 || run keys add gateway $K >/dev/null 2>&1
  OPERATOR=$(run keys show gateway -a $K)
  CHAIN_ID=$(curl -fsS 127.0.0.1:26657/status | jq -r .result.node_info.network)
  HAVE=$(curl -fsS "127.0.0.1:1317/cosmos/bank/v1beta1/balances/$OPERATOR/by_denom?denom=ukptr" | jq -r '.balance.amount // "0"')
  if [ "${HAVE:-0}" -lt 10000000 ]; then
    echo "   funding it with 100 KPTR for fees from the faucet key"
    run tx bank send faucet "$OPERATOR" 100000000ukptr $K --chain-id "$CHAIN_ID" --node tcp://127.0.0.1:26657 \
      --gas 200000 --gas-prices 0.0025ukptr -y -o json | jq -r .txhash
  fi

  mkdir -p /etc/kaptra /var/lib/kaptra/gateway && chown kaptra:kaptra /var/lib/kaptra/gateway
  if [ ! -f "$ENVF" ]; then
    echo "==> New settings file $ENVF with a fresh Base hot wallet"
    PK=$(cd "$DIR" && node -e 'import("viem/accounts").then(a=>console.log(a.generatePrivateKey()))')
    cat > "$ENVF" <<ENV
# Kaptra USDC gateway (deploy/server-gateway.sh). Restart after editing:
#   systemctl restart kaptra-gateway
GATEWAY_LISTEN=127.0.0.1:8091
GATEWAY_PUBLIC_URL=https://buy.kaptra.xyz
GATEWAY_MIN_USD=5
GATEWAY_MAX_USD=1000
GATEWAY_TEST_CREDITS=auto
KAPTRA_HOME=$HOME_DIR
KAPTRA_KEY=gateway
KAPTRA_CHAIN_ID=$CHAIN_ID
BASE_NETWORK=base-sepolia
BASE_RPC=https://sepolia.base.org
BASE_CONFIRMATIONS=3
BASE_PRIVATE_KEY=$PK
STRIPE_SECRET_KEY=
STRIPE_PUBLISHABLE_KEY=
STRIPE_WEBHOOK_SECRET=
ENV
  fi
  chown root:kaptra "$ENVF" && chmod 0640 "$ENVF"
  BASE_ADDR=$(cd "$DIR" && BASE_PRIVATE_KEY=$(getv BASE_PRIVATE_KEY) node -e 'import("viem/accounts").then(a=>console.log(a.privateKeyToAccount(process.env.BASE_PRIVATE_KEY).address))')

  cat > /etc/systemd/system/kaptra-gateway.service <<UNIT
[Unit]
Description=Kaptra USDC gateway (Stripe onramp, Base, x/gateway)
After=network-online.target kaptrad@0.service
Wants=network-online.target

[Service]
User=kaptra
Group=kaptra
EnvironmentFile=$ENVF
Environment=GATEWAY_STATE=/var/lib/kaptra/gateway/state.json
WorkingDirectory=$DIR
ExecStart=/usr/bin/node $DIR/src/server.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q kaptra-gateway
  systemctl restart kaptra-gateway
  sleep 2
  echo
  echo "GATEWAY_OPERATOR=$OPERATOR"
  echo "BASE_DEPOSIT_ADDRESS=$BASE_ADDR"
  echo "Stripe webhook URL: https://buy.kaptra.xyz/api/gateway/stripe-webhook"
  ;;
propose-upgrade)
  OPERATOR=$(run keys show gateway -a $K)
  CHAINS='["base","stripe-test"]'; [ "$(getv BASE_NETWORK)" = base ] && CHAINS='["base"]'
  bash deploy/server-upgrade.sh propose v2-gateway "{\"gateway_operators\":[\"$OPERATOR\"],\"gateway_chains\":$CHAINS}"
  ;;
stripe)
  [ -f "$ENVF" ] || { echo "run install first" >&2; exit 1; }
  echo "Paste the keys from dashboard.stripe.com (the input is not shown). Enter keeps the current value."
  read -rsp "Secret key (sk_test_... or sk_live_...): " SK; echo
  read -rsp "Publishable key (pk_test_... or pk_live_...): " PKEY; echo
  read -rsp "Webhook signing secret (whsec_...): " WH; echo
  [ -n "$SK" ] && { [[ "$SK" =~ ^(sk|rk)_(test|live)_ ]] || { echo "that is not a secret key" >&2; exit 1; }; setv STRIPE_SECRET_KEY "$SK"; }
  [ -n "$PKEY" ] && { [[ "$PKEY" =~ ^pk_(test|live)_ ]] || { echo "that is not a publishable key" >&2; exit 1; }; setv STRIPE_PUBLISHABLE_KEY "$PKEY"; }
  [ -n "$WH" ] && { [[ "$WH" =~ ^whsec_ ]] || { echo "that is not a webhook secret" >&2; exit 1; }; setv STRIPE_WEBHOOK_SECRET "$WH"; }
  if [[ "$(getv STRIPE_SECRET_KEY)" == sk_live_* && "$(getv BASE_NETWORK)" != base ]]; then
    echo "note: a live Stripe key on a test network: card payments would be real while the dollars stay test dollars." >&2
  fi
  systemctl restart kaptra-gateway && sleep 2
  journalctl -u kaptra-gateway -n 3 --no-pager -o cat
  ;;
status)
  systemctl is-active kaptra-gateway || true
  curl -fsS 127.0.0.1:8091/api/gateway/info | jq . || true
  journalctl -u kaptra-gateway -n 15 --no-pager -o cat
  ;;
node-setup)
  [ -f "$ENVF" ] || { echo "run install first" >&2; exit 1; }
  OPERATOR=$(run keys show gateway -a $K)
  CHAIN_ID=$(curl -fsS 127.0.0.1:26657/status | jq -r .result.node_info.network)
  DENOM="factory/$OPERATOR/kusdt"
  TX="$K --chain-id $CHAIN_ID --node tcp://127.0.0.1:26657 --gas auto --gas-adjustment 1.5 --gas-prices 0.0025ukptr -y -o json"
  if ! run q tokenfactory token "$DENOM" --node tcp://127.0.0.1:26657 -o json >/dev/null 2>&1; then
    HAVE=$(curl -fsS "127.0.0.1:1317/cosmos/bank/v1beta1/balances/$OPERATOR/by_denom?denom=ukptr" | jq -r '.balance.amount // "0"')
    if [ "${HAVE:-0}" -lt 150000000 ]; then
      echo "==> 200 KPTR to the gateway key for the token creation fee (100 KPTR) and gas"
      run tx bank send faucet "$OPERATOR" 200000000ukptr $TX | jq -r .txhash; sleep 7
    fi
    echo "==> Token KUSDT ($DENOM): USDT held on our payment node"
    run tx tokenfactory create kusdt "Tether USD (Kaptra node)" KUSDT 6 0 --from gateway \
      --description "USDT received on Tron, Solana or BNB Chain through the Kaptra payment node, 1:1. Withdraw: send to $OPERATOR with memo: withdraw <trc20|sol|bep20> <address>" \
      $TX | jq -r '.txhash, .raw_log' ; sleep 7
    run q tokenfactory token "$DENOM" --node tcp://127.0.0.1:26657 -o json >/dev/null || { echo "token was not created, see the log above" >&2; exit 1; }
  fi
  echo "Paste the project key and secret of the payment node (the input is not shown). Enter keeps the current value."
  read -rsp "API key: " NK; echo
  read -rsp "Secret: " NS; echo
  [ -n "$NK" ] && setv NODE_API_KEY "$NK"
  [ -n "$NS" ] && setv NODE_API_SECRET "$NS"
  if [ -z "$(getv NODE_API_URL)" ]; then read -rp "Payment node URL (https://...): " NU; [ -n "$NU" ] && setv NODE_API_URL "$NU"; fi
  setv NODE_GATEWAY_ADDRESS "$OPERATOR"
  setv NODE_DENOM "$DENOM"
  [ -n "$(getv NODE_START_HEIGHT)" ] || setv NODE_START_HEIGHT "$(curl -fsS 127.0.0.1:26657/status | jq -r .result.sync_info.latest_block_height)"
  for kv in NODE_FEE_TRC20=6 NODE_FEE_BEP20=0.6 NODE_FEE_SOL=0.6 NODE_DEPOSIT_FEE_TRC20=6 NODE_DEPOSIT_FEE_BEP20=0.6 NODE_DEPOSIT_FEE_SOL=0.6 NODE_MIN_WITHDRAW=1 NODE_MAX_WITHDRAW=500 NODE_DAILY_CAP=2000; do
    [ -n "$(getv "${kv%%=*}")" ] || setv "${kv%%=*}" "${kv#*=}"
  done
  systemctl restart kaptra-gateway && sleep 2
  journalctl -u kaptra-gateway -n 3 --no-pager -o cat
  exec bash "$0" node-check
  ;;
node-check|node-address|node-list|node-reserve)
  case "$1" in
  node-check)
    echo "This server's public IP (put it in the key's IP list on the node): $(curl -fsS -4 https://api.ipify.org || echo unknown)"
    echo "Callback URL for the key: $(getv GATEWAY_PUBLIC_URL)/api/gateway/node/callback"
    CB="$(getv GATEWAY_PUBLIC_URL)/api/gateway/node/info"
    if curl -fsS -m 10 "$CB" >/dev/null 2>&1; then echo "Callback URL answers from the internet: yes"
    else echo "Callback URL does NOT answer ($CB): add the DNS record buy -> kaptra.xyz and run deploy/server-subdomains.sh kaptra.xyz"; fi
    echo "Token: $(getv NODE_DENOM)"
    echo "Withdraw: send KUSDT to $(getv NODE_GATEWAY_ADDRESS) with memo: withdraw <trc20|sol|bep20> <address>"
    echo "==> Balances on the node"
    node "$DIR/src/node-cli.mjs" balance ;;
  node-address) node "$DIR/src/node-cli.mjs" address "${2:?network}" "${3:?kaptra address}" ;;
  node-list) GATEWAY_STATE=/var/lib/kaptra/gateway/state.json node "$DIR/src/node-cli.mjs" list ;;
  node-reserve) GATEWAY_STATE=/var/lib/kaptra/gateway/state.json node "$DIR/src/node-cli.mjs" reserve ;;
  esac
  ;;
node-fee)
  case "${2:-}" in trc20|bep20|sol|polygon|erc20) ;; *) echo "usage: node-fee <trc20|bep20|sol|polygon|erc20> <usd> [deposit|address]" >&2; exit 1 ;; esac
  [[ "${3:-}" =~ ^[0-9]+(\.[0-9]{1,6})?$ ]] || { echo "fee must be a number like 0.6" >&2; exit 1; }
  N="$(echo "$2" | tr a-z A-Z)"
  case "${4:-}" in
  deposit) setv "NODE_DEPOSIT_FEE_$N" "$3" ;;
  address) setv "NODE_ADDRESS_FEE_$N" "$3" ;;
  *) setv "NODE_FEE_$N" "$3" ;;
  esac
  systemctl restart kaptra-gateway && sleep 2
  curl -fsS 127.0.0.1:8091/api/gateway/node/info | jq -c '{networks, payout: .fees, deposit: .deposit_fees, address: .address_fees}'
  ;;
node-tolerance)
  [[ "${2:-}" =~ ^[0-9]+(\.[0-9]{1,6})?$ ]] || { echo "usage: node-tolerance <usd>" >&2; exit 1; }
  setv NODE_RESERVE_TOLERANCE "$2"
  systemctl restart kaptra-gateway && sleep 2
  exec bash "$0" node-reserve
  ;;
node-approve|node-reject)
  systemctl stop kaptra-gateway
  sudo -u kaptra env GATEWAY_STATE=/var/lib/kaptra/gateway/state.json node "$DIR/src/node-cli.mjs" "${1#node-}" "${2:?kaptra tx hash}" || true
  systemctl start kaptra-gateway
  ;;
usdc-setup)
  [ -f "$ENVF" ] || { echo "run install first" >&2; exit 1; }
  NET="${2:-base}"; case "$NET" in base|base-sepolia) ;; *) echo "network must be base or base-sepolia" >&2; exit 1 ;; esac
  OPERATOR=$(run keys show gateway -a $K)
  CHAIN_ID=$(curl -fsS 127.0.0.1:26657/status | jq -r .result.node_info.network)
  DENOM="factory/$OPERATOR/kusdc"
  TX="$K --chain-id $CHAIN_ID --node tcp://127.0.0.1:26657 --gas auto --gas-adjustment 1.5 --gas-prices 0.0025ukptr -y -o json"
  if ! run q tokenfactory token "$DENOM" --node tcp://127.0.0.1:26657 -o json >/dev/null 2>&1; then
    HAVE=$(curl -fsS "127.0.0.1:1317/cosmos/bank/v1beta1/balances/$OPERATOR/by_denom?denom=ukptr" | jq -r '.balance.amount // "0"')
    if [ "${HAVE:-0}" -lt 150000000 ]; then
      echo "==> 200 KPTR to the gateway key for the token creation fee (100 KPTR) and gas"
      run tx bank send faucet "$OPERATOR" 200000000ukptr $TX | jq -r .txhash; sleep 7
    fi
    echo "==> Token KUSDC ($DENOM): USDC held by the gateway on Base"
    run tx tokenfactory create kusdc "USD Coin (Kaptra gateway, Base)" KUSDC 6 0 --from gateway \
      --description "USDC received on Base through the Kaptra gateway, 1:1. Withdraw: send to $OPERATOR with memo: withdraw base <0x address>" \
      $TX | jq -r '.txhash, .raw_log' ; sleep 7
    run q tokenfactory token "$DENOM" --node tcp://127.0.0.1:26657 -o json >/dev/null || { echo "token was not created, see the log above" >&2; exit 1; }
  fi
  if [ -z "$(getv USDC_HOT_KEY)" ] || [ -z "$(getv USDC_DEPOSIT_MNEMONIC)" ]; then
    echo "==> New Base hot wallet and deposit seed (stay on this server)"
    KEYS=$(cd "$DIR" && node src/usdc-cli.mjs new-keys)
    setv USDC_HOT_KEY "$(echo "$KEYS" | sed -n 's/^USDC_HOT_KEY=//p')"
    setv USDC_DEPOSIT_MNEMONIC "$(echo "$KEYS" | sed -n 's/^USDC_DEPOSIT_MNEMONIC=//p')"
  fi
  setv USDC_NETWORK "$NET"
  echo "Paste the HTTPS URL of your $NET node from QuickNode (the input is not shown). Enter keeps the current one."
  read -rsp "Base node URL: " URL; echo
  URL="$(echo "$URL" | tr -d '[:space:]')"
  if [ -n "$URL" ]; then
    [[ "$URL" =~ ^https:// ]] || { echo "the URL must start with https://" >&2; exit 1; }
    (cd "$DIR" && USDC_NETWORK="$NET" node src/usdc-cli.mjs check-rpc "$URL") || exit 1
    setv USDC_RPC "$URL"
  fi
  [ -n "$(getv USDC_RPC)" ] || { echo "no Base node URL yet" >&2; exit 1; }
  setv USDC_DENOM "$DENOM"
  setv USDC_GATEWAY_ADDRESS "$OPERATOR"
  [ -n "$(getv USDC_START_HEIGHT)" ] || setv USDC_START_HEIGHT "$(curl -fsS 127.0.0.1:26657/status | jq -r .result.sync_info.latest_block_height)"
  # beta limits: payouts above these wait for usdc-approve
  for kv in USDC_WITHDRAW_FEE=0.1 USDC_MIN_DEPOSIT=1 USDC_MIN_WITHDRAW=1 USDC_MAX_WITHDRAW=200 USDC_DAILY_CAP=1000 USDC_CONFIRMATIONS=5; do
    [ -n "$(getv "${kv%%=*}")" ] || setv "${kv%%=*}" "${kv#*=}"
  done
  chown root:kaptra "$ENVF" && chmod 0640 "$ENVF"
  systemctl restart kaptra-gateway && sleep 3
  journalctl -u kaptra-gateway -n 4 --no-pager -o cat
  echo
  echo "Back up the Base keys offline (they hold the USDC):  sudo grep -E '^USDC_(HOT_KEY|DEPOSIT_MNEMONIC)=' $ENVF"
  exec bash "$0" usdc-status
  ;;
usdc-rpc)
  read -rsp "New Base node URL (input is not shown): " URL; echo
  URL="$(echo "$URL" | tr -d '[:space:]')"
  [[ "$URL" =~ ^https:// ]] || { echo "the URL must start with https://" >&2; exit 1; }
  (cd "$DIR" && USDC_NETWORK="$(getv USDC_NETWORK)" node src/usdc-cli.mjs check-rpc "$URL") || exit 1
  setv USDC_RPC "$URL"
  systemctl restart kaptra-gateway && sleep 2 && echo "saved, service restarted"
  ;;
usdc-status|usdc-address|usdc-list)
  case "$1" in
  usdc-status) systemctl is-active kaptra-gateway || true; (cd "$DIR" && node src/usdc-cli.mjs status)
    journalctl -u kaptra-gateway -n 200 --no-pager -o cat | grep ' usdc ' | tail -8 || true ;;
  usdc-address) (cd "$DIR" && node src/usdc-cli.mjs address "${2:?kaptra address}") ;;
  usdc-list) (cd "$DIR" && node src/usdc-cli.mjs list) ;;
  esac
  ;;
usdc-approve|usdc-reject)
  systemctl stop kaptra-gateway
  (cd "$DIR" && GATEWAY_STATE=/var/lib/kaptra/gateway/state.json node src/usdc-cli.mjs "${1#usdc-}" "${2:?kaptra tx hash}") || true
  chown kaptra:kaptra /var/lib/kaptra/gateway/state.json
  systemctl start kaptra-gateway
  ;;
usdc-pause) setv USDC_PAUSED 1; systemctl restart kaptra-gateway; echo "USDC minting and payouts paused (deposits are still recorded)" ;;
usdc-resume) setv USDC_PAUSED 0; systemctl restart kaptra-gateway; echo "USDC minting and payouts resumed" ;;
*) sed -n 2,33p "$0"; exit 1 ;;
esac
