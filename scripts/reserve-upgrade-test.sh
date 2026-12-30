#!/usr/bin/env bash
# Rehearses the "v19-reserve" upgrade on a local one-validator chain: starts it
# with the OLD binary, passes the software upgrade, restarts with the NEW one,
# opens the KPTR reserve by a vote and trades in it.
#   OLD=/path/kaptrad-old NEW=/path/kaptrad-new ./scripts/reserve-upgrade-test.sh
# INPLAN=1 rehearses one vote: the terms are in the plan and the KPTR goes to the
# module's address before the height. INPLAN=empty: the terms, but no KPTR.
# VIRTUAL, STOCK (base units) and SHARE (the treasury's part of the fee) rehearse other settings.
set -euo pipefail
cd "$(dirname "$0")/.."
OLD="${OLD:?path to the running binary}"; NEW="${NEW:?path to the binary with v19-reserve}"
HOME_DIR="${HOME_DIR:-/tmp/kaptra-reserve-test}"
export CHAIN_ID="${CHAIN_ID:-kaptra-local-1}"
H="--home $HOME_DIR"; KR="--keyring-backend test"
TX="--chain-id $CHAIN_ID $KR $H --gas 900000 --gas-prices 0.0025ukptr -y -o json"
LOG="$HOME_DIR.log"
J='import json,sys;d=json.load(sys.stdin)'
B="$OLD"; VIRTUAL="${VIRTUAL:-2500000000}"; STOCK="${STOCK:-2500000000000}"; SHARE="${SHARE:-0.5}"

BIN="$OLD" HOME_DIR="$HOME_DIR" GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
height() { curl -s localhost:26657/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
die() { echo "FAILED: $1"; exit 1; }
# send NAME ARGS...: the transaction must succeed in a block. refuse: it must not.
code() {
  local h c
  h=$($B tx "$@" $TX | python3 -c "$J;print(d['txhash'] if d['code']==0 else '')") || true
  [ -n "$h" ] || { echo 1; return; }
  for _ in $(seq 20); do
    sleep 1
    c=$($B query tx "$h" -o json $H 2>/dev/null | python3 -c "$J;print(d['code'])" 2>/dev/null) && { echo "$c"; return; }
  done
  echo lost
}
send() { local n="$1"; shift; [ "$(code "$@")" = 0 ] || die "$n"; }
refuse() { local n="$1"; shift; case "$(code "$@")" in 0|lost) die "$n went through";; esac; echo "OK: refused: $n"; }
state() { $B query reserve state -o json $H | python3 -c "$J;print($1)"; }
pos() { $B query reserve position "$1" -o json $H | python3 -c "$J;print(d['position']['tokens'])"; }
gt() { python3 -c "import sys;sys.exit(not float('$1')>float('$2'))" || die "$3 ($1 > $2)"; echo "OK: $3: $2 -> $1"; }
gov() { # gov FILE: submit, vote, wait
  send "proposal $1" gov submit-proposal "$1" --from validator
  local id; id=$($B query gov proposals -o json $H | python3 -c "$J;print(d['proposals'][-1]['id'])")
  send "vote" gov vote "$id" yes --from validator
  echo "$id"
}
passed() { for _ in $(seq 60); do $B query gov proposal "$1" -o json $H | grep -q PROPOSAL_STATUS_PASSED && return; sleep 1; done; die "proposal $1 did not pass"; }

until [ "$(height)" -ge 2 ]; do sleep 1; done
VAL=$($OLD keys show validator -a $KR $H); TRADER=$($OLD keys show trader -a $KR $H)
GOV=$($OLD query auth module-account gov -o json $H | python3 -c "$J"'["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
send "KPTR for fees" bank send treasury "$TRADER" 100000000ukptr

MODADDR=$($OLD debug addr "$(python3 -c 'import hashlib;print(hashlib.sha256(b"reserve").hexdigest()[:40].upper())')" | sed -n 's/^Bech32 Acc: //p')
OPEN='"quote_denom":"uusdc","virtual_quote":"'$VIRTUAL'","stock":"'$STOCK'","params":{"buys_enabled":true,"fee":"0.01","max_per_wallet":"1000000","max_reserve":"500000000","min_trade":"100000","treasury_share":"'$SHARE'"}'
INPLAN="${INPLAN:-0}"
INFO=$(IN="$INPLAN" O="$OPEN" python3 -c 'import json,os;i={"binaries":{}};os.environ["IN"]!="0" and i.update(reserve=json.loads("{"+os.environ["O"]+"}"));print(json.dumps(json.dumps(i)))')

UP=$(( $(height) + 34 ))
cat > "$HOME_DIR/upgrade.json" <<JSON
{"messages":[{"@type":"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade","authority":"$GOV",
  "plan":{"name":"v19-reserve","height":"$UP","info":$INFO}}],
 "deposit":"50000000ukptr","title":"KPTR reserve","summary":"x/reserve","expedited":true}
JSON
ID=$(gov "$HOME_DIR/upgrade.json"); passed "$ID"
# an ordinary transfer to the module's address before the upgrade makes a plain account there
AMT=1; [ "$INPLAN" = 1 ] && AMT="$STOCK"
send "a transfer to the module's address" bank send treasury "$MODADDR" "${AMT}ukptr"
echo "upgrade at height $UP"
for _ in $(seq 150); do grep -q 'UPGRADE "v19-reserve" NEEDED' "$LOG" && break; sleep 1; done
grep -q 'UPGRADE "v19-reserve" NEEDED' "$LOG" || die "the chain did not stop for the upgrade"
kill $PID; wait $PID 2>/dev/null || true
B="$NEW"
$NEW start $H --api.enable >>"$LOG" 2>&1 &
PID=$!
for _ in $(seq 60); do [ "$(height)" -gt "$UP" ] && break; sleep 1; done
[ "$(height)" -gt "$UP" ] || die "no blocks after the upgrade"
echo "OK: upgraded, the chain goes on at $(height)"

MACC=$($B query auth module-account reserve -o json $H | grep -c '"reserve"') || die "the module's address is not a module account"
if [ "$INPLAN" = 1 ]; then echo "OK: the upgrade opened the reserve, no second vote"; else
refuse "a buy before the opening" reserve buy 1000000 1 --from trader
send "stock" reserve stock "$STOCK" --from treasury
cat > "$HOME_DIR/open.json" <<JSON
{"messages":[{"@type":"/kaptra.reserve.v1.MsgOpen","authority":"$GOV",$OPEN}],
 "deposit":"50000000ukptr","title":"Open the KPTR reserve","summary":"from 0.001 dollars","expedited":true}
JSON
passed "$(gov "$HOME_DIR/open.json")"
fi
P0=$(state "d['price']"); echo "OK: open at $P0"

cpool() { curl -s localhost:1317/cosmos/distribution/v1beta1/community_pool | python3 -c "$J;print(int(sum(float(c['amount']) for c in d['pool'] if c['denom']=='uusdc')))"; }
C0=$(cpool)
send "buy" reserve buy 1000000 900000000 --from trader
P1=$(state "d['price']"); gt "$P1" "$P0" "a \$1 buy raises the price"
C1=$(cpool); WANT=$(python3 -c "print(int(10000*$SHARE))")
[ $((C1 - C0)) = "$WANT" ] || die "the treasury got $((C1 - C0)) of the fee, not $WANT"; echo "OK: $WANT of the 10000 fee went to the community pool"
refuse "a second dollar from the same account" reserve buy 1000000 1 --from trader
refuse "a sale of KPTR that was not bought here" reserve sell 1000000 1 --from validator
GOT=$(pos "$TRADER")
send "burn" reserve burn 100000000 --from trader
P2=$(state "d['price']"); gt "$P2" "$P1" "a burn raises the price"
send "sell" reserve sell "$(pos "$TRADER")" 1 --from trader
C2=$(cpool); [ "$SHARE" = 0 ] || [ "$C2" -gt "$C1" ] || die "no fee from the sale"
HELD=$(state "d['pool']['reserve']"); MOD=$($B query auth module-account reserve -o json $H | python3 -c "$J"'["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
REAL=$($B query bank balance "$MOD" uusdc -o json $H | python3 -c "$J;print(d['balance']['amount'])")
[ "$HELD" = "$REAL" ] || die "the books say $HELD, the account holds $REAL"; echo "OK: the books match the dollars held ($HELD)"
P3=$(state "d['price']"); gt "$P2" "$P3" "after a sale the price is lower (now -> before)"
[ "$(pos "$TRADER")" = 0 ] || die "the position is not closed"
curl -sf localhost:1317/kaptra/reserve/v1/state >/dev/null || die "REST"
kill $PID; wait $PID 2>/dev/null || true
$NEW export $H 2>/dev/null | python3 -c "import json,sys;r=json.load(sys.stdin)['app_state']['reserve'];assert r['pool']['quote_denom']=='uusdc';print('OK: export')"
echo "RESERVE UPGRADE OK (bought $GOT ukptr for \$1)"
