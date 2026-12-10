package types

import (
	"context"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

type BankKeeper interface {
	SendCoins(ctx context.Context, from, to sdk.AccAddress, amt sdk.Coins) error
	BlockedAddr(addr sdk.AccAddress) bool
}

// DistrKeeper receives the protocol fee into the community pool (treasury).
type DistrKeeper interface {
	FundCommunityPool(ctx context.Context, amount sdk.Coins, sender sdk.AccAddress) error
}

// AgentKeeper checks and books a payment against an owner's agent grant.
type AgentKeeper interface {
	Spend(ctx context.Context, owner, agent, recipient string, amount sdk.Coins) (sdk.AccAddress, error)
}
