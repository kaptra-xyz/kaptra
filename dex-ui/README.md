# Kaptra Swap: web interface for the pool exchange

A page for the `x/dex` module: swaps, pools, your liquidity and listing a new
token. Transactions are signed with [Keplr](https://www.keplr.app/). The site
holds no funds or keys: everything stays in the user's wallet and in the
on-chain pools.

## Run

You need a running node (for example `./scripts/single-node.sh` from the repo
root). The scripts already allow browser access to the node (CORS).

```bash
cd dex-ui
python3 -m http.server 8081      # or: npx http-server -p 8081
```

Open http://localhost:8081 and click "Connect Keplr"; Keplr offers to add the
Kaptra network. Node addresses and slippage are under the ⚙ button.

The built bundle is committed in `dist/app.js`, so Node.js is not needed to run it.

## Features

- **Swap.** Finds the best route, including through KPTR (token A → KPTR → token B),
  shows the rate, price impact and minimum received. Quotes come from the chain
  (`SimulateSwap`), so they match the result.
- **Pools.** Pool list with price and liquidity. Tokens with frozen supply (from
  the token factory) are marked.
- **My liquidity.** Your share of each pool, its current value, withdraw any part.
- **List a token.** Creates a pool of the token against KPTR. The ratio sets the
  starting price; the listing fee is burned.

`http://localhost:8081/?list=<denom>` opens the listing form for that token (the
token factory page links here).

## Build from source

```bash
cd dex-ui
npm install
npm run build     # src/*.js -> dist/app.js
```

Code: `src/app.js` (UI), `src/proto.js` (`kaptra.dex.v1` messages), `src/math.js`
(the same formulas as the module).
