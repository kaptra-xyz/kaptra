# Load: 1000 visitors at once

What one open page asked from the node before this change, and how it was fixed.

| page | before | after |
|---|---|---|
| exchange, wallet connected | on **every** trade of the market (the bot trades every few seconds): my orders, stop orders, positions (3–5 requests); balances every 20 s | only on my own trades; balances, orders and positions every 30 s; positions profit every 10 s from the market service; nothing on a hidden tab |
| exchange, no wallet | WebSocket + markets every 20 s | WebSocket + markets every 30 s, nothing on a hidden tab; reconnect with a random growing delay |
| explorer home | ~15 requests every 6 s, incl. a full-index search for the payments counter | same page, payments counter once a minute, nothing on a hidden tab |
| launchpad, buy, swap, site | 10–15 s polling | 15–20 s, nothing on a hidden tab |

On the server (`deploy/server-scale.sh`):

* a 2-second shared nginx cache for public reads (`rpc.*`, `api.*`, `/rpc/`, `/rest/`, `/api/v1/`) with a cache lock: the same question from a thousand explorers reaches the node once per 2 s. Answers are at most 2 s old (older only while the node does not answer). POST (transactions), WebSockets and requests with `Authorization` are not cached. Header `X-Kaptra-Cache: HIT|MISS|EXPIRED|BYPASS` shows it;
* `worker_connections` 768 → 8192 (each exchange tab holds a WebSocket = 2 connections), `worker_rlimit_nofile`, larger listen queue;
* per-visitor API limit 20 → 30 requests/s (visitor IP from Cloudflare).

## Measurement (2026-12-08)

A 4-core cloud machine (the testnet server has 12): one node (`scripts/single-node.sh`), `kaptra-market`, the market bot trading every 3 s, nginx with the production config. `scripts/loadtest` opens N visitors through nginx, each from its own IP: half explorer home pages, half exchange tabs (WebSocket + the page's requests; half of them with a wallet). 2 minutes after a 20 s ramp.

| | 1000 visitors, before | 1000 visitors, after | 2000 visitors, after |
|---|---|---|---|
| requests to nginx | 983/s | 1241/s | 2435/s |
| errors | **9 300** (nginx out of connections, timeouts) | 0 | 0 |
| latency p50 / p95 / p99 | 412 ms / 2.05 s / 2.53 s | 1 ms / 5 ms / 40 ms | 1 ms / 5 ms / 68 ms |
| requests that reached the node | 103 000 (860/s) | 5 100 (42/s) | 6 900 (77/s) |
| node CPU | 3.1 cores (machine saturated) | 0.28 core | 0.37 core |

The exchange WebSocket service accepts up to 2000 connections (`maxClients` in `cmd/kaptra-market/ws.go`).

Run it again: start nginx with the site config locally (or on a spare server, never the validator under real traffic), then
`go run ./scripts/loadtest -base http://127.0.0.1 -domain kaptra.test -explorer 500 -trade 500 -d 120s -addrs addrs.txt -mode new`
(`-mode old` repeats the request pattern of the pages before this change).
