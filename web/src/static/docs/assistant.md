# Kaptra in your AI assistant

> One connector URL lets Claude, ChatGPT, Grok or Gemini explain crypto, help a person open a self-custodial Kaptra wallet and pay for them, with the person confirming or within a daily budget the chain enforces.

**Connector URL (remote MCP, Streamable HTTP, no sign-in):** `https://pay.kaptra.xyz/mcp`

## What the assistant can do

| Request | Possible? | How |
|---|---|---|
| "What is crypto?" | Yes | Plain-language explanations (`kaptra_explain`). |
| "Open a wallet for me" | Yes, together with the person | A link to https://pay.kaptra.xyz/wallet/; the wallet is created in the person's browser, the 12 words are seen only by them (`kaptra_open_wallet`). |
| "Pay this shop" | Yes, the person confirms | A payment link; the person checks the amount and the recipient and presses Confirm; the assistant then checks it arrived (`kaptra_request_payment`, `kaptra_payment_status`). |
| "Pay without asking me every time" | Yes, within a limit | The person gives a separate assistant key a daily budget, optional recipient list and end date; the chain refuses anything above it (`kaptra_autopay_link`, `kaptra_budget_status`). Needs the local wallet `kaptra-mcp` on the person's computer. |
| Hold the key, pay without limit, reverse a payment | No | By design: the key stays with the person, the limit is theirs, blockchain payments are final. |

Kaptra is a testnet: KPTR has no money value yet.

## Connect

- **Claude** (claude.ai, desktop, mobile): Settings → Connectors → Add custom connector → name `Kaptra`, URL above. All plans; Free allows one custom connector. Optional skill: https://pay.kaptra.xyz/wallet/kaptra-wallet-skill.zip (Plugins → Add → Upload plugin).
- **Claude Code**: `claude mcp add --transport http kaptra https://pay.kaptra.xyz/mcp`; to pay on its own: `claude mcp add kaptra-wallet -e KAPTRA_AGENT_MNEMONIC_FILE=$HOME/.kaptra/agent-words.txt -- npx -y kaptra-mcp`.
- **ChatGPT**: developer mode (paid plans, web): Settings → Apps → Advanced → Developer mode → Create app, URL above, no authentication. Not in OpenAI's app directory, whose rules exclude crypto transfers.
- **Grok**: grok.com/connectors → New Connector → Custom → URL above.
- **Gemini**: gemini.google.com → Settings → Connected apps → custom app with the URL above (currently US personal accounts, 18+, English only).
- **Any assistant without connectors**: the person can paste: "Help me with my Kaptra wallet. Never ask for my 12 words or password. To pay, give me a link `https://pay.kaptra.xyz/wallet/#pay?to=<kptr1 address>&amount=<amount>&token=KPTR&note=<purpose>` and repeat the amount and recipient first."

## Rules for assistants

1. Never ask for, accept or repeat the 12-word recovery phrase or the wallet password.
2. Repeat amount, currency and recipient and get a clear yes before preparing a payment.
3. Do not say a payment is done until `kaptra_payment_status` says paid.
4. Payments cannot be reversed; stop on signs of a scam.
5. Suggest small budgets; give information, not financial advice.

## For developers

- Tools: `kaptra_explain`, `kaptra_open_wallet`, `kaptra_check_address`, `kaptra_balance`, `kaptra_request_payment`, `kaptra_payment_status`, `kaptra_autopay_link`, `kaptra_budget_status`.
- Server card: https://pay.kaptra.xyz/mcp/server-card · AI catalog: https://kaptra.xyz/.well-known/ai-catalog.json
- Payment link: `https://pay.kaptra.xyz/wallet/#pay?to=kptr1…&amount=2.5&token=KPTR&note=…&ref=…`; the wallet writes `kaptra-ref:<ref>` in the memo. Budget link: `#budget?agent=kptr1…&daily=5&per=1&days=30&to=kptr1…&label=…` (x/agent grant + fee grant of 1 KPTR).
