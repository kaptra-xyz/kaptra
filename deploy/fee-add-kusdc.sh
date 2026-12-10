#!/usr/bin/env bash
# Adds the gateway's KUSDC (USDC from Base, factory/<gateway>/kusdc) to the
# currencies that pay the $10 token creation fee: a governance proposal that
# changes only usd_denoms of the tokenfactory params, voted yes by val0.
# Run on the FIRST server as root.
set -euo pipefail
K=${K:-/usr/local/bin/kaptrad}; HOME_DIR=${HOME_DIR:-/var/lib/kaptra/node0}; NODE=${NODE:-tcp://127.0.0.1:26657}; FROM=${FROM:-val0}
RUNAS=${RUNAS:-kaptra}
run() { if [ "$RUNAS" = "-" ]; then "$K" "$@"; else sudo -u "$RUNAS" "$K" "$@"; fi; }
KR="--keyring-backend test --home $HOME_DIR"
CHAIN_ID=$(curl -fsS 127.0.0.1:26657/status | jq -r .result.node_info.network)
OP=$(run keys show gateway -a $KR)
DENOM="factory/$OP/kusdc"
run q tokenfactory token "$DENOM" --node $NODE -o json >/dev/null 2>&1 || { echo "no $DENOM on chain: set up the Base USDC gateway first" >&2; exit 1; }
P=$(run q tokenfactory params --node $NODE -o json | jq -c '.params')
echo "$P" | jq -e --arg d "$DENOM" '.usd_denoms // [] | index($d)' >/dev/null && { echo "$DENOM already pays the fee"; exit 0; }
NEWP=$(echo "$P" | jq -c --arg d "$DENOM" '.usd_denoms = ((.usd_denoms // []) + [$d])')
GOV=$(run q auth module-account gov -o json --node $NODE | jq -r '.account.value.address // .account.base_account.address')
DEP=$(run q gov params -o json --node $NODE | jq -r '.params.expedited_min_deposit[0].amount + .params.expedited_min_deposit[0].denom')
jq -n --arg gov "$GOV" --argjson p "$NEWP" --arg dep "$DEP" '{
  messages: [{"@type": "/kaptra.tokenfactory.v1.MsgUpdateParams", authority: $gov, params: $p}],
  deposit: $dep, title: "KUSDC pays the token fee", summary: "Add KUSDC (USDC from Base) to the currencies of the $10 token creation fee", expedited: true}' > /tmp/fee-kusdc.json
chmod a+r /tmp/fee-kusdc.json
TX=$(run tx gov submit-proposal /tmp/fee-kusdc.json --from $FROM $KR --chain-id "$CHAIN_ID" --node $NODE --gas 400000 --gas-prices 0.0025ukptr -y -o json | jq -r .txhash)
ID=""; for _ in $(seq 1 20); do sleep 3
  ID=$(run q tx "$TX" -o json --node $NODE 2>/dev/null | jq -r '[.events[]? | select(.type == "submit_proposal") | .attributes[]? | select(.key == "proposal_id") | .value][0] // empty'); [ -n "$ID" ] && break; done
[ -n "$ID" ] || { echo "proposal tx $TX not in a block" >&2; exit 1; }
run tx gov vote "$ID" yes --from $FROM $KR --chain-id "$CHAIN_ID" --node $NODE --gas 200000 --gas-prices 0.0025ukptr -y -o json >/dev/null
echo "proposal $ID: add $DENOM. Waiting for the vote..."
for _ in $(seq 1 40); do sleep 3
  S=$(run q gov proposal "$ID" -o json --node $NODE | jq -r .proposal.status); [ "$S" != PROPOSAL_STATUS_VOTING_PERIOD ] && break; done
echo "status: $S"
run q tokenfactory creation-fee --node $NODE -o json | jq -c .
