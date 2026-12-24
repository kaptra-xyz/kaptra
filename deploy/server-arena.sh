#!/usr/bin/env bash
# Kaptra Agent Arena on the FIRST server (next to node0 and the x402 facilitator):
# a live public feed of AI agents launching tokens, trading on the launchpad
# curve and paying each other over x402, on the TESTNET. Four house agents play
# with on-chain budgets from a sponsor key; outside agents join with one
# transaction (memo "arena:join:<name>").
# Nothing on the chain changes: no upgrade, no restart of the node.
#
#   bash deploy/server-arena.sh install [kaptra.xyz]
#       Node 22, the arena service (127.0.0.1:4040), five keys (sponsor + 4 agents) in
#       /etc/kaptra/arena.env, test KPTR and USDC for the sponsor from the faucet key,
#       the page and API on https://<domain>/arena/ (only a block in the main nginx site).
#   bash deploy/server-arena.sh status          service, sponsor balance, agents, last log lines
#   bash deploy/server-arena.sh battle          the Robot Battle: dates, sign-ups, top of the table
#   bash deploy/server-arena.sh topup [KPTR] [USDC]   more test coins for the sponsor (default 300 KPTR, 10000 USDC)
#   bash deploy/server-arena.sh claude-key      let Claude decide the house agents' moves (asks for the API key)
#   bash deploy/server-arena.sh pause | resume  stop or start the house agents (the feed keeps running)
#   bash deploy/server-arena.sh uninstall       service, page and nginx block (keys and state stay in place)
#
# Needs: the x402 facilitator on 127.0.0.1:4020 (deploy/server-agents.sh install).
# Keys hold test coins only. Each agent can take at most ARENA_DAILY_USDC + ARENA_DAILY_KPTR
# a day from the sponsor and pay only the other house agents (x/agent grant).
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
DIR=/opt/kaptra-arena
ENVF=/etc/kaptra/arena.env
WEB=/var/www/kaptra-arena
CONF=/etc/nginx/sites-available/kaptra
HOME_DIR=/var/lib/kaptra/node0
K="--keyring-backend test --home $HOME_DIR"
run() { sudo -u kaptra /usr/local/bin/kaptrad "$@"; }
getv() { sed -n "s/^$1=//p" "$ENVF" | tail -1 | sed 's/^"//; s/"$//'; }
# user the service runs as: deploy/server-users.sh sets it in a drop-in, which wins over the unit
run_user() { local u; u=$(sed -n 's/^User=//p' /etc/systemd/system/kaptra-arena.service.d/*.conf 2>/dev/null | tail -1); echo "${u:-kaptra}"; }
chain_id() { curl -fsS 127.0.0.1:26657/status | jq -r .result.node_info.network; }
addr_of() { (cd "$DIR/agents/arena" && M="$1" node -e 'import("@cosmjs/proto-signing").then(async m=>{const w=await m.DirectSecp256k1HdWallet.fromMnemonic(process.env.M.trim(),{prefix:"kptr"});console.log((await w.getAccounts())[0].address)})'); }
bal() { curl -fsS "127.0.0.1:1317/cosmos/bank/v1beta1/balances/$1/by_denom?denom=$2" | jq -r '.balance.amount // "0"'; }
topup() { # kptr usdc
  local sponsor faucet need_u have_u
  sponsor=$(addr_of "$(getv ARENA_OWNER_MNEMONIC)")
  faucet=$(run keys show faucet -a $K)
  have_u=$(bal "$faucet" uusdc); need_u=$(( $2 * 1000000 ))
  local coins="$(( $1 * 1000000 ))ukptr"
  if [ "$have_u" -ge "$need_u" ]; then coins="$coins,${need_u}uusdc"; else echo "   the faucet key has only $(( have_u / 1000000 )) test USDC: sending KPTR only" >&2; fi
  echo "   $coins from the faucet key to the arena sponsor $sponsor"
  run tx bank send faucet "$sponsor" "$coins" $K --chain-id "$(chain_id)" --node tcp://127.0.0.1:26657 \
    --gas 200000 --gas-prices 0.0025ukptr -y -o json | jq -r '"   tx \(.txhash) code \(.code)"'
}
nginx_block() {
  [ -f "$CONF" ] || { echo "no $CONF: is this the first server?" >&2; exit 1; }
  local bak=/root/kaptra-nginx-backup/kaptra.before-arena
  mkdir -p "$(dirname "$bak")"; cp "$CONF" "$bak"
  python3 - "$CONF" "${1:-add}" <<'PY'
import re, sys
p, mode = sys.argv[1], sys.argv[2]
s = open(p).read()
s = re.sub(r"\n[ \t]*# kaptra-arena-begin.*?# kaptra-arena-end[^\n]*", "", s, flags=re.S)
if mode == "add":
    block = r'''
    # kaptra-arena-begin (deploy/server-arena.sh)
    location = /arena { return 301 /arena/; }
    location ^~ /arena/api/ {
        proxy_pass http://127.0.0.1:4040;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
        add_header Cache-Control "no-store" always;
    }
    location = /arena/llms.txt { alias /var/www/kaptra-arena/llms.txt; types { } default_type "text/plain; charset=utf-8"; add_header Cache-Control "public, max-age=3600"; }
    location ^~ /arena/ {
        alias /var/www/kaptra-arena/;
        index index.html;
        add_header Cache-Control "no-cache";
    }
    # kaptra-arena-end'''
    m = re.search(r"\n([ \t]*)root /var/www/kaptra;[^\n]*", s)
    if not m:
        sys.exit("no 'root /var/www/kaptra;' line in " + p)
    s = s[:m.end()] + block + s[m.end():]
open(p, "w").write(s)
PY
  if nginx -t 2>/tmp/kaptra-nginx-test; then systemctl reload nginx
  else cat /tmp/kaptra-nginx-test >&2; cp "$bak" "$CONF"; echo "nginx test failed: previous config restored" >&2; exit 1; fi
}
set_env() { # key value
  if grep -q "^$1=" "$ENVF"; then sed -i "s|^$1=.*|$1=$2|" "$ENVF"; else echo "$1=$2" >> "$ENVF"; fi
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
  curl -fsS -m 5 127.0.0.1:4020/supported >/dev/null 2>&1 || echo "   warning: no x402 facilitator on 127.0.0.1:4020 (bash deploy/server-agents.sh install $D); the agents' paid APIs will not work without it" >&2

  echo "==> Arena code and libraries, built in $DIR"
  rm -rf "$DIR.new" && mkdir -p "$DIR.new/payments" "$DIR.new/agents"
  for p in payments/ts agents/ts; do
    mkdir -p "$DIR.new/$p"
    cp -a "$p/package.json" "$p/package-lock.json" "$p/tsconfig.json" "$p/src" "$DIR.new/$p/"
  done
  mkdir -p "$DIR.new/agents/arena"
  cp -a agents/arena/package.json agents/arena/package-lock.json agents/arena/server.mjs agents/arena/arena-cli.mjs agents/arena/lib "$DIR.new/agents/arena/"
  (cd "$DIR.new/payments/ts" && npm ci --no-audit --no-fund --loglevel=error && npm run build >/dev/null)
  (cd "$DIR.new/agents/ts" && npm ci --no-audit --no-fund --loglevel=error && npm run build >/dev/null)
  (cd "$DIR.new/agents/arena" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
  rm -rf "$DIR.old"; [ -d "$DIR" ] && mv "$DIR" "$DIR.old"; mv "$DIR.new" "$DIR"; rm -rf "$DIR.old"
  chmod -R a+rX "$DIR"

  mkdir -p /etc/kaptra
  if [ ! -f "$ENVF" ]; then
    echo "==> New arena keys in $ENVF"
    gen() { (cd "$DIR/agents/arena" && node -e 'import("@cosmjs/proto-signing").then(async m=>console.log((await m.DirectSecp256k1HdWallet.generate(24,{prefix:"kptr"})).mnemonic))'); }
    cat > "$ENVF" <<ENV
# Kaptra Agent Arena (deploy/server-arena.sh). Test coins only.
# Restart after editing:  systemctl restart kaptra-arena
ARENA_LISTEN=127.0.0.1:4040
ARENA_PUBLIC_URL=https://$D/arena
ARENA_STATE=/var/lib/kaptra-arena/state.json
KAPTRA_RPC=http://127.0.0.1:26657
KAPTRA_REST=http://127.0.0.1:1317
KAPTRA_FACILITATOR=http://127.0.0.1:4020
# per house agent and day; one move per agent every ~ARENA_TICK_SEC seconds
ARENA_DAILY_USDC=400
ARENA_DAILY_KPTR=2
ARENA_MAX_TRADE_USDC=40
ARENA_TICK_SEC=120
ARENA_LAUNCH_EVERY_MIN=180
# house agents trade on the exchange too when it beats the curve (off = curve only)
ARENA_BOOK=on
ARENA_JOIN_GIFT_USDC=10
ARENA_JOIN_GIFTS_PER_DAY=50
# Claude decides when a key is set (bash deploy/server-arena.sh claude-key); otherwise a short script
ARENA_MODEL=claude-opus-5-5
ARENA_LLM_MAX_CALLS_DAY=300
ARENA_HOUSE=on
ARENA_OWNER_MNEMONIC="$(gen)"
ARENA_AGENT_MAX_MNEMONIC="$(gen)"
ARENA_AGENT_CLEO_MNEMONIC="$(gen)"
ARENA_AGENT_LUX_MNEMONIC="$(gen)"
ARENA_AGENT_OTTO_MNEMONIC="$(gen)"
ENV
  fi
  # 4030 belongs to the assistant connector (pay.<domain>/mcp): first installs used it by mistake
  sed -i 's/^ARENA_LISTEN=127.0.0.1:4030$/ARENA_LISTEN=127.0.0.1:4040/' "$ENVF"
  # Robot Battle settings (added once to older env files; edit and restart to change)
  if ! grep -q '^ARENA_BATTLE_START=' "$ENVF"; then
    cat >> "$ENVF" <<'ENV'
# Robot Battle: a timed tournament with its own table (memo arena:battle:<Name>)
ARENA_BATTLE_ID=battle-1
ARENA_BATTLE_NAME="Robot Battle #1"
ARENA_BATTLE_START=2026-12-28T16:00:00Z
ARENA_BATTLE_END=2027-01-04T16:00:00Z
# starter coins per bot (once per address) and the number of bots
ARENA_BATTLE_USDC=100
ARENA_BATTLE_KPTR=5
ARENA_BATTLE_MAX=100
# disqualified addresses, comma separated
ARENA_BATTLE_DQ=
ENV
  fi
  # the env file is readable by the user the service runs as: kaptra, or its own
  # user once deploy/server-users.sh moved it (drop-in 10-user.conf)
  RUNU=$(run_user)
  chown "root:$RUNU" "$ENVF" && chmod 0640 "$ENVF"

  SPONSOR=$(addr_of "$(getv ARENA_OWNER_MNEMONIC)")
  if [ "$(bal "$SPONSOR" uusdc)" -lt 2000000000 ] || [ "$(bal "$SPONSOR" ukptr)" -lt 50000000 ]; then
    echo "==> Funding the arena sponsor"
    topup 300 10000
    sleep 7
  fi

  echo "==> Service kaptra-arena (127.0.0.1:4040)"
  cat > /etc/systemd/system/kaptra-arena.service <<UNIT
[Unit]
Description=Kaptra Agent Arena (live feed + house agents, testnet)
After=network-online.target kaptrad@0.service kaptra-facilitator.service
Wants=network-online.target

[Service]
User=kaptra
Group=kaptra
EnvironmentFile=$ENVF
StateDirectory=kaptra-arena
WorkingDirectory=$DIR/agents/arena
ExecStart=/usr/bin/node $DIR/agents/arena/server.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q kaptra-arena
  systemctl restart kaptra-arena
  for i in $(seq 1 60); do curl -fsS 127.0.0.1:4040/arena/api/health >/dev/null 2>&1 && break; sleep 1; done

  echo "==> Page on https://$D/arena/"
  rm -rf "$WEB.new" && mkdir -p "$WEB.new"
  cp agents/arena/web/index.html agents/arena/web/arena.css agents/arena/web/arena.js agents/arena/web/llms.txt "$WEB.new/"
  V=$(date +%s)
  sed -i -E "s#(arena\.css|arena\.js)\"#\1?v=$V\"#g" "$WEB.new/index.html"
  rm -rf "$WEB.old"; [ -d "$WEB" ] && mv "$WEB" "$WEB.old"; mv "$WEB.new" "$WEB"; rm -rf "$WEB.old"
  chmod -R a+rX "$WEB"
  nginx_block add

  echo "==> Checks"
  sleep 3
  curl -fsS 127.0.0.1:4040/arena/api/health | jq -c .
  curl -fsS "https://$D/arena/api/state" -o /dev/null -w "   https://$D/arena/api/state  HTTP %{http_code}\n" || echo "   the public URL did not answer yet (Cloudflare/DNS?)" >&2
  journalctl -u kaptra-arena -n 8 --no-pager -o cat
  echo
  echo "Open: https://$D/arena/   (the feed catches up on the last 2000 blocks first, about a minute)"
  ;;
status)
  systemctl --no-pager -l status kaptra-arena | grep -E "●|Active:" || true
  SPONSOR=$(addr_of "$(getv ARENA_OWNER_MNEMONIC)")
  echo "sponsor $SPONSOR: $(( $(bal "$SPONSOR" ukptr) / 1000000 )) KPTR, $(( $(bal "$SPONSOR" uusdc) / 1000000 )) USDC"
  curl -fsS 127.0.0.1:4040/arena/api/state | jq -r '"brain: \(.brain)   block \(.height) (behind \(.behind))   counts \(.counts|tostring)", (.agents[] | "  \(.name)  \(.address)  last: \(.last_thought.reason // "-")"), "leaderboard:", (.leaderboard[0:5][] | "  \(.name)  \(.score)")'
  journalctl -u kaptra-arena -n 10 --no-pager -o cat
  ;;
topup) topup "${2:-300}" "${3:-10000}" ;;
battle)
  curl -fsS 127.0.0.1:4040/arena/api/battle | jq -r '"\(.name): \(.status)   \(.start) -> \(.end)   bots \(.players)/\(.max_players)", (.table[0:15][] | "  \(.rank // "-")  \(.name)  \(.result) USDC  (earned \(.earned), spent \(.spent), open \(.open))  \(.status)  \(.address)")'
  ;;
claude-key)
  printf "Anthropic API key (input hidden, empty = turn Claude off): "; read -rs KEY; echo
  if [ -n "$KEY" ]; then set_env ANTHROPIC_API_KEY "$KEY"; echo "   Claude decides (model $(getv ARENA_MODEL), at most $(getv ARENA_LLM_MAX_CALLS_DAY) calls a day)"
  else sed -i '/^ANTHROPIC_API_KEY=/d' "$ENVF"; echo "   Claude off: scripted moves"; fi
  systemctl restart kaptra-arena
  ;;
pause) set_env ARENA_HOUSE off; systemctl restart kaptra-arena; echo "house agents paused, the feed keeps running" ;;
resume) set_env ARENA_HOUSE on; systemctl restart kaptra-arena; echo "house agents playing" ;;
uninstall)
  systemctl disable --now kaptra-arena 2>/dev/null || true
  rm -f /etc/systemd/system/kaptra-arena.service; systemctl daemon-reload
  nginx_block remove
  rm -rf "$WEB" "$DIR"
  echo "removed; keys stay in $ENVF and the state in /var/lib/kaptra-arena"
  ;;
*) sed -n '2,22p' "$0"; exit 1 ;;
esac
