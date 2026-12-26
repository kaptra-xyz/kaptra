package types

import (
	"context"

	"cosmossdk.io/core/address"
	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

type AccountKeeper interface {
	GetModuleAddress(name string) sdk.AccAddress
	GetModuleAccount(ctx context.Context, name string) sdk.ModuleAccountI
	AddressCodec() address.Codec
}

type BankKeeper interface {
	GetBalance(ctx context.Context, addr sdk.AccAddress, denom string) sdk.Coin
	GetSupply(ctx context.Context, denom string) sdk.Coin
	SendCoinsFromModuleToModule(ctx context.Context, senderModule, recipientModule string, amt sdk.Coins) error
	BurnCoins(ctx context.Context, moduleName string, amt sdk.Coins) error
}

// KptrPricer prices KPTR in dollars for the dollar-priced gas price (the
// launchpad's manipulation-resistant moving average over the network's
// dollar stablecoins).
type KptrPricer interface {
	// KptrPerUsdUnit returns ukptr per micro-dollar, or false when KPTR has
	// no deep, warmed-up market.
	KptrPerUsdUnit(ctx context.Context) (math.LegacyDec, bool, error)
}
