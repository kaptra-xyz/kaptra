#!/usr/bin/env bash
# Builds Kaptra from this checkout ON THE SERVER and starts the test network,
# the website and the faucet. Run as root from the repository root:
#
#   bash deploy/server-bootstrap.sh [--validators N] [--reset] [--replace-binary]
#
# Use it when the computer you deploy from has no Go or bash (for example
# Windows): the server builds the binary itself. Safe to run again: it keeps
# an existing network unless --reset is given, and rebuilds the binary.
set -euo pipefail
cd "$(dirname "$0")/.."
# The kaptra user must be able to read the scripts, and /root is closed to it.
case "$PWD" in /root*)
  echo "==> Moving the checkout to /opt/kaptra-src (the kaptra user can not read /root)"
  rm -rf /opt/kaptra-src && cp -a "$PWD" /opt/kaptra-src && chmod -R a+rX /opt/kaptra-src
  exec bash /opt/kaptra-src/deploy/server-bootstrap.sh "$@" ;;
esac
GO_VERSION="${GO_VERSION:-1.25.5}"
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

echo "==> Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git make gcc curl ca-certificates python3 nginx ufw jq >/dev/null

if ! /usr/local/go/bin/go version 2>/dev/null | grep -q "go$GO_VERSION "; then
  echo "==> Go $GO_VERSION"
  curl -fsSL "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz" -o /tmp/go.tgz
  rm -rf /usr/local/go && tar -C /usr/local -xzf /tmp/go.tgz && rm /tmp/go.tgz
fi
export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local

echo "==> Building kaptrad"
VERSION=$(git describe --tags --always 2>/dev/null || echo dev)
CGO_ENABLED=0 go build -ldflags "-X github.com/cosmos/cosmos-sdk/version.Name=kaptra -X github.com/cosmos/cosmos-sdk/version.AppName=kaptrad -X github.com/cosmos/cosmos-sdk/version.Version=$VERSION" -o /tmp/kaptrad ./cmd/kaptrad
RESTART=0
if systemctl is-active -q 'kaptrad@0' 2>/dev/null && ! cmp -s /tmp/kaptrad /usr/local/bin/kaptrad && [[ " $* " != *" --reset "* ]]; then
  # A running network changes its program only through an on-chain upgrade
  # (deploy/server-upgrade.sh): a node that swaps it alone computes blocks by
  # other rules, and the partners stop on the mismatch.
  if [[ " $* " == *" --replace-binary "* ]]; then
    echo "==> --replace-binary: installing the new kaptrad on a running network (only for a build of the same network code)"
    RESTART=1
  else
    echo "==> The network is running: kaptrad is NOT replaced (new code goes in through deploy/server-upgrade.sh)."
    echo "    The new build is kept in /usr/local/bin/kaptrad.built; website, faucet and apps are updated as usual."
    install -m 0755 /tmp/kaptrad /usr/local/bin/kaptrad.built
    cp /usr/local/bin/kaptrad /tmp/kaptrad
  fi
elif systemctl is-active -q 'kaptrad@0' 2>/dev/null && ! cmp -s /tmp/kaptrad /usr/local/bin/kaptrad; then
  RESTART=1
fi
install -m 0755 /tmp/kaptrad /usr/local/bin/kaptrad
/usr/local/bin/kaptrad version

# test USDC for the launchpad and the faucet; set GENESIS_HOOK= (empty) to skip
export GENESIS_HOOK="${GENESIS_HOOK-$PWD/scripts/launchpad-genesis.sh}"
bash deploy/server-setup.sh "$@"
if [ "$RESTART" = 1 ]; then systemctl restart "kaptrad@*"; fi

echo "==> Website, faucet and apps"
# the node ID changes with every new chain: publish the current peer address on the site
NODE_ID=$(sudo -u kaptra /usr/local/bin/kaptrad comet show-node-id --home /var/lib/kaptra/node0)
PEER_IP="${EXTERNAL_IP:-$(curl -fsS https://api.ipify.org || hostname -I | awk '{print $1}')}"
python3 - "$NODE_ID@$PEER_IP:26656" <<'PY'
import json, sys
p = "web/site.json"; s = json.load(open(p, encoding="utf-8"))
s["peers"] = sys.argv[1]
json.dump(s, open(p, "w", encoding="utf-8"), ensure_ascii=False, indent=2); open(p, "a").write("\n")
PY
ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
# web/site.json "url" decides the address; an https:// url also sets up HTTPS (deploy/server-domain.sh)
bash web/deploy/deploy-site.sh
SITE_URL="${SITE_URL:-$(python3 -c 'import json;print(json.load(open("web/site.json"))["url"])')}"
bash deploy/server-apps.sh "$SITE_URL" "${CHAIN_ID:-kaptra-testnet-1}"
echo "==> Exchange: market data API and the market-making bot"
bash deploy/server-market.sh "${CHAIN_ID:-kaptra-testnet-1}"
echo "==> USDC gateway (buy page API, Stripe webhook, Base reserve)"
bash deploy/server-gateway.sh install || echo "gateway: install failed, see above (the network itself is fine)"
# app subdomains (dex., trade., explorer., ...) when the site has a domain name
DOMAIN=$(python3 -c 'import sys,urllib.parse as u;print(u.urlparse(sys.argv[1]).hostname or "")' "$SITE_URL")
if [ -n "$DOMAIN" ] && ! [[ "$DOMAIN" =~ ^[0-9.]+$ ]]; then bash deploy/server-subdomains.sh "$DOMAIN" || true; fi
echo
echo "Website: $SITE_URL"
