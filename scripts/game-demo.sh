#!/usr/bin/env bash
# End-to-end check of the game currency kit on a local one-node chain:
# studio wallet -> GOLD currency -> game server -> guest earns, buys, batching, limits.
#   ./scripts/single-node.sh   (in another terminal, or HOME_DIR=... as below)
#   ./scripts/game-demo.sh
# Optional: GODOT=/path/to/godot also runs the Godot example headless against it.
set -euo pipefail
source "$(dirname "$0")/common.sh"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_HOME="${NODE_HOME:-$HOME/.kaptra-single}"
RPC="${RPC:-http://localhost:26657}"
WORK="$(mktemp -d)"
CLI="node $ROOT/games/server/dist/cli.js"
S=http://localhost:8787

(cd "$ROOT/games/server" && npm ci --silent && npm run build --silent)
cd "$WORK"
$CLI init >/dev/null
sed -i "s|https://rpc.kaptra.xyz|$RPC|" kaptra-game.json
STUDIO=$($CLI address)
echo "==> studio wallet $STUDIO, funding it with 500 KPTR from treasury"
$BIN tx bank send treasury "$STUDIO" 500000000ukptr $KEYRING --home "$NODE_HOME" --chain-id "$CHAIN_ID" --node "${RPC/http/tcp}" --gas-prices 0.0025ukptr -y >/dev/null
sleep 5
SYM="G$(date +%s | tail -c 7)"
$CLI create-currency --symbol "$SYM" --name Gold --supply 1000000
$CLI start > server.log 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$WORK"' EXIT
sleep 3

fail() { echo "FAIL: $*"; cat server.log; exit 1; }
T=$(curl -sf -XPOST $S/v1/session/guest -d '{"deviceId":"gamedemo-device-0001"}' | jq -r .token)
H="Authorization: Bearer $T"
[ "$(curl -s -XPOST $S/v1/earn -H "$H" -d '{"reward":"level_complete"}' | jq -r .balance)" = 10 ] || fail "earn"
[ "$(curl -s -XPOST $S/v1/earn -H "$H" -d '{"reward":"level_complete"}' | jq -r .error)" = cooldown ] || fail "cooldown"
[ "$(curl -s -XPOST $S/v1/earn -H "$H" -d '{"reward":"daily_bonus"}' | jq -r .balance)" = 35 ] || fail "daily bonus"
[ "$(curl -s -XPOST $S/v1/earn -H "$H" -d '{"reward":"daily_bonus"}' | jq -r .error)" = daily_limit ] || fail "daily limit"
[ "$(curl -s -XPOST $S/v1/buy -H "$H" -d '{"item":"extra_life"}' | jq -r .balance)" = 20 ] || fail "buy"
[ "$(curl -s -XPOST $S/v1/buy -H "$H" -d '{"item":"golden_skin"}' | jq -r .error)" = not_enough ] || fail "not enough"
[ "$(curl -s -XPOST $S/v1/admin/grant -H "$H" -d '{"playerId":"x","amount":"5"}' | jq -r .error)" = server_only ] || fail "admin needs secret"
echo "==> earn, cooldown, daily limit, buy, not enough, admin guard: ok"

echo "==> 10 players claim at once (should share one transaction)"
PIDS=()
for i in $(seq 10 19); do
  (t=$(curl -s -XPOST $S/v1/session/guest -d "{\"deviceId\":\"gamedemo-device-00$i\"}" | jq -r .token)
   curl -s -XPOST $S/v1/earn -H "Authorization: Bearer $t" -d '{"reward":"daily_bonus"}' | jq -r .tx > "tx.$i") &
  PIDS+=($!)
done
wait "${PIDS[@]}"
N=$(cat tx.* | sort -u | wc -l)
echo "    $N transaction(s) for 10 rewards"
[ "$(cat tx.* | grep -c '^[0-9A-F]\{64\}$')" = 10 ] || fail "parallel rewards"

if [ -n "${GODOT:-}" ]; then
  echo "==> Godot example (headless)"
  OUT=$(cd "$ROOT/games/godot" && "$GODOT" --headless --import --path . >/dev/null 2>&1; KAPTRA_SMOKE=1 timeout 90 "$GODOT" --headless --path . 2>&1 | grep SMOKE)
  echo "$OUT"
  echo "$OUT" | grep -q "SMOKE earn true" || fail "godot earn"
fi
echo "==> all good"
