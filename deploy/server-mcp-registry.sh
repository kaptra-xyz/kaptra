#!/usr/bin/env bash
# The official MCP Registry (registry.modelcontextprotocol.io) entry for the
# Kaptra connector: name xyz.kaptra/wallet, proved by a file on kaptra.xyz.
#
#   bash deploy/server-mcp-registry.sh prepare   key in /etc/kaptra/mcp-registry-key.pem (made once) and
#                                                https://kaptra.xyz/.well-known/mcp-registry-auth; publishes nothing
#   bash deploy/server-mcp-registry.sh publish   PUBLIC listing of agents/registry/server.json (only with the owner's yes)
#   bash deploy/server-mcp-registry.sh status    what the registry shows for xyz.kaptra/wallet
#
# deploy/server-site-update.sh keeps the auth file when it replaces the site.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
KEY=/etc/kaptra/mcp-registry-key.pem
AUTH=/etc/kaptra/mcp-registry-auth
SITE=/var/www/kaptra
NAME=$(jq -r .name agents/registry/server.json)
DOMAIN=kaptra.xyz

case "${1:-}" in
prepare)
  command -v jq >/dev/null || apt-get install -y -qq jq >/dev/null
  mkdir -p /etc/kaptra
  if [ ! -f "$KEY" ]; then openssl genpkey -algorithm Ed25519 -out "$KEY"; chmod 600 "$KEY"; echo "==> new registry key $KEY"; fi
  echo "v=MCPv1; k=ed25519; p=$(openssl pkey -in "$KEY" -pubout -outform DER | tail -c 32 | base64)" > "$AUTH"
  mkdir -p "$SITE/.well-known" && install -m 644 "$AUTH" "$SITE/.well-known/mcp-registry-auth"
  echo "==> https://$DOMAIN/.well-known/mcp-registry-auth:"
  curl -fsS -m 10 "https://$DOMAIN/.well-known/mcp-registry-auth" || cat "$SITE/.well-known/mcp-registry-auth"
  ;;
publish)
  [ -f "$KEY" ] || { echo "run prepare first" >&2; exit 1; }
  if ! command -v mcp-publisher >/dev/null; then
    echo "==> mcp-publisher"
    curl -fsSL "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_linux_$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/').tar.gz" | tar xz -C /usr/local/bin mcp-publisher
  fi
  PRIV="$(openssl pkey -in "$KEY" -noout -text | grep -A3 "priv:" | tail -n +2 | tr -d ' :\n')"
  (cd agents/registry && mcp-publisher login http --domain "$DOMAIN" --private-key "$PRIV" && mcp-publisher publish)
  "$0" status
  ;;
status)
  curl -fsS "https://registry.modelcontextprotocol.io/v0.1/servers?search=$NAME" | jq '.servers[]? | {name: .server.name, version: .server.version, remotes: .server.remotes}'
  ;;
*) sed -n '2,12p' "$0"; exit 1 ;;
esac
