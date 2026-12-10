#!/usr/bin/env bash
# Serves the apps and the public endpoints on subdomains of the site's domain:
#   dex.D -> swap       launch.D -> launchpad   tokens.D -> create a token (+ token review API and /admin/)   pay.D -> x402 dashboard
#   pay.D/facilitator/ -> public x402 facilitator (4020)   pay.D/demo/ + pay.D/agent/ -> AI agent demo (4021)
#   pay.D/mcp -> wallet helper for AI assistants (4030)   pay.D/wallet/ -> browser wallet   pay.D/api/faucet -> faucet (8088)
#   trade.D -> order book trading (+ market data API /api/v1 and /ws)   block.D -> block explorer (apps/explorer)
#   buy.D -> buy USDC with a card (apps/buy + the gateway service on 127.0.0.1:8091)
#   rpc.D -> CometBFT RPC (26657)               api.D -> Cosmos REST (1317)
# Needs: the apps in /var/www/kaptra-apps (deploy/server-apps.sh), nginx, and DNS
# records for the subdomains (Cloudflare: CNAME <sub> -> D, proxied). Run as root:
#   bash deploy/server-subdomains.sh kaptra.xyz
set -euo pipefail
D="${1:?domain, e.g. kaptra.xyz}"
SUBS="dex launch tokens pay trade buy block rpc api"
CONF=/etc/nginx/sites-available/kaptra-subdomains
SS_CRT=/etc/ssl/kaptra-selfsigned.crt; SS_KEY=/etc/ssl/kaptra-selfsigned.key
[ -f $SS_CRT ] || { openssl req -x509 -nodes -newkey rsa:2048 -days 3650 -subj "/CN=$D" -keyout $SS_KEY -out $SS_CRT 2>/dev/null; chmod 600 $SS_KEY; }
mkdir -p /var/www/letsencrypt
LE=/etc/letsencrypt/live/kaptra-subdomains
if [ -f $LE/fullchain.pem ]; then CRT=$LE/fullchain.pem; KEY=$LE/privkey.pem; else CRT=$SS_CRT; KEY=$SS_KEY; fi

write_conf() { # cert key
  local crt="$1" key="$2"
  common="    listen 80;
    listen [::]:80;
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    ssl_certificate     $crt;
    ssl_certificate_key $key;
    location ^~ /.well-known/acme-challenge/ { root /var/www/letsencrypt; default_type text/plain; }
    location = /.well-known/security.txt { alias /var/www/kaptra/.well-known/security.txt; default_type text/plain; }
    add_header X-Content-Type-Options nosniff always;"
  app() { # sub dir [extra nginx lines] [fallback]: unknown paths answer 404, only the explorer routes paths itself
    cat <<NGX
server {
    server_name $1.$D;
$common
    root /var/www/kaptra-apps/$2;
    index index.html;
    charset utf-8;
    location / { try_files \$uri \$uri/ ${4:-=404}; add_header Cache-Control "no-cache"; }
    location = /llms.txt { types { } default_type "text/plain; charset=utf-8"; add_header Cache-Control "public, max-age=3600"; }
    # the launchpad loads ../tokens/kaptra-tx.js
    location ^~ /tokens/ { alias /var/www/kaptra-apps/tokens/; }
    # market data API of the exchange (deploy/server-market.sh)
    location ^~ /api/v1 { limit_req zone=api burst=40 nodelay; proxy_pass http://127.0.0.1:8090; add_header X-Kaptra-Cache \$upstream_cache_status always; }
    location = /ws {
        proxy_pass http://127.0.0.1:8090;
        add_header X-Kaptra-Cache \$upstream_cache_status always; # 2 s read cache, deploy/server-scale.sh
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_read_timeout 120s;
    }
${3:-}
}
NGX
  }
  # the USDC gateway: buy page API and the Stripe webhook
  gw='    location ^~ /api/gateway/ {
        limit_req zone=api burst=20 nodelay;
        client_max_body_size 1m;
        proxy_pass http://127.0.0.1:8091;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
    }'
  # token review (deploy/server-review.sh): public API for the apps and the team's admin page
  review='    location ^~ /api/review/ {
        limit_req zone=api burst=20 nodelay;
        client_max_body_size 1m;
        proxy_pass http://127.0.0.1:8093;
        proxy_read_timeout 120s;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
    }
    location ^~ /admin {
        limit_req zone=api burst=20 nodelay;
        proxy_pass http://127.0.0.1:8093;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
        add_header X-Robots-Tag "noindex, nofollow" always;
    }'
  # the public x402 facilitator and the AI agent demo (deploy/server-agents.sh)
  x402='    location = /agent/quickstart.md { types { } default_type "text/plain; charset=utf-8"; }
    location ^~ /facilitator/ {
        limit_req zone=api burst=20 nodelay;
        client_max_body_size 256k;
        proxy_pass http://127.0.0.1:4020/;
    }
    location ^~ /demo/ {
        limit_req zone=api burst=20 nodelay;
        client_max_body_size 64k;
        proxy_pass http://127.0.0.1:4021;
        proxy_read_timeout 90s;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
    }
    # wallet helper for AI assistants (deploy/server-assistant.sh): keyless remote MCP + the browser wallet
    location = /mcp {
        limit_req zone=api burst=20 nodelay;
        client_max_body_size 64k;
        proxy_pass http://127.0.0.1:4030/mcp;
        proxy_read_timeout 60s;
        proxy_buffering off;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
    location = /mcp/server-card {
        limit_req zone=api burst=20 nodelay;
        proxy_pass http://127.0.0.1:4030/mcp/server-card;
    }
    location = /api/faucet {
        limit_req zone=api burst=3 nodelay;
        client_max_body_size 4k;
        proxy_pass http://127.0.0.1:8088;
        proxy_set_header X-Real-IP $http_cf_connecting_ip;
    }
    location = /wallet/assistants.md { types { } default_type "text/plain; charset=utf-8"; add_header Cache-Control "no-cache"; }
    location ^~ /wallet/ {
        try_files $uri $uri/ =404;
        add_header Cache-Control "no-cache" always;
        add_header X-Content-Type-Options nosniff always;
        add_header X-Frame-Options DENY always;
        add_header Referrer-Policy no-referrer always;
        add_header Content-Security-Policy "default-src __Q__self__Q__; script-src __Q__self__Q__; style-src __Q__self__Q__ __Q__unsafe-inline__Q__ https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src __Q__self__Q__ data: https://kaptra.xyz; connect-src __Q__self__Q__ https://rpc.__DOMAIN__ wss://rpc.__DOMAIN__; frame-ancestors __Q__none__Q__; base-uri __Q__none__Q__; form-action __Q__none__Q__" always;
    }'
  q="'"; x402="${x402//__DOMAIN__/$D}"; x402="${x402//__Q__/$q}"
  {
    echo "# generated by deploy/server-subdomains.sh"
    app dex dex; app launch launchpad; app tokens tokens "$review"; app pay pay "$x402"; app trade trade; app buy buy "$gw"; app block explorer "" /index.html
    cat <<NGX
server {
    server_name rpc.$D;
$common
    location / {
        limit_req zone=api burst=40 nodelay;
        proxy_pass http://127.0.0.1:26657;
        add_header X-Kaptra-Cache \$upstream_cache_status always; # 2 s read cache, deploy/server-scale.sh
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_hide_header Access-Control-Allow-Origin;
        add_header Access-Control-Allow-Origin * always;
        add_header Access-Control-Allow-Headers "Content-Type" always;
        if (\$request_method = OPTIONS) { return 204; }
    }
}
server {
    server_name api.$D;
$common
    location / {
        limit_req zone=api burst=40 nodelay;
        proxy_pass http://127.0.0.1:1317;
        add_header X-Kaptra-Cache \$upstream_cache_status always; # 2 s read cache, deploy/server-scale.sh
        proxy_hide_header Access-Control-Allow-Origin;
        add_header Access-Control-Allow-Origin * always;
        add_header Access-Control-Allow-Headers "Content-Type" always;
        if (\$request_method = OPTIONS) { return 204; }
    }
}
NGX
  } > "$CONF"
}

write_conf "$CRT" "$KEY"
ln -sf "$CONF" /etc/nginx/sites-enabled/kaptra-subdomains
nginx -t && systemctl reload nginx

# only names that already point here go into the certificate: one missing DNS
# record must not break HTTPS for the others
ARGS=(); MISSING=""
for s in $SUBS; do
  if getent hosts "$s.$D" >/dev/null; then ARGS+=(-d "$s.$D"); else MISSING="$MISSING $s.$D"; fi
done
[ -n "$MISSING" ] && echo "no DNS record yet for:$MISSING (add CNAME <name> -> $D in Cloudflare, proxied, then run this again)"
if certbot certonly --webroot -w /var/www/letsencrypt "${ARGS[@]}" --cert-name kaptra-subdomains \
     --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring --expand \
     --deploy-hook "systemctl reload nginx"; then
  write_conf $LE/fullchain.pem $LE/privkey.pem
  nginx -t && systemctl reload nginx
  echo "SUBDOMAINS=letsencrypt"
else
  echo "SUBDOMAINS=selfsigned (check the DNS records: $(for s in $SUBS; do printf '%s.%s ' $s $D; done))"
fi
