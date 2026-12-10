package keeper

import (
	"context"
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/emission/types"
)

type msgServer struct{ Keeper }

func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

// UpdateParams lets governance tune the schedule and burn ratio. The hard cap
// and the denom are immutable.
func (m msgServer) UpdateParams(ctx context.Context, msg *types.MsgUpdateParams) (*types.MsgUpdateParamsResponse, error) {
	if msg.Authority != m.authority {
		return nil, fmt.Errorf("invalid authority: expected %s, got %s", m.authority, msg.Authority)
	}
	if err := msg.Params.Validate(); err != nil {
		return nil, err
	}
	cur, err := m.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !msg.Params.MaxSupply.Equal(cur.MaxSupply) {
		return nil, fmt.Errorf("max_supply is fixed at %s and can not be changed", cur.MaxSupply)
	}
	if msg.Params.Denom != cur.Denom {
		return nil, fmt.Errorf("denom is fixed at %s and can not be changed", cur.Denom)
	}
	// The reward period is derived from the block height, so a different
	// blocks_per_period would silently move the chain to another period (and
	// another reward) retroactively. Only changes that keep the chain in its
	// current period are accepted.
	if msg.Params.BlocksPerPeriod != cur.BlocksPerPeriod {
		height := sdk.UnwrapSDKContext(ctx).BlockHeight()
		oldPeriod, err := m.CurrentPeriod(ctx, cur, height)
		if err != nil {
			return nil, err
		}
		newPeriod, err := m.CurrentPeriod(ctx, msg.Params, height)
		if err != nil {
			return nil, err
		}
		if newPeriod != oldPeriod {
			return nil, fmt.Errorf("blocks_per_period %d would move the chain from reward period %d to %d; choose a value that keeps the current period",
				msg.Params.BlocksPerPeriod, oldPeriod, newPeriod)
		}
	}
	if err := m.Params.Set(ctx, msg.Params); err != nil {
		return nil, err
	}
	return &types.MsgUpdateParamsResponse{}, nil
}
