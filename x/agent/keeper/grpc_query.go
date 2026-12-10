package keeper

import (
	"context"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/agent/types"
)

type queryServer struct{ Keeper }

func NewQueryServerImpl(k Keeper) types.QueryServer { return queryServer{k} }

var _ types.QueryServer = queryServer{}

func (q queryServer) Grant(ctx context.Context, req *types.QueryGrantRequest) (*types.QueryGrantResponse, error) {
	g, spent, err := q.GetGrant(ctx, req.Owner, req.Agent)
	if err != nil {
		return nil, err
	}
	remaining := sdk.NewCoins()
	for _, lim := range g.DailyLimit {
		left := lim.Amount.Sub(spent.AmountOf(lim.Denom))
		if left.IsPositive() {
			remaining = remaining.Add(sdk.NewCoin(lim.Denom, left))
		}
	}
	return &types.QueryGrantResponse{Grant: g, SpentToday: spent, RemainingToday: remaining}, nil
}

func (q queryServer) GrantsByOwner(ctx context.Context, req *types.QueryGrantsByOwnerRequest) (*types.QueryGrantsResponse, error) {
	gs, err := q.Keeper.GrantsByOwner(ctx, req.Owner)
	if err != nil {
		return nil, err
	}
	return &types.QueryGrantsResponse{Grants: gs}, nil
}

func (q queryServer) GrantsByAgent(ctx context.Context, req *types.QueryGrantsByAgentRequest) (*types.QueryGrantsResponse, error) {
	gs, err := q.Keeper.GrantsByAgent(ctx, req.Agent)
	if err != nil {
		return nil, err
	}
	return &types.QueryGrantsResponse{Grants: gs}, nil
}
