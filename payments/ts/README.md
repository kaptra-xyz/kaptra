# kaptra-pay

Payments for AI services over HTTP 402 ([x402](https://www.x402.org/) v2, scheme `exact`) on the [Kaptra](https://kaptra.xyz) network.

- **Sellers:** one middleware turns any endpoint into a paid one. No database, no card processor.
- **Agents:** `wrapFetch` pays the 402 automatically, within limits you set.
- **Facilitator:** checks and settles payments on chain (`npx kaptra-facilitator`).

The protocol fee is 1% and goes to the network treasury. Kaptra is in **testnet** (`kaptra-testnet-1`): test tokens only.

```sh
npm install kaptra-pay
```

## Sell: a paid endpoint (Express, Connect or node:http)

```js
import express from "express";
import { kaptraPaywall } from "kaptra-pay";

const app = express();
app.get("/answer",
  kaptraPaywall({
    payTo: "kptr1...",                 // your address
    price: { kptr: "0.05" },           // or { amount, asset } for any token, e.g. USDC
    facilitator: "http://127.0.0.1:4020",
    webhook: { url: "https://you.example/hook", secret: "whsec_..." }, // optional
  }),
  (req, res) => res.json({ answer: 42, paidBy: req.kaptraPayment?.payer }),
);
app.listen(3000);
```

An unpaid request gets `402` with the price. A paid one is settled on chain before your handler runs, and the response carries `PAYMENT-RESPONSE`. Webhooks are signed: check them with `verifyWebhook(secret, header, body)`.

## Pay: an agent that buys API calls

```js
import { KaptraPayer, wrapFetch } from "kaptra-pay";

const payer = await KaptraPayer.connect({ rpc: "https://rpc.kaptra.xyz", mnemonic: process.env.MNEMONIC });
const paidFetch = wrapFetch(fetch, payer, {
  maxAmount: { ukptr: "100000" },      // never pay more than 0.1 KPTR per call
});
const res = await paidFetch("https://api.example.com/answer");
```

An agent key can also spend from its owner's budget with on-chain limits (`owner` option, see the `x/agent` module). Test tokens: [kaptra.xyz faucet](https://kaptra.xyz/network/).

## Run a facilitator

```sh
KAPTRA_RPC=https://rpc.kaptra.xyz PORT=4020 KAPTRA_CLAIMS_DIR=/var/lib/kaptra-facilitator npx kaptra-facilitator
```

The facilitator checks the signature, key, sequence and gas itself (a node
skips signatures when it simulates), then simulates the transaction.

**Each payment is served once.** The chain refuses a second payment of the same
invoice, but one signed payment sent to two servers at once would otherwise be
settled twice. Before broadcasting, the facilitator claims the invoice in
`KAPTRA_CLAIMS_DIR`, and only that settlement gets success. Every facilitator
instance that settles for the same merchant must share this folder (one host),
and a merchant must not switch between facilitators that don't share it. The
paywall sends a fresh `extra.settlementId` with every request; a retry of the
same request reuses it and gets the same outcome. Set
`KAPTRA_REQUIRE_SETTLEMENT_ID=1` to refuse settle requests without one.

## Links

- Network, wallets and faucet: https://kaptra.xyz
- Python version for FastAPI/Starlette: `pip install kaptra-pay`
- MCP wallet for AI agents: `npm install kaptra-agent`

Apache-2.0 · Pinnacle Dynamics
