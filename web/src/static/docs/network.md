# Kaptra testnet: parameters and endpoints

> Chain ID, endpoints, gas price, faucet API and wallet setup for the Kaptra testnet.

| Parameter | Value |
|---|---|
| Chain ID | `{{s.chain_id}}` |
| Address prefix | `{{s.bech32_prefix}}` (validators: `{{s.bech32_prefix}}valoper`) |
| Base denom | `{{s.denom}}`, 1 KPTR = 10^{{s.decimals}} {{s.denom}} |
| Minimum gas price | `{{s.gas_price_low}}{{s.denom}}` |
| Key type / coin type | secp256k1 / {{s.slip44}} |
| RPC (CometBFT) | {{s.rpc_url}} |
| REST (LCD) | {{s.rest_url}} |
| Genesis | {{s.genesis_url}} (JSON-RPC response; the genesis is under `.result.genesis`) |
| Explorer | {{s.explorer_url}} |
| Source code | {{s.repo}} |

Status: an early testnet is running since December 2026 with one validator run by the team. External validators join in Q2 2027. Persistent peer: `{{s.peers_or}}`.

## Get test KPTR (faucet)

```
curl -s -X POST {{s.faucet_api_url}} \
  -H 'Content-Type: application/json' \
  -d '{"address":"kptr1..."}'
```

Response: `{"ok": true, "txhash": "...", "amount": "{{s.faucet_amount_u}}{{s.denom}}"}`. One request per address and per IP every {{s.faucet_cooldown_hours}} hours (HTTP 429 with `retry_after_seconds` otherwise). OpenAPI description: {{s.url}}/openapi.json

## Add to Keplr or Leap

Open {{s.url}}/network/ and press "Add to Keplr" or "Add to Leap". Programmatically:

```
const chainInfo = await fetch("{{s.url}}/keplr-chain.json").then(r => r.json());
await window.keplr.experimentalSuggestChain(chainInfo);
await window.keplr.enable(chainInfo.chainId);
```

## Command line

```
kaptrad config set client chain-id {{s.chain_id}}
kaptrad config set client node {{s.rpc_url}}
kaptrad query bank balances kptr1...
kaptrad query emission status            # cap, current supply, reserve, burned
kaptrad query permissions allowed-validators
```

## Useful REST queries

- Total supply: `{{s.rest_url}}/cosmos/bank/v1beta1/supply/by_denom?denom={{s.denom}}`
- Balance: `{{s.rest_url}}/cosmos/bank/v1beta1/balances/kptr1...`
- Bonded validators: `{{s.rest_url}}/cosmos/staking/v1beta1/validators?status=BOND_STATUS_BONDED`
- Transaction: `{{s.rest_url}}/cosmos/tx/v1beta1/txs/TXHASH`
- Latest block: `{{s.rpc_url}}/status`
