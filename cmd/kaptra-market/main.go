// Command kaptra-market is the public market data API of the Kaptra exchange.
//
// It follows the chain block by block (CometBFT RPC), keeps every trade of the
// order book (x/orderbook "trade" events) and of the pools (x/dex "pool_swap"
// events), and serves markets, tickers, order books, trades and candles over
// REST and WebSocket for the trading page, bots and market makers. It holds no
// keys and sends no transactions: orders are signed by the traders themselves.
//
//	kaptra-market --rpc http://127.0.0.1:26657 --rest http://127.0.0.1:1317 \
//	              --listen 127.0.0.1:8090 --data /var/lib/kaptra-market
//
// See docs/exchange-api.md for the endpoints.
package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	rpc := flag.String("rpc", "http://127.0.0.1:26657", "CometBFT RPC of a node")
	rest := flag.String("rest", "http://127.0.0.1:1317", "Cosmos REST (API) of the same node")
	listen := flag.String("listen", "127.0.0.1:8090", "address to serve the API on")
	data := flag.String("data", "./market-data", "directory for the trade history")
	flag.Parse()

	if err := os.MkdirAll(*data, 0o755); err != nil {
		log.Fatal(err)
	}
	chain := &Chain{RPC: *rpc, REST: *rest, HTTP: &http.Client{Timeout: 15 * time.Second}}
	store, err := OpenStore(*data)
	if err != nil {
		log.Fatal(err)
	}
	hub := NewHub()
	m := NewMarket(chain, store, hub)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go m.Run(ctx)

	srv := &http.Server{Addr: *listen, Handler: m.Routes(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	log.Printf("kaptra-market: API on http://%s/api/v1 (rpc %s, rest %s, data %s)", *listen, *rpc, *rest, *data)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
