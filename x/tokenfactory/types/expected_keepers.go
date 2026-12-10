package types

import (
	"context"

	"cosmossdk.io/core/address"
	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
)

type AccountKeeper interface {
	GetModuleAddress(name string) sdk.AccAddress
	GetModuleAccount(ctx context.Context, name string) sdk.ModuleAccountI
	AddressCodec() address.Codec
}

type BankKeeper interface {
	GetSupply(ctx context.Context, denom string) sdk.Coin
	GetDenomMetaData(ctx context.Context, denom string) (banktypes.Metadata, bool)
	SetDenomMetaData(ctx context.Context, denomMetaData banktypes.Metadata)
	MintCoins(ctx context.Context, moduleName string, amt sdk.Coins) error
	BurnCoins(ctx context.Context, moduleName string, amt sdk.Coins) error
	SendCoinsFromModuleToAccount(ctx context.Context, senderModule string, recipientAddr sdk.AccAddress, amt sdk.Coins) error
	SendCoinsFromAccountToModule(ctx context.Context, senderAddr sdk.AccAddress, recipientModule string, amt sdk.Coins) error
	SendCoinsFromModuleToModule(ctx context.Context, senderModule, recipientModule string, amt sdk.Coins) error
}

// FeeRouter prices KPTR in dollars and takes dollar creation fees (the
// launchpad, which already keeps a manipulation-resistant KPTR price for its
// buyback and splits fees between the treasury and the KPTR buyback).
type FeeRouter interface {
	// KptrPerUsdUnit returns how many ukptr one base unit of a dollar
	// stablecoin buys at the moving-average price, or false if no deep,
	// warmed-up KPTR pool exists for any of the denoms.
	KptrPerUsdUnit(ctx context.Context, usdDenoms []string) (math.LegacyDec, bool, error)
	// CollectFee takes fee from payer into the launchpad fee pool.
	CollectFee(ctx context.Context, payer sdk.AccAddress, fee sdk.Coin) error
}
