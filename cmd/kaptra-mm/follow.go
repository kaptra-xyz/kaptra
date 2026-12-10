package main

// TEST NETWORKS ONLY. A price feed of real coins (BTC, ETH, BNB, SOL, HYPE in
// USD) from public quotes, used two ways:
//   - the btc option: KPTR/USDC copies the bitcoin moves (in %, scaled by
//     --follow-beta) so the test charts look alive;
//   - the x=COIN option: KPTR/COIN markets quote the cross rate
//     KPTR/USDC divided by the coin's USD price.
// Never run this on the main network: quoting a real market after an
// unrelated asset is market manipulation there (main() refuses it).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// coingeckoIDs maps tickers to CoinGecko ids (the fallback source).
var coingeckoIDs = map[string]string{
	"BTC": "bitcoin", "ETH": "ethereum", "BNB": "binancecoin", "SOL": "solana", "HYPE": "hyperliquid",
}

// parseHyperliquid reads {"BTC":"97000.5","ETH":"3500",...} (POST /info {"type":"allMids"}).
func parseHyperliquid(b []byte, syms []string) (map[string]float64, error) {
	var r map[string]string
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	out := map[string]float64{}
	for _, s := range syms {
		if v, err := positive(r[s]); err == nil {
			out[s] = v
		}
	}
	if len(out) == 0 {
		return nil, errors.New("no prices in answer")
	}
	return out, nil
}

// parseCoingecko reads {"bitcoin":{"usd":97000},...}.
func parseCoingecko(b []byte, syms []string) (map[string]float64, error) {
	var r map[string]map[string]float64
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	out := map[string]float64{}
	for _, s := range syms {
		if v := r[coingeckoIDs[s]]["usd"]; v > 0 && !math.IsInf(v, 0) {
			out[s] = v
		}
	}
	if len(out) == 0 {
		return nil, errors.New("no prices in answer")
	}
	return out, nil
}

func positive(s string) (float64, error) {
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || v <= 0 || math.IsInf(v, 0) || math.IsNaN(v) {
		return 0, fmt.Errorf("bad price %q", s)
	}
	return v, nil
}

// priceFeed polls USD prices of a few coins.
type priceFeed struct {
	syms []string
	beta float64
	file string // keeps the bitcoin start price across restarts, so the chart does not jump back
	mu   sync.Mutex
	usd  map[string]float64
	base float64 // first bitcoin price seen
}

func newPriceFeed(syms []string, beta float64, file string) *priceFeed {
	return &priceFeed{syms: syms, beta: beta, file: file, usd: map[string]float64{}}
}

func get(ctx context.Context, c *http.Client, method, url string, body []byte) ([]byte, error) {
	req, _ := http.NewRequestWithContext(ctx, method, url, bytes.NewReader(body))
	req.Header.Set("User-Agent", "kaptra-mm")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("http %d", resp.StatusCode)
	}
	return b, nil
}

func (f *priceFeed) fetch(ctx context.Context, c *http.Client) (map[string]float64, error) {
	b, err1 := get(ctx, c, http.MethodPost, "https://api.hyperliquid.xyz/info", []byte(`{"type":"allMids"}`))
	if err1 == nil {
		var p map[string]float64
		if p, err1 = parseHyperliquid(b, f.syms); err1 == nil && len(p) == len(f.syms) {
			return p, nil
		}
		if err1 == nil {
			err1 = errors.New("some coins missing")
		}
	}
	var ids []string
	for _, s := range f.syms {
		ids = append(ids, coingeckoIDs[s])
	}
	b, err2 := get(ctx, c, http.MethodGet, "https://api.coingecko.com/api/v3/simple/price?vs_currencies=usd&ids="+strings.Join(ids, ","), nil)
	if err2 == nil {
		var p map[string]float64
		if p, err2 = parseCoingecko(b, f.syms); err2 == nil {
			return p, nil
		}
	}
	return nil, fmt.Errorf("hyperliquid: %v; coingecko: %v", err1, err2)
}

func (f *priceFeed) set(p map[string]float64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for s, v := range p {
		f.usd[s] = v
	}
	btc := p["BTC"]
	if btc == 0 {
		return
	}
	if f.base == 0 && f.file != "" {
		if b, err := os.ReadFile(f.file); err == nil {
			f.base, _ = positive(strings.TrimSpace(string(b)))
		}
	}
	if f.base == 0 {
		f.base = btc
		if f.file != "" {
			_ = os.WriteFile(f.file, []byte(strconv.FormatFloat(btc, 'f', -1, 64)), 0o644)
		}
	}
}

// run polls every `every` until ctx ends.
func (f *priceFeed) run(ctx context.Context, every time.Duration) {
	c := &http.Client{Timeout: 10 * time.Second}
	for {
		if p, err := f.fetch(ctx, c); err != nil {
			log.Printf("coin prices: %v", err)
		} else {
			f.set(p)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}

// factor is (bitcoin now / bitcoin at start)^beta, 1 until the first price arrives.
// Capped to 0.5..2 so a bad quote can not throw the test market far away.
func (f *priceFeed) factor() float64 {
	if f == nil {
		return 1
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.base == 0 || f.usd["BTC"] == 0 {
		return 1
	}
	return math.Min(2, math.Max(0.5, math.Pow(f.usd["BTC"]/f.base, f.beta)))
}

// price is the USD price of a coin, 0 while unknown.
func (f *priceFeed) price(sym string) float64 {
	if f == nil {
		return 0
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.usd[sym]
}
