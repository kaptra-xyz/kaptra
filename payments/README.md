# Kaptra Pay: paying AI services over HTTP 402 (x402)

An AI service or API puts a paywall in front of a paid request. The agent gets
**402 Payment Required** with a price, pays in KPTR (or USDC over IBC) and
repeats the request. The money goes straight to the seller's address; **1% is
kept by the network for the community pool**. Compatible with the open
[x402 v2](https://github.com/x402-foundation/x402) standard: the same
`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE` headers and the same
facilitator methods `/verify`, `/settle`, `/supported`.

```
agent ──GET /answer──────────────▶ seller API ── 402 + price, invoice id
agent ──GET /answer + signature──▶ seller API ──/settle──▶ facilitator ──▶ Kaptra chain
                                                                  │ x/payments: 99% to seller,
agent ◀── 200 + answer + receipt ── seller API ◀── tx hash ───────┘ 1% to community pool, receipt
```

## Components

| Part | Where | What it does |
|---|---|---|
| Chain module `x/payments` | `x/payments`, `proto/kaptra/payments` | Pays an invoice (`MsgPayInvoice`) or lets an agent pay from its owner's budget (`MsgAgentPayInvoice`, through `x/agent` limits). The fee `fee_bps` (default 100 = 1%, max 10%, set by governance) goes to the community pool. Seller + invoice id is unique: an invoice cannot be paid twice. Stores receipts and per-seller totals. |
| `kaptra-pay` library | `payments/ts` | Facilitator (`kaptra-facilitator`), Node middleware (`kaptraPaywall`, Express and `node:http`), paying `fetch` for agents (`wrapFetch`), webhook signing and verification. |
| Python | `payments/python` | ASGI middleware `KaptraPaywall` for FastAPI/Starlette and `verify_webhook`. No third-party dependencies; talks to the facilitator over HTTP. |
| MCP wallet | `agents/ts` | Tool `kaptra_fetch_paid`: the agent opens a URL and, on 402, pays from the owner's budget (up to `max_kptr`) and gets the response. |
| Seller dashboard | `payments/dashboard/index.html` | Static page: payment count, revenue, fees, recent payments, integration snippet. |

## The `exact` scheme on Cosmos

- `network`: `cosmos:<chain-id>` (CAIP-2), e.g. `cosmos:kaptra-local-1`.
- `asset`: bank denom, `ukptr` or `ibc/…` for USDC; `amount` in base units.
- `extra`: `{ invoiceId, validUntil }`. The invoice id is random (128 bits),
  `validUntil` = now + `maxTimeoutSeconds`.
- `payload`: `{ transaction: <base64 TxRaw> }`: a signed, unbroadcast transaction
  with exactly one payment message (the same approach as x402 on Solana).
- The facilitator checks the transaction against the requirements (seller,
  amount, asset, invoice, deadline), runs `Simulate` (signature, balance, agent
  budget, replay) and, for `/settle`, broadcasts it and waits for a block. The
  seller's server stores nothing.
- Standard error codes (`insufficient_funds`, `invalid_transaction_state` for a
  replay, etc.) plus `invalid_exact_cosmos_payload_*` for mismatches.

The fee is taken by the chain itself, so it is the same for any facilitator,
including one the seller runs.

## Quick check

```bash
make install && ./scripts/localnet.sh start 2
pip install uvicorn            # optional: adds the Python seller to the demo
./scripts/x402-demo.sh
```

The demo starts a facilitator (:4020), a Node seller (:4021) and a Python seller
(:4031) and checks: 402 with a price; a buyer paying from its own account (the
seller gets 99%); a replayed payment is refused; paying above the limit is
refused; an agent with an empty key pays from its owner's budget (gas through a
fee grant); paying above the daily budget is refused; receipts, seller totals
and signed webhooks.

Seller dashboard: serve `payments/dashboard/` (e.g. `python3 -m http.server`),
enter the seller address and the facilitator URL.

## Seller: Node

```ts
import express from "express";
import { kaptraPaywall } from "kaptra-pay/server";

const app = express();
app.get("/answer", kaptraPaywall({
  payTo: "kptr1…",                       // your address
  price: { kptr: "0.05" },               // or { amount: "50000", asset: "ibc/…USDC" }
  facilitator: "http://127.0.0.1:4020",
  webhook: { url: "https://you.example/hook", secret: process.env.KAPTRA_WEBHOOK_SECRET! },
}), (req, res) => res.json({ answer: 42, paidBy: (req as any).kaptraPayment.payer }));
```

The price can be a function of the request (`price: (req) => …`); `onPaid` hooks your own logic.

## Seller: Python

```python
from fastapi import FastAPI
from kaptra_pay import KaptraPaywall, Price

app = FastAPI()
app.add_middleware(KaptraPaywall, pay_to="kptr1…", facilitator="http://127.0.0.1:4020",
                   routes={"/answer": Price.kptr("0.05")})
```

## Webhooks

After a payment the middleware sends `POST` with
`{"type":"invoice.paid","created":…,"data":{invoiceId,payer,amount,asset,transaction,network,resource}}`
and the header `Kaptra-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.
Verify with `verifyWebhook(secret, header, rawBody)` in Node or `verify_webhook(...)`
in Python. Three attempts, 1, 2 and 4 seconds apart.

## Agent

```ts
import { KaptraPayer, wrapFetch } from "kaptra-pay/client";
const payer = await KaptraPayer.connect({ rpc, mnemonic, owner: "kptr1…owner" }); // omit owner to pay from your own account
const fetchPaid = wrapFetch(fetch, payer, { maxAmount: { ukptr: "1000000" } });   // at most 1 KPTR
const res = await fetchPaid("https://api.example.com/answer");
```

Through the MCP wallet: the `kaptra_fetch_paid` tool (default limit 1 KPTR per
request, `KAPTRA_X402_MAX_KPTR` changes it).

## CLI

```bash
kaptrad query payments params                       # current fee
kaptrad tx payments pay <seller> <invoice> 500000ukptr --from <key> …
kaptrad tx payments agent-pay <owner> <seller> <invoice> 500000ukptr --from <agent key> --fee-granter <owner> …
kaptrad query payments payment <seller> <invoice>   # receipt
kaptrad query payments merchant-stats <seller>
```

## Limitations

- A signed transaction is bound to the account sequence: if the agent sends
  another transaction in parallel, the payment must be signed again.
- The dashboard's payment list comes from the node's transaction index
  (`tx_index`); on a node with indexing off it is empty. Totals and receipts are
  always stored on chain.
