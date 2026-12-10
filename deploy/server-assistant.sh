#!/usr/bin/env bash
# Crypto payments for chat assistants (Claude, ChatGPT, Grok, Gemini) on the
# FIRST server. Nothing on the chain changes: no upgrade, no node restart.
#
#   bash deploy/server-assistant.sh install [kaptra.xyz]
#       builds kaptra-agent in /opt/kaptra-assistant and starts kaptra-assistant
#       (127.0.0.1:4030), copies the browser wallet to pay.<domain>/wallet/ and
#       adds to nginx on pay.<domain>:
#         https://pay.<domain>/mcp          keyless MCP server; people add this URL as a connector
#         https://pay.<domain>/mcp/server-card  MCP Server Card (discovery), pay.<domain>/llms.txt
#         https://pay.<domain>/wallet/      the wallet: create, confirm payments, give/revoke budgets
#         https://pay.<domain>/api/faucet   the testnet faucet, same origin as the wallet
#   bash deploy/server-assistant.sh status
#   bash deploy/server-assistant.sh check   calls the MCP server like an assistant would
#
# The service holds no keys and moves no money: it explains, checks addresses,
# reads balances and prepares links that the person confirms in their own wallet.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
DIR=/opt/kaptra-assistant
ENVF=/etc/kaptra/assistant.env
WWW=/var/www/kaptra-apps/pay/wallet

check() {
  local init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'
  local call='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"kaptra_explain","arguments":{"topic":"wallet"}}}'
  local h=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream')
  curl -fsS -m 20 "${h[@]}" -d "$init" "$1" | jq -r '"   server: \(.result.serverInfo.name) \(.result.serverInfo.version)"'
  curl -fsS -m 20 "${h[@]}" -d '{"jsonrpc":"2.0","id":3,"method":"tools/list"}' "$1" | jq -r '"   tools: \([.result.tools[].name] | join(", "))"'
  curl -fsS -m 20 "${h[@]}" -d "$call" "$1" | jq -r '.result.content[0].text' | sed -n '1,2p' | sed 's/^/   /'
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

  echo "==> kaptra-agent (with the assistant helper) built in $DIR"
  rm -rf "$DIR.new" && mkdir -p "$DIR.new/payments" "$DIR.new/agents"
  for p in payments/ts agents/ts; do
    mkdir -p "$DIR.new/$p"
    cp -a "$p/package.json" "$p/package-lock.json" "$p/tsconfig.json" "$p/src" "$DIR.new/$p/"
  done
  (cd "$DIR.new/payments/ts" && npm ci --no-audit --no-fund --loglevel=error && npm run build >/dev/null)
  (cd "$DIR.new/agents/ts" && npm ci --no-audit --no-fund --loglevel=error && npx tsc)
  rm -rf "$DIR.old"; [ -d "$DIR" ] && mv "$DIR" "$DIR.old"; mv "$DIR.new" "$DIR"; rm -rf "$DIR.old"
  chmod -R a+rX "$DIR"

  # the gateway's USDT on Kaptra, when the gateway is set up (deploy/server-gateway.sh node-setup)
  KUSDT=""
  OP=$(sudo -u kaptra /usr/local/bin/kaptrad keys show gateway -a --keyring-backend test --home /var/lib/kaptra/node0 2>/dev/null || true)
  if [ -n "$OP" ] && sudo -u kaptra /usr/local/bin/kaptrad q tokenfactory token "factory/$OP/kusdt" --node tcp://127.0.0.1:26657 -o json >/dev/null 2>&1; then KUSDT="factory/$OP/kusdt"; fi
  echo "   USDT on Kaptra: ${KUSDT:-not set up, KPTR only}"

  mkdir -p /etc/kaptra
  cat > "$ENVF" <<ENV
# Kaptra wallet helper for AI assistants (deploy/server-assistant.sh). No keys here.
HOST=127.0.0.1
PORT=4030
KAPTRA_RPC=http://127.0.0.1:26657
KAPTRA_WALLET_URL=https://pay.$D/wallet/
KAPTRA_EXPLORER=https://block.$D
KAPTRA_KUSDT_DENOM=$KUSDT
ENV
  chmod 0644 "$ENVF"
  cat > /etc/systemd/system/kaptra-assistant.service <<UNIT
[Unit]
Description=Kaptra wallet helper for AI assistants (keyless remote MCP)
After=network-online.target kaptrad@0.service
Wants=network-online.target

[Service]
User=kaptra
Group=kaptra
EnvironmentFile=$ENVF
WorkingDirectory=$DIR/agents/ts
ExecStart=/usr/bin/node $DIR/agents/ts/dist/assistant.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q kaptra-assistant
  systemctl restart kaptra-assistant
  for i in $(seq 1 30); do curl -fsS 127.0.0.1:4030/health >/dev/null 2>&1 && break; sleep 1; done

  echo "==> Wallet page in $WWW, pay.$D/llms.txt"
  if [ -d /var/www/kaptra-apps/pay ]; then
    bash deploy/wallet-files.sh /var/www/kaptra-apps/pay "$D"
    for f in /var/www/kaptra-apps/tokens/llms.txt /var/www/kaptra-apps/launchpad/llms.txt; do
      if [ -f "$f" ] && ! grep -q "pay.kaptra.xyz/mcp" "$f"; then grep "pay.kaptra.xyz/mcp" apps/shared/llms-tokens.txt >> "$f"; fi
    done
  else
    echo "   /var/www/kaptra-apps/pay is missing: run deploy/server-apps.sh first" >&2
  fi

  echo "==> nginx: /mcp, /wallet/, /api/faucet on pay.$D"
  bash deploy/server-subdomains.sh "$D" | tail -2
  # server-subdomains.sh rewrites the subdomains config: put the 2 s read cache back (deploy/server-scale.sh);
  # the IP guard (conf.d/kaptra-guard.conf) and other conf.d files are not touched
  if [ -f /etc/nginx/conf.d/kaptra-cache.conf ]; then bash deploy/server-scale.sh | tail -1; fi

  echo "==> Checks"
  check http://127.0.0.1:4030/mcp
  curl -fsS -o /dev/null -w "   https://pay.$D/wallet/ -> %{http_code}\n" "https://pay.$D/wallet/" --resolve "pay.$D:443:127.0.0.1" -k || true
  echo
  echo "Connector URL for assistants: https://pay.$D/mcp     wallet: https://pay.$D/wallet/"
  ;;
status)
  systemctl --no-pager status kaptra-assistant | grep -E "●|Active:" || true
  cat "$ENVF" 2>/dev/null | grep -v '^#' || true
  journalctl -u kaptra-assistant -n 8 --no-pager -o cat
  ;;
check) check "${2:-http://127.0.0.1:4030/mcp}" ;;
*) sed -n '2,17p' "$0"; exit 1 ;;
esac
