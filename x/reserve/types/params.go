package types

import (
	"fmt"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// MaxFee bounds the fee governance may set, so that selling back stays open.
var MaxFee = math.LegacyNewDecWithPrec(5, 2)

// DefaultParams: buying off, 1% fee, $1 per account, $500 in all, from $0.10.
func DefaultParams() Params {
	return Params{
		Fee:          math.LegacyNewDecWithPrec(1, 2),
		MaxPerWallet: math.NewInt(1_000_000),
		MaxReserve:   math.NewInt(500_000_000),
		MinTrade:     math.NewInt(100_000),
		// all of the fee stays in the reserve until governance decides otherwise
		TreasuryShare: math.LegacyZeroDec(),
	}
}

func (p Params) Validate() error {
	if p.Fee.IsNil() || p.Fee.IsNegative() || p.Fee.GT(MaxFee) {
		return fmt.Errorf("fee must be within [0, %s]", MaxFee)
	}
	if s := p.TreasuryShare; !s.IsNil() && (s.IsNegative() || s.GT(math.LegacyOneDec())) {
		return fmt.Errorf("treasury_share must be within [0, 1]")
	}
	for _, v := range []math.Int{p.MaxPerWallet, p.MaxReserve, p.MinTrade} {
		if v.IsNil() || !v.IsPositive() {
			return fmt.Errorf("max_per_wallet, max_reserve and min_trade must be positive")
		}
	}
	return nil
}

func EmptyPool() Pool {
	z := math.ZeroInt()
	return Pool{VirtualQuote: z, Stock: z, InitialStock: z, Reserve: z, Sold: z, LastSupply: z, Burned: z}
}

func DefaultGenesis() *GenesisState { return &GenesisState{Params: DefaultParams(), Pool: EmptyPool()} }

func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	if err := gs.Pool.Validate(); err != nil {
		return err
	}
	sum, seen := math.ZeroInt(), map[string]bool{}
	for _, p := range gs.Positions {
		if _, err := sdk.AccAddressFromBech32(p.Address); err != nil {
			return err
		}
		if seen[p.Address] {
			return fmt.Errorf("duplicate position of %s", p.Address)
		}
		seen[p.Address] = true
		if p.Tokens.IsNil() || !p.Tokens.IsPositive() || p.Paid.IsNil() || p.Paid.IsNegative() {
			return fmt.Errorf("invalid position of %s", p.Address)
		}
		sum = sum.Add(p.Tokens)
	}
	if !sum.Equal(gs.Pool.Sold) {
		return fmt.Errorf("positions add up to %s, the pool says %s", sum, gs.Pool.Sold)
	}
	return nil
}
