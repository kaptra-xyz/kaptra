package types

import (
	"errors"
	"fmt"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

var unit = math.NewInt(1_000_000) // 10^6

// DefaultQuote returns the recommended curve for a 6-decimal stablecoin:
// start at 5,000 virtual, ~14,170 raised when the curve sells out,
// 2 to create a token, 300 when it moves to the exchange.
func DefaultQuote(denom, symbol string) QuoteConfig {
	return QuoteConfig{
		Denom: denom, Symbol: symbol, Decimals: 6,
		VirtualReserve: math.NewInt(5_000).Mul(unit),
		CreationFee:    math.NewInt(2).Mul(unit),
		GraduationFee:  math.NewInt(300).Mul(unit),
	}
}

// DefaultParams: no currency is accepted until governance adds the IBC
// denoms of USDC (Noble) and USDT (Kava). 1% trade fee, half of all fees to
// the treasury, half to buying back and burning KPTR.
func DefaultParams() Params {
	return Params{
		Quotes:              nil,
		TradeFee:            math.LegacyNewDecWithPrec(1, 2),
		Treasury:            "",
		TreasuryRatio:       math.LegacyNewDecWithPrec(5, 1),
		BuybackMaxPoolShare: math.LegacyNewDecWithPrec(5, 3),
		TotalSupply:         math.NewInt(1_000_000_000).Mul(unit),
		CurveSupply:         math.NewInt(793_100_000).Mul(unit),
		VirtualTokenReserve: math.NewInt(1_073_000_000).Mul(unit),
	}
}

func checkDec(name string, d math.LegacyDec, max math.LegacyDec) error {
	if d.IsNil() || d.IsNegative() || d.GT(max) {
		return fmt.Errorf("%s must be within [0, %s]", name, max)
	}
	return nil
}

func (p Params) Validate() error {
	if err := checkDec("trade_fee", p.TradeFee, math.LegacyNewDecWithPrec(1, 1)); err != nil {
		return err
	}
	if err := checkDec("treasury_ratio", p.TreasuryRatio, math.LegacyOneDec()); err != nil {
		return err
	}
	if err := checkDec("buyback_max_pool_share", p.BuybackMaxPoolShare, math.LegacyNewDecWithPrec(1, 1)); err != nil {
		return err
	}
	if p.Treasury != "" {
		if _, err := sdk.AccAddressFromBech32(p.Treasury); err != nil {
			return fmt.Errorf("treasury: %w", err)
		}
	}
	for _, v := range []math.Int{p.TotalSupply, p.CurveSupply, p.VirtualTokenReserve} {
		if v.IsNil() || !v.IsPositive() {
			return errors.New("supplies must be positive")
		}
	}
	if !p.CurveSupply.LT(p.TotalSupply) {
		return errors.New("curve_supply must be below total_supply (the rest goes to the exchange pool)")
	}
	if !p.VirtualTokenReserve.GT(p.CurveSupply) {
		return errors.New("virtual_token_reserve must exceed curve_supply")
	}
	seen := map[string]bool{}
	for _, q := range p.Quotes {
		if err := sdk.ValidateDenom(q.Denom); err != nil {
			return fmt.Errorf("quote denom: %w", err)
		}
		if q.Denom == NativeDenom {
			return errors.New("KPTR can not be a launchpad quote currency")
		}
		if seen[q.Denom] {
			return fmt.Errorf("duplicate quote %s", q.Denom)
		}
		seen[q.Denom] = true
		for _, v := range []math.Int{q.VirtualReserve, q.CreationFee, q.GraduationFee} {
			if v.IsNil() || v.IsNegative() {
				return fmt.Errorf("quote %s: amounts must not be negative", q.Denom)
			}
		}
		if !q.VirtualReserve.IsPositive() {
			return fmt.Errorf("quote %s: virtual_reserve must be positive", q.Denom)
		}
	}
	return nil
}

// Quote returns the config of an accepted quote denom.
func (p Params) Quote(denom string) (QuoteConfig, bool) {
	for _, q := range p.Quotes {
		if q.Denom == denom {
			return q, true
		}
	}
	return QuoteConfig{}, false
}

// Launch size bounds (v6-launch-supply). A creator picks the total supply of
// their token, for example a game currency that does not need a billion
// coins, and may take up to 20% of it at launch.
var (
	MinLaunchSupply = math.NewInt(1_000).Mul(unit)             // 1,000 tokens
	MaxLaunchSupply = math.NewInt(1_000_000_000_000).Mul(unit) // 1,000,000,000,000 tokens
	MaxCreatorShare = math.LegacyNewDecWithPrec(2, 1)          // 20%
)

// LaunchSupply is the split of one launch's supply.
type LaunchSupply struct {
	Total         math.Int // minted once, never more
	Creator       math.Int // sent to the creator at launch
	Curve         math.Int // sold on the bonding curve
	VirtualTokens math.Int // the curve's virtual token reserve
}

// Pool returns the tokens that go to the exchange pool when the curve sells out.
func (s LaunchSupply) Pool() math.Int { return s.Total.Sub(s.Creator).Sub(s.Curve) }

// LaunchSupply splits a launch. total empty or zero means the default from
// params; share empty means 0. What is not the creator's is split between
// the curve and the pool in the same proportions as the default supply, so
// the curve raises the same amount of quote and the price only scales with
// the number of tokens: fewer tokens, higher price per token.
func (p Params) LaunchSupply(total math.Int, share math.LegacyDec) (LaunchSupply, error) {
	if total.IsNil() || total.IsZero() {
		total = p.TotalSupply
	} else if total.LT(MinLaunchSupply) || total.GT(MaxLaunchSupply) {
		return LaunchSupply{}, fmt.Errorf("%w: total supply must be 1,000 to 1,000,000,000,000 tokens (%s to %s base units)",
			ErrInvalidAmount, MinLaunchSupply, MaxLaunchSupply)
	}
	if share.IsNil() {
		share = math.LegacyZeroDec()
	}
	if share.IsNegative() || share.GT(MaxCreatorShare) {
		return LaunchSupply{}, fmt.Errorf("%w: creator share must be 0 to %s", ErrInvalidAmount, MaxCreatorShare)
	}
	creator := share.MulInt(total).TruncateInt()
	market := total.Sub(creator)
	s := LaunchSupply{
		Total:         total,
		Creator:       creator,
		Curve:         market.Mul(p.CurveSupply).Quo(p.TotalSupply),
		VirtualTokens: market.Mul(p.VirtualTokenReserve).Quo(p.TotalSupply),
	}
	if !s.Curve.IsPositive() || !s.Pool().IsPositive() || !s.VirtualTokens.GT(s.Curve) {
		return LaunchSupply{}, fmt.Errorf("%w: supply too small to split", ErrInvalidAmount)
	}
	return s, nil
}
