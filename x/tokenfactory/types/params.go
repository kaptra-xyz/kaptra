package types

import (
	"fmt"
	"strings"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// DefaultCreationFee is 100 KPTR: since v9-usd-fee only the fallback used
// when the fee is paid in KPTR and KPTR has no reliable market price yet.
var DefaultCreationFee = sdk.NewCoins(sdk.NewCoin(NativeDenom, math.NewInt(100_000_000)))

// NativeDenom is KPTR.
const NativeDenom = "ukptr"

// DefaultUsdFee is $10 (6 decimals): above Solana and Base, below Ethereum and Tron.
var DefaultUsdFee = math.NewInt(10_000_000)

// DefaultReservedSymbols are tickers that a factory token may not take.
var DefaultReservedSymbols = []string{
	"KPTR", "KAPTRA", "UKPTR",
	"USD", "USDC", "USDT", "DAI", "EUR", "EURC", "PYUSD", "FDUSD",
	"BTC", "WBTC", "ETH", "WETH", "ATOM", "SOL", "BNB", "XRP", "ADA", "DOGE", "TRX",
	"TON", "DOT", "AVAX", "LINK", "MATIC", "POL", "OSMO", "TIA", "NTRN", "INJ",
}

func DefaultParams() Params {
	return Params{
		DenomCreationFee: DefaultCreationFee,
		FeeBurnRatio:     math.LegacyOneDec(),
		ReservedSymbols:  DefaultReservedSymbols,
		UsdFee:           DefaultUsdFee,
	}
}

func (p Params) Validate() error {
	if err := p.DenomCreationFee.Validate(); err != nil {
		return fmt.Errorf("invalid creation fee: %w", err)
	}
	if p.FeeBurnRatio.IsNil() || p.FeeBurnRatio.IsNegative() || p.FeeBurnRatio.GT(math.LegacyOneDec()) {
		return fmt.Errorf("fee_burn_ratio must be within [0, 1]")
	}
	for _, s := range p.ReservedSymbols {
		if s == "" {
			return fmt.Errorf("empty reserved symbol")
		}
	}
	if !p.UsdFee.IsNil() && p.UsdFee.IsNegative() {
		return fmt.Errorf("usd_fee must not be negative")
	}
	seen := map[string]bool{}
	for _, d := range p.UsdDenoms {
		if err := sdk.ValidateDenom(d); err != nil {
			return fmt.Errorf("invalid usd denom %q: %w", d, err)
		}
		if d == NativeDenom || seen[d] {
			return fmt.Errorf("usd_denoms: %q is KPTR or listed twice", d)
		}
		seen[d] = true
	}
	return nil
}

// UsdFeeOrZero returns usd_fee, zero when unset (params stored before
// v9-usd-fee).
func (p Params) UsdFeeOrZero() math.Int {
	if p.UsdFee.IsNil() {
		return math.ZeroInt()
	}
	return p.UsdFee
}

// IsReserved reports whether symbol is reserved (case-insensitive).
func (p Params) IsReserved(symbol string) bool {
	for _, s := range p.ReservedSymbols {
		if strings.EqualFold(s, symbol) {
			return true
		}
	}
	return false
}
