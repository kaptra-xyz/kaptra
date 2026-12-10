# Kaptra in your AI assistant: explain crypto, open a wallet, pay

An AI assistant (Claude, ChatGPT, Grok, Gemini) can explain what crypto is, help
a person open a Kaptra wallet and pay on their behalf. The wallet key always
stays with the person.

## What the assistant can and cannot do

| Request | Allowed? | How it works |
|---|---|---|
| "What is crypto?" | Yes | Explains in plain words. |
| "Open a wallet for me" | Yes, together with you | Gives the link https://pay.kaptra.xyz/wallet/. The wallet is created in your browser; only you see the 12 words. Neither the assistant nor Kaptra sees them. |
| "Pay this shop" | Yes, with your confirmation | The assistant prepares a payment link. You open it, check amount and recipient and press Confirm. The assistant then checks that the payment arrived. |
| "Pay by yourself, don't ask every time" | Yes, within a limit | You give the assistant a budget once, e.g. 5 KPTR a day, only to listed shops, for 30 days. The limit is enforced by the chain. One click turns it off. Needs the Kaptra wallet on your computer (Claude Desktop, Claude Code, Cursor, etc.). |
| Keep your 12 words, pay without a limit, reverse a payment | No | By design: the key is yours, you set the limit, and an on-chain payment cannot be reversed. |

Kaptra currently runs as a test network and KPTR has no value. The wallet's
"Get test coins" button hands out test coins.

## Connecting

Every client uses the same connector URL: **`https://pay.kaptra.xyz/mcp`**. It
has no sign-in: it holds no keys and moves no money.

### Claude (claude.ai, desktop and mobile apps)
1. **Settings → Connectors → Add custom connector**.
2. Name `Kaptra`, URL `https://pay.kaptra.xyz/mcp`.
3. Optional: upload the skill https://pay.kaptra.xyz/wallet/kaptra-wallet-skill.zip
   (**Customize → Skills → + → Upload a skill**). With it the assistant explains
   more simply and follows the safety rules more strictly.
4. In a new chat enable the Kaptra connector and ask: "What is crypto? Help me open a Kaptra wallet."

Works on every plan; the free plan allows one custom connector.

### Claude Code and Claude Desktop: paying by itself within a budget
For the assistant to pay by itself, run the Kaptra wallet on your computer. It
creates a separate assistant key that holds no money.

Claude Code:
```bash
claude mcp add kaptra-wallet -e KAPTRA_AGENT_MNEMONIC_FILE=$HOME/.kaptra/agent-words.txt -- npx -y kaptra-mcp
claude mcp add --transport http kaptra https://pay.kaptra.xyz/mcp
```
Claude Desktop, `claude_desktop_config.json`:
```json
{ "mcpServers": { "kaptra-wallet": { "command": "npx", "args": ["-y", "kaptra-mcp"],
  "env": { "KAPTRA_AGENT_MNEMONIC_FILE": "/Users/you/.kaptra/agent-words.txt" } } } }
```
Then ask the assistant for a budget link, open it in the wallet, check the
limits and confirm. The skill also works in Claude Code: put the `kaptra-wallet`
folder into `~/.claude/skills/`.

### ChatGPT
1. Custom connectors work only in **developer mode**, on paid plans, on the web.
   Enable it: **Settings → Apps → Advanced → Developer mode**.
2. **Create app**: name `Kaptra`, URL `https://pay.kaptra.xyz/mcp`, no authentication.
3. Pick Kaptra from the "+" menu in a chat.

OpenAI's directory rules do not allow apps that transfer crypto, so Kaptra is
not listed there; in developer mode the connector works for yourself.

### Grok
1. **grok.com/connectors → New Connector → Custom**.
2. URL `https://pay.kaptra.xyz/mcp`, no authentication.

### Gemini
1. **gemini.google.com → Settings → Connected apps**, add an app with the URL `https://pay.kaptra.xyz/mcp`.
2. Google currently allows this only for personal US accounts, 18+, in English.

### Any other assistant
Add to its instructions:
> You help me with my Kaptra wallet. Never ask for my 12 words or password. My wallet: https://pay.kaptra.xyz/wallet/. To let me pay, give a link like `https://pay.kaptra.xyz/wallet/#pay?to=<kptr1 address>&amount=<amount>&token=KPTR&note=<purpose>` and repeat the amount and recipient first.

## Safety
- The 12 words only on paper. Never give them to anyone, including an assistant or "Kaptra support".
- Check the start and end of the recipient address before Confirm.
- Give an assistant a small budget, ideally with a recipient list and an end date.
- Budgets are listed and revoked in the wallet under "AI assistants with a budget".

## For developers
- Connector: `agents/ts/src/assistant.ts` (stateless MCP over HTTP, no keys). Tools:
  `kaptra_explain`, `kaptra_open_wallet`, `kaptra_check_address`, `kaptra_balance`,
  `kaptra_request_payment`, `kaptra_payment_status`, `kaptra_autopay_link`, `kaptra_budget_status`.
- Wallet: `apps/wallet` (core `agents/ts/src/wallet-core.ts`, build `npm run wallet`).
  The words are encrypted with the password (PBKDF2-SHA256 600,000 + AES-GCM) and
  stay in the browser. A request travels in the URL fragment (`#…`) and never reaches a server.
- A payment is matched by the code in its memo: `kaptra-ref:<code>`.
- Skill: `agents/skill/kaptra-wallet`.
- Test: `./scripts/single-node.sh`, then `node agents/ts/e2e/assistant.mjs`.
- Deploy: `bash deploy/server-assistant.sh install <domain>` on the first server. No chain change.
