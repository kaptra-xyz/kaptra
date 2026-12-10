#!/usr/bin/env bash
# Invites a new validator. Runs ON THE FIRST SERVER (it has the council and
# treasury keys) as root, from the source folder of what the network runs
# (an unpacked archive or a git checkout; GitHub is not needed).
#
#   bash deploy/server-invite.sh setup [domain]       once: the invite service, /api/join in nginx,
#                                                     state-sync snapshots, publishes this folder's source
#   bash deploy/server-invite.sh new [--stake KPTR] [--note text] [--moniker name] [--days N]
#        prints a one-time invite and the ONE command the partner runs on a clean Ubuntu server
#   bash deploy/server-invite.sh publish [upgrade-name]
#        publishes this folder's source: as the code new validators build (no name), or as the
#        code for a scheduled upgrade (partner servers fetch it by themselves; server-upgrade.sh
#        propose does this automatically)
#   bash deploy/server-invite.sh list | revoke <code|open>
#
# The partner's server downloads the join script and the source from this
# server (https://<domain>/api/join/...), builds kaptrad, syncs in minutes from
# a snapshot of this node (state sync), redeems the invite (the council
# allowlists it, the treasury sends the stake) and creates the validator.
#
# Stake: the default 50,000 KPTR per partner keeps the first server (900k)
# above 2/3 of the voting power with the second server (300k) and up to two
# partners: 900k of 1,300k = 69%, so blocks go on whatever the others do.
# Rule: all stake outside the first server together must stay below 450k.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
SRC=$PWD
HOME_DIR=/var/lib/kaptra/node0
[ -d $HOME_DIR ] || { echo "$HOME_DIR not found: run this on the first server" >&2; exit 1; }
DIR=/opt/kaptra-join
PUB=/var/lib/kaptra/join-pub
CONF_ENV=/etc/kaptra-join.env
J() { sudo -u kaptra env $(cat $CONF_ENV 2>/dev/null | xargs) python3 $DIR/kaptra-join.py "$@"; }

publish() { # [upgrade name]
  local name="${1:-}" out tmp
  [ -f "$SRC/go.mod" ] && [ -f "$SRC/cmd/kaptrad/main.go" ] || { echo "$SRC is not a Kaptra source folder" >&2; exit 1; }
  install -d -o kaptra -m 0755 $PUB $PUB/upgrades
  tmp=$(mktemp /tmp/kaptra-src.XXXXXX)
  tar -C "$SRC" --exclude=.git --exclude=node_modules --exclude='*.tar.gz' --exclude=./build -czf "$tmp" .
  # an upgrade's source is also what new validators build from then on ("new" refuses
  # invites while the upgrade is still scheduled)
  out=$PUB/current.tar.gz
  if [ -n "$name" ]; then install -o kaptra -m 0644 "$tmp" "$PUB/upgrades/$name.tar.gz"; out=$PUB/upgrades/$name.tar.gz; fi
  install -o kaptra -m 0644 "$tmp" $PUB/current.tar.gz && rm -f "$tmp"
  install -o kaptra -m 0644 "$SRC/deploy/validator-join.sh" $PUB/validator-join.sh
  echo "published $(du -h "$out" | cut -f1) $out (upgrades in it: $(grep -o '"v[0-9][^"]*"' "$SRC/app/upgrades.go" | tr -d '"' | tr '\n' ' '))"
}

case "${1:-}" in
setup)
  DOMAIN="${2:-kaptra.xyz}"
  echo "==> Invite service (127.0.0.1:8092)"
  install -d $DIR && install -m 0644 "$SRC/deploy/join/kaptra-join.py" $DIR/kaptra-join.py
  PUBLIC_IP=$(curl -fsS https://api.ipify.org || hostname -I | awk '{print $1}')
  cat > $CONF_ENV <<ENV
JOIN_HOME=$HOME_DIR
JOIN_PUBLIC_IP=$PUBLIC_IP
JOIN_RPC_SERVERS=https://rpc.$DOMAIN:443
JOIN_DB=/var/lib/kaptra/join-invites.json
JOIN_PUB=$PUB
JOIN_DOMAIN=$DOMAIN
ENV
  cat > /etc/systemd/system/kaptra-join.service <<UNIT
[Unit]
Description=Kaptra validator invites (/api/join)
After=network-online.target kaptrad@0.service

[Service]
User=kaptra
EnvironmentFile=$CONF_ENV
ExecStart=/usr/bin/python3 $DIR/kaptra-join.py serve
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q kaptra-join
  systemctl restart kaptra-join

  echo "==> nginx: https://$DOMAIN/api/join"
  NG=/etc/nginx/sites-available/kaptra
  if [ -f $NG ] && ! grep -q 'location \^~ /api/join' $NG; then
    cp $NG $NG.bak.$(date +%s)
    python3 - $NG <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
# an older exact-match block from a previous version of this script
s = re.sub(r"\n    # validator invites \(deploy/join.*?\n    location = /api/join \{.*?\n    \}\n", "\n", s, flags=re.S)
block = """    # validator invites (deploy/join/kaptra-join.py, deploy/server-invite.sh)
    location ^~ /api/join {
        limit_req zone=faucet burst=6 nodelay;
        proxy_pass http://127.0.0.1:8092;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 180s;
        client_max_body_size 4k;
    }

"""
anchor = "    # testnet faucet"
s = s.replace(anchor, block + anchor, 1) if anchor in s else s[:s.rstrip().rfind("}")] + block + "}\n"
open(p, "w").write(s)
PY
    nginx -t && systemctl reload nginx
  fi

  echo "==> State-sync snapshots on this node (a new server syncs in minutes, not from block 1)"
  APP=$HOME_DIR/config/app.toml
  if grep -q '^snapshot-interval = 0' $APP; then
    sed -i 's/^snapshot-interval = 0/snapshot-interval = 500/; s/^snapshot-keep-recent = .*/snapshot-keep-recent = 2/' $APP
    echo "   snapshot every 500 blocks; restarting the node (a few seconds without blocks)"
    systemctl restart kaptrad@0
  fi
  grep -E '^snapshot-(interval|keep-recent)' $APP

  echo "==> Source for new validators"
  publish
  sleep 3
  curl -fsS http://127.0.0.1:8092/api/join && echo || echo "   service not answering yet: journalctl -u kaptra-join -n 20"
  echo "ready. Next: bash deploy/server-invite.sh new --note partner-1"
  ;;
publish)
  publish "${2:-}"
  ;;
new)
  shift
  [ -f $DIR/kaptra-join.py ] || { echo "run: bash deploy/server-invite.sh setup" >&2; exit 1; }
  # update the service code if this folder is newer
  if ! cmp -s "$SRC/deploy/join/kaptra-join.py" $DIR/kaptra-join.py; then
    install -m 0644 "$SRC/deploy/join/kaptra-join.py" $DIR/kaptra-join.py && systemctl restart kaptra-join && sleep 2
  fi
  [ -f $PUB/current.tar.gz ] || publish
  # a node built with the handler of an upgrade that is scheduled but not yet applied stops at once
  PLAN=$(sudo -u kaptra /usr/local/bin/kaptrad query upgrade plan -o json --node tcp://127.0.0.1:26657 2>/dev/null | jq -r '.plan.name // .name // empty' 2>/dev/null || true)
  if [ -n "$PLAN" ]; then
    echo "upgrade $PLAN is scheduled and not applied yet: give invites after it is applied" >&2; exit 1
  fi
  DOMAIN=$(sed -n 's/^JOIN_DOMAIN=//p' $CONF_ENV); DOMAIN=${DOMAIN:-kaptra.xyz}
  # the partner's node name: --moniker, else from --note
  MONIKER=partner; NOTE=""; A=("$@")
  for ((i=0; i<${#A[@]}; i++)); do
    case "${A[i]}" in --moniker) MONIKER="${A[i+1]}"; unset 'A[i]' 'A[i+1]'; i=$((i+1)) ;; --note) NOTE="${A[i+1]}" ;; esac
  done
  [ -n "$NOTE" ] && [ "$MONIKER" = partner ] && MONIKER=$(echo "$NOTE" | tr -cs 'A-Za-z0-9_-' '-' | sed 's/^-*//; s/-*$//')
  set -- "${A[@]}"
  CODE=$(J new "$@")
  STAKE=$(J list | tail -1 | sed -n 's/.*stake \([0-9]*\) KPTR.*/\1/p')
  cat <<TXT

Invite for ${MONIKER:-partner} (one use, stake $STAKE KPTR): $CODE

The partner runs this ONE command as root on a clean Ubuntu 22.04/24.04 server
(2+ CPU, 4+ GB RAM, port 26656 open). It takes 10-20 minutes:

curl -fsSL https://$DOMAIN/api/join/script | bash -s -- --invite $CODE --moniker ${MONIKER:-partner}

TXT
  ;;
list) J list ;;
revoke) J revoke "${2:?code, hash prefix or open}" ;;
*) sed -n '2,25p' "$0"; exit 1 ;;
esac
