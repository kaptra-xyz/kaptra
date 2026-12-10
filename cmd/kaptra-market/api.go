package main

import (
	"context"
	"encoding/json"
	"math/big"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func apiError(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]any{"error": msg})
}

// Routes returns the HTTP handler: REST under /api/v1 and the WebSocket at /ws.
func (m *Market) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1", m.hIndex)
	mux.HandleFunc("/api/v1/", m.hIndex)
	mux.HandleFunc("/api/v1/status", m.hStatus)
	mux.HandleFunc("/api/v1/markets", m.hMarkets)
	mux.HandleFunc("/api/v1/ticker", m.hTicker)
	mux.HandleFunc("/api/v1/orderbook", m.hOrderbook)
	mux.HandleFunc("/api/v1/trades", m.hTrades)
	mux.HandleFunc("/api/v1/candles", m.hCandles)
	mux.HandleFunc("/api/v1/orders", m.hOrders)
	mux.HandleFunc("/ws", m.hub.Serve(m))
	mux.HandleFunc("/api/v1/ws", m.hub.Serve(m))
	return cors(mux)
}

func cors(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			apiError(w, http.StatusMethodNotAllowed, "read-only API: orders are signed by your wallet and sent to the chain")
			return
		}
		h.ServeHTTP(w, r)
	})
}

func (m *Market) hIndex(w http.ResponseWriter, r *http.Request) {
	if p := strings.TrimSuffix(r.URL.Path, "/"); p != "/api/v1" {
		apiError(w, http.StatusNotFound, "unknown endpoint "+r.URL.Path+"; see /api/v1")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"name": "Kaptra exchange API", "version": "1",
		"docs": "https://kaptra.xyz/docs/exchange-api.md",
		"endpoints": []string{
			"GET /api/v1/status", "GET /api/v1/markets", "GET /api/v1/ticker?market=KPTR-USDC",
			"GET /api/v1/orderbook?market=KPTR-USDC&depth=50", "GET /api/v1/trades?market=KPTR-USDC&limit=100",
			"GET /api/v1/candles?market=KPTR-USDC&interval=1m&limit=500", "GET /api/v1/orders?owner=kptr1...",
			"WS /ws  {\"op\":\"subscribe\",\"channel\":\"trades|orderbook|ticker|candles|blocks\",\"market\":\"KPTR-USDC\",\"interval\":\"1m\"}",
		},
		"intervals": sortedIntervals(),
	})
}

func sortedIntervals() []string {
	out := make([]string, 0, len(Intervals))
	for k := range Intervals {
		out = append(out, k)
	}
	sort.Slice(out, func(i, j int) bool { return Intervals[out[i]] < Intervals[out[j]] })
	return out
}

func (m *Market) hStatus(w http.ResponseWriter, _ *http.Request) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"chain_id": m.chainID, "height": m.height, "block_time": m.blockT, "synced": m.ready,
		"markets": len(m.markets), "trades": len(m.all),
	})
}

func (m *Market) marketList() []tickerView {
	now := time.Now()
	out := make([]tickerView, 0, len(m.markets))
	for _, mi := range m.markets {
		out = append(out, m.ticker(mi, now))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].OrderBook != out[j].OrderBook {
			return out[i].OrderBook
		}
		if out[i].Trades24h != out[j].Trades24h {
			return out[i].Trades24h > out[j].Trades24h
		}
		return out[i].Market < out[j].Market
	})
	return out
}

func (m *Market) hMarkets(w http.ResponseWriter, _ *http.Request) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	writeJSON(w, http.StatusOK, map[string]any{"markets": m.marketList()})
}

// lookup finds the market of ?market= (or ?base=&quote=) and answers 404 if unknown.
func (m *Market) lookup(w http.ResponseWriter, r *http.Request) *MarketInfo {
	q := r.URL.Query()
	name := q.Get("market")
	if name == "" && q.Get("base") != "" {
		name = marketKey(q.Get("base"), q.Get("quote"))
	}
	if name == "" {
		apiError(w, http.StatusBadRequest, "give ?market=KPTR-USDC (see /api/v1/markets)")
		return nil
	}
	mi := m.find(name)
	if mi == nil {
		if b, qd, ok := strings.Cut(name, "|"); ok {
			if base, quote, ok := m.canonical(b, qd); ok && base == b && quote == qd {
				return &MarketInfo{Key: name, Base: b, Quote: qd} // valid but no activity yet
			}
		}
		apiError(w, http.StatusNotFound, "unknown market "+name+" (see /api/v1/markets)")
	}
	return mi
}

func (m *Market) hTicker(w http.ResponseWriter, r *http.Request) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if r.URL.Query().Get("market") == "" && r.URL.Query().Get("base") == "" {
		writeJSON(w, http.StatusOK, map[string]any{"tickers": m.marketList()})
		return
	}
	mi := m.lookup(w, r)
	if mi == nil {
		return
	}
	writeJSON(w, http.StatusOK, m.ticker(mi, time.Now()))
}

func intParam(q url.Values, k string, def, lo, hi int) int {
	v, err := strconv.Atoi(q.Get(k))
	if err != nil {
		return def
	}
	return min(max(v, lo), hi)
}

func (m *Market) hTrades(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit := intParam(q, "limit", 100, 1, 1000)
	before, _ := strconv.ParseInt(q.Get("before"), 10, 64) // trade id
	owner := q.Get("owner")
	m.mu.RLock()
	defer m.mu.RUnlock()
	var src []Trade
	var mi *MarketInfo
	if q.Get("market") != "" || q.Get("base") != "" {
		if mi = m.lookup(w, r); mi == nil {
			return
		}
		src = m.trades[mi.Key]
	} else if owner != "" {
		src = m.all
	} else {
		apiError(w, http.StatusBadRequest, "give ?market= or ?owner=")
		return
	}
	out := []tradeView{}
	for i := len(src) - 1; i >= 0 && len(out) < limit; i-- {
		t := src[i]
		if before > 0 && t.ID >= before {
			continue
		}
		if owner != "" && t.Taker != owner && t.Maker != owner {
			continue
		}
		out = append(out, m.tradeView(t))
	}
	writeJSON(w, http.StatusOK, map[string]any{"trades": out})
}

func (m *Market) hCandles(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	iv := q.Get("interval")
	if iv == "" {
		iv = "1h"
	}
	step, ok := Intervals[iv]
	if !ok {
		apiError(w, http.StatusBadRequest, "interval must be one of "+strings.Join(sortedIntervals(), ", "))
		return
	}
	limit := intParam(q, "limit", 500, 1, 5000)
	from, _ := strconv.ParseInt(q.Get("from"), 10, 64)
	to, _ := strconv.ParseInt(q.Get("to"), 10, 64)
	if to == 0 {
		to = time.Now().Unix() + step
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	mi := m.lookup(w, r)
	if mi == nil {
		return
	}
	c := m.candles(mi, step, from, to, limit)
	if c == nil {
		c = []Candle{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"market": m.name(mi), "interval": iv, "candles": c})
}

// ---------------------------------------------------------------- order book

type levelView struct {
	Price    string `json:"price"`
	Amount   string `json:"amount"`
	Total    string `json:"total"`
	Orders   uint32 `json:"orders"`
	PriceRaw string `json:"price_raw"`
	QtyRaw   string `json:"amount_raw"`
}

type bookView struct {
	Market string      `json:"market"`
	Height int64       `json:"height"`
	Bids   []levelView `json:"bids"`
	Asks   []levelView `json:"asks"`
}

type bookCache struct {
	mu   sync.Mutex
	at   map[string]int64
	data map[string]bookView
}

var books = &bookCache{at: map[string]int64{}, data: map[string]bookView{}}

// book reads the order book from the chain, cached for one indexed block.
func (m *Market) book(ctx context.Context, mi *MarketInfo, depth int) (bookView, error) {
	m.mu.RLock()
	h := m.height
	m.mu.RUnlock()
	ck := mi.Key + "#" + strconv.Itoa(depth)
	books.mu.Lock()
	if at, ok := books.at[ck]; ok && at == h {
		v := books.data[ck]
		books.mu.Unlock()
		return v, nil
	}
	books.mu.Unlock()

	var resp struct {
		Bids   []rawLevel `json:"bids"`
		Asks   []rawLevel `json:"asks"`
		Height string     `json:"height"`
	}
	err := m.chain.RestGet(ctx, "/kaptra/orderbook/v1/book",
		url.Values{"base_denom": {mi.Base}, "quote_denom": {mi.Quote}, "depth": {strconv.Itoa(depth)}}, &resp)
	if err != nil {
		return bookView{}, err
	}
	m.mu.RLock()
	v := bookView{Market: m.name(mi), Bids: m.levels(mi, resp.Bids), Asks: m.levels(mi, resp.Asks)}
	m.mu.RUnlock()
	v.Height, _ = strconv.ParseInt(resp.Height, 10, 64)
	books.mu.Lock()
	books.at[ck], books.data[ck] = h, v
	books.mu.Unlock()
	return v, nil
}

type rawLevel struct {
	Price    string `json:"price"`
	Quantity string `json:"quantity"`
	Orders   uint32 `json:"orders"`
}

func (m *Market) levels(mi *MarketInfo, in []rawLevel) []levelView {
	out := make([]levelView, 0, len(in))
	pd := m.priceDecimals(mi)
	for _, l := range in {
		p := m.displayPrice(mi, parseRat(l.Price))
		a := m.displayAmount(mi.Base, l.Quantity)
		out = append(out, levelView{
			Price: fmtRat(p, pd), Amount: fmtRat(a, 18), Total: fmtRat(new(big.Rat).Mul(p, a), m.metaOf(mi.Quote).Decimals),
			Orders: l.Orders, PriceRaw: trimDec(l.Price), QtyRaw: l.Quantity,
		})
	}
	return out
}

func (m *Market) hOrderbook(w http.ResponseWriter, r *http.Request) {
	depth := intParam(r.URL.Query(), "depth", 50, 1, 200)
	m.mu.RLock()
	mi := m.lookup(w, r)
	m.mu.RUnlock()
	if mi == nil {
		return
	}
	v, err := m.book(r.Context(), mi, depth)
	if err != nil {
		apiError(w, http.StatusBadGateway, "node: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, v)
}

// ---------------------------------------------------------------- orders

type orderView struct {
	ID        string `json:"id"`
	Market    string `json:"market"`
	Side      string `json:"side"`
	Price     string `json:"price"`
	Amount    string `json:"amount"`
	Remaining string `json:"remaining"`
	Filled    string `json:"filled"`
	Created   int64  `json:"created_time"` // unix seconds
	Height    string `json:"created_height"`
	PriceRaw  string `json:"price_raw"`
	QtyRaw    string `json:"amount_raw"`
	RemRaw    string `json:"remaining_raw"`
	Base      string `json:"base"`
	Quote     string `json:"quote"`
}

func (m *Market) hOrders(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	owner := q.Get("owner")
	if owner == "" {
		apiError(w, http.StatusBadRequest, "give ?owner=kptr1...")
		return
	}
	params := url.Values{"owner": {owner}}
	if q.Get("market") != "" || q.Get("base") != "" {
		m.mu.RLock()
		mi := m.lookup(w, r)
		m.mu.RUnlock()
		if mi == nil {
			return
		}
		params.Set("base_denom", mi.Base)
		params.Set("quote_denom", mi.Quote)
	}
	var resp struct {
		Orders []struct {
			ID            string `json:"id"`
			BaseDenom     string `json:"base_denom"`
			QuoteDenom    string `json:"quote_denom"`
			Side          string `json:"side"`
			Price         string `json:"price"`
			Quantity      string `json:"quantity"`
			Remaining     string `json:"remaining"`
			CreatedHeight string `json:"created_height"`
			CreatedTime   string `json:"created_time"`
		} `json:"orders"`
	}
	if err := m.chain.RestGet(r.Context(), "/kaptra/orderbook/v1/orders", params, &resp); err != nil {
		apiError(w, http.StatusBadGateway, "node: "+err.Error())
		return
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := []orderView{}
	for _, o := range resp.Orders {
		mi := m.markets[marketKey(o.BaseDenom, o.QuoteDenom)]
		if mi == nil {
			mi = &MarketInfo{Base: o.BaseDenom, Quote: o.QuoteDenom}
		}
		side := "buy"
		if strings.Contains(o.Side, "SELL") {
			side = "sell"
		}
		qty, rem := parseRat(o.Quantity), parseRat(o.Remaining)
		ct, _ := strconv.ParseInt(o.CreatedTime, 10, 64)
		out = append(out, orderView{
			ID: o.ID, Market: m.name(mi), Side: side,
			Price:     fmtRat(m.displayPrice(mi, parseRat(o.Price)), m.priceDecimals(mi)),
			Amount:    fmtRat(m.displayAmount(o.BaseDenom, o.Quantity), 18),
			Remaining: fmtRat(m.displayAmount(o.BaseDenom, o.Remaining), 18),
			Filled:    fmtRat(new(big.Rat).Mul(new(big.Rat).Sub(qty, rem), pow10(-m.metaOf(o.BaseDenom).Decimals)), 18),
			Created:   ct, Height: o.CreatedHeight,
			PriceRaw: trimDec(o.Price), QtyRaw: o.Quantity, RemRaw: o.Remaining, Base: o.BaseDenom, Quote: o.QuoteDenom,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"orders": out})
}
