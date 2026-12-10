#!/usr/bin/env bash
# Build the website and publish it on this server. Run from the repository root as root:
#   ./web/deploy/deploy-site.sh                       # uses "url" from web/site.json
#   SITE_URL=http://<server-ip> ./web/deploy/deploy-site.sh
# For an https:// url it re-applies HTTPS with deploy/server-domain.sh <domain> when that script exists.
set -euo pipefail
cd "$(dirname "$0")/../.."
SITE_URL="${SITE_URL:-$(python3 -c 'import json;print(json.load(open("web/site.json"))["url"])')}"
export SITE_URL
python3 web/build.py
rm -rf /var/www/kaptra.new && cp -a web/dist /var/www/kaptra.new
rm -rf /var/www/kaptra && mv /var/www/kaptra.new /var/www/kaptra
install -m 644 web/deploy/nginx-kaptra.conf /etc/nginx/sites-available/kaptra
ln -sf /etc/nginx/sites-available/kaptra /etc/nginx/sites-enabled/kaptra
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
case "$SITE_URL" in
  https://*)
    DOMAIN="${SITE_URL#https://}"; DOMAIN="${DOMAIN%%/*}"
    if [ -x deploy/server-domain.sh ]; then deploy/server-domain.sh "$DOMAIN"
    else echo "note: $SITE_URL is https, run your HTTPS setup for $DOMAIN (nginx config was replaced)"; fi ;;
esac
mkdir -p /opt/kaptra/web && rm -rf /opt/kaptra/web/faucet && cp -a web/faucet /opt/kaptra/web/
install -m 644 web/deploy/kaptra-faucet.service /etc/systemd/system/kaptra-faucet.service
systemctl daemon-reload && systemctl enable --now kaptra-faucet && systemctl restart kaptra-faucet
echo "site: $SITE_URL  faucet: $(curl -s localhost:8088/api/faucet)"
