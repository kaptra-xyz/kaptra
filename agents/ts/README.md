# Kaptra for AI agents: library and MCP wallet

The agent key holds no money. The owner gives it an on-chain budget (module
`x/agent`): a per-payment limit, a daily limit, a recipient list and an expiry.
The agent pays from the owner's funds only within those limits, and the owner
pays its gas through a fee grant. A stolen agent key is worth at most one day's
limit, and the owner revokes it with one transaction.

## MCP wallet

Works with any MCP client (Claude Desktop, Claude Code, Cursor and others).

```bash
cd agents/ts && npm ci && npm run build
```

Example `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "kaptra": {
      "command": "node",
      "args": ["/path/to/kaptra/agents/ts/dist/mcp.js"],
      "env": {
        "KAPTRA_RPC": "http://127.0.0.1:26657",
        "KAPTRA_AGENT_MNEMONIC_FILE": "/path/to/agent-words.txt",
        "KAPTRA_MAX_PAYMENT_KPTR": "10"
      }
    }
  }
}
```

| Variable | Meaning |
|---|---|
| `KAPTRA_NETWORK` | `testnet` (default) or `mainnet`: real dollars (KUSDT, KUSDC). Without an owner's grant the agent pays x402 services from its own address and needs no KPTR; the limits are then kept by this server |
| `KAPTRA_MAX_PAYMENT_USD`, `KAPTRA_DAILY_USD` | dollar limits per payment (0.1) and per 24 hours (1) |
| `KAPTRA_CONFIRM` | when the person confirms a payment: `auto` (default: above the two amounts below), `always`, or `off` for agents that work alone |
| `KAPTRA_CONFIRM_ABOVE_USD`, `KAPTRA_CONFIRM_ABOVE_KPTR` | `auto` asks above these amounts: 0.1 dollars, 1 KPTR. Payments without a question stop at ten times the amount in 24 hours |
| `KAPTRA_RPC` | node URL (default: the public node of the network) |
| `KAPTRA_AGENT_MNEMONIC` or `KAPTRA_AGENT_MNEMONIC_FILE` | the agent key's words |
| `KAPTRA_OWNER` | owner address (default: the first account that granted a budget) |
| `KAPTRA_MAX_PAYMENT_KPTR` | an extra per-payment cap inside the wallet |
| `KAPTRA_MAX_TOKENS_PER_DAY` | how many tokens the agent may issue per 24 hours (default 1) |
| `KAPTRA_REVIEW_URL` | token review service (default https://tokens.kaptra.xyz) |

### The person's yes

A web page or a service can talk a model into paying. So the wallet asks the
person itself about larger payments, token fees included: the program that runs
the assistant shows the amount, the recipient and the purpose (MCP
elicitation), and the model can not answer for the person. Without a yes within
45 seconds nothing is paid.

- **An assistant you talk to**: leave the settings as they are.
- **An agent that works alone** (a server, a schedule): nobody is there to
  answer, so payments above the amounts are refused. Raise them to what the
  agent may spend by itself, or set `KAPTRA_CONFIRM=off`; the owner's limits
  still apply.
- **A program that can not show questions**: the wallet refuses and, on the
  test network, gives a link to make the payment in the browser wallet.

This guards the wallet's tools. An agent that can read files or run commands on
the same computer can reach the key itself, so the on-chain budget stays the
real limit: give the key only what you are ready to lose.

Tools:

- `kaptra_wallet_info`: address, owner, limits, what is left today.
- `kaptra_check_payment`: checks a payment without sending it.
- `kaptra_pay`: pays a recipient in KPTR and returns the transaction hash.
- `kaptra_balance`: balance.
- `kaptra_tx`: transaction status.

Token issuance by the agent itself:

- `kaptra_token_fees`: issuance cost ($10 in the token factory, paid in KPTR at the market rate; USDC on the launchpad), balance, owner budget, tokens left today.
- `kaptra_token_review`: submits a review application (rules + AI) marked "Made by AI" and waits for the decision. A website is optional for agents; a description is required.
- `kaptra_token_review_status`: application status by ticker.
- `kaptra_create_token`: issues a token in the token factory. Refused without an approved application.
- `kaptra_launch_token`: launches on the launchpad (bonding curve, then the exchange).
- `kaptra_launch_and_list`: the whole birth of a token in one transaction: money from the owner's budget, launch fee, launch, first buy, orders on the exchange. Other bots can trade it from the same block. In code: `KaptraAgent.launchAndList()`.
- `kaptra_trade_token`: buys or sells against other bots' orders or on the curve, whichever is cheaper. In code: `KaptraAgent.tradeToken()`.
- `kaptra_token_market`, `kaptra_cancel_orders`: a token's orders and price; takes this agent's orders back.
- `kaptra_my_tokens`: the agent's tokens and their flags.

The agent pays the fee from its own address; if that is short and there is an
owner, it takes the fee from the owner's budget in the same transaction (`MsgPay`
to itself, then the issuance). For this the owner's grant must have an empty
recipient list or include the agent's own address, and the launchpad needs a
daily USDC limit (`otherLimits`). The token count limit `KAPTRA_MAX_TOKENS_PER_DAY`
is counted on chain over 24 hours. Agent name for applications: `KAPTRA_AGENT_NAME`.

## Library (TypeScript)

```ts
import { KaptraOwner, KaptraAgent, newAgentMnemonic } from "kaptra-agent";

const agentKey = await newAgentMnemonic();                       // give to the agent
const owner = await KaptraOwner.connect({ rpc, mnemonic: ownerWords });
await owner.grantAgent(agentKey.address, {
  perPaymentKptr: "30", dailyKptr: "100", recipients: [shop],
  expiresAt: Math.floor(Date.now() / 1000) + 86400, feeAllowanceKptr: "1",
});

const agent = await KaptraAgent.connect({ rpc, mnemonic: agentKey.mnemonic });
await agent.pay({ owner: owner.address, recipient: shop, ukptr: "25000000", reference: "order-1" });
await owner.revokeAgent(agentKey.address);
```

## Tests

```bash
npm test                                  # unit tests
./scripts/localnet.sh start 2             # from the repository root
node agents/ts/e2e/localnet.mjs           # library + MCP wallet on a live network
GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh   # network with test USDC
node agents/ts/e2e/tokens.mjs             # agent: review, issuance, launchpad, limits, catalog
```

## Connector for chat assistants (Claude, ChatGPT, Grok, Gemini)

`dist/assistant.js` (command `kaptra-assistant-mcp`) is a remote, stateless MCP
server over HTTP with no keys. It explains crypto in plain words, links to the
browser wallet (`apps/wallet`), prepares payment links that the person confirms
and checks that the payment arrived. Server install:
`bash deploy/server-assistant.sh install <domain>`; public connector URL
`https://pay.kaptra.xyz/mcp`. Guide: `docs/ai-assistants.md`; skill:
`agents/skill/kaptra-wallet`.

If `KAPTRA_AGENT_MNEMONIC_FILE` points to a file that does not exist yet,
`kaptra-mcp` creates the assistant key there (mode 600), and `kaptra_wallet_info`
returns the link where the person grants it a budget.

Test: `./scripts/single-node.sh`, then `node agents/ts/e2e/assistant.mjs`.
