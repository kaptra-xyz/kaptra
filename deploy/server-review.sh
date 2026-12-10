#!/usr/bin/env bash
# Token review service (review/) on the FIRST server: applications for new
# tokens, automatic checks (rules + Claude), the team's admin page on
# https://tokens.<domain>/admin/ and the list of verified tokens for the apps.
# Nothing on the chain changes: no upgrade, no restart of the nodes.
# Run as root from the repository root:
#
#   bash deploy/server-review.sh install [kaptra.xyz]   # Node 22, the service, nginx; prints the admin key once
#   bash deploy/server-review.sh ai-key                 # asks for the Anthropic API key (input is hidden)
#   bash deploy/server-review.sh admin-key              # makes a NEW admin key (the old one stops working)
#   bash deploy/server-review.sh team kptr1... [kptr1...]   # team wallets: their tokens need no review
#   bash deploy/server-review.sh status                 # service state, mode, last log lines
#
# Settings live in /etc/kaptra/review.env (root and the kaptra user only);
# applications, decisions and logos in /var/lib/kaptra/review.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
ENVF=/etc/kaptra/review.env
DIR=/opt/kaptra-review
DATA=/var/lib/kaptra/review
PORT=8093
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
newkey() { openssl rand -base64 33 | tr -d '/+=\n' | cut -c1-40; }
admin() { # path [json]: call the admin API on this server
  local k; k=$(getv REVIEW_ADMIN_KEY)
  if [ -n "${2:-}" ]; then curl -fsS -H "Authorization: Bearer $k" -H 'Content-Type: application/json' -d "$2" "127.0.0.1:$PORT/api/review/admin/$1"
  else curl -fsS -H "Authorization: Bearer $k" "127.0.0.1:$PORT/api/review/admin/$1"; fi
}

case "${1:-}" in
install)
  D="${2:-kaptra.xyz}"
  if ! node -v 2>/dev/null | grep -qE '^v(2[0-9]|[3-9][0-9])\.'; then
    echo "==> Node.js 22"
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  fi
  echo "==> Review service in $DIR"
  rm -rf "$DIR.new" && mkdir -p "$DIR.new" && cp -a review/package.json review/package-lock.json review/src review/admin "$DIR.new/"
  (cd "$DIR.new" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
  rm -rf "$DIR.old"; [ -d "$DIR" ] && mv "$DIR" "$DIR.old"; mv "$DIR.new" "$DIR"; rm -rf "$DIR.old"
  chmod -R a+rX "$DIR"
  id kaptra >/dev/null 2>&1 || useradd --system --home /var/lib/kaptra --shell /usr/sbin/nologin kaptra
  mkdir -p /etc/kaptra "$DATA" && chown kaptra:kaptra "$DATA" && chmod 0750 "$DATA"
  FIRST_KEY=""
  if [ ! -f "$ENVF" ]; then
    FIRST_KEY=$(newkey)
    cat > "$ENVF" <<ENV
# Kaptra token review (deploy/server-review.sh). Restart after editing:
#   systemctl restart kaptra-review
REVIEW_LISTEN=127.0.0.1:$PORT
REVIEW_PUBLIC_URL=https://tokens.$D
REVIEW_ADMIN_KEY=$FIRST_KEY
ANTHROPIC_API_KEY=
REVIEW_MODEL=claude-opus-5-5
KAPTRA_REST=http://127.0.0.1:1317
KAPTRA_RPC=http://127.0.0.1:26657
ENV
  fi
  chown root:kaptra "$ENVF" && chmod 0640 "$ENVF"

  cat > /etc/systemd/system/kaptra-review.service <<UNIT
[Unit]
Description=Kaptra token review (applications, AI checks, verified token list)
After=network-online.target
Wants=network-online.target

[Service]
User=kaptra
Group=kaptra
EnvironmentFile=$ENVF
Environment=REVIEW_DATA=$DATA
WorkingDirectory=$DIR
ExecStart=/usr/bin/node $DIR/src/server.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$DATA
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q kaptra-review
  systemctl restart kaptra-review

  echo "==> nginx: /api/review/ and /admin/ on tokens.$D, /api/review/ on $D"
  if [ -f /etc/nginx/sites-available/kaptra ] && ! grep -q "/api/review/" /etc/nginx/sites-available/kaptra; then
    # the main site's config: same block as web/deploy/nginx-kaptra.conf, added before the faucet
    python3 - /etc/nginx/sites-available/kaptra <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
block = """    # token review API (deploy/server-review.sh)
    location ^~ /api/review/ {
        limit_req zone=api burst=20 nodelay;
        client_max_body_size 1m;
        proxy_pass http://127.0.0.1:8093;
        proxy_read_timeout 120s;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
    }
    location ^~ /api/review/admin/ { return 404; }

"""
mark = "    # testnet faucet"
s = s.replace(mark, block + mark, 1) if mark in s else s
open(p, "w").write(s)
PY
  fi
  bash deploy/server-subdomains.sh "$D" >/dev/null
  nginx -t 2>/dev/null && systemctl reload nginx
  sleep 2
  systemctl is-active kaptra-review
  curl -fsS "127.0.0.1:$PORT/api/review/tokens" >/dev/null && echo "service answers"
  echo
  echo "Admin page: https://tokens.$D/admin/"
  if [ -n "$FIRST_KEY" ]; then
    echo "Admin key (shown once, keep it in a password manager): $FIRST_KEY"
  else
    echo "Admin key: unchanged (to make a new one: bash deploy/server-review.sh admin-key)"
  fi
  [ -n "$(getv ANTHROPIC_API_KEY)" ] || echo "AI is off until you run: bash deploy/server-review.sh ai-key"
  ;;
ai-key)
  [ -f "$ENVF" ] || { echo "run install first" >&2; exit 1; }
  echo "Paste the Anthropic API key from platform.claude.com -> API keys (the input is not shown)."
  read -rsp "API key (sk-ant-...): " AK; echo
  [[ "$AK" =~ ^sk-ant- ]] || { echo "that is not an Anthropic API key" >&2; exit 1; }
  setv ANTHROPIC_API_KEY "$AK"
  systemctl restart kaptra-review && sleep 2
  journalctl -u kaptra-review -n 1 --no-pager -o cat
  ;;
admin-key)
  [ -f "$ENVF" ] || { echo "run install first" >&2; exit 1; }
  K=$(newkey); setv REVIEW_ADMIN_KEY "$K"
  systemctl restart kaptra-review
  echo "New admin key (the old one no longer works): $K"
  ;;
team)
  shift; [ $# -gt 0 ] || { echo "usage: $0 team kptr1... [kptr1...]" >&2; exit 1; }
  LIST=$(printf '"%s",' "$@"); LIST="[${LIST%,}]"
  admin settings "{\"team\":$LIST}" | jq .settings.team
  ;;
status)
  systemctl is-active kaptra-review || true
  admin settings | jq -c '{mode: .settings.mode, ai: .ai, team: (.settings.team | length)}' || true
  echo "verified tokens: $(curl -fsS 127.0.0.1:$PORT/api/review/tokens | jq '.tokens | length')"
  echo "waiting for a decision: $(admin 'applications?status=pending' | jq '.applications | length')"
  journalctl -u kaptra-review -n 10 --no-pager -o cat
  ;;
*)
  sed -n '2,16p' "$0"; exit 1 ;;
esac
