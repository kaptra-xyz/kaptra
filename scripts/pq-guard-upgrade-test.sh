#!/usr/bin/env bash
# Rehearses the "v12-pq-guard" upgrade on a local one-validator chain: starts
# with the OLD binary, gives an account an ML-DSA key, passes the upgrade and
# then, with the NEW binary, checks:
#   - a guarded account cannot send directly, only through a waiting transfer;
#     the guardian cancels one (coins come back), another is paid out later;
#   - key rotation: the guarded account moves to a post-quantum key and keeps
#     its address (after the delay); the old key no longer signs for it;
#   - an unguarded account rotates to an SLH-DSA key at once and sends with it;
#   - a recovery started by the guardian can be stopped by the owner.
#   OLD=/path/kaptrad-old NEW=/path/kaptrad-new ./scripts/pq-guard-upgrade-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OLD="${OLD:?path to the running binary}"; NEW="${NEW:?path to the binary with v12-pq-guard}"
HOME_DIR="${HOME_DIR:-/tmp/kaptra-pqguard-test}"
H="--home $HOME_DIR"; KR="--keyring-backend test"; CHAIN_ID=kaptra-local-1
TX="--chain-id $CHAIN_ID $KR $H --gas 400000 --gas-prices 0.0025ukptr -y -o json"
LOG="$HOME_DIR.log"
J='import json,sys;d=json.load(sys.stdin)'
TMP=$(mktemp -d)

BIN="$OLD" HOME_DIR="$HOME_DIR" ./scripts/single-node.sh >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true; rm -rf "$TMP"' EXIT
height() { curl -s localhost:26657/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
until [ "$(height)" -ge 2 ]; do sleep 1; done
ok() { local r; r=$(cat); echo "$r" | grep -q '"code":0' || { echo "tx failed: $1: $r" | head -c 600; echo; exit 1; }; sleep 3; }
refused() { local r; r=$(cat); if echo "$r" | grep -q '"code":0'; then sleep 3; local h; h=$(echo "$r" | python3 -c "$J;print(d['txhash'])"); $NEW query tx "$h" -o json $H 2>/dev/null | grep -q '"code":0' && { echo "should have been refused: $1"; exit 1; }; fi; echo "OK: refused: $1"; }
bal() { $NEW query bank balance "$1" ukptr -o json $H | python3 -c "$J;print(d['balance']['amount'])"; }
# pqtx <binary> <key name> <signer address> <tx args...>: build, sign with a pq key, broadcast
pqtx() {
  local B=$1 K=$2 S=$3; shift 3
  $B "$@" --from "$S" --chain-id $CHAIN_ID $H --gas 600000 --fees 3000ukptr --generate-only > "$TMP/u.json"
  local SG=""; [ "$S" != "$($B pq show "$K" $H)" ] && SG="--signer $S"
  $B pq sign "$TMP/u.json" "$K" $SG --chain-id $CHAIN_ID $H > "$TMP/s.json"
  $B tx broadcast "$TMP/s.json" $H -o json
}

for k in alice bob carol; do $OLD keys add $k $KR $H >/dev/null 2>&1; done
ALICE=$($OLD keys show alice -a $KR $H); BOB=$($OLD keys show bob -a $KR $H); CAROL=$($OLD keys show carol -a $KR $H)
PQ=$($OLD pq keygen pqold $H)
for a in "$ALICE" "$BOB" "$CAROL" "$PQ"; do $OLD tx bank send treasury "$a" 1000000000ukptr $TX | ok "fund $a"; done
# an ML-DSA account whose key is on chain before the upgrade
pqtx $OLD pqold "$PQ" tx bank send "$PQ" "$BOB" 1000ukptr | ok "pq send (old binary)"

GOV=$($OLD query auth module-account gov -o json $H | python3 -c "$J"'["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
UP=$(( $(height) + 25 ))
cat > "$HOME_DIR/upgrade.json" <<JSON
{"messages":[{"@type":"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade","authority":"$GOV",
  "plan":{"name":"v12-pq-guard","height":"$UP","info":""}}],
 "deposit":"50000000ukptr","title":"PQ guard","summary":"delayed transfers, guardian, key rotation, SLH-DSA","expedited":true}
JSON
$OLD tx gov submit-proposal "$HOME_DIR/upgrade.json" --from validator $TX | grep -q '"code":0' || { echo "proposal rejected"; exit 1; }; sleep 3
PROP=$($OLD query gov proposals -o json $H | python3 -c "$J;print(d['proposals'][-1]['id'])")
$OLD tx gov vote "$PROP" yes --from validator $TX >/dev/null
echo "proposal $PROP, upgrade at height $UP"
until grep -q 'UPGRADE "v12-pq-guard" NEEDED' "$LOG"; do sleep 2; done
kill $PID; wait $PID 2>/dev/null || true
echo "chain halted for the upgrade, starting the new binary"
$NEW start $H --api.enable >>"$LOG" 2>&1 &
PID=$!
until [ "$(height)" -gt $((UP + 1)) ]; do sleep 1; done

# gas simulation for the ML-DSA account (its key is on chain) works now
curl -s localhost:1317/kaptra/guard/v1/account/$PQ | grep -q transfers || { echo "guard REST missing"; exit 1; }
$NEW tx bank send "$PQ" "$BOB" 1000ukptr --from "$PQ" --chain-id $CHAIN_ID $H --generate-only > "$TMP/u.json"
$NEW pq sign "$TMP/u.json" pqold --chain-id $CHAIN_ID $H > "$TMP/s.json"
$NEW tx encode "$TMP/s.json" $H > "$TMP/b64"
curl -s -X POST localhost:1317/cosmos/tx/v1beta1/simulate -d "{\"tx_bytes\":\"$(cat $TMP/b64)\"}" | grep -q gas_used || { echo "simulation still fails"; exit 1; }
echo "OK: gas simulation works for an account with an ML-DSA key on chain"

# ---- guard
$NEW tx guard set 60 --guardian "$BOB" --recovery-delay 60 --from alice $TX | ok "set guard"
$NEW tx bank send alice "$CAROL" 1000ukptr $TX | refused "direct send from a guarded account"
B0=$(bal "$ALICE")
$NEW tx guard send "$CAROL" 5000000ukptr --from alice $TX | ok "scheduled 1"
$NEW tx guard send "$CAROL" 7000000ukptr --from alice $TX | ok "scheduled 2"
$NEW query guard account "$ALICE" -o json $H | python3 -c "$J;assert len(d['transfers'])==2,d"
echo "OK: two transfers wait"
$NEW tx guard cancel "$ALICE" 1 --from bob $TX | ok "guardian cancels 1"
$NEW tx guard cancel "$ALICE" 2 --from carol $TX | refused "cancel by a stranger"
C0=$(bal "$CAROL")
echo "waiting for the delay..."; sleep 62
C1=$(bal "$CAROL")
[ $((C1 - C0)) -eq 7000000 ] || { echo "transfer 2 not paid: $C0 -> $C1"; exit 1; }
echo "OK: transfer 2 paid after the delay, transfer 1 cancelled"

# ---- rotation of the guarded account to ML-DSA, address kept
$NEW pq keygen alicepq $H >/dev/null
$NEW tx guard rotate-key "$($NEW pq pubkey alicepq $H)" --from alice $TX | ok "rotate (waits)"
$NEW query guard account "$ALICE" -o json $H | python3 -c "$J;assert d['change']['kind']=='CHANGE_KIND_ROTATE_KEY',d"
echo "waiting for the delay..."; sleep 62
$NEW query auth account "$ALICE" -o json $H | grep -q 'mldsa44.PubKey' || { echo "key not rotated"; exit 1; }
echo "OK: $ALICE now has an ML-DSA key"
$NEW tx guard send "$CAROL" 1000ukptr --from alice $TX | refused "the old classic key"
pqtx $NEW alicepq "$ALICE" tx guard send "$CAROL" 2000000ukptr | ok "send signed with ML-DSA for the old address"
echo "OK: the same address signs with ML-DSA"

# ---- recovery by the guardian, stopped by the owner
$NEW pq keygen thief $H >/dev/null
$NEW tx guard recover "$ALICE" "$($NEW pq pubkey thief $H)" --from bob $TX | ok "guardian starts recovery"
pqtx $NEW alicepq "$ALICE" tx guard cancel "$ALICE" 0 | ok "owner stops it"
$NEW query guard account "$ALICE" -o json $H | python3 -c "$J;assert not d.get('change'),d"
echo "OK: the owner stopped the recovery"

# ---- unguarded account: rotation at once, to SLH-DSA
$NEW pq keygen carolslh --scheme slh-dsa $H >/dev/null
$NEW tx guard rotate-key "$($NEW pq pubkey carolslh $H)" --from carol $TX | ok "rotate to SLH-DSA"
$NEW query auth account "$CAROL" -o json $H | grep -q 'slhdsa.PubKey' || { echo "not rotated"; exit 1; }
B1=$(bal "$BOB")
pqtx $NEW carolslh "$CAROL" tx bank send "$CAROL" "$BOB" 3000000ukptr | ok "send signed with SLH-DSA"
[ $(( $(bal "$BOB") - B1 )) -eq 3000000 ] || { echo "SLH-DSA send not received"; exit 1; }
$NEW tx bank send carol "$BOB" 1000ukptr $TX | refused "carol's old classic key"
echo "OK: SLH-DSA account works, the old key is dead"
echo "ALL OK"
