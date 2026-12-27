# Kaptra (KPTR)

[![mcptry](https://mcptry.com/badge/xyz.kaptra/wallet)](https://mcptry.com/servers/xyz.kaptra/wallet)
[![Kaptra agent payments MCP server](https://mcprush.com/badge/kaptra-agent-payments-mcp/card.svg)](https://mcprush.com/to/kaptra-agent-payments-mcp?ref=badge)

Kaptra is a Cosmos SDK blockchain for payments made by AI agents and for the
economies of independent games. It has a hard supply cap, permissioned
validators, on-chain spending budgets for agent keys, native HTTP 402 (x402)
payments, a token factory, a launchpad, and an exchange with both AMM pools and
an order book.

Built on **Cosmos SDK v0.53** and **CometBFT 0.38**. Status: public testnet
(`kaptra-testnet-1`). Not audited; do not use on mainnet with real value yet.

- Website: https://kaptra.xyz
- Block explorer: https://block.kaptra.xyz
- Exchange: https://trade.kaptra.xyz
- Developer docs for agents: https://kaptra.xyz/docs/

## Features

| Area | What it does | Code |
|---|---|---|
| **Fixed supply** | 1,000,000,000 KPTR minted at genesis. Minting KPTR is blocked at the bank level for every module and path, and every block checks total supply against the cap. Governance cannot raise the cap. | `app/mint_restriction.go`, `x/emission` |
| **Rewards from a reserve** | Validator and staker rewards are paid from a genesis reserve on a declining schedule; the reserve can never be exceeded. 50% of transaction fees are burned. | `x/emission` |
| **Permissioned validators** | Only allow-listed addresses can create validators (any path: tx, authz, genesis). Revoking an address jails its validator in the same block. The list is managed by a council or by governance. | `x/permissions` |
| **Agent budgets** | An owner lets an agent key spend from the owner's account within a per-payment limit, a daily limit, a recipient list and an expiry. Gas is covered by a fee grant, so the agent key holds no funds. One transaction revokes it. | `x/agent` |
| **x402 payments** | Pay-per-request for APIs: `402 Payment Required` → signed payment → response. 1% goes to the community pool; an invoice cannot be paid twice. Node and Python middleware, facilitator, webhooks. | `x/payments`, [`payments/`](payments/README.md) |
| **Token factory** | Anyone can issue a token (`factory/{creator}/{subdenom}`) with name, ticker, logo and decimals; fixed, capped or open supply; irreversible "supply frozen" and "admin renounced" flags. The creator can never freeze or seize holders' tokens. | `x/tokenfactory`, `apps/token-factory` |
| **Launchpad** | Bonding-curve launches that graduate into an exchange pool with locked liquidity. Fees fund the treasury and a KPTR buyback-and-burn. | `x/launchpad`, `apps/launchpad` |
| **Exchange** | Constant-product pools with multi-hop routing, and a price-time-priority order book with limit, IOC, post-only and stop orders. Market data API over REST and WebSocket. | `x/dex`, `x/orderbook`, `cmd/kaptra-market`, `apps/trade` |
| **Post-quantum accounts** | Optional ML-DSA-44 (FIPS 204) accounts, plus a build flag that accepts only ML-DSA signatures from a given height. | `crypto/mldsa44`, `app/ante.go` |
| **Stablecoin gateway** | Bridges USDT/USDC held by an external payment node into 1:1 tokens on Kaptra, with reserve checks. | `x/gateway`, `gateway/` |
| **IBC** | ICS-20 transfers with other Cosmos chains. | `app/` |

Also in this repository:

- [`agents/`](agents/ts/README.md): TypeScript SDK and MCP wallet for AI agents, a remote MCP connector for chat assistants, and an agent skill.
- [`games/`](games/README.md): game currency kit: studio server, Godot and Unity plugins, web SDK.
- `apps/`: browser apps (wallet, token factory, launchpad, trading, explorer, deposits). Plain HTML and JS, no build step.
- `review/`: token review service (rule checks plus an optional LLM reviewer) and admin page.
- [`web/`](web/README.md): the static website with `llms.txt` and machine-readable chain data.
- [`deploy/`](deploy/README.md): scripts to run a testnet and validators on Ubuntu servers.

## Code that runs on the testnet (this branch)

This branch, `testnet`, holds the chain code that `kaptra-testnet-1` has run
since block 628,089. The upgrade is called `v18-market-guard-fixes`, as on
mainnet, but the testnet build has two more modules: `hyperlane` and `warp`
from [hyperlane-cosmos](https://github.com/bcp-innovations/hyperlane-cosmos)
v1.1.0, a bridge to EVM chains that is being tried on the testnet only.

The `main` branch holds the mainnet code. A build from `main` cannot join the
testnet, and a build from this branch cannot join mainnet. The difference is in
four files: `git diff main testnet -- app go.mod go.sum`.

Build it with Go 1.25.5:

```sh
V=github.com/cosmos/cosmos-sdk/version
GOTOOLCHAIN=go1.25.5 CGO_ENABLED=0 go build -trimpath -buildvcs=false \
  -ldflags "-X $V.Name=kaptra -X $V.AppName=kaptrad -X $V.Version=v18-market-guard-fixes" \
  -o kaptrad ./cmd/kaptrad
```

The SHA-256 of this build differs from the binary in the on-chain upgrade plan:
Go writes package paths into the binary, and that one was built under another
module path. The chain logic is the same.

A new node uses state sync. Syncing from block 1 needs the binaries of all
earlier upgrades, and the early ones are not published. The setup script,
[deploy/validator-join.sh](deploy/validator-join.sh), needs an invite code from
the network operator. With `--no-build` it uses the `kaptrad` you built
yourself, installed as `/usr/local/bin/kaptrad`. In that case it does not set
up automatic upgrades.

## Quick start

Requirements: Go 1.25+, git, bash (on Windows use WSL).

```bash
git clone https://github.com/kaptra-xyz/kaptra.git
cd kaptra
make install                      # builds kaptrad
export PATH=$PATH:$(go env GOPATH)/bin
kaptrad version
```

### Single node

```bash
./scripts/single-node.sh          # data in ~/.kaptra-single, Ctrl+C to stop
kaptrad query emission status     # cap, current supply, reserve, burned
kaptrad query permissions allowed-validators
```

### Local multi-validator network

```bash
./scripts/localnet.sh start 4     # 4 validators on this machine
./scripts/localnet.sh status
./scripts/demo.sh                 # supply cap, fee burn, permissioned validators
./scripts/localnet.sh stop
```

Node *i* serves RPC on port `26657 + 10·i`; logs are in `~/.kaptra-localnet/nodeN/kaptrad.log`.

Other demos (on a running localnet or single node):

| Script | Shows |
|---|---|
| `scripts/agent-demo.sh` | agent budgets: limits, recipient list, revocation |
| `scripts/x402-demo.sh` | x402 facilitator, Node and Python sellers, agent payments |
| `scripts/tokens-demo.sh` | token factory |
| `scripts/launchpad-demo.sh` | launchpad curve, graduation, buyback (needs `GENESIS_HOOK=./scripts/launchpad-genesis.sh`) |
| `scripts/pq-demo.sh` | post-quantum ML-DSA accounts |
| `scripts/ibc-demo.sh` | IBC transfers between two local chains (needs the Go relayer) |

## Examples

```bash
FLAGS="--home ~/.kaptra-localnet/node0 --keyring-backend test --chain-id kaptra-local-1 --gas auto --gas-adjustment 1.5 --gas-prices 0.0025ukptr -y"

# permissioned validators
kaptrad tx permissions allow-validator <address> "Company, license #1" --from council $FLAGS
kaptrad tx permissions revoke-validator <address> --from council $FLAGS

# agent budgets
kaptrad tx agent grant <agent> --daily-limit 100000000ukptr --per-payment-limit 30000000ukptr --from treasury $FLAGS
kaptrad tx agent pay <owner> <recipient> 20000000ukptr --from <agent> $FLAGS
kaptrad tx agent revoke <agent> --from treasury $FLAGS

# token factory
kaptrad tx tokenfactory create coffee "Coffee Coin" COFFEE 6 1000000000000 --max-supply 10000000000000 --from treasury $FLAGS
kaptrad tx tokenfactory freeze-supply factory/<address>/coffee --from treasury $FLAGS
kaptrad query tokenfactory token COFFEE

# exchange
kaptrad tx dex create-pool <denom> 1000000000 ukptr 5000000000 $FLAGS
kaptrad tx dex swap ukptr 10000000 1 <denom> <min-out> $FLAGS
kaptrad tx orderbook place ukptr uusdc buy 0.095 1000000000 $FLAGS
kaptrad query orderbook book ukptr uusdc

# post-quantum account
kaptrad pq keygen alice --home ~/.kaptra-localnet/node0
kaptrad pq sign unsigned.json alice --chain-id kaptra-local-1 --home ~/.kaptra-localnet/node0 > signed.json
```

Parameters (reward schedule, fees, reserved tickers, quote currencies) are
changed only through governance proposals (`kaptrad tx gov submit-proposal`).

### Post-quantum-only mode

```bash
make install PQ_ONLY_HEIGHT=500000   # from this height only ML-DSA accounts can sign; 0 = off
```

All validators must build with the same value, so on a live network it is
enabled by a coordinated upgrade. Validator block signatures (ed25519, CometBFT)
and p2p connections are not post-quantum.

## Repository layout

```
app/                 application wiring, ante handlers, upgrades
cmd/kaptrad/         node and CLI
cmd/kaptra-market/   market data API (REST + WebSocket)
cmd/kaptra-mm/       testnet market maker
x/                   chain modules: permissions, emission, agent, payments,
                     tokenfactory, launchpad, dex, orderbook, gateway, guard, capture
crypto/               ML-DSA-44 and SLH-DSA keys and signatures
proto/kaptra/        protobuf definitions
apps/                browser apps
agents/              agent SDK, MCP servers, skill
payments/            x402 libraries (TypeScript, Python) and seller dashboard
games/               game currency kit (server, Godot, Unity, web)
gateway/             stablecoin gateway service
review/              token review service
web/                 website
deploy/              server scripts
scripts/             local networks, demos, upgrade rehearsals
docs/                design notes and operator guides
```

## Development

```bash
make test                          # Go tests
(cd payments/ts && npm ci && npm test)
(cd agents/ts && npm ci && npm test)
(cd review && npm ci && npm test)
(cd gateway && npm ci && npm test)
(cd payments/python && python3 -m unittest discover -s tests)
make proto-gen                     # after editing proto/ (see scripts/protocgen.sh for the tools)
```

To rename the chain: `app/config.go` (`AppName`, `Bech32Prefix`, `BondDenom`),
`x/emission/types/keys.go` (`DefaultDenom`), `scripts/common.sh` (`DENOM`,
`CHAIN_ID`), the `cmd/kaptrad` binary name and the module path in `go.mod`.

## Security

Keys in the local scripts are test keys stored without a password. Please report
vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE).
