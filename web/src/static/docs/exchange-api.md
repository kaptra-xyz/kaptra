# Kaptra exchange API: order book, market data and bots

> REST and WebSocket market data, order placement with signed transactions, and a market-making example for the Kaptra order book.

The Kaptra exchange is on-chain. There are two ways to trade, and both settle in the same block:

- **Order book** (module `x/orderbook`): limit orders with price-time priority. Makers trade at their own price and pay no trading fee; the taker pays a 0.1% taker fee (a governance parameter) that goes to stakers. Every transaction also pays the usual network gas fee in {{s.ticker}}.
- **Pools** (module `x/dex`): constant-product swaps, used by the [swap page]({{s.app_dex}}).

Trading page: {{s.app_trade}} · Block explorer: {{s.explorer_url}} · Network parameters: [network.md]({{s.url}}/docs/network.md)

There is no account, API key or custody. Market data is public; an order is a transaction that your own key signs.

## Markets and units

A market is `BASE-QUOTE`, for example `KPTR-USDC`. Quote denoms are listed by `GET {{s.rest_url}}/kaptra/orderbook/v1/params` (`quote_denoms`, strongest first): on the testnet `uusdc` (test USDC) then `ukptr`. A token is quoted in the strongest quote denom that is not itself, so the market is `KPTR-USDC`, never `USDC-KPTR`.

The market data API speaks **display units** (`price` = whole quote per whole base, `amount` = whole base tokens) and also returns the raw chain values (`price_raw` = quote base units per base unit, `amount_raw` = base units). Orders on chain always use raw values.

`price_raw = price × 10^(quote_decimals − base_decimals)`. For KPTR-USDC both have 6 decimals, so the two prices are equal.

## Market data (REST)

Base URL: `{{s.url}}/api/v1` (also `{{s.app_trade}}/api/v1`). Read-only, JSON, CORS open, rate limited per IP.

| Endpoint | What it returns |
|---|---|
| `GET /status` | chain id, indexed height, number of markets and trades |
| `GET /markets` | every market: last price, 24h change, high, low, volume, best bid/ask, pool price, decimals |
| `GET /ticker?market=KPTR-USDC` | the same for one market (without `market`: all) |
| `GET /orderbook?market=KPTR-USDC&depth=50` | price levels: `bids` from the highest price, `asks` from the lowest |
| `GET /trades?market=KPTR-USDC&limit=100&before=<id>` | latest trades, newest first; `owner=kptr1...` filters by maker or taker |
| `GET /candles?market=KPTR-USDC&interval=1m&limit=500&from=&to=` | OHLCV candles; intervals `1m 5m 15m 30m 1h 4h 1d 1w`; `from`/`to` in unix seconds |
| `GET /orders?owner=kptr1...&market=KPTR-USDC` | open orders of an address (from the chain) |

Trades include both order-book fills (`"source": "book"`) and pool swaps (`"source": "amm"`), so candles exist for every token that trades. `side` is the taker side.

```
curl -s '{{s.url}}/api/v1/orderbook?market=KPTR-USDC&depth=5'
{"market":"KPTR-USDC","height":1234,
 "bids":[{"price":"0.0989","amount":"2703.11","total":"267.45","orders":1,"price_raw":"0.0989","amount_raw":"2703110000"}],
 "asks":[{"price":"0.0997","amount":"1311.51","total":"130.81","orders":1,"price_raw":"0.0997","amount_raw":"1311510000"}]}
```

The same data is on chain, without the indexer: `GET {{s.rest_url}}/kaptra/orderbook/v1/book?base_denom=ukptr&quote_denom=uusdc&depth=50`, `/kaptra/orderbook/v1/markets`, `/kaptra/orderbook/v1/orders?owner=...`, `/kaptra/orderbook/v1/order/{id}`, and pools at `/kaptra/dex/v1/pools`.

## WebSocket

`wss://{{s.domain}}/ws` (also `wss://trade.{{s.domain}}/ws`). Send JSON, receive JSON:

```
{"op":"subscribe","channel":"orderbook","market":"KPTR-USDC"}
{"op":"subscribe","channel":"trades","market":"KPTR-USDC"}
{"op":"subscribe","channel":"ticker","market":"KPTR-USDC"}
{"op":"subscribe","channel":"candles","market":"KPTR-USDC","interval":"1m"}
{"op":"subscribe","channel":"blocks"}
{"op":"unsubscribe", ...same fields...}
{"op":"ping"}
```

Each subscription first gets a snapshot (`"snapshot": true` for trades and candles), then an update after every block that touches the market: `{"type":"orderbook","market":"KPTR-USDC","data":{bids,asks,height}}` (full top 50 levels), `{"type":"trades","data":[new trades]}`, `{"type":"ticker","data":{...}}`, `{"type":"candles","interval":"1m","data":[last two candles]}` (replace candles with the same `time`), `{"type":"block","height":...,"time":...}`. Blocks come about every 2 seconds. The server pings every 25 s; at most 50 subscriptions per connection.

## Placing and cancelling orders

Orders are Cosmos SDK messages. Sign them with any Cosmos library (CosmJS, cosmpy, the `kaptrad` CLI) and broadcast to `{{s.rpc_url}}` or `{{s.rest_url}}`. Chain id `{{s.chain_id}}`, gas price `{{s.gas_price_low}}{{s.denom}}`.

Message names below are given without the leading slash. In a transaction the type URL starts with `/`, as in the example.

`kaptra.orderbook.v1.MsgPlaceOrder`

| Field | Meaning |
|---|---|
| `owner` | your `kptr1...` address (the signer) |
| `base_denom`, `quote_denom` | e.g. `ukptr`, `uusdc` |
| `side` | `SIDE_BUY` (1) spends quote, `SIDE_SELL` (2) spends base |
| `price` | raw price as a decimal (`cosmos.Dec`, 18 decimals; on the protobuf wire the integer `price × 10^18`) |
| `quantity` | base units (integer) |
| `time_in_force` | `TIME_IN_FORCE_GTC` (0, rests until cancelled), `TIME_IN_FORCE_IOC` (1, fill what you can now, return the rest: use it for market orders with a worst price), `TIME_IN_FORCE_POST_ONLY` (2, refused if it would trade at once) |

The order locks its funds at once (a buy locks `ceil(quantity × price)` quote, a sell locks `quantity` base) and trades immediately against the best opposite orders, at their prices. Unused funds come back. The response has `order_id`, `filled`, `quote_amount`, `fee` and `resting`.

`kaptra.orderbook.v1.MsgCancelOrders`: `owner`, `order_ids` (list), or `all: true` with `base_denom`/`quote_denom` (or neither, for every market). Ids already filled are skipped. Put several messages in one transaction to replace a whole ladder of quotes atomically: cancel all, then place new orders.

Rules (governance parameters, see `/kaptra/orderbook/v1/params`): order value at least `min_notional` quote units (0.01 USDC), at most `max_open_orders` (200) resting orders per account, an incoming order fills at most `max_fills` (100) resting orders. Your own older order on the other side is cancelled instead of trading with you (no self-trade).

CLI:

```
kaptrad tx orderbook place ukptr uusdc buy 0.095 1000000000 --from mykey \
  --chain-id {{s.chain_id}} --node {{s.rpc_url}}:443 --gas auto --gas-adjustment 1.5 --gas-prices {{s.gas_price_low}}{{s.denom}}
kaptrad tx orderbook cancel 12,13 --from mykey ...        # or: cancel 0 --all
kaptrad tx orderbook place ukptr uusdc sell 0.09 500000000 --time-in-force ioc --from mykey ...   # market sell, worst price 0.09
kaptrad query orderbook book ukptr uusdc --node {{s.rpc_url}}:443
```

CosmJS (TypeScript): register the type and send it like any message.

```ts
import { DirectSecp256k1HdWallet, Registry } from "@cosmjs/proto-signing";
import { SigningStargateClient, GasPrice, defaultRegistryTypes } from "@cosmjs/stargate";
// MsgPlaceOrder generated from proto/kaptra/orderbook/v1/tx.proto (ts-proto or protobufjs)
const registry = new Registry([...defaultRegistryTypes, ["/kaptra.orderbook.v1.MsgPlaceOrder", MsgPlaceOrder]]);
const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: "kptr" });
const [{ address }] = await wallet.getAccounts();
const client = await SigningStargateClient.connectWithSigner("{{s.rpc_url}}", wallet,
  { registry, gasPrice: GasPrice.fromString("{{s.gas_price_low}}{{s.denom}}") });
await client.signAndBroadcast(address, [{ typeUrl: "/kaptra.orderbook.v1.MsgPlaceOrder", value: {
  owner: address, baseDenom: "ukptr", quoteDenom: "uusdc", side: 1,
  price: "95000000000000000" /* 0.095 × 10^18 */, quantity: "1000000000", timeInForce: 0 } }], "auto");
```

The web pages use a dependency-free encoder that you can copy: [kaptra-tx.js]({{s.repo}}/blob/main/apps/token-factory/kaptra-tx.js) in the repository (its `place` and `cancel` helpers on the `OrderbookMsgs` object).

## Stop orders (stop-loss, take-profit)

`kaptra.orderbook.v1.MsgPlaceStopOrder`: `owner`, `base_denom`, `quote_denom`, `side`, `trigger_price`, `limit_price`, `quantity`, `time_in_force` (GTC or IOC). A sell stop fires when the market's last trade price falls to `trigger_price` or below, a buy stop when it rises to it or above. Then it becomes an ordinary order at `limit_price` (IOC with a limit a little worse than the trigger works as a stop-market, GTC as a stop-limit). The funds are escrowed when you place the stop, like a resting order, so a fired stop never fails for lack of balance. A stop that would fire at once is refused: place a normal order instead. At most `max_open_orders` stops per account; up to 100 stops fire per block, in trigger order, and a stop that moves the price can fire the next one in the same block.

`kaptra.orderbook.v1.MsgCancelStopOrders`: `owner`, `stop_ids`, or `all: true` (with `base_denom`/`quote_denom` or neither). List them with `GET /kaptra/orderbook/v1/stop_orders?owner=kptr1...` on the node's REST API. Events: `stop_placed`, `stop_cancelled`, `stop_triggered` (with the `order_id` it became), `stop_failed`.

```
kaptrad tx orderbook stop ukptr uusdc sell 0.09 0.088 5000000 --time-in-force ioc --from mykey ...   # stop-loss
kaptrad tx orderbook cancel-stop 7 --from mykey ...
kaptrad query orderbook stop-orders kptr1...
```

## Market-making bot

`cmd/kaptra-mm` in the repository is a working example (Go, Cosmos SDK client). Every few seconds it cancels its ladder and places a new one around a fair price in one transaction, and a second account sometimes takes liquidity so that trades and candles appear. The fair price follows the pool of the pair when there is one. On the testnet it runs on the team's server and trades test tokens only. On the testnet the bot also runs the test stablecoin markets USDT-USDC and USDE-USDC near 0.9995, and on KPTR-USDC copies the moves of the bitcoin price (the `btc` option of `--market`), so the KPTR/USDC chart there is a demo, not a real market. The bot refuses that option on any chain id without `test` or `local` in it.

```
go build -o kaptra-mm ./cmd/kaptra-mm
./kaptra-mm --node {{s.rpc_url}}:443 --chain-id {{s.chain_id}} --home ./mm-keys \
  --market ukptr,uusdc,0.10 --levels 8 --spread 0.004 --step 0.003 --size 2000
```

It creates two keys (`mm-maker`, `mm-taker`) in `./mm-keys`; send them test KPTR and USDC from the [faucet]({{s.url}}/network/#faucet) or pass `--funder-home` with a funded keyring.

## Limits and status

Testnet: tokens have no value, the chain may be reset (the API then starts a new history). The market data service is open source (`cmd/kaptra-market`) and can be run next to any node: `kaptra-market --rpc http://127.0.0.1:26657 --rest http://127.0.0.1:1317 --listen 127.0.0.1:8090`.
