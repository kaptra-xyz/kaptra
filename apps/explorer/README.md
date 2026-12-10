# Kaptra Explorer

Block explorer for the Kaptra network: blocks, transactions, accounts, validators
(with licenses and uptime), tokens and holders, exchange pools and swaps, launchpad
and x402 payments. English, Spanish and Russian (the shared Kaptra top bar).

Static files only, no build step and no server of its own: the page reads the
public CometBFT RPC and Cosmos REST endpoints (CORS) set in `config.js`. Custom
module queries without REST routes (dex, payments, emission, permissions) go
through RPC `abci_query` with a tiny protobuf codec in `explorer.js`.

Routes are plain paths, so links like `https://block.kaptra.xyz/tx/<HASH>` work:
`/blocks`, `/block/<h>`, `/txs`, `/tx/<hash>`, `/account/<kptr1…>`, `/validators`,
`/validator/<kptrvaloper1…>`, `/tokens`, `/token/<denom>`, `/pools`, `/pool/<id>`,
`/launchpad`, `/x402?merchant=<kptr1…>`. nginx must fall back to `index.html`.

Publish on the server: `bash deploy/server-apps.sh https://kaptra.xyz` (writes
`config.js`), then `bash deploy/server-subdomains.sh kaptra.xyz` (block.kaptra.xyz).

Local try-out against `./scripts/single-node.sh`: serve this folder with an
index.html fallback and a `config.js` pointing at `http://localhost:26657` and
`http://localhost:1317`.

Ad slots: `#adTop` (banner under the header) and `#adSearch` (line by the search) are filled
from `<review>/api/review/ads`, managed at `tokens.<domain>/admin/` → «Реклама». Every ad is
labelled "Sponsored" (paid) or "Kaptra" (our own projects); paid links carry `rel="sponsored"`.
