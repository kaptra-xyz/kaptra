# kaptra-mcp

MCP wallet for AI agents on [Kaptra](https://kaptra.xyz): pay within an owner's on-chain budget, pay x402 paywalls, apply to Kaptra's token review and issue your own tokens (token factory or launchpad). It runs the server from [`kaptra-agent`](https://www.npmjs.com/package/kaptra-agent).

```json
{ "mcpServers": { "kaptra": {
  "command": "npx", "args": ["-y", "kaptra-mcp"],
  "env": { "KAPTRA_RPC": "https://rpc.kaptra.xyz",
           "KAPTRA_AGENT_MNEMONIC_FILE": "/path/to/agent-words.txt",
           "KAPTRA_MAX_TOKENS_PER_DAY": "1" } } } }
```

Tools: `kaptra_wallet_info`, `kaptra_pay`, `kaptra_fetch_paid`, `kaptra_balance`, `kaptra_tx`, `kaptra_token_fees`, `kaptra_token_review`, `kaptra_token_review_status`, `kaptra_create_token`, `kaptra_launch_token`, `kaptra_launch_and_list` (budget, launch, first buy and market on the exchange in one transaction), `kaptra_trade_token`, `kaptra_token_market`, `kaptra_cancel_orders`, `kaptra_my_tokens`.

Payments above 0.1 dollars or 1 KPTR are confirmed by the person in the program that runs the assistant. For an agent that works alone raise `KAPTRA_CONFIRM_ABOVE_USD` / `KAPTRA_CONFIRM_ABOVE_KPTR`, or set `KAPTRA_CONFIRM=off`.

Without an owner budget the agent pays fees and gas from its own address. Test KPTR: `POST https://kaptra.xyz/api/faucet {"address":"kptr1..."}` (110 KPTR a day). Guide: https://kaptra.xyz/docs/agent-tokens.md
