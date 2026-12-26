package types

import "cosmossdk.io/math"

// Gas price sources reported by Query/GasPrice.
const (
	GasSourceMarket     = "market"
	GasSourceFixed      = "fixed"
	GasSourceValidators = "validators"
)

// GasPer100k is the gas of the reference transaction (about one plain
// transfer with a safety margin) used to show fees in KPTR and dollars.
const GasPer100k = 100_000

// Defaults of v13-usd-gas: $0.0005 per 100,000 gas, between 0.00001 and
// 0.0025 ukptr per gas (0.0025 is the price every node asked before).
var (
	DefaultUsdGasPrice = math.LegacyNewDecWithPrec(5, 3)
	DefaultMinGasPrice = math.LegacyNewDecWithPrec(1, 5)
	DefaultMaxGasPrice = math.LegacyNewDecWithPrec(25, 4)
)

func decOrZero(d math.LegacyDec) math.LegacyDec {
	if d.IsNil() {
		return math.LegacyZeroDec()
	}
	return d
}

// UsdGasOn tells whether the network sets the gas price itself (after
// v13-usd-gas): a positive max_gas_price. Before, every validator used its
// own minimum-gas-prices and blocks checked no fee.
func (p Params) UsdGasOn() bool { return decOrZero(p.MaxGasPrice).IsPositive() }

// MinGas, MaxGas and UsdGas read the gas params with nil as zero (params
// written before v13-usd-gas have no such fields).
func (p Params) MinGas() math.LegacyDec { return decOrZero(p.MinGasPrice) }
func (p Params) MaxGas() math.LegacyDec { return decOrZero(p.MaxGasPrice) }
func (p Params) UsdGas() math.LegacyDec { return decOrZero(p.UsdGasPrice) }

// GasPriceFrom prices gas in ukptr from a KPTR price (ukptr per
// micro-dollar, ok = false without a market): usd_gas_price converted to
// KPTR, kept within [min_gas_price, max_gas_price]; max_gas_price without a
// market price.
func (p Params) GasPriceFrom(kptrPerUsd math.LegacyDec, ok bool) (math.LegacyDec, string) {
	lo, hi := p.MinGas(), p.MaxGas()
	if !ok || !kptrPerUsd.IsPositive() || !p.UsdGas().IsPositive() {
		return hi, GasSourceFixed
	}
	price := p.UsdGas().Mul(kptrPerUsd)
	if price.GT(hi) {
		price = hi
	}
	if price.LT(lo) {
		price = lo
	}
	return price, GasSourceMarket
}
