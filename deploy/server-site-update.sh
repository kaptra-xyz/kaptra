#!/usr/bin/env bash
# Updates the website pages and the faucet on a LIVE server without touching
# nginx (web/deploy/deploy-site.sh would replace the nginx config with the
# template and drop the cache and limits of deploy/server-scale.sh).
# Run as root from the repository root:   bash deploy/server-site-update.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
SITE_URL="${SITE_URL:-$(python3 -c 'import json;print(json.load(open("web/site.json"))["url"])')}"
export SITE_URL
echo "==> site pages for $SITE_URL"
python3 web/build.py
rm -rf /var/www/kaptra.new && cp -a web/dist /var/www/kaptra.new
# keep the MCP Registry proof (deploy/server-mcp-registry.sh prepare)
if [ -f /etc/kaptra/mcp-registry-auth ]; then install -D -m 644 /etc/kaptra/mcp-registry-auth /var/www/kaptra.new/.well-known/mcp-registry-auth; fi
rm -rf /var/www/kaptra.old; [ -d /var/www/kaptra ] && mv /var/www/kaptra /var/www/kaptra.old
mv /var/www/kaptra.new /var/www/kaptra && rm -rf /var/www/kaptra.old
echo "==> faucet"
mkdir -p /opt/kaptra/web && rm -rf /opt/kaptra/web/faucet && cp -a web/faucet /opt/kaptra/web/
install -m 644 web/deploy/kaptra-faucet.service /etc/systemd/system/kaptra-faucet.service
systemctl daemon-reload && systemctl enable -q --now kaptra-faucet && systemctl restart kaptra-faucet
sleep 1
echo "faucet: $(curl -s localhost:8088/api/faucet)"
