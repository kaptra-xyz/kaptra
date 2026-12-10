#!/usr/bin/env bash
# x402 payments end to end on a running localnet (./scripts/localnet.sh start 2):
# facilitator + Node seller + Python seller, a buyer and an agent paying.
# Needs: node 22, python3 with uvicorn (pip install uvicorn).
set -euo pipefail
cd "$(dirname "$0")/.."
(cd payments/ts && { [ -d node_modules ] || npm ci; } && npm run build >/dev/null)
SHOP=$(cd payments/ts && node -e 'import("@cosmjs/proto-signing").then(async m=>{const w=await m.DirectSecp256k1HdWallet.generate(24,{prefix:"kptr"});console.log((await w.getAccounts())[0].address)})')
PY_PID=""
if python3 -c 'import uvicorn' 2>/dev/null; then
  (cd payments/python && KAPTRA_PAY_TO=$SHOP KAPTRA_FACILITATOR=http://127.0.0.1:4020 python3 -m uvicorn examples.server:app --port 4031 --log-level warning) &
  PY_PID=$!
  export PY_SELLER=$SHOP
else
  echo "(python3 has no uvicorn: skipping the Python seller)"
fi
trap '[ -n "$PY_PID" ] && kill $PY_PID 2>/dev/null || true' EXIT
node payments/ts/e2e/localnet.mjs
