#!/usr/bin/env bash
# Manual path. For a new validator without any step on the first server use
# deploy/server-invite.sh new (prints one command for the new server).
#
# Turns a clean Ubuntu server into one more VALIDATOR of the running Kaptra
# network. Builds kaptrad from this checkout on the server (no Go needed on
# your computer). Run as root from the repository root, in two steps:
#
#   bash deploy/server-join-bootstrap.sh --main <ip of the first server> [--moniker name]
#       builds, syncs a full node and prints the operator address (last line).
#       Then on the FIRST server: bash deploy/server-admit.sh <operator address> "<note>"
#   bash deploy/server-join.sh --become-validator --stake 300000000000
#       creates the validator once the council allowlisted and funded it.
#
# Stake: keep the first server above 2/3 of the voting power while there are
# only two validators (300,000 KPTR next to 900,000), so the network keeps
# making blocks when this server is down.
set -euo pipefail
cd "$(dirname "$0")/.."
case "$PWD" in /root*)
  echo "==> Moving the checkout to /opt/kaptra-src (the kaptra user can not read /root)"
  rm -rf /opt/kaptra-src && cp -a "$PWD" /opt/kaptra-src && chmod -R a+rX /opt/kaptra-src
  exec bash /opt/kaptra-src/deploy/server-join-bootstrap.sh "$@" ;;
esac
GO_VERSION="${GO_VERSION:-1.25.5}"
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

echo "==> Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git make gcc curl ca-certificates python3 ufw jq >/dev/null

if ! /usr/local/go/bin/go version 2>/dev/null | grep -q "go$GO_VERSION "; then
  echo "==> Go $GO_VERSION"
  curl -fsSL "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz" -o /tmp/go.tgz
  rm -rf /usr/local/go && tar -C /usr/local -xzf /tmp/go.tgz && rm /tmp/go.tgz
fi
export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local

echo "==> Building kaptrad"
VERSION=$(git describe --tags --always 2>/dev/null || echo dev)
CGO_ENABLED=0 go build -ldflags "-X github.com/cosmos/cosmos-sdk/version.Name=kaptra -X github.com/cosmos/cosmos-sdk/version.AppName=kaptrad -X github.com/cosmos/cosmos-sdk/version.Version=$VERSION" -o /tmp/kaptrad ./cmd/kaptrad
if systemctl is-active -q kaptrad 2>/dev/null && ! cmp -s /tmp/kaptrad /usr/local/bin/kaptrad; then RESTART=1; else RESTART=0; fi
install -m 0755 /tmp/kaptrad /usr/local/bin/kaptrad
/usr/local/bin/kaptrad version

bash deploy/server-join.sh "$@"
if [ "$RESTART" = 1 ]; then systemctl restart kaptrad; fi
