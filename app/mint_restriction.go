package app

import (
	"context"
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// NativeMintRestriction refuses to mint the native denom, whoever asks.
// Together with the per-block supply check of the emission module it
// guarantees the hard cap of 1,000,000,000 KPTR. Other denoms (IBC vouchers
// such as USDC that arrived from another chain, and later our own stablecoin)
// can still be minted by the modules allowed to do so.
func NativeMintRestriction(_ context.Context, coins sdk.Coins) error {
	if amt := coins.AmountOf(BondDenom); amt.IsPositive() {
		return fmt.Errorf("minting %s%s refused: KPTR supply is fixed at genesis", amt, BondDenom)
	}
	return nil
}
