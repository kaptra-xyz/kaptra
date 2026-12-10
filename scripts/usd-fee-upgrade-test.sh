#!/usr/bin/env bash
# Rehearses the "v9-usd-fee" upgrade on a local one-validator chain: starts
# the chain with the OLD binary, creates a token for the old 100 KPTR fee,
# passes the software-upgrade proposal, restarts with the NEW binary and
# checks that the fee is $10, payable in test USDC (half to the council
# treasury, half waits for the KPTR buyback) or in KPTR (fixed 100 KPTR while
# there is no deep KPTR/USDC pool), and that old clients still pay in KPTR.
#   OLD=/path/kaptrad-old NEW=/path/kaptrad-new ./scripts/usd-fee-upgrade-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OLD="${OLD:?path to the running binary}"; NEW="${NEW:?path to the binary with v9-usd-fee}"
HOME_DIR="${HOME_DIR:-/tmp/kaptra-usdfee-test}"
H="--home $HOME_DIR"; KR="--keyring-backend test"; CHAIN_ID=kaptra-local-1
TX="--chain-id $CHAIN_ID $KR $H --gas 900000 --gas-prices 0.0025ukptr -y -o json"
LOG="$HOME_DIR.log"
J='import json,sys;d=json.load(sys.stdin)'

BIN="$OLD" HOME_DIR="$HOME_DIR" GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
height() { curl -s localhost:26657/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
until [ "$(height)" -ge 2 ]; do sleep 1; done
ok() { grep -q '"code":0' || { echo "tx failed: $1"; exit 1; }; sleep 3; }
# KPTR spent by the validator, minus gas (900000 x 0.0025 = 2250 ukptr)
kptr() { $1 query bank balance "$VAL" ukptr -o json $H | python3 -c "$J;print(d['balance']['amount'])"; }
paid100() { local d=$(( $1 - $2 - 2250 )); [ "$d" -eq 100000000 ] || { echo "KPTR fee is $d, not 100 KPTR"; exit 1; }; }
bal() { $NEW query bank balance "$1" "$2" -o json $H | python3 -c "$J;print(d['balance']['amount'])"; }

TREAS=$($OLD keys show treasury -a $KR $H)
COUNCIL=$($OLD keys show council -a $KR $H)
VAL=$($OLD keys show validator -a $KR $H)
$OLD tx bank send "$TREAS" "$VAL" 100000000uusdc $TX | ok fund
S0=$(kptr $OLD)
$OLD tx tokenfactory create before "Before" BEFORE 6 1000000 --from validator $TX | ok "old create"
paid100 "$S0" "$(kptr $OLD)"
echo "OK: before the upgrade a token costs 100 KPTR"

GOV=$($OLD query auth module-account gov -o json $H | python3 -c "$J"'["account"];print(d.get("base_account",d).get("address") or d["value"]["address"])')
UP=$(( $(height) + 30 ))
cat > "$HOME_DIR/upgrade.json" <<JSON
{"messages":[{"@type":"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade","authority":"$GOV",
  "plan":{"name":"v9-usd-fee","height":"$UP","info":"{\"sha256\":\"rehearsal\"}"}}],
 "deposit":"50000000ukptr","title":"Token fee in dollars","summary":"the token creation fee is \$10","expedited":true}
JSON
$OLD tx gov submit-proposal "$HOME_DIR/upgrade.json" --from validator $TX | grep -q '"code":0' || { echo "proposal rejected"; exit 1; }; sleep 3
PROP=$($OLD query gov proposals -o json $H | python3 -c "$J;print(d['proposals'][-1]['id'])")
$OLD tx gov vote "$PROP" yes --from validator $TX >/dev/null
echo "proposal $PROP, upgrade at height $UP"
until grep -q 'UPGRADE "v9-usd-fee" NEEDED' "$LOG"; do sleep 2; done
kill $PID; wait $PID 2>/dev/null || true
echo "chain halted for the upgrade, starting the new binary"
$NEW start $H --api.enable >>"$LOG" 2>&1 &
PID=$!
until [ "$(height)" -gt "$UP" ]; do sleep 1; done

$NEW query tokenfactory params -o json $H | python3 -c "$J"'["params"];assert d["usd_fee"]=="10000000",d;assert d["usd_denoms"]==["uusdc"],d'
$NEW query tokenfactory creation-fee -o json $H | python3 -c "$J;o={c['denom']:c['amount'] for c in d['options']};assert o=={'uusdc':'10000000','ukptr':'100000000'},o;assert not d.get('kptr_market_price'),d"
echo "OK: the fee is \$10: 10 USDC or 100 KPTR (no KPTR market yet)"

C0=$(bal "$COUNCIL" uusdc); U0=$(bal "$VAL" uusdc)
$NEW tx tokenfactory create dollar "Dollar" DOLLAR 6 1000000 --fee-denom uusdc --from validator $TX | ok "usdc create"
[ $(( U0 - $(bal "$VAL" uusdc) )) -eq 10000000 ] || { echo "did not pay 10 USDC"; exit 1; }
[ $(( $(bal "$COUNCIL" uusdc) - C0 )) -eq 5000000 ] || { echo "treasury did not get 5 USDC"; exit 1; }
$NEW query launchpad stats -o json $H | python3 -c "$J;f=[x for x in d['fees'] if x['denom']=='uusdc'][0];assert f['pending_buyback']=='5000000',f"
echo "OK: paid 10 USDC, 5 to the treasury, 5 wait for the KPTR buyback"

S1=$(kptr $NEW)
$NEW tx tokenfactory create after "After" AFTER 6 1000000 --from validator $TX | ok "kptr create"
paid100 "$S1" "$(kptr $NEW)"
echo "OK: old clients (no --fee-denom) still pay 100 KPTR, burned"

if $NEW tx tokenfactory create bad "Bad" BADX 6 1 --fee-denom uusde --from validator $TX | grep -q '"code":0'; then
  sleep 3; $NEW query tokenfactory token BADX $H >/dev/null 2>&1 && { echo "paid in a currency that is not accepted"; exit 1; }
fi
echo "OK: USDe is not accepted"
$NEW query tokenfactory token BEFORE -o json $H >/dev/null
echo "OK: the token from before the upgrade is kept"
echo "ALL OK"
