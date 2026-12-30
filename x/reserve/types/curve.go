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

// feeOf returns the fee of a trade and the part of it for the treasury.
func (p Params) feeOf(amount math.Int) (fee, treasury math.Int) {
	fee = p.Fee.MulInt(amount).Ceil().TruncateInt()
	if p.TreasuryShare.IsNil() { // params written before the field existed
		return fee, math.ZeroInt()
	}
	return fee, p.TreasuryShare.MulInt(fee).TruncateInt()
}

// Buy spends pay dollars and returns the KPTR and the treasury's dollars. The
// rest of the fee is added to the reserve after the trade.
func (p Pool) Buy(pay math.Int, params Params) (_ Pool, out, treasury math.Int, _ error) {
	if pay.IsNil() || !pay.IsPositive() {
		return p, math.Int{}, math.Int{}, ErrInvalidAmount
	}
	fee, treasury := params.feeOf(pay)
	net := pay.Sub(fee)
	if !net.IsPositive() {
		return p, math.Int{}, math.Int{}, ErrInvalidAmount
	}
	stock := ceilDiv(p.x().Mul(p.Stock), p.x().Add(net))
	out = p.Stock.Sub(stock)
	if !out.IsPositive() {
		return p, math.Int{}, math.Int{}, ErrInvalidAmount
	}
	p.Stock, p.Reserve, p.Sold = stock, p.Reserve.Add(pay).Sub(treasury), p.Sold.Add(out)
	return p, out, treasury, nil
}

// Sell returns tokens to the stock; the seller gets the dollars less the fee,
// the treasury its part of the fee.
func (p Pool) Sell(tokens math.Int, params Params) (_ Pool, paid, treasury math.Int, _ error) {
	if tokens.IsNil() || !tokens.IsPositive() || tokens.GT(p.Sold) {
		return p, math.Int{}, math.Int{}, ErrInvalidAmount
	}
	stock := p.Stock.Add(tokens)
	gross := p.x().Sub(ceilDiv(p.x().Mul(p.Stock), stock))
	fee, treasury := params.feeOf(gross)
	paid = gross.Sub(fee)
	if !paid.IsPositive() || paid.Add(treasury).GT(p.Reserve) {
		return p, math.Int{}, math.Int{}, ErrInvalidAmount
	}
	p.Stock, p.Reserve, p.Sold = stock, p.Reserve.Sub(paid).Sub(treasury), p.Sold.Sub(tokens)
	return p, paid, treasury, nil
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
