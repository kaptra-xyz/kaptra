package types

import (
	"cosmossdk.io/math"
)

// Curve math. The curve is a constant product with virtual reserves:
//   x = virtual_quote + quote_reserve, y = virtual_tokens - tokens_sold,
//   x * y >= virtual_quote * virtual_tokens.
// Every rounding goes in favour of the curve, so it can always pay sellers.

func ceilDiv(a, b math.Int) math.Int {
	q, r := a.Quo(b), a.Mod(b)
	if r.IsPositive() {
		q = q.AddRaw(1)
	}
	return q
}

func (l Launch) k() math.Int         { return l.VirtualQuote.Mul(l.VirtualTokens) }
func (l Launch) x() math.Int         { return l.VirtualQuote.Add(l.QuoteReserve) }
func (l Launch) y() math.Int         { return l.VirtualTokens.Sub(l.TokensSold) }
func (l Launch) Remaining() math.Int { return l.CurveSupply.Sub(l.TokensSold) }

// Creator returns the creator's share minted at launch (0 for launches made
// before v6-launch-supply, which have no such field in the store).
func (l Launch) CreatorShare() math.Int {
	if l.CreatorTokens.IsNil() {
		return math.ZeroInt()
	}
	return l.CreatorTokens
}

// PoolTokens returns the tokens that go to the exchange pool at graduation.
func (l Launch) PoolTokens() math.Int { return l.TotalSupply.Sub(l.CurveSupply).Sub(l.CreatorShare()) }

// feeOf returns ceil(amount * fee).
func feeOf(amount math.Int, fee math.LegacyDec) math.Int {
	return fee.MulInt(amount).Ceil().TruncateInt()
}

// BuyResult describes a buy.
type BuyResult struct {
	TokensOut math.Int // tokens to the buyer
	Net       math.Int // quote added to the curve
	Fee       math.Int // quote fee
	Refund    math.Int // quote returned to the buyer (curve sold out)
}

// Buy computes a buy that spends gross quote (fee included).
func (l Launch) Buy(gross math.Int, fee math.LegacyDec) (BuyResult, error) {
	if gross.IsNil() || !gross.IsPositive() {
		return BuyResult{}, ErrInvalidAmount
	}
	remaining := l.Remaining()
	if !remaining.IsPositive() {
		return BuyResult{}, ErrSoldOut
	}
	f := feeOf(gross, fee)
	net := gross.Sub(f)
	if !net.IsPositive() {
		return BuyResult{}, ErrInvalidAmount
	}
	x, y := l.x(), l.y()
	newY := ceilDiv(l.k(), x.Add(net))
	out := y.Sub(newY)
	if out.GT(remaining) {
		// the curve sells out: take only what is needed and refund the rest
		out = remaining
		net = ceilDiv(l.k(), y.Sub(out)).Sub(x)
		// gross = net / (1 - fee), rounded up
		used := math.LegacyNewDecFromInt(net).Quo(math.LegacyOneDec().Sub(fee)).Ceil().TruncateInt()
		if used.GT(gross) {
			used = gross
		}
		f = used.Sub(net)
		return BuyResult{TokensOut: out, Net: net, Fee: f, Refund: gross.Sub(used)}, nil
	}
	if !out.IsPositive() {
		return BuyResult{}, ErrInvalidAmount
	}
	return BuyResult{TokensOut: out, Net: net, Fee: f, Refund: math.ZeroInt()}, nil
}

// Sell computes the quote paid for tokens. It returns the gross amount
// taken from the curve and the fee; the seller gets gross - fee.
func (l Launch) Sell(tokens math.Int, fee math.LegacyDec) (gross, f math.Int, err error) {
	if tokens.IsNil() || !tokens.IsPositive() || tokens.GT(l.TokensSold) {
		return math.Int{}, math.Int{}, ErrInvalidAmount
	}
	x := l.x()
	newX := ceilDiv(l.k(), l.y().Add(tokens))
	gross = x.Sub(newX)
	if gross.GT(l.QuoteReserve) {
		gross = l.QuoteReserve
	}
	if !gross.IsPositive() {
		return math.Int{}, math.Int{}, ErrInvalidAmount
	}
	f = feeOf(gross, fee)
	if f.GTE(gross) {
		return math.Int{}, math.Int{}, ErrInvalidAmount
	}
	return gross, f, nil
}

// Price returns the spot price of one base unit of the token in quote base units.
func (l Launch) Price() math.LegacyDec {
	return math.LegacyNewDecFromInt(l.x()).QuoInt(l.y())
}

// Progress returns the sold share of the curve, 0..1.
func (l Launch) Progress() math.LegacyDec {
	if l.Graduated {
		return math.LegacyOneDec()
	}
	return math.LegacyNewDecFromInt(l.TokensSold).QuoInt(l.CurveSupply)
}
