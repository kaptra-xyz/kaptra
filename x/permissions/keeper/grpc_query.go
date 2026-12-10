package keeper

import (
	"context"

	"github.com/kaptra-xyz/kaptra/x/permissions/types"
)

type queryServer struct{ Keeper }

// NewQueryServerImpl returns the Query service implementation.
func NewQueryServerImpl(k Keeper) types.QueryServer { return queryServer{k} }

var _ types.QueryServer = queryServer{}

func (q queryServer) Params(ctx context.Context, _ *types.QueryParamsRequest) (*types.QueryParamsResponse, error) {
	p, err := q.Keeper.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &types.QueryParamsResponse{Params: p}, nil
}

func (q queryServer) AllowedValidators(ctx context.Context, _ *types.QueryAllowedValidatorsRequest) (*types.QueryAllowedValidatorsResponse, error) {
	list, err := q.allowedList(ctx)
	if err != nil {
		return nil, err
	}
	return &types.QueryAllowedValidatorsResponse{AllowedValidators: list}, nil
}

func (q queryServer) IsAllowed(ctx context.Context, req *types.QueryIsAllowedRequest) (*types.QueryIsAllowedResponse, error) {
	bz, err := q.addressCodec.StringToBytes(req.Address)
	if err != nil {
		return nil, err
	}
	ok, err := q.Keeper.IsAllowed(ctx, bz)
	if err != nil {
		return nil, err
	}
	return &types.QueryIsAllowedResponse{Allowed: ok}, nil
}
