#!/usr/bin/env bash
# Rehearses the "v14-capture" upgrade on a local one-validator chain: starts
# the chain with the OLD binary (main as the network runs it), passes the
# software-upgrade proposal, restarts with the NEW binary and checks that
#   - x/capture is there with its default limits,
#   - a two-party contract is captured, signed by both and complete,
#   - a wrong document hash is refused,
#   - a transferable record (a ticket) is forwarded and keeps its history,
#   - a newcomer with no coins signs while the service pays the gas.
#   OLD=/path/kaptrad-old NEW=/path/kaptrad-new ./scripts/capture-upgrade-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OLD="${OLD:?path to the running binary}"; NEW="${NEW:?path to the binary with v14-capture}"
HOME_DIR="${HOME_DIR:-/tmp/kaptra-capture-test}"
H="--home $HOME_DIR"; KR="--keyring-backend test"; CHAIN_ID=kaptra-local-1
TX="--chain-id $CHAIN_ID $KR $H --gas 400000 --gas-prices 0.0025ukptr -y -o json"
LOG="$HOME_DIR.log"
J='import json,sys;d=json.load(sys.stdin)'

BIN="$OLD" HOME_DIR="$HOME_DIR" ./scripts/single-node.sh >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
height() { curl -s localhost:26657/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
until [ "$(height)" -ge 2 ]; do sleep 1; done
ok() { local out; out=$(cat); echo "$out" | grep -q '"code":0' || { echo "tx failed: $1: $out"; exit 1; }; sleep 3; }
code() { local hash; hash=$(python3 -c "$J;print(d['txhash'])"); sleep 3; $NEW query tx "$hash" -o json $H | python3 -c "$J;print(d['code'])"; }

TREAS=$($OLD keys show treasury -a $KR $H)
VAL=$($OLD keys show validator -a $KR $H)

GOV=$($OLD query auth module-account gov -o json $H | python3 -c "$J"'["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
UP=$(( $(height) + 20 ))
cat > "$HOME_DIR/upgrade.json" <<JSON
{"messages":[{"@type":"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade","authority":"$GOV",
  "plan":{"name":"v14-capture","height":"$UP","info":"{\"sha256\":\"rehearsal\"}"}}],
 "deposit":"50000000ukptr","title":"Capture","summary":"documents signed by their parties","expedited":true}
JSON
$OLD tx gov submit-proposal "$HOME_DIR/upgrade.json" --from validator $TX | grep -q '"code":0' || { echo "proposal rejected"; exit 1; }; sleep 3
PROP=$($OLD query gov proposals -o json $H | python3 -c "$J;print(d['proposals'][-1]['id'])")
$OLD tx gov vote "$PROP" yes --from validator $TX >/dev/null
echo "proposal $PROP, upgrade at height $UP"
until grep -q 'UPGRADE "v14-capture" NEEDED' "$LOG"; do sleep 2; done
kill $PID; wait $PID 2>/dev/null || true
echo "chain halted for the upgrade, starting the new binary"
$NEW start $H --api.enable >>"$LOG" 2>&1 &
PID=$!
until [ "$(height)" -gt "$UP" ]; do sleep 1; done

$NEW query capture params -o json $H | python3 -c "$J;assert int(d['params']['max_slots'])==8, d" && echo "OK: x/capture is there (8 signers max)"

DOC=$(printf 'purchase agreement, flat 12' | sha256sum | cut -d' ' -f1)
OTHER=$(printf 'another text' | sha256sum | cut -d' ' -f1)
$NEW tx capture capture --hash "$DOC" --kind contract \
  --slots "{\"role\":\"buyer\",\"signer\":\"$VAL\"}" --slots "{\"role\":\"seller\",\"signer\":\"$TREAS\"}" \
  --from treasury $TX | ok capture
ID=$($NEW query capture by-hash "$DOC" -o json $H | python3 -c "$J;print(d['records'][-1]['id'])")
[ "$($NEW tx capture sign --id "$ID" --slot 0 --hash "$OTHER" --from validator $TX | code)" != 0 ] || { echo "a wrong document was signed"; exit 1; }
echo "OK: signing a different document is refused"
$NEW tx capture sign --id "$ID" --slot 0 --hash "$DOC" --from validator $TX | ok "buyer signs"
$NEW tx capture sign --id "$ID" --slot 1 --hash "$DOC" --evidence-type efirma-mx --evidence-hash "$OTHER" --from treasury $TX | ok "seller signs"
$NEW query capture record "$ID" -o json $H | python3 -c "$J;r=d['record'];assert r['status']=='STATUS_COMPLETE', r;assert r['slots'][1]['evidence_type']=='efirma-mx'" \
  && echo "OK: contract $ID signed by both parties, complete"

TICKET=$(printf 'ticket row 7 seat 12' | sha256sum | cut -d' ' -f1)
$NEW tx capture capture --hash "$TICKET" --kind ticket --transferable --from treasury $TX | ok "ticket"
TID=$($NEW query capture by-hash "$TICKET" -o json $H | python3 -c "$J;print(d['records'][-1]['id'])")
$NEW tx capture forward "$TID" "$VAL" --from treasury $TX | ok forward
$NEW query capture record "$TID" -o json $H | python3 -c "$J;r=d['record'];assert r['holder']=='$VAL', r"
$NEW query capture forwards "$TID" -o json $H | python3 -c "$J;assert len(d['forwards'])==1, d"
echo "OK: ticket $TID forwarded, history kept"
# REST (used by kaptra.xyz/c/ and the Telegram wallet)
curl -sf "http://localhost:1317/kaptra/capture/v1/record/$TID" | python3 -c "$J;assert d['record']['id']=='$TID', d"
curl -sf "http://localhost:1317/kaptra/capture/v1/by_hash/$TICKET" | python3 -c "$J;assert d['records'], d"
echo "OK: REST /kaptra/capture/v1/record and by_hash answer"
# a newcomer with no coins signs; the service (treasury) pays the gas via x/feegrant
$NEW keys add alice $KR $H >/dev/null 2>&1
ALICE=$($NEW keys show alice -a $KR $H)
$NEW tx feegrant grant "$TREAS" "$ALICE" --spend-limit 2000000ukptr --allowed-messages /kaptra.capture.v1.MsgSign --from treasury $TX | ok grant
LEASE=$(printf 'lease, flat 3' | sha256sum | cut -d' ' -f1)
$NEW tx capture capture --hash "$LEASE" --kind contract --slots "{\"role\":\"tenant\",\"signer\":\"$ALICE\"}" --from treasury $TX | ok lease
LID=$($NEW query capture by-hash "$LEASE" -o json $H | python3 -c "$J;print(d['records'][-1]['id'])")
$NEW tx capture sign --id "$LID" --slot 0 --hash "$LEASE" --fee-granter "$TREAS" --from alice $TX | ok "alice signs"
$NEW query bank balances "$ALICE" -o json $H | python3 -c "$J;assert not d.get('balances'), d"
$NEW query capture record "$LID" -o json $H | python3 -c "$J;assert d['record']['status']=='STATUS_COMPLETE'"
echo "OK: a newcomer with an empty account signed; the service paid the gas"
echo "CAPTURE UPGRADE OK"
