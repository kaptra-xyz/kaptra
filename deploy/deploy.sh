#!/usr/bin/env bash
# Deploys Kaptra servers over SSH. Runs on YOUR computer.
#
#   ./deploy/deploy.sh main <ip> [--validators 4] [--reset]    - first server: creates the network
#   ./deploy/deploy.sh join <ip> --main <ip> [--moniker name]  - one more server, joins as a validator
#   common options: --key ~/.ssh/kaptra_ed25519 --user root
#
# Builds kaptrad for linux/amd64 (needs Go), uploads it with the scripts and
# runs the deploy/server-*.sh scripts on the servers.
set -euo pipefail

[ $# -ge 2 ] || { sed -n '2,10p' "$0"; exit 1; }
MODE="$1"; HOST="$2"; shift 2
MAIN=""; MONIKER=""
KEY="$HOME/.ssh/kaptra_ed25519"
USER_NAME=root
SETUP_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY="$2"; shift 2 ;;
    --user) USER_NAME="$2"; shift 2 ;;
    --validators) SETUP_ARGS+=(--validators "$2"); shift 2 ;;
    --reset) SETUP_ARGS+=(--reset); shift ;;
    --main) MAIN="$2"; shift 2 ;;
    --moniker) MONIKER="$2"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SUDO=""; [ "$USER_NAME" = root ] || SUDO="sudo"
on() { local h="$1"; shift; ssh -i "$KEY" -o StrictHostKeyChecking=accept-new "$USER_NAME@$h" "$@"; }

echo "==> Building kaptrad for linux/amd64"
mkdir -p "$ROOT/build"
(cd "$ROOT" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o build/kaptrad-linux-amd64 ./cmd/kaptrad)

upload() {
  local h="$1"
  echo "==> Uploading to $h"
  tar -C "$ROOT" -czf "$ROOT/build/kaptra-deploy.tgz" scripts deploy
  on "$h" "mkdir -p /tmp/kaptra-deploy"
  scp -i "$KEY" -o StrictHostKeyChecking=accept-new "$ROOT/build/kaptrad-linux-amd64" "$ROOT/build/kaptra-deploy.tgz" "$USER_NAME@$h:/tmp/kaptra-deploy/"
  on "$h" "cd /tmp/kaptra-deploy && tar -xzf kaptra-deploy.tgz && $SUDO install -m 0755 kaptrad-linux-amd64 /usr/local/bin/kaptrad"
}

case "$MODE" in
  main)
    upload "$HOST"
    on "$HOST" "cd /tmp/kaptra-deploy && $SUDO bash deploy/server-setup.sh ${SETUP_ARGS[*]:-}"
    ;;
  join)
    [ -n "$MAIN" ] || { echo "join needs --main <ip of the first server>" >&2; exit 1; }
    upload "$HOST"
    ADDR=$(on "$HOST" "cd /tmp/kaptra-deploy && $SUDO bash deploy/server-join.sh --main $MAIN ${MONIKER:+--moniker $MONIKER}" | tail -1)
    echo "==> Operator address: $ADDR. Admitting it on $MAIN (allowlist + stake tokens)"
    upload "$MAIN"
    on "$MAIN" "cd /tmp/kaptra-deploy && $SUDO bash deploy/server-admit.sh $ADDR '${MONIKER:-$HOST} (testnet)'"
    echo "==> Creating the validator on $HOST"
    on "$HOST" "cd /tmp/kaptra-deploy && $SUDO bash deploy/server-join.sh --become-validator"
    ;;
  *) echo "mode must be main or join" >&2; exit 1 ;;
esac
