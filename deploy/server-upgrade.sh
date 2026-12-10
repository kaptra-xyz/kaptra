#!/usr/bin/env bash
# Upgrades a running Kaptra network to a new binary without a reset, through
# an on-chain software-upgrade proposal. Run as root from the repository root.
#
#   1. on EVERY server:  bash deploy/server-upgrade.sh build
#        builds kaptrad from this checkout into /usr/local/bin/kaptrad.next
#   2. on the FIRST server (it holds the val0 key and most of the stake):
#        bash deploy/server-upgrade.sh propose v2-gateway '{"gateway_operators":["kptr1..."]}'
#        submits the proposal, votes yes and prints the upgrade height
#   3. on EVERY server:  bash deploy/server-upgrade.sh switch v2-gateway
#        waits in the background; when the chain stops at the upgrade height it
#        swaps in kaptrad.next and restarts the node (log: /var/log/kaptra-upgrade.log)
#
#   bash deploy/server-upgrade.sh status     # height, binary, pending upgrade plan
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
BIN=/usr/local/bin/kaptrad; NEXT=/usr/local/bin/kaptrad.next
if [ -d /var/lib/kaptra/node0 ]; then HOME_DIR=/var/lib/kaptra/node0; UNIT='kaptrad@0'; else HOME_DIR=/var/lib/kaptra/node; UNIT=kaptrad; fi
NODE=tcp://127.0.0.1:26657
run() { sudo -u kaptra "$BIN" "$@"; }
height() { curl -fsS 127.0.0.1:26657/status | jq -r .result.sync_info.latest_block_height; }
CHAIN_ID=$(curl -fsS 127.0.0.1:26657/status | jq -r .result.node_info.network 2>/dev/null || echo kaptra-testnet-1)

case "${1:-}" in
build)
  export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local
  VERSION=$(git describe --tags --always 2>/dev/null || echo dev)
  echo "==> Building kaptrad $VERSION"
  CGO_ENABLED=0 go build -ldflags "-X github.com/cosmos/cosmos-sdk/version.Name=kaptra -X github.com/cosmos/cosmos-sdk/version.AppName=kaptrad -X github.com/cosmos/cosmos-sdk/version.Version=$VERSION" -o /tmp/kaptrad.next ./cmd/kaptrad
  install -m 0755 /tmp/kaptrad.next "$NEXT"
  echo "ready: $NEXT ($($NEXT version 2>&1)); the running node still uses $BIN ($($BIN version 2>&1))"
  ;;
propose)
  NAME="${2:?upgrade name, e.g. v2-gateway}"; INFO="${3:-}"
  [ -d /var/lib/kaptra/node0 ] || { echo "run propose on the first server (it has the val0 key)" >&2; exit 1; }
  K="--keyring-backend test --home $HOME_DIR"
  GOV=$(run query auth module-account gov -o json --node $NODE | jq -r '.account.value.address // .account.base_account.address')
  VOTE_S=$(run query gov params -o json --node $NODE | jq -r '.params.expedited_voting_period' | sed 's/[^0-9.hms]//g')
  H=$(height)
  # about 10 minutes ahead: time for the vote and for every server to run "switch"
  UP=$((H + ${BLOCKS_AHEAD:-200}))
  DEPOSIT=$(run query gov params -o json --node $NODE | jq -r '.params.expedited_min_deposit[0].amount + .params.expedited_min_deposit[0].denom')
  # validators that joined by invite fetch the new source from here (kaptra-autoupgrade).
  # Publish it first and put its SHA-256 into the plan: the plan is voted on chain,
  # so a partner builds only the exact archive the network approved, not whatever
  # this web server hands out
  if [ -f /opt/kaptra-join/kaptra-join.py ] && [ -f deploy/server-invite.sh ]; then
    bash deploy/server-invite.sh publish "$NAME"
    SHA=$(sha256sum "/var/lib/kaptra/join-pub/upgrades/$NAME.tar.gz" | cut -d' ' -f1)
    if [ -z "$INFO" ]; then INFO=$(jq -cn --arg s "$SHA" '{source_sha256: $s}')
    elif echo "$INFO" | jq -e 'type == "object"' >/dev/null 2>&1; then INFO=$(echo "$INFO" | jq -c --arg s "$SHA" '. + {source_sha256: $s}')
    else echo "plan info is not a JSON object: partners cannot check the source; put it as JSON" >&2; exit 1; fi
    echo "==> Source for partners: SHA-256 $SHA (in the plan info)"
  fi
  jq -n --arg gov "$GOV" --arg name "$NAME" --arg h "$UP" --arg info "$INFO" --arg dep "$DEPOSIT" '{
    messages: [{"@type": "/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade", authority: $gov, plan: {name: $name, height: $h, info: $info}}],
    deposit: $dep, title: ("Upgrade " + $name), summary: ("Software upgrade " + $name + " at height " + $h), expedited: true}' > /tmp/upgrade-proposal.json
  chmod a+r /tmp/upgrade-proposal.json
  echo "==> Proposal: $NAME at height $UP (now $H, expedited vote $VOTE_S)"
  TX=$(run tx gov submit-proposal /tmp/upgrade-proposal.json --from val0 $K --chain-id "$CHAIN_ID" --node $NODE \
    --gas 400000 --gas-prices 0.0025ukptr -y -o json | jq -r '.txhash')
  echo "proposal tx $TX"
  # vote for OUR proposal: its id comes from our own transaction, never "the latest
  # proposal" (anyone can submit one right after ours)
  ID=""
  for _ in $(seq 1 20); do
    sleep 3
    ID=$(run query tx "$TX" -o json --node $NODE 2>/dev/null | jq -r '[.events[]? | select(.type == "submit_proposal") | .attributes[]? | select(.key == "proposal_id") | .value][0] // empty')
    [ -n "$ID" ] && break
  done
  [ -n "$ID" ] || { echo "proposal tx $TX not found in a block: check it, then vote by hand" >&2; exit 1; }
  GOT=$(run query gov proposal "$ID" -o json --node $NODE | jq -r '.proposal.messages[0].value.plan.name // .proposal.messages[0].plan.name // empty')
  [ "$GOT" = "$NAME" ] || { echo "proposal $ID is not our upgrade ($GOT): not voting" >&2; exit 1; }
  run tx gov vote "$ID" yes --from val0 $K --chain-id "$CHAIN_ID" --node $NODE --gas 200000 --gas-prices 0.0025ukptr -y -o json | jq -r '.txhash'
  sleep 8
  run query gov proposal "$ID" -o json --node $NODE | jq '{id: .proposal.id, status: .proposal.status, voting_end_time: .proposal.voting_end_time}'
  echo "UPGRADE_HEIGHT=$UP"
  ;;
switch)
  NAME="${2:?upgrade name}"
  [ -x "$NEXT" ] || { echo "no $NEXT: run 'build' first" >&2; exit 1; }
  cat > /usr/local/sbin/kaptra-upgrade-switch <<SH
#!/usr/bin/env bash
# waits for the chain to stop for upgrade "$NAME", then swaps the binary
LOG=/var/log/kaptra-upgrade.log
echo "\$(date -Is) waiting for upgrade $NAME on $UNIT" >> \$LOG
until journalctl -u '$UNIT' --since '-10min' --no-pager 2>/dev/null | grep -q 'UPGRADE "$NAME" NEEDED'; do sleep 3; done
echo "\$(date -Is) chain stopped for $NAME, switching binary" >> \$LOG
systemctl stop '$UNIT'
cp -a $BIN $BIN.prev && install -m 0755 $NEXT $BIN
systemctl start '$UNIT'
echo "\$(date -Is) started \$($BIN version 2>&1)" >> \$LOG
SH
  chmod 0755 /usr/local/sbin/kaptra-upgrade-switch
  systemctl stop kaptra-upgrade-switch 2>/dev/null || true
  systemd-run --unit kaptra-upgrade-switch --collect /usr/local/sbin/kaptra-upgrade-switch
  echo "watching: the node switches to $NEXT when the chain stops for $NAME (tail -f /var/log/kaptra-upgrade.log)"
  ;;
status)
  echo "height: $(height)   binary: $($BIN version 2>&1)   next: $([ -x $NEXT ] && $NEXT version 2>&1 || echo none)"
  run query upgrade plan -o json --node $NODE 2>/dev/null || echo "no upgrade planned"
  systemctl is-active kaptra-upgrade-switch 2>/dev/null && echo "switch watcher: running" || true
  tail -3 /var/log/kaptra-upgrade.log 2>/dev/null || true
  ;;
*) sed -n 2,16p "$0"; exit 1 ;;
esac
