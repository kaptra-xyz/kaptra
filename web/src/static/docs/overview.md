# Kaptra overview

> What Kaptra is (payments for AI agents and game currencies), the rules written into the chain, the KPTR token and the roadmap to mainnet.

Kaptra (ticker KPTR) is a blockchain for payments made by AI agents. An agent holds a key with a budget set by its human owner, pays for APIs and data on its own, and the network refuses any payment over budget. Kaptra also supports indie game developers: a studio issues its own game currency with the supply it needs (not a fixed billion) and lists it on the Kaptra exchange, where players trade it against KPTR. Kaptra is built on Cosmos SDK 0.53 and CometBFT 0.38.

Status (December 2026): early public testnet running (chain ID kaptra-testnet-1, one team validator). The testnet stays open after mainnet as a free sandbox. Mainnet (chain ID kaptra-mainnet-1) is coming soon; the date will be announced at {{s.url}}/networks/.

## Rules enforced by the chain

| Rule | How it works | Status |
|---|---|---|
| Hard cap of 1,000,000,000 KPTR | All coins are created at genesis. No module can mint KPTR (user tokens from tokenfactory are separate denoms); the chain halts if supply ever exceeds the cap. Not changeable by governance. | live |
| Licensed validators | Module `x/permissions` keeps an allowlist. Only listed addresses can create a validator, checked on every path (tx, authz, genesis). Removing an address jails its validator in the same block. | live |
| 50% fee burn | At the start of each block, half of the previous block's fees are burned. | live |
| Rewards from a reserve | Module `x/emission` pays 500M KPTR from a reserve to validators and stakers: 100M in the first 2 years, 20% less every 2 years after. ~89% paid out after 20 years; never more than the reserve. | live |
| Agent smart wallets | On-chain agent budgets (module x/agent) work on the testnet. Delay for large amounts, social recovery and passkeys are next. | budgets live, rest planned |
| x402 and MCP wallet | HTTP 402 payments (module x/payments, public facilitator at https://pay.kaptra.xyz/facilitator) and an MCP wallet in the npm package `kaptra-agent`. Demo: https://pay.kaptra.xyz/agent/, guide: /docs/agents-quickstart.md. | testnet |
| Post-quantum signatures | ML-DSA (FIPS 204) as an option next to secp256k1 works on the testnet; SLH-DSA for recovery keys is planned. | ML-DSA live |
| Private transfers | zk proofs with Halo 2 (no trusted setup). | 2028 |
| 5% stake cap per validator | Limit concentration of voting power. | planned |

There is no mining. Blocks are produced by proof of stake: licensed validators sign blocks in proportion to the KPTR staked with them. Any holder can delegate KPTR to a validator and share in rewards.

## KPTR token

- Uses: transaction fees, validator stake, governance votes. Agent settlement on mainnet is planned in USDC over IBC (issued by Circle on Noble).
- Supply: 1,000,000,000 KPTR. 500,000,000 in the reward reserve; 500,000,000 for ecosystem, team (vested), investors and public distribution, shares published before genesis.
- Base unit: 1 KPTR = 1,000,000 ukptr.

Reward payouts per 2-year period (million KPTR): 100, 80, 64, 51.2, 41, 32.8, 26.2, 21, 16.8, 13.4.

## Roadmap

1. Prototype (December 2026): supply cap, validator allowlist, fee burn on a local network. Done.
2. Public testnet (Q1 2027): 4 validators, explorer, faucet, Keplr and Leap, test USDC over IBC.
3. Agent layer (December 2026, mostly live): Python and TypeScript SDKs (npm, PyPI), MCP wallet, x402 with a public facilitator, agent budgets and ML-DSA work on the testnet; wallet recovery, delays for large transfers and the first external pilots are next.
4. Security and legal (before mainnet): two independent audits, bug bounty, legal opinion on the token.
5. Mainnet (soon, chain ID kaptra-mainnet-1): 30-50 licensed validators, USDC via Noble, Osmosis, Mintscan, Cosmos chain registry.
6. Growth (2028+): zk private transfers, more wallets and exchanges, grants.

## Links

- Website: {{s.url}}/ (also /es/ and /ru/)
- Testnet page: {{s.url}}/network/
- Validator guide: {{s.url}}/docs/validators.md
- Agent payments: {{s.url}}/docs/agents.md
- Source code: {{s.repo}}
