package main

import (
	"context"
	"fmt"
	"log"
	"math/big"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Meta is how a denom is shown: ticker and decimals of the display unit.
type Meta struct {
	Symbol   string `json:"symbol"`
	Decimals int    `json:"decimals"`
}

// MarketInfo is a market known from the order book, a pool or past trades.
type MarketInfo struct {
	Key     string // base|quote
	Base    string
	Quote   string
	HasBook bool
	PoolID  uint64
	// from the chain
	BestBid, BestAsk string // raw decimals, "" when empty
	PoolPrice        *big.Rat
}

// Market is the indexer and the API state.
type Market struct {
	chain *Chain
	store *Store
	hub   *Hub

	mu      sync.RWMutex
	chainID string
	height  int64
	blockT  time.Time
	trades  map[string][]Trade // by market key, oldest first
	all     []Trade            // every trade, oldest first (for owner queries)
	meta    map[string]Meta
	markets map[string]*MarketInfo
	quotes  []string // order book quote denoms, strongest first
	ready   bool

	genesisChecked bool
}

func NewMarket(c *Chain, s *Store, h *Hub) *Market {
	return &Market{chain: c, store: s, hub: h, trades: map[string][]Trade{}, meta: map[string]Meta{},
		markets: map[string]*MarketInfo{}, quotes: []string{"uusdc", "ukptr"}}
}

func marketKey(base, quote string) string { return base + "|" + quote }

// canonical returns the market of a pair, the same rule as x/orderbook.
func (m *Market) canonical(x, y string) (base, quote string, ok bool) {
	rank := func(d string) int {
		for i, q := range m.quotes {
			if q == d {
				return i
			}
		}
		return -1
	}
	rx, ry := rank(x), rank(y)
	switch {
	case rx < 0 && ry < 0:
		return "", "", false
	case rx < 0:
		return x, y, true
	case ry < 0:
		return y, x, true
	case rx < ry:
		return y, x, true
	default:
		return x, y, true
	}
}

// ---------------------------------------------------------------- indexer

func (m *Market) Run(ctx context.Context) {
	trades, err := m.store.Load()
	if err != nil {
		log.Fatalf("load trades: %v", err)
	}
	st := m.store.State()
	m.mu.Lock()
	m.chainID, m.height = st.ChainID, st.Height
	for _, t := range trades {
		m.addTradeLocked(t)
	}
	m.mu.Unlock()
	log.Printf("loaded %d trades up to height %d (%s)", len(trades), st.Height, st.ChainID)

	lastRefresh := time.Time{}
	for ctx.Err() == nil {
		if time.Since(lastRefresh) > 20*time.Second {
			if err := m.refresh(ctx); err != nil {
				log.Printf("refresh: %v", err)
			} else {
				lastRefresh = time.Now()
			}
		}
		n, err := m.step(ctx)
		if err != nil {
			log.Printf("index: %v", err)
			sleep(ctx, 3*time.Second)
			continue
		}
		if n == 0 {
			sleep(ctx, 700*time.Millisecond)
		}
	}
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

// step indexes up to 50 new blocks and returns how many it did.
func (m *Market) step(ctx context.Context) (int, error) {
	st, err := m.chain.Status(ctx)
	if err != nil {
		return 0, err
	}
	saved := m.store.State()
	genesis := saved.Genesis
	if st.Earliest <= 1 && !m.genesisChecked { // a pruned node has no block 1: skip the check
		g, err := m.chain.FirstBlockTime(ctx, 1)
		if err != nil {
			return 0, err
		}
		genesis, m.genesisChecked = g, true
	}
	if saved.ChainID != st.ChainID || st.Latest < saved.Height || (saved.Genesis != "" && saved.Genesis != genesis) {
		log.Printf("new chain %s at height %d (had %s at %d): starting over", st.ChainID, st.Latest, saved.ChainID, saved.Height)
		if err := m.store.Reset(st.ChainID, genesis); err != nil {
			return 0, err
		}
		m.mu.Lock()
		m.chainID, m.height = st.ChainID, 0
		m.trades, m.all = map[string][]Trade{}, nil
		m.mu.Unlock()
		saved = m.store.State()
	}
	from := saved.Height + 1
	if from < st.Earliest {
		from = st.Earliest
	}
	n := 0
	for h := from; h <= st.Latest && n < 50; h++ {
		b, err := m.chain.Block(ctx, h)
		if err != nil {
			return n, fmt.Errorf("block %d: %w", h, err)
		}
		trades, touched := m.extract(b)
		trades, err = m.store.Commit(h, trades)
		if err != nil {
			return n, err
		}
		m.mu.Lock()
		m.height, m.blockT = h, b.Time
		for _, t := range trades {
			m.addTradeLocked(t)
			touched[marketKey(t.Base, t.Quote)] = true
		}
		catchingUp := st.Latest-h > 3
		if !catchingUp {
			m.ready = true
		}
		m.mu.Unlock()
		if len(touched) > 0 && !catchingUp {
			if err := m.refresh(ctx); err != nil {
				log.Printf("refresh: %v", err)
			}
		}
		if !catchingUp {
			m.publish(ctx, b, trades, touched)
		}
		n++
	}
	return n, nil
}

func (m *Market) addTradeLocked(t Trade) {
	k := marketKey(t.Base, t.Quote)
	m.trades[k] = append(m.trades[k], t)
	m.all = append(m.all, t)
	if _, ok := m.markets[k]; !ok {
		m.markets[k] = &MarketInfo{Key: k, Base: t.Base, Quote: t.Quote}
	}
}

// extract turns the events of a block into trades.
func (m *Market) extract(b Block) ([]Trade, map[string]bool) {
	var out []Trade
	touched := map[string]bool{}
	ms := b.Time.UnixMilli()
	tx := func(i int) string {
		if i >= 0 && i < len(b.TxHashes) {
			return b.TxHashes[i]
		}
		return ""
	}
	for _, e := range b.Events {
		a := e.Attrs
		switch e.Type {
		case "trade":
			side := "buy"
			if strings.Contains(a["taker_side"], "SELL") {
				side = "sell"
			}
			out = append(out, Trade{Height: b.Height, TimeMs: ms, Base: a["base"], Quote: a["quote"],
				Price: trimDec(a["price"]), Qty: a["quantity"], Value: a["quote_amount"], Side: side, Source: "book",
				Taker: a["taker"], Maker: a["maker"], TxHash: tx(e.TxIdx)})
		case "pool_swap":
			in, out1 := a["denom_in"], a["denom_out"]
			base, quote, ok := m.canonical(in, out1)
			if !ok {
				continue
			}
			ai, ok1 := new(big.Int).SetString(a["amount_in"], 10)
			ao, ok2 := new(big.Int).SetString(a["amount_out"], 10)
			if !ok1 || !ok2 || ai.Sign() <= 0 || ao.Sign() <= 0 {
				continue
			}
			side, qty, val := "buy", ao, ai // quote in, base out
			if in == base {
				side, qty, val = "sell", ai, ao
			}
			price := new(big.Rat).SetFrac(val, qty)
			out = append(out, Trade{Height: b.Height, TimeMs: ms, Base: base, Quote: quote,
				Price: trimDec(price.FloatString(18)), Qty: qty.String(), Value: val.String(), Side: side, Source: "amm",
				TxHash: tx(e.TxIdx)})
			sender := ""
			for _, e2 := range b.Events { // the swap event of the same tx names the trader
				if e2.TxIdx == e.TxIdx && e2.Type == "swap" {
					sender = e2.Attrs["sender"]
				}
			}
			out[len(out)-1].Taker = sender
		case "order_placed", "order_cancelled":
			touched[marketKey(a["base"], a["quote"])] = true
		}
	}
	return out, touched
}

// refresh reloads denom metadata, order book markets and pools from the node.
func (m *Market) refresh(ctx context.Context) error {
	var params struct {
		Params struct {
			QuoteDenoms []string `json:"quote_denoms"`
		} `json:"params"`
	}
	if err := m.chain.RestGet(ctx, "/kaptra/orderbook/v1/params", nil, &params); err == nil && len(params.Params.QuoteDenoms) > 0 {
		m.mu.Lock()
		m.quotes = params.Params.QuoteDenoms
		m.mu.Unlock()
	}

	meta := map[string]Meta{"ukptr": {"KPTR", 6}, "uusdc": {"USDC", 6}, "uusdt": {"USDT", 6}, "uusde": {"USDE", 6}}
	var md struct {
		Metadatas []struct {
			Base       string `json:"base"`
			Display    string `json:"display"`
			Symbol     string `json:"symbol"`
			DenomUnits []struct {
				Denom    string `json:"denom"`
				Exponent int    `json:"exponent"`
			} `json:"denom_units"`
		} `json:"metadatas"`
	}
	if err := m.chain.RestGet(ctx, "/cosmos/bank/v1beta1/denoms_metadata", url.Values{"pagination.limit": {"2000"}}, &md); err != nil {
		return fmt.Errorf("metadata: %w", err)
	}
	for _, d := range md.Metadatas {
		mt := Meta{Symbol: strings.ToUpper(d.Symbol)}
		if mt.Symbol == "" {
			mt.Symbol = strings.ToUpper(d.Display)
		}
		for _, u := range d.DenomUnits {
			if u.Denom == d.Display {
				mt.Decimals = u.Exponent
			}
		}
		if mt.Symbol == "" {
			continue
		}
		if _, official := meta[d.Base]; official {
			continue // the base coins keep their own names
		}
		// a coin from another chain or a token may not take the name of a base coin
		// (an "ibc/…" coin called USDC would win the default market by name);
		for _, o := range []string{"KPTR", "USDC", "USDT", "USDE"} {
			if mt.Symbol == o {
				mt.Symbol = o + "." + shortDenom(d.Base)
			}
		}
		meta[d.Base] = mt
	}

	var ob struct {
		Markets []struct {
			Market struct {
				BaseDenom  string `json:"base_denom"`
				QuoteDenom string `json:"quote_denom"`
			} `json:"market"`
			BestBid string `json:"best_bid"`
			BestAsk string `json:"best_ask"`
		} `json:"markets"`
	}
	if err := m.chain.RestGet(ctx, "/kaptra/orderbook/v1/markets", nil, &ob); err != nil {
		return fmt.Errorf("order book markets: %w", err)
	}
	var pools struct {
		Pools []struct {
			ID       string `json:"id"`
			DenomA   string `json:"denom_a"`
			DenomB   string `json:"denom_b"`
			ReserveA string `json:"reserve_a"`
			ReserveB string `json:"reserve_b"`
		} `json:"pools"`
	}
	if err := m.chain.RestGet(ctx, "/kaptra/dex/v1/pools", url.Values{"limit": {"200"}}, &pools); err != nil {
		log.Printf("pools: %v", err)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	m.meta = meta
	get := func(base, quote string) *MarketInfo {
		k := marketKey(base, quote)
		mi := m.markets[k]
		if mi == nil {
			mi = &MarketInfo{Key: k, Base: base, Quote: quote}
			m.markets[k] = mi
		}
		return mi
	}
	for _, mi := range m.markets {
		mi.BestBid, mi.BestAsk = "", ""
	}
	for _, x := range ob.Markets {
		mi := get(x.Market.BaseDenom, x.Market.QuoteDenom)
		mi.HasBook, mi.BestBid, mi.BestAsk = true, trimDec(x.BestBid), trimDec(x.BestAsk)
	}
	for _, p := range pools.Pools {
		base, quote, ok := m.canonical(p.DenomA, p.DenomB)
		if !ok {
			continue
		}
		ra, ok1 := new(big.Int).SetString(p.ReserveA, 10)
		rb, ok2 := new(big.Int).SetString(p.ReserveB, 10)
		if !ok1 || !ok2 || ra.Sign() == 0 || rb.Sign() == 0 {
			continue
		}
		mi := get(base, quote)
		mi.PoolID, _ = strconv.ParseUint(p.ID, 10, 64)
		if base == p.DenomA {
			mi.PoolPrice = new(big.Rat).SetFrac(rb, ra)
		} else {
			mi.PoolPrice = new(big.Rat).SetFrac(ra, rb)
		}
	}
	return nil
}

// ---------------------------------------------------------------- views

func (m *Market) metaOf(denom string) Meta {
	if mt, ok := m.meta[denom]; ok {
		return mt
	}
	s := denom
	if i := strings.LastIndexByte(s, '/'); i >= 0 {
		s = s[i+1:]
	}
	sym := strings.ToUpper(s)
	switch sym {
	case "KPTR", "USDC", "USDT", "USDE", "UKPTR", "UUSDC", "UUSDT", "UUSDE":
		sym += "." + shortDenom(denom)
	}
	return Meta{Symbol: sym, Decimals: 0}
}

// shortDenom: a few characters that tell two coins with the same name apart.
func shortDenom(denom string) string {
	h := denom
	if strings.HasPrefix(h, "ibc/") {
		h = h[4:]
	} else if strings.HasPrefix(h, "factory/") {
		if parts := strings.Split(h, "/"); len(parts) >= 2 {
			h = parts[1]
		}
	}
	if len(h) > 6 {
		h = h[len(h)-6:]
	}
	return strings.ToUpper(h)
}

// name is the public market name, e.g. KPTR-USDC.
func (m *Market) name(mi *MarketInfo) string {
	return m.metaOf(mi.Base).Symbol + "-" + m.metaOf(mi.Quote).Symbol
}

// find resolves "KPTR-USDC" (any case) or "base|quote" to a market.
func (m *Market) find(q string) *MarketInfo {
	if mi, ok := m.markets[q]; ok {
		return mi
	}
	u := strings.ToUpper(strings.TrimSpace(q))
	u = strings.ReplaceAll(strings.ReplaceAll(u, "/", "-"), "_", "-")
	for _, mi := range m.markets {
		if m.name(mi) == u {
			return mi
		}
	}
	return nil
}

func pow10(n int) *big.Rat {
	if n >= 0 {
		return new(big.Rat).SetInt(new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil))
	}
	return new(big.Rat).SetFrac(big.NewInt(1), new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(-n)), nil))
}

func parseRat(s string) *big.Rat {
	r, ok := new(big.Rat).SetString(s)
	if !ok {
		return new(big.Rat)
	}
	return r
}

// trimDec drops trailing zeros of a decimal string.
func trimDec(s string) string {
	if strings.Contains(s, ".") {
		s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	}
	return s
}

// fmtRat prints a number with up to prec decimals and no trailing zeros.
func fmtRat(r *big.Rat, prec int) string {
	if r == nil {
		return ""
	}
	return trimDec(r.FloatString(prec))
}

// displayPrice converts a raw price (quote units per base unit) to whole quote per whole base.
func (m *Market) displayPrice(mi *MarketInfo, raw *big.Rat) *big.Rat {
	return new(big.Rat).Mul(raw, pow10(m.metaOf(mi.Base).Decimals-m.metaOf(mi.Quote).Decimals))
}

func (m *Market) displayAmount(denom string, raw string) *big.Rat {
	return new(big.Rat).Mul(parseRat(raw), pow10(-m.metaOf(denom).Decimals))
}

// PriceToRaw converts a display price back (for bots: what to put into MsgPlaceOrder).
func (m *Market) priceDecimals(mi *MarketInfo) int {
	d := m.metaOf(mi.Quote).Decimals - m.metaOf(mi.Base).Decimals + 10
	if d < 2 {
		d = 2
	}
	if d > 18 {
		d = 18
	}
	return d
}

type tradeView struct {
	ID       int64  `json:"id"`
	Market   string `json:"market"`
	Time     int64  `json:"time"` // unix ms
	Height   int64  `json:"height"`
	Price    string `json:"price"`
	Amount   string `json:"amount"` // base, display units
	Total    string `json:"total"`  // quote, display units
	Side     string `json:"side"`   // taker side
	Source   string `json:"source"` // book | amm
	Taker    string `json:"taker,omitempty"`
	Maker    string `json:"maker,omitempty"`
	TxHash   string `json:"tx_hash,omitempty"`
	PriceRaw string `json:"price_raw"`
	QtyRaw   string `json:"amount_raw"`
	ValueRaw string `json:"total_raw"`
}

func (m *Market) tradeView(t Trade) tradeView {
	mi := m.markets[marketKey(t.Base, t.Quote)]
	if mi == nil {
		mi = &MarketInfo{Base: t.Base, Quote: t.Quote}
	}
	pd := m.priceDecimals(mi)
	return tradeView{
		ID: t.ID, Market: m.name(mi), Time: t.TimeMs, Height: t.Height,
		Price:  fmtRat(m.displayPrice(mi, parseRat(t.Price)), pd),
		Amount: fmtRat(m.displayAmount(t.Base, t.Qty), 18),
		Total:  fmtRat(m.displayAmount(t.Quote, t.Value), 18),
		Side:   t.Side, Source: t.Source, Taker: t.Taker, Maker: t.Maker, TxHash: t.TxHash,
		PriceRaw: t.Price, QtyRaw: t.Qty, ValueRaw: t.Value,
	}
}

type tickerView struct {
	Market        string `json:"market"`
	Base          string `json:"base"`
	Quote         string `json:"quote"`
	BaseSymbol    string `json:"base_symbol"`
	QuoteSymbol   string `json:"quote_symbol"`
	BaseDecimals  int    `json:"base_decimals"`
	QuoteDecimals int    `json:"quote_decimals"`
	PriceDecimals int    `json:"price_decimals"`
	OrderBook     bool   `json:"order_book"`
	PoolID        uint64 `json:"pool_id,omitempty"`
	LastPrice     string `json:"last_price"`
	PoolPrice     string `json:"pool_price,omitempty"`
	BestBid       string `json:"best_bid"`
	BestAsk       string `json:"best_ask"`
	Open24h       string `json:"open_24h"`
	High24h       string `json:"high_24h"`
	Low24h        string `json:"low_24h"`
	Change24hPct  string `json:"change_24h_pct"`
	Volume24h     string `json:"volume_24h"`       // base
	QuoteVolume   string `json:"quote_volume_24h"` // quote
	Trades24h     int    `json:"trades_24h"`
	LastTradeTime int64  `json:"last_trade_time,omitempty"`
}

func (m *Market) ticker(mi *MarketInfo, now time.Time) tickerView {
	bm, qm := m.metaOf(mi.Base), m.metaOf(mi.Quote)
	pd := m.priceDecimals(mi)
	v := tickerView{Market: m.name(mi), Base: mi.Base, Quote: mi.Quote, BaseSymbol: bm.Symbol, QuoteSymbol: qm.Symbol,
		BaseDecimals: bm.Decimals, QuoteDecimals: qm.Decimals, PriceDecimals: pd, OrderBook: mi.HasBook, PoolID: mi.PoolID}
	disp := func(raw string) string {
		if raw == "" {
			return ""
		}
		return fmtRat(m.displayPrice(mi, parseRat(raw)), pd)
	}
	v.BestBid, v.BestAsk = disp(mi.BestBid), disp(mi.BestAsk)
	if mi.PoolPrice != nil {
		v.PoolPrice = fmtRat(m.displayPrice(mi, mi.PoolPrice), pd)
	}
	ts := m.trades[mi.Key]
	since := now.Add(-24 * time.Hour).UnixMilli()
	i := sort.Search(len(ts), func(i int) bool { return ts[i].TimeMs >= since })
	vol, qv := new(big.Rat), new(big.Rat)
	var open, high, low *big.Rat
	for _, t := range ts[i:] {
		p := parseRat(t.Price)
		if open == nil {
			open, high, low = p, p, p
		}
		if p.Cmp(high) > 0 {
			high = p
		}
		if p.Cmp(low) < 0 {
			low = p
		}
		vol.Add(vol, parseRat(t.Qty))
		qv.Add(qv, parseRat(t.Value))
	}
	v.Trades24h = len(ts) - i
	v.Volume24h = fmtRat(new(big.Rat).Mul(vol, pow10(-bm.Decimals)), bm.Decimals)
	v.QuoteVolume = fmtRat(new(big.Rat).Mul(qv, pow10(-qm.Decimals)), qm.Decimals)
	if len(ts) > 0 {
		last := ts[len(ts)-1]
		lp := parseRat(last.Price)
		v.LastPrice, v.LastTradeTime = disp(last.Price), last.TimeMs
		if open == nil && i > 0 { // nothing in 24h: the day is flat at the last price
			open, high, low = lp, lp, lp
		}
		if open != nil && open.Sign() > 0 {
			ch := new(big.Rat).Quo(new(big.Rat).Sub(lp, open), open)
			v.Change24hPct = fmtRat(ch.Mul(ch, big.NewRat(100, 1)), 2)
		}
	} else if mi.PoolPrice != nil {
		v.LastPrice = v.PoolPrice
	}
	if open != nil {
		v.Open24h, v.High24h, v.Low24h = disp(open.FloatString(18)), disp(high.FloatString(18)), disp(low.FloatString(18))
	}
	if v.Change24hPct == "" {
		v.Change24hPct = "0"
	}
	return v
}

// Intervals of the candles, in seconds.
var Intervals = map[string]int64{"1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400, "1w": 604800}

type Candle struct {
	Time   int64   `json:"time"` // unix seconds, start of the interval
	Open   float64 `json:"open"`
	High   float64 `json:"high"`
	Low    float64 `json:"low"`
	Close  float64 `json:"close"`
	Volume float64 `json:"volume"`       // base, display units
	QuoteV float64 `json:"quote_volume"` // quote, display units
	Trades int     `json:"trades"`
}

// candles returns candles of [from, to) (unix seconds), at most limit, newest last.
func (m *Market) candles(mi *MarketInfo, step, from, to int64, limit int) []Candle {
	ts := m.trades[mi.Key]
	f := m.displayPrice(mi, big.NewRat(1, 1))
	scale, _ := f.Float64()
	bScale, _ := pow10(-m.metaOf(mi.Base).Decimals).Float64()
	qScale, _ := pow10(-m.metaOf(mi.Quote).Decimals).Float64()
	i := sort.Search(len(ts), func(i int) bool { return ts[i].TimeMs >= from*1000 })
	var out []Candle
	for ; i < len(ts) && ts[i].TimeMs < to*1000; i++ {
		t := ts[i]
		p, _ := parseRat(t.Price).Float64()
		p *= scale
		q, _ := parseRat(t.Qty).Float64()
		v, _ := parseRat(t.Value).Float64()
		start := (t.TimeMs / 1000) / step * step
		if n := len(out); n > 0 && out[n-1].Time == start {
			c := &out[n-1]
			c.High, c.Low, c.Close = max(c.High, p), min(c.Low, p), p
			c.Volume += q * bScale
			c.QuoteV += v * qScale
			c.Trades++
			continue
		}
		out = append(out, Candle{Time: start, Open: p, High: p, Low: p, Close: p, Volume: q * bScale, QuoteV: v * qScale, Trades: 1})
	}
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out
}
