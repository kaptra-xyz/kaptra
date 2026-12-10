#!/usr/bin/env bash
# Follows on-chain upgrades on a validator that joined by invite, with no
# commands by its owner. Installed as the systemd service kaptra-autoupgrade
# by deploy/validator-join.sh; runs as root.
#
# Every minute it asks the node for a scheduled upgrade plan. For a plan whose
# handler the running binary does not have yet, it downloads the source of that
# upgrade from the first server (https://<domain>/api/join/upgrade/<name>, with
# this validator's update token from /etc/kaptra-autoupgrade.env; published by
# server-upgrade.sh propose), checks it against the SHA-256 written in the plan
# that the chain voted for (a source that differs is never built), builds it
# into kaptrad.next and, when the chain
# stops with UPGRADE "<name>" NEEDED, swaps the binary and restarts the node.
# Log: journalctl -u kaptra-autoupgrade
#
# Install (or update) on a validator server:  bash validator-autoupgrade.sh install
set -uo pipefail
export HOME="${HOME:-/root}"
[ -f /etc/kaptra-autoupgrade.env ] && . /etc/kaptra-autoupgrade.env
if [ "${1:-}" = install ]; then
  set -e
  install -m 0755 "$0" /usr/local/sbin/kaptra-autoupgrade
  command -v jq >/dev/null || apt-get install -y -qq jq >/dev/null
  cat > /etc/systemd/system/kaptra-autoupgrade.service <<UNIT
[Unit]
Description=Kaptra: build and switch kaptrad for scheduled on-chain upgrades
After=kaptrad.service

[Service]
ExecStart=/usr/local/sbin/kaptra-autoupgrade
# systemd gives a root service no HOME: kaptrad and go build need one
Environment=HOME=/root GOCACHE=/root/.cache/go-build GOPATH=/root/go
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q kaptra-autoupgrade
  systemctl restart kaptra-autoupgrade
  echo "kaptra-autoupgrade is running (log: journalctl -u kaptra-autoupgrade -f)"
  exit 0
fi
SRC="${KAPTRA_SRC:-/opt/kaptra-src}"
BIN="${KAPTRA_BIN:-/usr/local/bin/kaptrad}"
NEXT="$BIN.next"
NODE="${KAPTRA_NODE:-tcp://127.0.0.1:26657}"
STATE="${KAPTRA_UPGRADE_STATE:-/var/lib/kaptra/autoupgrade}"   # name of the upgrade kaptrad.next is built for
INTERVAL="${KAPTRA_UPGRADE_INTERVAL:-60}"
# how to read the node log and restart it (overridden by the local rehearsal)
LOG_CMD="${KAPTRA_LOG_CMD:-journalctl -u kaptrad --since -10min --no-pager}"
RESTART_CMD="${KAPTRA_RESTART_CMD:-systemctl restart kaptrad}"
export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=${GOTOOLCHAIN:-local}
log() { echo "$(date -Is) $*"; }

build_for() { # upgrade name, expected sha256 -> builds $NEXT from the first server's source; 1 if not ready
  local name="$1" want="$2" got
  [ -n "${KAPTRA_API:-}" ] && [ -n "${KAPTRA_UPDATE_TOKEN:-}" ] || { log "no /etc/kaptra-autoupgrade.env: re-run the join command"; return 1; }
  # the plan on chain names the exact source archive; without it nothing is built
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || { log "plan $name has no source_sha256 in its info: not building, upgrade this node by hand"; return 1; }
  if ! curl -fsS --max-time 300 -H "X-Address: $KAPTRA_ADDRESS" -H "X-Update-Token: $KAPTRA_UPDATE_TOKEN" \
       "$KAPTRA_API/api/join/upgrade/$name" -o /tmp/kaptra-upgrade.tar.gz 2>/dev/null; then
    log "source for $name not published yet on $KAPTRA_API"; return 1
  fi
  got=$(sha256sum /tmp/kaptra-upgrade.tar.gz | cut -d' ' -f1)
  [ "$got" = "$want" ] || { log "source for $name does not match the plan (sha256 $got, plan $want): NOT building"; rm -f /tmp/kaptra-upgrade.tar.gz; return 1; }
  rm -rf "$SRC.next" && mkdir -p "$SRC.next" && tar -xzf /tmp/kaptra-upgrade.tar.gz -C "$SRC.next" || return 1
  grep -q "\"$name\"" "$SRC.next/app/upgrades.go" || { log "published source has no handler for $name"; return 1; }
  log "building $name"
  ( cd "$SRC.next" && CGO_ENABLED=0 go build -ldflags "-X github.com/cosmos/cosmos-sdk/version.Name=kaptra -X github.com/cosmos/cosmos-sdk/version.AppName=kaptrad -X github.com/cosmos/cosmos-sdk/version.Version=$name" \
      -o /tmp/kaptrad.next ./cmd/kaptrad ) || { log "build failed"; return 1; }
  install -m 0755 /tmp/kaptrad.next "$NEXT" && echo "$name" > "$STATE"
  log "ready: $NEXT for $name"
}

has_handler() { # does the source of the running binary define this upgrade?
  grep -q "\"$1\"" "$SRC/app/upgrades.go" 2>/dev/null
}

while true; do
  HALT=$($LOG_CMD 2>/dev/null | grep -o 'UPGRADE "[^"]*" NEEDED' | tail -1 | cut -d'"' -f2)
  PLANJ=$("$BIN" query upgrade plan --node "$NODE" -o json 2>/dev/null)
  PLAN=$(echo "$PLANJ" | jq -r '.plan.name // .name // empty' 2>/dev/null)
  PLAN_SHA=$(echo "$PLANJ" | jq -r '(.plan.info // .info // "") | fromjson? | .source_sha256 // empty' 2>/dev/null)
  WANT="${HALT:-$PLAN}"
  DONE=$(cat "$STATE" 2>/dev/null)
  if [ -n "$WANT" ] && [ "$DONE" != "$WANT" ] && [ "$DONE" != "$WANT-done" ] && ! has_handler "$WANT"; then
    # the hash is read from the plan while it is scheduled; once the chain halted
    # the node no longer answers, so a build happens before the halt
    [ "$WANT" = "$PLAN" ] && build_for "$WANT" "$PLAN_SHA"
  fi
  if [ -n "$HALT" ] && [ "$(cat "$STATE" 2>/dev/null)" = "$HALT" ] && [ -x "$NEXT" ]; then
    log "chain stopped for $HALT: switching binary"
    cp -a "$BIN" "$BIN.prev" && install -m 0755 "$NEXT" "$BIN" && rm -f "$NEXT"
    [ -d "$SRC.next" ] && { rm -rf "$SRC.prev"; mv "$SRC" "$SRC.prev" 2>/dev/null; mv "$SRC.next" "$SRC"; }
    echo "$HALT-done" > "$STATE"
    $RESTART_CMD
    log "started $("$BIN" version 2>&1)"
    sleep 30
  fi
  sleep "$INTERVAL"
done
