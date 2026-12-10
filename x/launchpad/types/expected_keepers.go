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
	GetBalance(ctx context.Context, addr sdk.AccAddress, denom string) sdk.Coin
	GetDenomMetaData(ctx context.Context, denom string) (banktypes.Metadata, bool)
	BurnCoins(ctx context.Context, moduleName string, amt sdk.Coins) error
	SendCoinsFromModuleToAccount(ctx context.Context, senderModule string, recipientAddr sdk.AccAddress, amt sdk.Coins) error
	SendCoinsFromAccountToModule(ctx context.Context, senderAddr sdk.AccAddress, recipientModule string, amt sdk.Coins) error
}

// TokenFactoryKeeper creates the launched tokens with a locked supply.
type TokenFactoryKeeper interface {
	CreateLockedToken(ctx context.Context, creator, subdenom, name, symbol, description, uri string,
		decimals uint32, supply math.Int, to sdk.AccAddress) (string, error)
}

// DexKeeper lists graduated tokens and swaps fees to KPTR.
type DexKeeper interface {
	CreatePoolFromModule(ctx context.Context, creator sdk.AccAddress, denomX string, amountX math.Int, denomY string, amountY math.Int) (uint64, math.Int, error)
	SwapExactIn(ctx context.Context, sender sdk.AccAddress, denomIn string, amountIn math.Int, routes []uint64, denomOut string, minOut math.Int) (math.Int, error)
	// PoolForPair returns the pool of two denoms and its reserve of denomA.
	PoolForPair(ctx context.Context, denomA, denomB string) (id uint64, reserveA math.Int, found bool, err error)
}
