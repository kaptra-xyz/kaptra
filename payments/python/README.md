# kaptra-pay (Python)

Accept payments from AI agents over HTTP 402 ([x402](https://www.x402.org/) v2, scheme `exact`) on the [Kaptra](https://kaptra.xyz) network. ASGI middleware for FastAPI, Starlette or plain ASGI. No third-party dependencies.

The protocol fee is 1% and goes to the network treasury. Kaptra is in **testnet** (`kaptra-testnet-1`): test tokens only.

```sh
pip install kaptra-pay
```

## A paid endpoint with FastAPI

```python
from fastapi import FastAPI, Request
from kaptra_pay import KaptraPaywall, Price

app = FastAPI()
app.add_middleware(
    KaptraPaywall,
    pay_to="kptr1...",                       # your address
    facilitator="http://127.0.0.1:4020",     # an x402 facilitator for Kaptra
    routes={"/answer": Price.kptr("0.05")},  # path -> price; other paths stay free
    webhook=("https://you.example/hook", "whsec_..."),  # optional
)

@app.get("/answer")
async def answer(request: Request):
    paid = request.scope["kaptra_payment"]
    return {"answer": 42, "paidBy": paid["payer"]}
```

An unpaid request gets `402` with the price. An agent pays and repeats the request with a `PAYMENT-SIGNATURE` header; the payment is settled on chain before your handler runs, and the response carries `PAYMENT-RESPONSE`.

Check incoming webhooks with `verify_webhook(secret, request.headers["Kaptra-Signature"], body)`.

## Facilitator

The facilitator checks and settles payments. Run one with Node: `KAPTRA_RPC=https://rpc.kaptra.xyz npx kaptra-facilitator`.

## Links

- Network, wallets and test tokens: https://kaptra.xyz
- Node.js version and paying client for agents: `npm install kaptra-pay`
- MCP wallet for AI agents: `npm install kaptra-agent`

Apache-2.0 · Pinnacle Dynamics
