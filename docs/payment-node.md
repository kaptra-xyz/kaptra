# Payment node: USDT in and out of Kaptra

Status: connected on the test network. The node itself runs on main networks,
so deposits and payouts are **real USDT**.

The payment node (API v1, `NODE_API_URL/api/v1/…`)
issues deposit addresses and pays out USDT on Tron (TRC20), Solana, BNB
Chain (BEP20), and, once the node runs them, Polygon (`polygon`) and Ethereum
(`erc20`). The gateway service (`gateway/`, `kaptra-gateway`) connects it to
Kaptra; no chain upgrade is needed.

```
deposit:  USDT -> address of the Kaptra account on the node -> signed callback
          -> gateway service mints KUSDT (factory/<gateway>/kusdt) to the account, once per event_id
withdraw: user sends KUSDT to the gateway's Kaptra address, memo "withdraw <network> <address>"
          -> service asks the node to pay amount - fee (request_id kptr-<tx hash>)
          -> node reports completed -> KUSDT burned; failed/cancelled/bad memo -> KUSDT sent back
```

* **KUSDT** is a token factory token of the gateway key, 6 decimals. Only the
  service mints it, only against a callback signed with the node secret. Faucet
  dollars (`uusdt`, `uusdc`) are never paid out, so free test coins can not
  drain real USDT.
* **account_id** on the node is the Kaptra address, so each account has one
  permanent deposit address per network. Only USDT is credited
  (`NODE_ASSETS`); SOL and USDC deposits are recorded and left for manual handling.
* **Fees are paid by the client**, both ways: $6 TRC20, $0.6 BEP20, $0.6
  Solana. A withdrawal pays out amount minus the fee (`NODE_FEE_*`); a deposit
  credits amount minus the higher of the node's own deposit fee and our tariff
  (`NODE_DEPOSIT_FEE_*`). Change with `server-gateway.sh node-fee <net> <usd> [deposit]`.
  The page shows both in advance. Polygon and Ethereum have no default
  tariff: each switches on (API, page, memo) only after both of its fees are
  set, e.g. `node-fee polygon 0.6` and `node-fee polygon 0.6 deposit`.
* **Limits**: one payout above `NODE_MAX_WITHDRAW` (500) or a day above
  `NODE_DAILY_CAP` (2000) waits for `node-approve` / `node-reject`.
* **Crash safety**: every mint, burn and refund carries a memo
  (`node:<event_id>`, `node-burn:<tx>`, `node-refund:<tx>`) and is looked up
  before it is sent again; payouts are idempotent on the node by request_id.

## Running it (first server, after `server-gateway.sh install`)

```bash
bash deploy/server-gateway.sh node-setup     # key + secret (hidden), KUSDT token, service on
bash deploy/server-gateway.sh node-check     # balances on the node, callback URL, server IP
bash deploy/server-gateway.sh node-address trc20 kptr1...
bash deploy/server-gateway.sh node-list
bash deploy/server-gateway.sh node-approve <kaptra tx hash>
```

On the node, the project key needs: this server's IP in its IP list, the
callback URL `https://buy.kaptra.xyz/api/gateway/node/callback`, BEP20 deposits
and API payouts switched on.

HTTP (through nginx on buy.kaptra.xyz): `POST /api/gateway/node/address`
`{address, network}`, `GET /api/gateway/node/info`,
`GET /api/gateway/node/withdrawal/<kaptra tx hash>`, `POST /api/gateway/node/callback`.

Tests: `cd gateway && npm test`, `scripts/node-e2e.sh` (local chain, faked node API).

## Before mainnet

Holding and paying out other people's USDT is custody and money transmission:
needs the legal review (see docs/usdc-gateway.md). The gateway key alone can
mint KUSDT: move it to a 2-of-3 multisig with a daily mint limit, as the
security review asks for x/gateway.
