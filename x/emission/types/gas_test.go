package types_test

import (
	"testing"

	"cosmossdk.io/math"

	"github.com/kaptra-xyz/kaptra/x/emission/types"
)

func dec(s string) math.LegacyDec { return math.LegacyMustNewDecFromStr(s) }

func TestGasPriceFollowsTheDollar(t *testing.T) {
	p := types.DefaultParams()
	cases := []struct {
		name, kptrUsd string // KPTR price in dollars, "" = no market
		want, source  string
	}{
		{"no market: the old fixed price", "", "0.0025", types.GasSourceFixed},
		{"cheap KPTR: never dearer than before", "0.05", "0.0025", types.GasSourceFixed + "|" + types.GasSourceMarket},
		{"$2 KPTR: exactly $0.0005 per 100k gas", "2", "0.0025", types.GasSourceMarket},
		{"$10 KPTR: five times less KPTR", "10", "0.0005", types.GasSourceMarket},
		{"$100 KPTR", "100", "0.00005", types.GasSourceMarket},
		{"$10,000 KPTR: the floor", "10000", "0.00001", types.GasSourceMarket},
	}
	for _, c := range cases {
		rate, ok := math.LegacyZeroDec(), false
		if c.kptrUsd != "" {
			// ukptr per micro-dollar = 1 / (dollars per KPTR)
			rate, ok = math.LegacyOneDec().Quo(dec(c.kptrUsd)), true
		}
		got, src := p.GasPriceFrom(rate, ok)
		if !got.Equal(dec(c.want)) {
			t.Errorf("%s: gas price %s, want %s", c.name, got, c.want)
		}
		if c.source != types.GasSourceFixed+"|"+types.GasSourceMarket && src != c.source {
			t.Errorf("%s: source %s, want %s", c.name, src, c.source)
		}
		if ok {
			// 100k gas never costs more than $0.0005 above the floor
			usd := got.MulInt64(types.GasPer100k).Quo(rate)
			if usd.GT(dec("500")) && got.GT(p.MinGas()) {
				t.Errorf("%s: 100k gas costs %s micro-dollars", c.name, usd)
			}
		}
	}
}

func TestGasParamsValidate(t *testing.T) {
	off := types.DefaultParams()
	off.UsdGasPrice, off.MinGasPrice, off.MaxGasPrice = math.LegacyDec{}, math.LegacyDec{}, math.LegacyDec{}
	if err := off.Validate(); err != nil {
		t.Fatalf("params from before v13-usd-gas must stay valid: %v", err)
	}
	if off.UsdGasOn() {
		t.Fatal("empty gas params must leave pricing to validators")
	}
	bad := map[string]func(*types.Params){
		"min without max": func(p *types.Params) { p.MaxGasPrice = math.LegacyZeroDec() },
		"zero floor":      func(p *types.Params) { p.MinGasPrice = math.LegacyZeroDec() },
		"floor over cap":  func(p *types.Params) { p.MinGasPrice = dec("0.01") },
		"huge cap":        func(p *types.Params) { p.MaxGasPrice = dec("2"); p.MinGasPrice = dec("1") },
		"negative usd":    func(p *types.Params) { p.UsdGasPrice = dec("-1") },
	}
	for name, f := range bad {
		p := types.DefaultParams()
		f(&p)
		if p.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
