#!/usr/bin/env bash
# Puts the browser wallet (apps/wallet), its guide, the Claude skill and the
# pay.<domain> llms.txt into a pay/ folder. Used by deploy/server-apps.sh and
# deploy/server-assistant.sh so neither drops what the other installed.
#   bash deploy/wallet-files.sh /var/www/kaptra-apps/pay kaptra.xyz
set -euo pipefail
cd "$(dirname "$0")/.."
PAY="${1:?pay folder}"; D="${2:?domain}"
W="$PAY/wallet"
# the gateway's USDT on Kaptra, written by deploy/server-assistant.sh install
KUSDT=$( (sed -n "s/^KAPTRA_KUSDT_DENOM=//p" /etc/kaptra/assistant.env 2>/dev/null || true) | tail -1)
rm -rf "$W" && mkdir -p "$W"
cp apps/wallet/index.html apps/wallet/wallet.js apps/wallet/wallet.css apps/wallet/wallet-i18n.js apps/wallet/wallet-core.js "$W/"
cp -L apps/shared/kaptra-theme.css apps/shared/kaptra-i18n.js apps/shared/kaptra-ui.js "$W/"
cp docs/ai-assistants.md "$W/assistants.md"
command -v zip >/dev/null || apt-get install -y -qq zip >/dev/null
(cd agents/skill && zip -qr "$W/kaptra-wallet-skill.zip" kaptra-wallet)
cat > "$W/config.js" <<JS
window.KAPTRA_WALLET_CONFIG = { rpc: "https://rpc.$D", kusdtDenom: "$KUSDT", explorer: "https://block.$D", faucet: "/api/faucet" };
JS
V=$(date +%s)
sed -i -E "s#(config\.js|kaptra-ui\.js|kaptra-i18n\.js|kaptra-theme\.css|wallet\.js|wallet\.css|wallet-i18n\.js|wallet-core\.js)(['\"])#\1?v=$V\2#g" "$W/index.html"
install -m 644 apps/wallet/llms-pay.txt "$PAY/llms.txt"
chmod -R a+rX "$PAY"
