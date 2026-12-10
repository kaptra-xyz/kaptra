package main

import (
	"math"
	"math/rand"
	"testing"
)

func TestParseFeeds(t *testing.T) {
	syms := []string{"BTC", "ETH", "BNB", "SOL", "HYPE"}
	p, err := parseHyperliquid([]byte(`{"BTC":"97123.5","ETH":"3500.1","BNB":"700","SOL":"200.5","HYPE":"30.25","@1":"1"}`), syms)
	if err != nil || len(p) != 5 || p["HYPE"] != 30.25 || p["BTC"] != 97123.5 {
		t.Fatal(p, err)
	}
	p, err = parseCoingecko([]byte(`{"bitcoin":{"usd":96000.1},"hyperliquid":{"usd":31}}`), syms)
	if err != nil || len(p) != 2 || p["BTC"] != 96000.1 || p["HYPE"] != 31 {
		t.Fatal(p, err)
	}
	if _, err := parseHyperliquid([]byte(`{"BTC":"-1"}`), syms); err == nil {
		t.Fatal("want error")
	}
}

func TestFactor(t *testing.T) {
	var none *priceFeed
	if none.factor() != 1 || none.price("BTC") != 0 {
		t.Fatal("nil feed")
	}
	f := newPriceFeed([]string{"BTC"}, 0.5, "")
	if f.factor() != 1 {
		t.Fatal("no price yet")
	}
	f.set(map[string]float64{"BTC": 100000})
	f.set(map[string]float64{"BTC": 104000})
	if got := f.factor(); math.Abs(got-math.Sqrt(1.04)) > 1e-12 {
		t.Fatal(got)
	}
	f.set(map[string]float64{"BTC": 1000000})
	if f.factor() != 2 {
		t.Fatal("cap")
	}
}

func TestTakerFollowsTheMove(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	up := 0
	for i := 0; i < 1000; i++ {
		if takerBuys(rng, 1.0, 1.001, 0.5) {
			up++
		}
	}
	if up < 700 || up > 900 {
		t.Fatalf("taker bought %d/1000 times after a rise, want about 800", up)
	}
	if takerBuys(rng, 1.0, 1.001, 0.98) || !takerBuys(rng, 1.0, 0.999, 0.02) {
		t.Fatal("inventory limits must win")
	}
}
