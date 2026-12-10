package app

import (
	"context"
	"testing"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

func TestNativeMintRestriction(t *testing.T) {
	ctx := context.Background()
	if err := NativeMintRestriction(ctx, sdk.NewCoins(sdk.NewCoin(BondDenom, math.NewInt(1)))); err == nil {
		t.Fatal("minting ukptr must be refused")
	}
	mixed := sdk.NewCoins(sdk.NewCoin(BondDenom, math.NewInt(1)), sdk.NewCoin("ibc/ABC", math.NewInt(5)))
	if err := NativeMintRestriction(ctx, mixed); err == nil {
		t.Fatal("a batch that contains ukptr must be refused")
	}
	if err := NativeMintRestriction(ctx, sdk.NewCoins(sdk.NewCoin("ibc/ABC", math.NewInt(5)))); err != nil {
		t.Fatalf("IBC vouchers must be mintable: %v", err)
	}
}
