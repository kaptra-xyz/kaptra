#!/usr/bin/env bash
# The agent layer on the FIRST server (next to node0): a public x402
# facilitator and a live demo where an AI agent pays for an API by itself.
# Nothing on the chain changes: no upgrade, no restart of the node.
#
#   bash deploy/server-agents.sh install [kaptra.xyz]
#       Node 22, both services, three demo keys (owner, agent, seller), 200 KPTR
#       for the demo owner from the faucet key, nginx paths on pay.<domain>:
#         https://pay.<domain>/facilitator/supported   the facilitator (x402 v2, scheme exact)
#         https://pay.<domain>/demo/api/report         a paid API (0.01 KPTR, answers 402)
#         https://pay.<domain>/agent/                  the demo page (button: run the agent)
#       then runs one paid request end to end and prints the transaction.
#   bash deploy/server-agents.sh status      services, addresses, the agent's budget, last log lines
#   bash deploy/server-agents.sh run         one paid request by the demo agent, from the server
#   bash deploy/server-agents.sh topup [N]   send N KPTR (default 200) from the faucet key to the demo owner
#
# USDC on Circle's Arc (testnet by default), next to Kaptra; the chain does not change:
#   bash deploy/server-agents.sh arc-setup   makes the Arc keys (facilitator gas key, demo agent,
#       demo seller) in /etc/kaptra/arc-*.env, restarts both services, prints the two addresses
#       to fund with test USDC at https://faucet.circle.com (Arc Testnet)
#   bash deploy/server-agents.sh arc-status  Arc balances, the demo agent's budget, payments so far
#   bash deploy/server-agents.sh arc-run     one paid request on Arc by the demo agent
#   Public: https://pay.<domain>/facilitator/evm/stats, /facilitator/evm/payments, https://pay.<domain>/arc/
#
# Keys live in /etc/kaptra/agent-demo.env (root and the kaptra user only). They
# hold test coins only; the agent key can spend at most DEMO_DAILY_KPTR a day,
# and only to the demo seller (x/agent grant).
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
DIR=/opt/kaptra-agents
ENVF=/etc/kaptra/agent-demo.env
HOME_DIR=/var/lib/kaptra/node0
K="--keyring-backend test --home $HOME_DIR"
run() { sudo -u kaptra /usr/local/bin/kaptrad "$@"; }
getv() { sed -n "s/^$1=//p" "$ENVF" | tail -1; }
chain_id() { curl -fsS 127.0.0.1:26657/status | jq -r .result.node_info.network; }
addr_of() { (cd "$DIR/agents/ts" && M="$1" node -e 'import("@cosmjs/proto-signing").then(async m=>{const w=await m.DirectSecp256k1HdWallet.fromMnemonic(process.env.M.trim(),{prefix:"kptr"});console.log((await w.getAccounts())[0].address)})'); }
balance() { curl -fsS "127.0.0.1:1317/cosmos/bank/v1beta1/balances/$1/by_denom?denom=ukptr" | jq -r '.balance.amount // "0"'; }
topup() { # kptr
  local owner; owner=$(addr_of "$(getv DEMO_OWNER_MNEMONIC)")
  echo "   $1 KPTR from the faucet key to the demo owner $owner"
  run tx bank send faucet "$owner" "$(( $1 * 1000000 ))ukptr" $K --chain-id "$(chain_id)" --node tcp://127.0.0.1:26657 \
    --gas 200000 --gas-prices 0.0025ukptr -y -o json | jq -r .txhash
}
ARC_FAC=/etc/kaptra/arc-facilitator.env
ARC_DEMO=/etc/kaptra/arc-demo.env
evm_new() { (cd "$DIR/payments/ts" && node -e 'import("viem/accounts").then(m=>{const k=m.generatePrivateKey();console.log(k+" "+m.privateKeyToAccount(k).address)})'); }
evm_addr() { (cd "$DIR/payments/ts" && K="$1" node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(process.env.K.trim()).address))'); }
arcv() { sed -n "s/^$2=//p" "$1" 2>/dev/null | tail -1; }
arc_run() {
  local out; out=$(curl -fsS -m 90 -X POST '127.0.0.1:4021/demo/run?network=arc') || { echo "the Arc run failed:"; curl -sS -m 90 -X POST '127.0.0.1:4021/demo/run?network=arc'; echo; return 1; }
  echo "$out" | jq -r '"   paid on \(.network): \(.ok)\n   tx: \(.tx)\n   \(.explorer)"'
}
run_demo() {
  local out; out=$(curl -fsS -m 90 -X POST 127.0.0.1:4021/demo/run) || { echo "the demo run failed:"; curl -sS -m 90 -X POST 127.0.0.1:4021/demo/run; echo; return 1; }
  echo "$out" | jq -r '"   paid: \(.ok)  tx: \(.tx)\n   \(.explorer)\n   block height in the report: \(.data.height)"'
}

case "${1:-}" in
install)
  D="${2:-kaptra.xyz}"
  if ! node -v 2>/dev/null | grep -qE '^v(2[0-9]|[3-9][0-9])\.'; then
    echo "==> Node.js 22"
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  fi
  command -v jq >/dev/null || apt-get install -y -qq jq >/dev/null

  echo "==> Libraries kaptra-pay and kaptra-agent, built in $DIR"
  rm -rf "$DIR.new" && mkdir -p "$DIR.new/payments" "$DIR.new/agents"
  for p in payments/ts agents/ts; do
    mkdir -p "$DIR.new/$p"
    cp -a "$p/package.json" "$p/package-lock.json" "$p/tsconfig.json" "$p/src" "$DIR.new/$p/"
  done
  cp -a agents/ts/demo "$DIR.new/agents/ts/"
  (cd "$DIR.new/payments/ts" && npm ci --no-audit --no-fund --loglevel=error && npm run build >/dev/null)
  (cd "$DIR.new/agents/ts" && npm ci --no-audit --no-fund --loglevel=error && npm run build >/dev/null)
  rm -rf "$DIR.old"; [ -d "$DIR" ] && mv "$DIR" "$DIR.old"; mv "$DIR.new" "$DIR"; rm -rf "$DIR.old"
  chmod -R a+rX "$DIR"

  mkdir -p /etc/kaptra
  if [ ! -f "$ENVF" ]; then
    echo "==> New demo keys in $ENVF"
    gen() { (cd "$DIR/agents/ts" && node -e 'import("@cosmjs/proto-signing").then(async m=>console.log((await m.DirectSecp256k1HdWallet.generate(24,{prefix:"kptr"})).mnemonic))'); }
    cat > "$ENVF" <<ENV
# Kaptra AI agent demo (deploy/server-agents.sh). Test coins only.
# Restart after editing:  systemctl restart kaptra-agent-demo
DEMO_LISTEN=127.0.0.1:4021
DEMO_PUBLIC_URL=https://pay.$D/demo
DEMO_EXPLORER=https://block.$D
DEMO_PRICE_KPTR=0.01
DEMO_DAILY_KPTR=20
DEMO_RUNS_PER_IP_HOUR=20
KAPTRA_RPC=http://127.0.0.1:26657
KAPTRA_FACILITATOR=http://127.0.0.1:4020
DEMO_OWNER_MNEMONIC=$(gen)
DEMO_AGENT_MNEMONIC=$(gen)
DEMO_SELLER_MNEMONIC=$(gen)
ENV
  fi
  chown root:kaptra "$ENVF" && chmod 0640 "$ENVF"

  OWNER=$(addr_of "$(getv DEMO_OWNER_MNEMONIC)")
  if [ "$(balance "$OWNER")" -lt 50000000 ]; then
    echo "==> Funding the demo owner"
    topup 200
    sleep 6
  fi

  echo "==> Services kaptra-facilitator (127.0.0.1:4020) and kaptra-agent-demo (127.0.0.1:4021)"
  cat > /etc/systemd/system/kaptra-facilitator.service <<UNIT
[Unit]
Description=Kaptra x402 facilitator (public, testnet)
After=network-online.target kaptrad@0.service
Wants=network-online.target

[Service]
User=kaptra
Group=kaptra
Environment=KAPTRA_RPC=http://127.0.0.1:26657
Environment=HOST=127.0.0.1
Environment=PORT=4020
Environment=KAPTRA_CLAIMS_DIR=/var/lib/kaptra-facilitator/claims
Environment=ARC_LEDGER=/var/lib/kaptra-facilitator/arc-payments.jsonl
EnvironmentFile=-/etc/kaptra/arc-facilitator.env
StateDirectory=kaptra-facilitator
StateDirectoryMode=0700
WorkingDirectory=$DIR/payments/ts
ExecStart=/usr/bin/node $DIR/payments/ts/dist/facilitator-cli.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  cat > /etc/systemd/system/kaptra-agent-demo.service <<UNIT
[Unit]
Description=Kaptra AI agent demo (paid API + agent that pays over x402)
After=network-online.target kaptra-facilitator.service
Wants=network-online.target kaptra-facilitator.service

[Service]
User=kaptra
Group=kaptra
EnvironmentFile=$ENVF
EnvironmentFile=-/etc/kaptra/arc-demo.env
Environment=DEMO_ARC_BUDGET_FILE=/var/lib/kaptra-agent-demo/arc-budget.json
StateDirectory=kaptra-agent-demo
WorkingDirectory=$DIR/agents/ts
ExecStart=/usr/bin/node $DIR/agents/ts/demo/server.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q kaptra-facilitator kaptra-agent-demo
  systemctl restart kaptra-facilitator
  sleep 2
  systemctl restart kaptra-agent-demo
  for i in $(seq 1 30); do curl -fsS 127.0.0.1:4021/demo/health >/dev/null 2>&1 && break; sleep 1; done

  echo "==> Demo page on pay.$D/agent/ (only this folder changes; the other apps stay as they are)"
  if [ -d /var/www/kaptra-apps/pay ]; then
    V=$(date +%s)
    mkdir -p /var/www/kaptra-apps/pay/agent
    cp payments/agent-demo/index.html payments/agent-demo/agent-i18n.js /var/www/kaptra-apps/pay/agent/
    cp web/src/static/docs/agents-quickstart.md /var/www/kaptra-apps/pay/agent/quickstart.md
    mkdir -p /var/www/kaptra-apps/pay/arc
    cp payments/arc-page/index.html /var/www/kaptra-apps/pay/arc/
    sed -i -E "s#(kaptra-ui\.js|kaptra-i18n\.js|kaptra-theme\.css|agent-i18n\.js)(['\"])#\1?v=$V\2#g" /var/www/kaptra-apps/pay/agent/index.html
    sed -i "s#http://127.0.0.1:4020#https://pay.$D/facilitator#" /var/www/kaptra-apps/pay/index.html
    chmod -R a+rX /var/www/kaptra-apps/pay
  else
    echo "   /var/www/kaptra-apps/pay is missing: run deploy/server-apps.sh first" >&2
  fi
  # nginx paths: set once; a later run leaves the live config alone (other deploys may have added subdomains since)
  if grep -rqs "127.0.0.1:4020" /etc/nginx/; then
    echo "==> nginx: /facilitator/ and /demo/ on pay.$D are already set"
  else
    echo "==> nginx: /facilitator/ and /demo/ on pay.$D"
    bash deploy/server-subdomains.sh "$D" | tail -2
  fi

  echo "==> Checks"
  curl -fsS 127.0.0.1:4020/supported | jq -c '.kinds[0]'
  curl -fsS 127.0.0.1:4021/demo/info | jq -r '"   seller \(.seller)\n   agent  \(.agent)\n   owner  \(.owner) (\(.owner_balance))\n   budget \(.budget.daily) a day, \(.budget.per_payment) per payment"'
  echo "==> One paid request by the demo agent"
  run_demo
  echo
  echo "Open: https://pay.$D/agent/   facilitator: https://pay.$D/facilitator/supported"
  ;;
status)
  systemctl --no-pager -l status kaptra-facilitator kaptra-agent-demo | grep -E "●|Active:" || true
  curl -fsS 127.0.0.1:4021/demo/info | jq '{seller, agent, owner, owner_balance, budget}'
  journalctl -u kaptra-agent-demo -n 8 --no-pager -o cat
  ;;
arc-setup)
  [ -d "$DIR/payments/ts/node_modules/viem" ] || { echo "run install first (the libraries with Arc support are not built yet)" >&2; exit 1; }
  NET="${2:-eip155:5042002}"
  mkdir -p /etc/kaptra
  if [ ! -f "$ARC_FAC" ]; then
    read -r FK FA <<<"$(evm_new)"
    printf '%s\n' "# x402 facilitator on Arc: this key pays the gas (native USDC). Test coins only." "ARC_NETWORK=$NET" "ARC_FACILITATOR_KEY=$FK" > "$ARC_FAC"
    echo "==> New facilitator gas key $FA in $ARC_FAC"
  fi
  if [ ! -f "$ARC_DEMO" ]; then
    read -r AK AA <<<"$(evm_new)"; read -r SK SA <<<"$(evm_new)"
    printf '%s\n' "# Agent demo on Arc. Test coins only." "ARC_NETWORK=$NET" "DEMO_ARC_AGENT_KEY=$AK" "DEMO_ARC_SELLER=$SA" "DEMO_ARC_SELLER_KEY=$SK" \
      "DEMO_ARC_PRICE_USDC=0.001" "DEMO_ARC_DAILY_USDC=0.5" > "$ARC_DEMO"
    echo "==> New demo agent $AA and seller $SA in $ARC_DEMO"
  fi
  chown root:kaptra "$ARC_FAC" "$ARC_DEMO" && chmod 0640 "$ARC_FAC" "$ARC_DEMO"
  systemctl restart kaptra-facilitator; sleep 3; systemctl restart kaptra-agent-demo
  journalctl -u kaptra-facilitator -n 5 --no-pager -o cat | grep -i arc || true
  echo
  echo "Fund these two with test USDC at https://faucet.circle.com (network: Arc Testnet):"
  echo "   facilitator gas key: $(evm_addr "$(arcv "$ARC_FAC" ARC_FACILITATOR_KEY)")"
  echo "   demo agent:          $(evm_addr "$(arcv "$ARC_DEMO" DEMO_ARC_AGENT_KEY)")"
  echo "then:  bash deploy/server-agents.sh arc-run"
  ;;
arc-status)
  curl -fsS 127.0.0.1:4020/evm/stats | jq '{network, payments, volume_usdc: ((.volume|tonumber)/1e6), payers, sellers, gas_key: .gas.address, gas_usdc: ((.gas.balance|tonumber)/1e18)}' \
    || echo "Arc is off in the facilitator (see: journalctl -u kaptra-facilitator | grep -i arc)"
  curl -fsS 127.0.0.1:4021/demo/info | jq '.arc | {agent, agent_balance, seller, price, budget}'
  echo "   facilitator gas key: $(evm_addr "$(arcv "$ARC_FAC" ARC_FACILITATOR_KEY)")"
  ;;
arc-run) arc_run ;;
run) run_demo ;;
topup) topup "${2:-200}" ;;
*) sed -n '2,30p' "$0"; exit 1 ;;
esac
