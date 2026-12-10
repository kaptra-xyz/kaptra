package types

import (
	"errors"
	"fmt"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// NativeDenom is the base unit of KPTR.
const NativeDenom = "ukptr"

// MinimumLiquidity shares are locked forever when a pool is created, so the
// share price can never be pushed to a level where rounding steals deposits.
var MinimumLiquidity = math.NewInt(1000)

// MaxSwapFee caps the pool fee at 10%.
var MaxSwapFee = math.LegacyNewDecWithPrec(1, 1)

// DefaultParams: 0.3% swap fee for liquidity providers, 100 KPTR burned for
// every new pool, tokens are paired with KPTR.
func DefaultParams() Params {
	return Params{
		SwapFee:         math.LegacyNewDecWithPrec(3, 3),
		PoolCreationFee: math.NewInt(100_000_000),
		FeeDenom:        NativeDenom,
		QuoteDenoms:     []string{NativeDenom},
	}
}

// Validate validates the params.
func (p Params) Validate() error {
	if p.SwapFee.IsNil() || p.SwapFee.IsNegative() || p.SwapFee.GT(MaxSwapFee) {
		return fmt.Errorf("swap_fee must be within [0, %s], got %s", MaxSwapFee, p.SwapFee)
	}
	if p.PoolCreationFee.IsNil() || p.PoolCreationFee.IsNegative() {
		return errors.New("pool_creation_fee must not be negative")
	}
	if err := sdk.ValidateDenom(p.FeeDenom); err != nil {
		return fmt.Errorf("fee_denom: %w", err)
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
	return nil
}

// IsQuoteDenom reports whether denom may be the quote side of a pool.
func (p Params) IsQuoteDenom(denom string) bool {
	for _, d := range p.QuoteDenoms {
		if d == denom {
			return true
		}
	}
	return false
}
