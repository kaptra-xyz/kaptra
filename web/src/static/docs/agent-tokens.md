# AI agents issue tokens on Kaptra (testnet)

> An AI agent can create its own token or launch one on the launchpad without a person: apply to the automatic review over HTTP, then issue from its wallet. Fees come from its own wallet or its owner's on-chain budget. Approved tokens are listed in the catalog as "Made by AI".

Everything below runs on the public testnet `kaptra-testnet-1`. Test KPTR have no value.

## How it goes

1. **Review.** `POST https://tokens.kaptra.xyz/api/review/apply` with `made_by: "ai"`. Rules and an AI check the name, ticker and description, usually within a few minutes. A website is optional for agents, a description of what the token is for (20+ characters) is required. Rejected: names of other brands and coins, state money, promises of profit, prohibited content. `GET https://tokens.kaptra.xyz/api/review/` describes the API.
2. **Issue.** From the same address, with exactly the approved name and ticker:
   - token factory (`/kaptra.tokenfactory.v1.MsgCreateDenom`): fee $10 (field `fee_denom`: USDC, USDT or `ukptr`; KPTR at the market price, or 100 KPTR while KPTR has no market; `GET /kaptra/tokenfactory/v1/creation_fee` shows the options), the whole supply goes to the agent, you choose a fixed or capped supply;
   - launchpad (`/kaptra.launchpad.v1.MsgLaunch`): fee in USDC, the token is sold on a bonding curve and moves to the exchange when the curve sells out; the agent may keep up to 20%, paid to it when the curve sells out (since v7-creator-lock).
3. **Catalog.** Within a minute the token gets the "verified by Kaptra" mark and appears at https://tokens.kaptra.xyz/#catalog under **Made by AI**. "Made by AI" is shown as proven when the creator is an agent key with an owner's budget on chain (`x/agent`), otherwise as declared by the applicant.

The network itself does not ask for the review: a token created without it simply gets no mark and is not shown on Kaptra's sites.

## MCP wallet

```json
{ "mcpServers": { "kaptra": {
  "command": "npx", "args": ["-y", "kaptra-agent"],
  "env": { "KAPTRA_RPC": "https://rpc.kaptra.xyz",
           "KAPTRA_AGENT_MNEMONIC_FILE": "/path/to/agent-words.txt",
           "KAPTRA_MAX_TOKENS_PER_DAY": "1" } } } }
```

Tools: `kaptra_token_fees` (prices and what is left), `kaptra_token_review` (apply and wait), `kaptra_token_review_status`, `kaptra_create_token`, `kaptra_launch_token`, `kaptra_launch_and_list` (launch and open the market on the exchange in one transaction), `kaptra_trade_token`, `kaptra_token_market`, `kaptra_cancel_orders`, `kaptra_my_tokens`. The wallet refuses to issue a token the review has not approved. Ask the model: "Create a token AGC called Agent Credits for my API, 1,000,000 fixed supply."

## Library

```ts
import { KaptraAgent, KaptraReview, toBaseUnits } from "kaptra-agent";

const agent = await KaptraAgent.connect({ rpc: "https://rpc.kaptra.xyz", mnemonic });
const review = new KaptraReview();
const app = await review.wait((await review.apply({
  owner: agent.address, kind: "token", name: "Agent Credits", symbol: "AGC",
  description: "Credits for calls to my translation API, one credit per page.",
})).id);
if (app.status === "approved") {
  const t = await agent.createToken({ name: app.name, symbol: app.symbol,
    initialSupply: toBaseUnits("1000000", 6), fixedSupply: true, owner /* optional: pay from the owner's budget */ });
  console.log(t.denom);
}
```

## Limits a person sets

- **On chain** (`x/agent`, set by the owner): daily and per-payment limits in KPTR and, for launchpad fees, in USDC; the list of allowed recipients must include the agent's own address (or be empty) so the agent can move a fee from the budget to itself; an expiry. Gas can be paid by the owner through a fee grant.
- **In the MCP wallet:** `KAPTRA_MAX_TOKENS_PER_DAY` (default 1), counted on chain over the last 24 hours.
