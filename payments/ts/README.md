# kaptra-pay

Payments for AI services over HTTP 402 ([x402](https://www.x402.org/) v2, scheme `exact`) on the [Kaptra](https://kaptra.xyz) network.

- **Sellers:** one middleware turns any endpoint into a paid one. No database, no card processor.
- **Agents:** `wrapFetch` pays the 402 automatically, within limits you set.
- **Facilitator:** checks and settles payments on chain (`npx kaptra-facilitator`).

The protocol fee is 1% and goes to the network treasury. It works on the main network (`kaptra-mainnet-1`, real dollars) and on the testnet (`kaptra-testnet-1`, test tokens).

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

An unpaid request gets `402` with the price. With a payment:

1. the payment is checked, nothing is charged;
2. your handler runs and its answer is held back;
3. an error (status 400 and up, or an exception) goes out **uncharged**, with `errorReason: "not_charged"` in `PAYMENT-RESPONSE`;
4. a good answer is settled on chain and only then sent, with the receipt in `PAYMENT-RESPONSE`.

So a buyer never pays for an error, and an answer never leaves unpaid: if the payment fails at step 4, the buyer gets `402` instead of the answer. What you risk is the work of one request. If the outcome is still unknown after the payment's deadline (the facilitator can't be reached), the buyer gets `503` and the transaction is in your log.

`onPaid` and the webhook fire after the payment is settled. A handler that needs more than two minutes should raise `maxTimeoutSeconds`: a signed payment expires after it. The answer is kept in memory until it is paid for, so for event streams and very large files set `settle: "before"`: the payment is taken first, even if the handler then fails. Give it `validate: (req) => "what is wrong"` to refuse bad requests with `400` before charging.

Webhooks are signed: check them with `verifyWebhook(secret, header, body)`.

### Money back (optional)

Off unless you set it. Turn it on and the 402 answer says so (`extensions["kaptra-money-back"]`), so a buyer sees your promise before paying:

```js
kaptraPaywall({
  payTo: "kptr1...", price: { usd: "0.01" }, facilitator: "https://pay.kaptra.xyz/facilitator",
  mimeType: "application/json",                   // what you promise to send
  moneyBack: { dir: "/var/lib/my-service/money-back" },
})
```

- An empty answer, or one of another type than `mimeType`, is not charged, like an error. `check: (answer) => "what is wrong"` adds your own test.
- A paid answer that got lost on the way can be fetched again for 24 hours (`hours`): the buyer repeats the request with the same payment and its secret `Kaptra-Retry-Key`, as `wrapFetch` does by itself. If browsers on other sites buy from you, allow that header in your CORS settings.
- An answer the buyer got and did not like is not covered.

With `settle: "before"` the money is taken first, so a failed purchase is paid back from a separate wallet of yours:

```js
moneyBack: { dir: "...", answerWithin: 60, refund: { mnemonic: process.env.REFUND_WORDS, rpc: MAINNET_RPC } }
```

It pays back when the handler throws or answers with an error, when the answer is empty or of the wrong type, and when nothing was sent within `answerWithin` seconds (default 120). A stream the buyer left half way is not paid back. Keep a small balance on that wallet in the coin you sell for; for dollars it needs no KPTR. The buyer gets the full price; you lose the 1% fee of the sale and about 1% on the refund. The refund is an invoice payment with an id derived from the purchase, so the chain can't pay it twice. What is owed is kept in `dir` and paid after a restart too. While the wallet can't cover a possible refund, nothing is sold (`503`, not charged).

`dir` must survive restarts, holds paid answers for `hours`, and each running process needs its own. Refunds work on Kaptra, not on Arc. An agent's daily limit in `x/agent` is not given back by a refund.

This is a promise your server keeps, not the network: the chain can't see whether an answer arrived.

## Pay: an agent that buys API calls

```js
import { KaptraPayer, wrapFetch } from "kaptra-pay";

const payer = await KaptraPayer.connect({ rpc: "https://rpc.kaptra.xyz", mnemonic: process.env.MNEMONIC });
const paidFetch = wrapFetch(fetch, payer, {
  maxAmount: { ukptr: "100000" },      // never pay more than 0.1 KPTR per call
});
const res = await paidFetch("https://api.example.com/answer");
```

`requireMoneyBack: true` buys only from sellers that promise money back. `onPayment` gets the seller's terms (`moneyBack`) and, when paid answers are kept, `retry()`, which asks for the same answer again without paying.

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

## Real dollars on the main network

`price: { usd: "0.01" }` sells for KUSDT or KUSDC on `kaptra-mainnet-1` through `https://pay.kaptra.xyz/facilitator`. The payer needs no KPTR: when it has none, the facilitator's gas sponsor pays the network fee (`extra.feeGranter`). On the paying side set `rpc: MAINNET_RPC`, `maxUsd` and, for a key with its own money, a `SpendBudget`. A paywall with a KPTR price and no `network` keeps using the testnet.

Facilitator: `KAPTRA_MAINNET_RPC` adds the main network next to the first one; `KAPTRA_SPONSOR_MNEMONIC_FILE` turns on the gas sponsor. Its allowances cover only invoice payments, 0.05 KPTR each, at most `KAPTRA_SPONSOR_DAILY_KPTR` (10) a day.

## USDC on Circle's Arc

The same paywall, facilitator and paying fetch also work with USDC on
[Arc](https://docs.arc.io) (testnet `eip155:5042002` by default, mainnet
`eip155:5042`), using the standard x402 `exact` scheme for EVM: the agent signs
an EIP-3009 `transferWithAuthorization`, the facilitator submits it and pays the
gas. Nothing moves between Arc and the Kaptra chain; the seller gets the full
amount on Arc (the Kaptra protocol fee does not apply there).

```ts
// sell: Kaptra, Arc, or both
app.get("/answer", kaptraPaywall({
  facilitator: "https://pay.kaptra.xyz/facilitator",
  payTo: "kptr1...", price: { kptr: "0.05" },
  evm: [{ payTo: "0xYourArcAddress", usdc: "0.01" }],
}), handler);

// pay: an agent key on Arc with its owner's limits (kept next to the key, not on chain)
import { EvmPayer, SpendBudget, wrapFetch, ARC_TESTNET } from "kaptra-pay/client";
const arc = new EvmPayer({
  privateKey: process.env.ARC_KEY as `0x${string}`,
  budget: new SpendBudget({ perPayment: 100_000n, daily: 1_000_000n }, "arc-budget.json"), // 0.1 / 1 USDC
});
const fetchPaid = wrapFetch(fetch, [kaptraPayer, arc], { maxAmount: { ukptr: "1000000", [ARC_TESTNET.usdc]: "100000" } });
```

Facilitator: set `ARC_FACILITATOR_KEY` (a key with some native USDC on Arc for
gas); `GET /evm/stats` and `GET /evm/payments` show settled Arc payments.
Local end-to-end test on an Arc-like chain: `npm run e2e:arc`.

### Post-quantum key record (Circle's PQ Registry)

Circle's [PQ Registry](https://github.com/circlefin/evm-key-registry-contracts)
lets an EVM address write "my post-quantum public key is K" from the address
itself: a timestamped, append-only entry, no funds moved, only gas. It is
evidence for a possible recovery if today's signatures are broken; it does not
protect funds or guarantee recovery.

```ts
import { loadOrCreatePqKey, registerPqKey, pqRegistryStatus } from "kaptra-pay";
const key = loadOrCreatePqKey("arc.pq.json");              // ML-DSA-44 from fresh random bytes; back it up
await registerPqKey({ network: "eip155:5042002", privateKey, key, maxFeeWei: 2n * 10n ** 17n });
await pqRegistryStatus({ network: "eip155:5042002" }, address, key); // { active, latest: { matches_key, ... } }
```

The PQ key is never derived from the 0x key (whoever breaks that would get both).
`registerPqKey` checks that the contract is the audited build, skips a key that is
already registered, and refuses fees above the limit. CLI: `kaptra-arc-pq register --key-file f`
(`EVM_KEY`, `NETWORK`, `PQ_SCHEME`, `MAX_FEE`); `kaptra-arc-pq status <address>`.

## Links

- Network, wallets and faucet: https://kaptra.xyz
- Python version for FastAPI/Starlette: `pip install kaptra-pay`
- MCP wallet for AI agents: `npm install kaptra-agent`

Apache-2.0 · Pinnacle Dynamics
