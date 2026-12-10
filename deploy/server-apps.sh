#!/usr/bin/env bash
# Publishes the web apps next to the website, pointed at this server's network:
#   /dex/        exchange (dex-ui)          /tokens/     create a token (apps/token-factory)
#   /launchpad/  launchpad (apps/launchpad) /pay/        x402 seller dashboard (payments/dashboard)
#   /pay/agent/  live demo: an AI agent pays over x402 (payments/agent-demo + deploy/server-agents.sh)
#   /pay/wallet/ browser wallet for chat assistants (apps/wallet, deploy/wallet-files.sh)
#   /buy/        buy USDC with a card (apps/buy, served on buy.<domain> with the gateway API)
#   /trade/      order book trading (apps/trade), market data API via deploy/server-market.sh
#   explorer/    block explorer (apps/explorer), served on block.<domain> by deploy/server-subdomains.sh
# Run on the server as root from the repository root:
#   bash deploy/server-apps.sh https://kaptra.xyz kaptra-testnet-1 "Kaptra Testnet"
# The files go to /var/www/kaptra-apps; nginx serves them (web/deploy/nginx-kaptra.conf).
set -euo pipefail
cd "$(dirname "$0")/.."
URL="${1:?site url, e.g. https://kaptra.xyz}"; URL="${URL%/}"
CHAIN="${2:-kaptra-testnet-1}"; NAME="${3:-Kaptra Testnet}"
OUT=/var/www/kaptra-apps.new
rm -rf "$OUT" && mkdir -p "$OUT"/{dex/dist,tokens,launchpad,pay,trade,buy,explorer}

cp dex-ui/index.html dex-ui/style.css "$OUT/dex/" && cp dex-ui/dist/app.js "$OUT/dex/dist/"
cp apps/token-factory/index.html apps/token-factory/kaptra-tx.js "$OUT/tokens/" && cp apps/shared/llms-tokens.txt "$OUT/tokens/llms.txt"
cp apps/launchpad/index.html "$OUT/launchpad/" && cp apps/shared/llms-tokens.txt "$OUT/launchpad/llms.txt"
cp payments/dashboard/index.html "$OUT/pay/"
mkdir -p "$OUT/pay/agent" && cp payments/agent-demo/index.html payments/agent-demo/agent-i18n.js web/src/static/docs/agents-quickstart.md "$OUT/pay/agent/" && mv "$OUT/pay/agent/agents-quickstart.md" "$OUT/pay/agent/quickstart.md"
cp apps/buy/index.html apps/token-factory/kaptra-tx.js "$OUT/buy/"
cp apps/trade/index.html apps/token-factory/kaptra-tx.js apps/shared/vendor/lightweight-charts.standalone.production.js "$OUT/trade/"
sed -i "s#'../token-factory/kaptra-tx.js'#'../tokens/kaptra-tx.js'#" "$OUT/launchpad/index.html"
# shared look, top bar and EN/ES/RU text (apps/shared), next to each app
cp apps/explorer/index.html apps/explorer/explorer.js apps/explorer/explorer.css "$OUT/explorer/"
for a in dex tokens launchpad pay trade buy explorer; do cp -L apps/shared/kaptra-theme.css apps/shared/kaptra-i18n.js apps/shared/kaptra-ui.js apps/shared/kaptra-review.js apps/shared/kaptra-address.js "$OUT/$a/"; done

HOST="${URL#*://}"; HOST="${HOST%%/*}"
if [[ "$URL" == https://* && ! "$HOST" =~ ^[0-9.]+$ ]]; then EXPLORER="https://block.$HOST/"; else EXPLORER="$URL/explorer/"; fi
# token review service (deploy/server-review.sh): on tokens.<domain> for every app, or the site itself for a bare IP
if [[ "$URL" == https://* && ! "$HOST" =~ ^[0-9.]+$ ]]; then REVIEW="https://tokens.$HOST"; else REVIEW="$URL"; fi
for a in dex tokens launchpad pay trade buy explorer; do sed -i "s#http://localhost:8093#$REVIEW#g" "$OUT/$a/kaptra-review.js"; done

# default network settings: the public endpoints behind nginx
for f in "$OUT/dex/dist/app.js" "$OUT/tokens/index.html" "$OUT/launchpad/index.html" "$OUT/trade/index.html" "$OUT/buy/index.html"; do
  sed -i -e "s#http://localhost:26657#$URL/rpc#g" -e "s#http://localhost:1317#$URL/rest#g" \
         -e "s#http://localhost:8081/trade/#$URL/trade/#g" -e "s#http://localhost:8082/#$EXPLORER#g" \
         -e "s#http://localhost:8090#$URL#g" \
         -e "s#http://localhost:8081#$URL/dex/#g" -e "s#kaptra-local-1#$CHAIN#g" \
         -e "s|Kaptra (локальная сеть)|$NAME|g" -e "s|'Kaptra Local'|'$NAME'|g" "$f"
done
# explorer endpoints: rpc./api. subdomains for a domain, /rpc and /rest paths for a bare IP
if [[ "$URL" == https://* && ! "$HOST" =~ ^[0-9.]+$ ]]; then RPC="https://rpc.$HOST"; REST="https://api.$HOST"; else RPC="$URL/rpc"; REST="$URL/rest"; fi
cat > "$OUT/explorer/config.js" <<JS
window.KAPTRA_EXPLORER = { rpc: "$RPC", rest: "$REST", chain: "$CHAIN", name: "$NAME", site: "$URL", review: "$REVIEW" };
JS
# the seller dashboard asks the public facilitator (deploy/server-agents.sh) by default
if [[ "$URL" == https://* && ! "$HOST" =~ ^[0-9.]+$ ]]; then sed -i "s#http://127.0.0.1:4020#https://pay.$HOST/facilitator#" "$OUT/pay/index.html"; fi
# the browser wallet and pay.<domain>/llms.txt (deploy/wallet-files.sh; the connector itself: deploy/server-assistant.sh)
if [[ "$URL" == https://* && ! "$HOST" =~ ^[0-9.]+$ ]]; then bash deploy/wallet-files.sh "$OUT/pay" "$HOST"; fi
# new code on every deploy: browsers keep scripts without a version in the url
V=$(date +%s)
for f in "$OUT"/*/index.html "$OUT"/pay/agent/index.html; do
  sed -i -E "s#(kaptra-tx\.js|kaptra-ui\.js|kaptra-i18n\.js|kaptra-review\.js|kaptra-theme\.css|lightweight-charts\.standalone\.production\.js|explorer\.js|explorer\.css|config\.js|agent-i18n\.js)(['\"])#\1?v=$V\2#g" "$f"
done
grep -q "localhost:1317\|localhost:26657\|localhost:8090" "$OUT"/dex/dist/app.js "$OUT"/tokens/index.html "$OUT"/launchpad/index.html "$OUT"/buy/index.html "$OUT"/trade/index.html \
  && { echo "a localhost address is left in the apps" >&2; exit 1; }

rm -rf /var/www/kaptra-apps.old
[ -d /var/www/kaptra-apps ] && mv /var/www/kaptra-apps /var/www/kaptra-apps.old
mv "$OUT" /var/www/kaptra-apps && rm -rf /var/www/kaptra-apps.old
echo "apps: $URL/dex/ $URL/tokens/ $URL/launchpad/ $URL/pay/ $URL/trade/  buy: https://buy.$HOST/  explorer: https://block.$HOST/"
