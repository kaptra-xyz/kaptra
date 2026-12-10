#!/usr/bin/env bash
# Rehearsal of the invite flow on one computer (no systemd, no root changes):
# a one-validator chain with state-sync snapshots and the invite service, then
# deploy/validator-join.sh on a second node that state-syncs, redeems the
# invite and becomes a validator. Needs kaptrad in PATH (or BIN=...), jq, curl.
#   ./scripts/validator-join-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
BIN="${BIN:-$(command -v kaptrad)}"; export BIN
BASE="${BASE:-/tmp/kaptra-join-test}"
N0="$BASE/node0"; N2="$BASE/node2"
pkill -f "kaptrad start --home $BASE" 2>/dev/null || true; pkill -f "kaptra-join.py serve" 2>/dev/null || true
sleep 1; rm -rf "$BASE"; mkdir -p "$BASE"

echo "==> Chain with one validator (snapshots every 20 blocks)"
HOME_DIR=$N0 CHAIN_ID=kaptra-join-test-1 timeout 20 bash scripts/single-node.sh > "$BASE/setup.log" 2>&1 || true
pkill -f "kaptrad start --home $N0" 2>/dev/null || true; sleep 1
sed -i 's/^snapshot-interval = 0/snapshot-interval = 20/; s/^snapshot-keep-recent = .*/snapshot-keep-recent = 2/' $N0/config/app.toml
sed -i 's/^addr_book_strict = .*/addr_book_strict = false/; s/^allow_duplicate_ip = .*/allow_duplicate_ip = true/' $N0/config/config.toml
nohup "$BIN" start --home $N0 > "$BASE/node0.log" 2>&1 &
until curl -fsS localhost:26657/status 2>/dev/null | jq -e '(.result.sync_info.latest_block_height|tonumber) > 45' >/dev/null; do sleep 2; done
echo "   height $(curl -fsS localhost:26657/status | jq -r .result.sync_info.latest_block_height), snapshots: $(ls $N0/data/snapshots 2>/dev/null | tr '\n' ' ')"

echo "==> Invite service"
export JOIN_BIN="$BIN" JOIN_HOME=$N0 JOIN_PUBLIC_IP=127.0.0.1 JOIN_RPC_SERVERS=http://127.0.0.1:26657 JOIN_DB=$BASE/invites.json \
  JOIN_PUB=$BASE/pub JOIN_SECRET=$BASE/join-secret
mkdir -p $BASE/pub/upgrades
tar --exclude=.git -czf $BASE/pub/current.tar.gz . && cp deploy/validator-join.sh $BASE/pub/
nohup python3 deploy/join/kaptra-join.py serve > "$BASE/join.log" 2>&1 &
sleep 1
CODE=$(python3 deploy/join/kaptra-join.py new --stake 100000 --note "test partner")
COUNCIL=$("$BIN" keys show council -a --keyring-backend test --home $N0)
BAD=$(curl -sS -d "{\"invite\":\"AAAAAAAAAAAAAAAAAAAAAAAA\",\"address\":\"$COUNCIL\"}" localhost:8092/api/join)
echo "   wrong code -> $BAD"
echo "$BAD" | grep -q 'unknown invite' || { echo "FAIL: a wrong code was accepted"; exit 1; }

curl -fsS localhost:8092/api/join/script | grep -q "kaptra.xyz/api/join/script" || { echo "FAIL: script"; exit 1; }
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Invite: AAAAAAAAAAAAAAAAAAAAAAAA' localhost:8092/api/join/source)" = 403 ] || { echo "FAIL: source without a valid code"; exit 1; }
curl -fsS -H "X-Invite: $CODE" localhost:8092/api/join/source -o $BASE/src.tgz; tar -tzf $BASE/src.tgz > $BASE/src.lst; grep -qx "./go.mod" $BASE/src.lst || { echo "FAIL: source with the code"; exit 1; }
echo "   script public, source only with a valid code"

echo "==> Second node: deploy/validator-join.sh"
"$BIN" init node2 --chain-id tmp --home $N2 >/dev/null 2>&1
sed -i 's#^laddr = "tcp://127.0.0.1:26657"#laddr = "tcp://127.0.0.1:36657"#; s#^laddr = "tcp://0.0.0.0:26656"#laddr = "tcp://0.0.0.0:36656"#;
        s#^proxy_app = .*#proxy_app = "tcp://127.0.0.1:36658"#; s#^pprof_laddr = .*#pprof_laddr = ""#;
        s/^addr_book_strict = .*/addr_book_strict = false/; s/^allow_duplicate_ip = .*/allow_duplicate_ip = true/' $N2/config/config.toml
sed -i 's#^address = "tcp://localhost:1317"#address = "tcp://localhost:11317"#; s#^address = "localhost:9090"#address = "localhost:19090"#; s#^address = "0.0.0.0:9090"#address = "0.0.0.0:19090"#' $N2/config/app.toml
KAPTRA_JOIN_TEST=1 KAPTRA_BIN="$BIN" KAPTRA_NODE_HOME=$N2 KAPTRA_LOCAL_RPC=http://127.0.0.1:36657 \
  bash deploy/validator-join.sh --invite "$CODE" --api http://127.0.0.1:8092 --no-build --moniker partner-test

echo "==> Checks"
grep -q "Applied snapshot\|Snapshot accepted\|snapshot restored" $N2/node.log && echo "   node2 state-synced" || { echo "FAIL: node2 did not state-sync"; grep -i snapshot $N2/node.log | tail -5; exit 1; }
VALS=$(curl -fsS "localhost:26657/validators" | jq -r '.result.validators | length')
echo "   active validators: $VALS"
[ "$VALS" = 2 ] || { echo "FAIL: expected 2 validators"; exit 1; }
OTHER=$(curl -sS -d "{\"invite\":\"$CODE\",\"address\":\"$COUNCIL\"}" localhost:8092/api/join)
echo "   same code, other address -> $OTHER"
echo "$OTHER" | grep -q 'already used' || { echo "FAIL: a used code worked again"; exit 1; }
echo "==> Running the join command again (must skip finished steps)"
KAPTRA_JOIN_TEST=1 KAPTRA_BIN="$BIN" KAPTRA_NODE_HOME=$N2 KAPTRA_LOCAL_RPC=http://127.0.0.1:36657 \
  bash deploy/validator-join.sh --invite "$CODE" --api http://127.0.0.1:8092 --no-build > "$BASE/rerun.log" 2>&1
grep -q "Already a validator" "$BASE/rerun.log" || { echo "FAIL: re-run"; tail "$BASE/rerun.log"; exit 1; }
echo "   re-run ok"
python3 deploy/join/kaptra-join.py list
ADDR2=$("$BIN" keys show operator -a --keyring-backend test --home $N2)
TOKEN=$(curl -fsS -d "{\"invite\":\"$CODE\",\"address\":\"$ADDR2\"}" localhost:8092/api/join | jq -r .update_token)
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "X-Address: $ADDR2" -H "X-Update-Token: ${TOKEN%?}0" localhost:8092/api/join/upgrade/x)" = 403 ] || { echo "FAIL: wrong update token"; exit 1; }
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "X-Address: $ADDR2" -H "X-Update-Token: $TOKEN" localhost:8092/api/join/upgrade/x)" = 404 ] || { echo "FAIL: update token"; exit 1; }
echo "   upgrade source only with the validator's update token"
echo "$ADDR2 $TOKEN" > $BASE/token
echo "PASS"
[ "${KEEP:-0}" = 1 ] || { pkill -f "kaptrad start --home $BASE"; pkill -f "kaptra-join.py serve"; } || true
