package types

import (
	"errors"
	"fmt"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// NativeDenom is the base unit of KPTR.
const NativeDenom = "ukptr"

// MaxTakerFee caps the taker fee at 1%.
var MaxTakerFee = math.LegacyNewDecWithPrec(1, 2)

// DefaultParams: 0.1% taker fee, makers pay nothing, prices in KPTR, orders
// worth at least 0.01 of the quote token, 200 open orders per account and up
// to 100 fills per incoming order.
func DefaultParams() Params {
	return Params{
		TakerFee:      math.LegacyNewDecWithPrec(1, 3),
		QuoteDenoms:   []string{NativeDenom},
		MinNotional:   math.NewInt(10_000),
		MaxOpenOrders: 200,
		MaxFills:      100,
	}
}

// Validate validates the params.
func (p Params) Validate() error {
	if p.TakerFee.IsNil() || p.TakerFee.IsNegative() || p.TakerFee.GT(MaxTakerFee) {
		return fmt.Errorf("taker_fee must be within [0, %s], got %s", MaxTakerFee, p.TakerFee)
	}
	if len(p.QuoteDenoms) == 0 {
		return errors.New("quote_denoms must not be empty")
	}
	seen := map[string]bool{}
	for _, d := range p.QuoteDenoms {
		if err := sdk.ValidateDenom(d); err != nil {
			return fmt.Errorf("quote denom: %w", err)
		}
		if seen[d] {
			return fmt.Errorf("duplicate quote denom %s", d)
		}
		seen[d] = true
	}
	if p.MinNotional.IsNil() || !p.MinNotional.IsPositive() {
		return errors.New("min_notional must be positive")
	}
	if p.MaxOpenOrders == 0 || p.MaxOpenOrders > 10_000 {
		return errors.New("max_open_orders must be within [1, 10000]")
	}
	if p.MaxFills == 0 || p.MaxFills > 1000 {
		return errors.New("max_fills must be within [1, 1000]")
	}
	return nil
}

func (p Params) quoteRank(denom string) int {
	for i, d := range p.QuoteDenoms {
		if d == denom {
			return i
		}
	}
	return -1
}

// ValidateMarket checks that base/quote is the canonical market of the pair.
func (p Params) ValidateMarket(base, quote string) error {
	for _, d := range []string{base, quote} {
		if err := sdk.ValidateDenom(d); err != nil {
			return fmt.Errorf("%w: %s", ErrInvalidDenom, err)
		}
	}
	if base == quote {
		return fmt.Errorf("%w: base and quote are both %s", ErrInvalidMarket, base)
	}
	q := p.quoteRank(quote)
	if q < 0 {
		return fmt.Errorf("%w: %s is not a quote denom (allowed %v)", ErrInvalidMarket, quote, p.QuoteDenoms)
	}
	if b := p.quoteRank(base); b >= 0 && b < q {
		return fmt.Errorf("%w: the market is %s/%s, not %s/%s", ErrInvalidMarket, quote, base, base, quote)
	}
	return nil
}

// CanonicalMarket returns the market (base, quote) for a pair in any order,
// or ok=false when neither side is a quote denom.
func (p Params) CanonicalMarket(x, y string) (base, quote string, ok bool) {
	rx, ry := p.quoteRank(x), p.quoteRank(y)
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
