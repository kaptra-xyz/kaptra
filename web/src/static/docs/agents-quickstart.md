# AI agents on Kaptra: quickstart (testnet)

> Sell an API for KPTR over x402, give an AI agent an on-chain budget and let it pay: public facilitator, MCP wallet, code to copy.

Everything below runs against the public testnet `kaptra-testnet-1`. Test KPTR have no value; get them from the faucet.

| What | Where |
|---|---|
| RPC | `https://rpc.kaptra.xyz` |
| REST | `https://api.kaptra.xyz` |
| x402 facilitator | `https://pay.kaptra.xyz/facilitator` (`/supported`, `/verify`, `/settle`) |
| Paid demo API (0.01 KPTR) | `https://pay.kaptra.xyz/demo/api/report` |
| Live demo page | `https://pay.kaptra.xyz/agent/` |
| Seller dashboard | `https://pay.kaptra.xyz/` |
| Faucet (110 KPTR / day: enough for the token fee, 100 KPTR while KPTR has no market price, plus gas) | `POST https://kaptra.xyz/api/faucet {"address":"kptr1..."}` |
| Explorer | `https://block.kaptra.xyz` |

Network id for x402: `cosmos:kaptra-testnet-1`, scheme `exact`, asset `ukptr` (1 KPTR = 1,000,000 ukptr). The protocol fee is 1% and goes to the network treasury.

## 1. See a 402

```sh
curl -i https://pay.kaptra.xyz/demo/api/report
```

The answer is `402 Payment Required` with a `PAYMENT-REQUIRED` header (base64 JSON) and the same JSON in the body: price, `payTo`, `extra.invoiceId`, `extra.validUntil`.

## 2. Sell: put a price on your API

Node (Express, Connect or plain `node:http`):

```js
import express from "express";
import { kaptraPaywall } from "kaptra-pay/server";

const app = express();
app.get("/answer", kaptraPaywall({
  payTo: "kptr1...your address",
  price: { kptr: "0.05" },
  facilitator: "https://pay.kaptra.xyz/facilitator",
  description: "One answer",
}), (req, res) => res.json({ answer: 42, paidBy: req.kaptraPayment.payer }));
app.listen(3000);
```

Python (FastAPI / Starlette / any ASGI):

```python
from kaptra_pay import KaptraPaywall, Price
app.add_middleware(KaptraPaywall, pay_to="kptr1...",
                   facilitator="https://pay.kaptra.xyz/facilitator",
                   routes={"/answer": Price.kptr("0.05")})
```

Money arrives on your address in the same block. Watch payments on `https://pay.kaptra.xyz/` (enter your address).

## 3. Pay: give an agent a budget

The agent's key holds no money. The owner writes a budget on chain (module `x/agent`): limit per payment, limit per day, allowed recipients, expiry. The chain refuses anything outside it, so a stolen agent key loses at most one day's limit, and the owner revokes it with one transaction.

```sh
npm i kaptra-agent kaptra-pay
```

```js
// quickstart.mjs: node quickstart.mjs
import { KaptraOwner, KaptraAgent, newAgentMnemonic } from "kaptra-agent";
import { KaptraPayer, wrapFetch } from "kaptra-pay/client";

const rpc = "https://rpc.kaptra.xyz";
const owner = await newAgentMnemonic();   // a fresh key for the owner too (test only: keep real words offline)
const agent = await newAgentMnemonic();
console.log("owner", owner.address, "\nagent", agent.address);

// test coins for the owner
await fetch("https://kaptra.xyz/api/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: owner.address }) });
await new Promise((ok) => setTimeout(ok, 8000));

// the owner gives the agent 1 KPTR a day, at most 0.05 per payment, and pays its gas
const o = await KaptraOwner.connect({ rpc, mnemonic: owner.mnemonic });
await o.grantAgent(agent.address, { perPaymentKptr: "0.05", dailyKptr: "1", feeAllowanceKptr: "1" });

// the agent buys from any x402 API on Kaptra, paying at most 0.05 KPTR per request
const payer = await KaptraPayer.connect({ rpc, mnemonic: agent.mnemonic, owner: owner.address });
const fetchPaid = wrapFetch(fetch, payer, { maxAmount: { ukptr: "50000" } });
const res = await fetchPaid("https://pay.kaptra.xyz/demo/api/report");
console.log(res.status, await res.json());
```

## 4. MCP wallet (Claude Desktop, Claude Code, other MCP clients)

Save the agent's words to a file, then add to the client's MCP config:

```json
{ "mcpServers": { "kaptra": {
  "command": "npx", "args": ["-y", "kaptra-agent"],
  "env": { "KAPTRA_RPC": "https://rpc.kaptra.xyz",
           "KAPTRA_AGENT_MNEMONIC_FILE": "/path/to/agent-words.txt",
           "KAPTRA_X402_MAX_KPTR": "0.1" } } } }
```

Tools: `kaptra_wallet_info` (limits and what is left today), `kaptra_check_payment`, `kaptra_pay`, `kaptra_fetch_paid` (fetches a URL and pays its 402 within the limits), `kaptra_balance`, `kaptra_tx`. Ask the model: "Fetch https://pay.kaptra.xyz/demo/api/report and pay if needed."

The same wallet can issue tokens: `kaptra_token_review`, `kaptra_create_token`, `kaptra_launch_token`. See [AI agents issue tokens](/docs/agent-tokens.md).

## 5. Run your own facilitator

Anyone can. The fee is taken on chain either way.

```sh
KAPTRA_RPC=https://rpc.kaptra.xyz npx -p kaptra-pay kaptra-facilitator   # listens on 127.0.0.1:4020
```

## Pilot checklist for a service

1. An address for receiving (Keplr, or `newAgentMnemonic()`), test KPTR from the faucet.
2. The paywall on one endpoint, facilitator `https://pay.kaptra.xyz/facilitator`.
3. A test payment from the quickstart script or the MCP wallet; the payment shows on `https://pay.kaptra.xyz/`.
4. Optional: a webhook (`webhook: { url, secret }`, header `Kaptra-Signature: t=...,v1=...`, check with `verifyWebhook`).
