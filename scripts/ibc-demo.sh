#!/usr/bin/env bash
# IBC check: two local Kaptra chains, a relayer between them and a token
# transfer both ways. Chain B's token arrives on chain A as an ibc/... denom,
# the same way USDC will arrive from the Noble chain.
#
# Needs the Go relayer:  go install github.com/cosmos/relayer/v2@v2.6.0-rc.2
#   ./scripts/ibc-demo.sh        (stops both chains at the end)
source "$(dirname "$0")/common.sh"
require_bin
RLY="${RLY:-relayer}"
command -v "$RLY" >/dev/null || { echo "relayer not found: go install github.com/cosmos/relayer/v2@v2.6.0-rc.2" >&2; exit 1; }

A_DIR="$HOME/.kaptra-localnet/node0"
B="${B_DIR:-$HOME/.kaptra-chainb}"
R="--home ${RLY_HOME:-$HOME/.kaptra-relayer}"
KA="$KEYRING --home $A_DIR"
KB="$KEYRING --home $B"
TXB="$KB --node tcp://127.0.0.1:36657 --chain-id kaptra-local-2 $GAS_FLAGS -y"
TXA="$KA --chain-id $CHAIN_ID $GAS_FLAGS -y"

cleanup() { [ -f "$B/kaptrad.pid" ] && kill "$(cat "$B/kaptrad.pid")" 2>/dev/null; "$(dirname "$0")/localnet.sh" stop >/dev/null; }
trap cleanup EXIT

echo "==> Chain A: kaptra-local-1 (1 validator)"
"$(dirname "$0")/localnet.sh" start 1 >/dev/null

echo "==> Chain B: kaptra-local-2"
rm -rf "$B"
$BIN init b --chain-id kaptra-local-2 --home "$B" >/dev/null 2>&1
$BIN keys add val $KB >/dev/null 2>&1
$BIN keys add user $KB >/dev/null 2>&1
V=$($BIN keys show val -a $KB); U=$($BIN keys show user -a $KB)
$BIN genesis add-genesis-account "$V" 1000000000000ukptr --home "$B"
$BIN genesis add-genesis-account "$U" 999000000000000ukptr --home "$B"
$BIN genesis allow-validator "$V" --home "$B"
$BIN genesis gentx val 900000000000ukptr --chain-id kaptra-local-2 $KB >/dev/null 2>&1
$BIN genesis collect-gentxs --home "$B" >/dev/null 2>&1
sedi 's#^laddr = "tcp://127.0.0.1:26657"#laddr = "tcp://127.0.0.1:36657"#' "$B/config/config.toml"
sedi 's#^laddr = "tcp://0.0.0.0:26656"#laddr = "tcp://0.0.0.0:36656"#' "$B/config/config.toml"
sedi 's#^pprof_laddr = .*#pprof_laddr = "localhost:36060"#' "$B/config/config.toml"
sedi 's#^address = "localhost:9090"#address = "localhost:39090"#' "$B/config/app.toml"
tune_node "$B"
nohup $BIN start --home "$B" > "$B/kaptrad.log" 2>&1 &
echo $! > "$B/kaptrad.pid"
sleep 8

echo "==> Relayer"
rm -rf "${RLY_HOME:-$HOME/.kaptra-relayer}"
$RLY config init $R >/dev/null
for spec in a:kaptra-local-1:26657:9090 b:kaptra-local-2:36657:39090; do
  IFS=: read -r n id rpc grpc <<< "$spec"
  f=$(mktemp)
  cat > "$f" <<JSON
{"type":"cosmos","value":{"key":"relayer","chain-id":"$id","rpc-addr":"http://127.0.0.1:$rpc","grpc-addr":"http://127.0.0.1:$grpc","account-prefix":"kptr","keyring-backend":"test","gas-adjustment":1.5,"gas-prices":"0.0025ukptr","min-gas-amount":0,"debug":false,"timeout":"20s","output-format":"json","sign-mode":"direct","extra-codecs":[]}}
JSON
  $RLY chains add --file "$f" "$n" $R
  $RLY keys add "$n" relayer $R >/dev/null
done
$BIN tx bank send treasury "$($RLY keys show a relayer $R)" 10000000000ukptr $TXA >/dev/null
$BIN tx bank send user "$($RLY keys show b relayer $R)" 10000000000ukptr $TXB >/dev/null
sleep 5
$RLY paths new kaptra-local-1 kaptra-local-2 ab $R
echo "==> Opening an IBC channel (takes about a minute)"
$RLY tx link ab --src-port transfer --dst-port transfer --version ics20-1 $R >/dev/null 2>&1

APPL=$($BIN keys show applicant -a $KA)
echo "==> Sending 5 tokens from chain B to chain A"
$BIN tx ibc-transfer transfer transfer channel-0 "$APPL" 5000000ukptr --from user $TXB >/dev/null
sleep 5
$RLY tx flush ab channel-0 $R >/dev/null 2>&1
sleep 4
$BIN query bank balances "$APPL"
DEN=$($BIN query bank balances "$APPL" -o json | grep -o 'ibc/[A-F0-9]*' | head -1)
[ -n "$DEN" ] || { echo "FAILED: no IBC voucher arrived" >&2; exit 1; }
echo "OK: arrived as $DEN"

echo "==> Sending 2 of them back to chain B"
$BIN tx ibc-transfer transfer transfer channel-0 "$U" "2000000$DEN" --from applicant $TXA >/dev/null
sleep 5
$RLY tx flush ab channel-0 $R >/dev/null 2>&1
sleep 4
$BIN query bank balance "$APPL" "$DEN"
echo "==> KPTR supply on chain A is unchanged by IBC:"
$BIN query emission status | grep -E 'current_supply|max_supply'
