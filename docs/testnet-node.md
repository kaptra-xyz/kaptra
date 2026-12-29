# Run a kaptra-testnet-1 node by hand

This guide sets up a testnet node without the join script. Every step is a plain command.
Use a separate machine: testnet tokens have no value and the testnet can change.

| | |
|---|---|
| Chain ID | `kaptra-testnet-1` |
| Release tag | `testnet-v19-reserve` (branch `testnet`; `main` is the mainnet code and does not work here) |
| Go | 1.25.5, linux/amd64 |
| Binary SHA-256 | `4d03840b75b0c076e0470b6f5f95eda5229d7e9032e3258788a2eede6a96ba4e` |
| Genesis | `https://rpc.kaptra.xyz/genesis` (field `.result.genesis`) |
| Genesis SHA-256 | `961a168a66da4f4970d4f71e6ced6d1c5ccce55d47af2569758b32d0e90b3c86` (after `jq '.result.genesis'`) |
| RPC / REST | `https://rpc.kaptra.xyz` / `https://api.kaptra.xyz` |
| Port to open | TCP 26656 |

Needed packages: `git curl jq` and Go.

## 1. Build and check

```bash
git clone --branch testnet-v19-reserve --depth 1 https://github.com/kaptra-xyz/kaptra.git
cd kaptra
V=github.com/cosmos/cosmos-sdk/version
GOTOOLCHAIN=go1.25.5 CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=false \
  -ldflags "-X $V.Name=kaptra -X $V.AppName=kaptrad -X $V.Version=v19-reserve" \
  -o kaptrad ./cmd/kaptrad
sha256sum kaptrad
```

The build is reproducible. The hash must be the one in the table. It is also the hash in the on-chain
upgrade plan that the testnet validators installed at block 855,841:

```bash
curl -s https://api.kaptra.xyz/cosmos/gov/v1/proposals/16 | jq -r '.proposal.messages[0].plan.info'
```

The release page has the same binary, `SHA256SUMS` and a build attestation signed through GitHub Actions
and Sigstore. To check a downloaded binary:

```bash
gh attestation verify kaptrad --repo kaptra-xyz/kaptra
```

```bash
sudo install -m 0755 kaptrad /usr/local/bin/kaptrad
```

## 2. Genesis

```bash
export H=$HOME/.kaptra-testnet
kaptrad init my-node --chain-id kaptra-testnet-1 --home $H
curl -fsS https://rpc.kaptra.xyz/genesis | jq '.result.genesis' > $H/config/genesis.json
sha256sum $H/config/genesis.json
```

## 3. Configuration and state sync

A new node starts from a recent snapshot (state sync). Syncing from block 1 is not possible with this
source: the testnet went through many upgrades and the older versions are not published.

```bash
RPC=https://rpc.kaptra.xyz
LATEST=$(curl -fsS $RPC/block | jq -r .result.block.header.height)
TRUST=$((LATEST - 2000))
HASH=$(curl -fsS "$RPC/block?height=$TRUST" | jq -r .result.block_id.hash)
PEERS=86e3d6748da53e4068bb30adaa72c8a25abac5e8@74.50.123.167:26656,119fec7d3ce88a5e7aa529c0920a072f8dfd164c@195.20.115.221:26656

sed -i "s#^persistent_peers = .*#persistent_peers = \"$PEERS\"#; s#^timeout_commit = .*#timeout_commit = \"2s\"#" $H/config/config.toml
sed -i "/^\[statesync\]/,/^\[/{
  s#^enable = .*#enable = true#
  s#^rpc_servers = .*#rpc_servers = \"$RPC,$RPC\"#
  s#^trust_height = .*#trust_height = $TRUST#
  s#^trust_hash = .*#trust_hash = \"$HASH\"#
  s#^trust_period = .*#trust_period = \"168h0m0s\"#
}" $H/config/config.toml
sed -i 's#^minimum-gas-prices = .*#minimum-gas-prices = "0.0025ukptr"#; s#^iavl-disable-fastnode = .*#iavl-disable-fastnode = true#' $H/config/app.toml
```

Keep `iavl-disable-fastnode = true`. Without it the node can stop on the first block after state sync.

There is one public testnet RPC today, so the trust hash comes from one source. You can compare the
block hash at the trust height with the explorer: https://block.kaptra.xyz

## 4. Start and check

```bash
kaptrad start --home $H
```

In another terminal, when `catching_up` is `false`, compare your block with the public one. The two
lines must be the same:

```bash
N=$(curl -s localhost:26657/status | jq -r .result.sync_info.latest_block_height)
for R in http://localhost:26657 https://rpc.kaptra.xyz; do
  curl -s "$R/block?height=$N" | jq -r '.result.block_id.hash + " " + .result.block.header.app_hash'
done
```

After the first sync, set `enable = false` under `[statesync]` in `config.toml`. For long use, run the
node as a service under its own user.

## 5. Become a testnet validator

The network accepts validators from an allowlist. Send the operator address (`kptr1...`) to
dev@kaptra.xyz, and wait until it is allowed and has test KPTR. Never send keys or seed words.

```bash
kaptrad keys add operator --keyring-backend file --home $H
kaptrad comet show-validator --home $H     # goes into "pubkey" below
cat > validator.json <<'JSON'
{
  "pubkey": <output of show-validator>,
  "amount": "<stake>ukptr",
  "moniker": "my-node",
  "commission-rate": "0.10",
  "commission-max-rate": "0.20",
  "commission-max-change-rate": "0.01",
  "min-self-delegation": "1"
}
JSON
kaptrad tx staking create-validator validator.json --from operator --keyring-backend file --home $H \
  --chain-id kaptra-testnet-1 --gas auto --gas-adjustment 1.5 --gas-prices 0.0025ukptr
```

Back up `$H/config/priv_validator_key.json` and the operator key. Never run the same validator key on two machines.

## 6. Upgrades

Upgrades are decided on-chain. The plan has the upgrade height, the binary URL and its SHA-256:

```bash
curl -s https://api.kaptra.xyz/cosmos/upgrade/v1beta1/current_plan
```

At that height the old binary stops. Install the new one and start the node again.
