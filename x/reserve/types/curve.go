package types

import (
	"fmt"

	"cosmossdk.io/math"
)

// Curve math: a constant product of (virtual_quote + reserve) and stock. Every
// rounding goes in favour of the reserve. The rule that must always hold is
//
//	virtual_quote * sold <= reserve * stock
//
// which means: if every buyer sells everything back, the reserve can pay.

func ceilDiv(a, b math.Int) math.Int {
	q, r := a.Quo(b), a.Mod(b)
	if r.IsPositive() {
		q = q.AddRaw(1)
	}
	return q
}

func (p Pool) IsOpen() bool { return p.QuoteDenom != "" }

func (p Pool) x() math.Int { return p.VirtualQuote.Add(p.Reserve) }

// Price of one base unit of KPTR in base units of the dollar coin.
func (p Pool) Price() math.LegacyDec {
	if !p.IsOpen() {
		return math.LegacyZeroDec()
	}
	return math.LegacyNewDecFromInt(p.x()).QuoInt(p.Stock)
}

// Solvent reports whether the reserve can buy back everything it sold.
func (p Pool) Solvent() bool {
	return p.VirtualQuote.Mul(p.Sold).LTE(p.Reserve.Mul(p.Stock))
}

func (p Pool) Validate() error {
	for _, v := range []math.Int{p.VirtualQuote, p.Stock, p.InitialStock, p.Reserve, p.Sold, p.LastSupply, p.Burned} {
		if v.IsNil() || v.IsNegative() {
			return fmt.Errorf("invalid pool amounts")
		}
	}
	if !p.IsOpen() {
		return nil
	}
	if !p.VirtualQuote.IsPositive() || !p.Stock.IsPositive() || !p.InitialStock.IsPositive() {
		return fmt.Errorf("virtual_quote and stock must be positive")
	}
	if !p.Solvent() {
		return fmt.Errorf("the reserve does not cover the KPTR it sold")
	}
	return nil
}

func feeOf(amount math.Int, fee math.LegacyDec) math.Int {
	return fee.MulInt(amount).Ceil().TruncateInt()
}

// Buy spends pay dollars. The fee is added to the reserve after the trade.
func (p Pool) Buy(pay math.Int, fee math.LegacyDec) (Pool, math.Int, error) {
	if pay.IsNil() || !pay.IsPositive() {
		return p, math.Int{}, ErrInvalidAmount
	}
	net := pay.Sub(feeOf(pay, fee))
	if !net.IsPositive() {
		return p, math.Int{}, ErrInvalidAmount
	}
	stock := ceilDiv(p.x().Mul(p.Stock), p.x().Add(net))
	out := p.Stock.Sub(stock)
	if !out.IsPositive() {
		return p, math.Int{}, ErrInvalidAmount
	}
	p.Stock, p.Reserve, p.Sold = stock, p.Reserve.Add(pay), p.Sold.Add(out)
	return p, out, nil
}

// Sell returns tokens to the stock and pays dollars, less the fee.
func (p Pool) Sell(tokens math.Int, fee math.LegacyDec) (Pool, math.Int, error) {
	if tokens.IsNil() || !tokens.IsPositive() || tokens.GT(p.Sold) {
		return p, math.Int{}, ErrInvalidAmount
	}
	stock := p.Stock.Add(tokens)
	gross := p.x().Sub(ceilDiv(p.x().Mul(p.Stock), stock))
	paid := gross.Sub(feeOf(gross, fee))
	if !paid.IsPositive() || paid.GT(p.Reserve) {
		return p, math.Int{}, ErrInvalidAmount
	}
	p.Stock, p.Reserve, p.Sold = stock, p.Reserve.Sub(paid), p.Sold.Sub(tokens)
	return p, paid, nil
}

// ApplyBurn takes the burned amount out of the stock, which raises the price,
// but only as far as the dollars in the reserve cover the buyers and never
// below a tenth of the first stock.
func (p Pool) ApplyBurn(burned math.Int) Pool {
	floor := p.InitialStock.QuoRaw(StockFloorDivisor)
	if p.Sold.IsPositive() {
		floor = math.MaxInt(floor, ceilDiv(p.VirtualQuote.Mul(p.Sold), p.Reserve))
	}
	floor = math.MaxInt(floor, math.OneInt())
	if next := math.MaxInt(p.Stock.Sub(burned), floor); next.LT(p.Stock) {
		p.Stock = next
	}
	return p
}
