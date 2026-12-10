package keeper

import (
	"context"
	"fmt"

	"cosmossdk.io/collections"
	"cosmossdk.io/math"

	"github.com/kaptra-xyz/kaptra/x/dex/types"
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

func (q queryServer) Pool(ctx context.Context, req *types.QueryPoolRequest) (*types.QueryPoolResponse, error) {
	p, err := q.GetPool(ctx, req.PoolId)
	if err != nil {
		return nil, err
	}
	return &types.QueryPoolResponse{Pool: p}, nil
}

func (q queryServer) Pools(ctx context.Context, req *types.QueryPoolsRequest) (*types.QueryPoolsResponse, error) {
	limit := int(req.Limit)
	if limit == 0 {
		limit = 100
	}
	if limit > 200 {
		limit = 200
	}
	rng := new(collections.Range[uint64]).StartExclusive(req.StartAfterId)
	resp := &types.QueryPoolsResponse{}
	err := q.Keeper.Pools.Walk(ctx, rng, func(_ uint64, p types.Pool) (bool, error) {
		resp.Pools = append(resp.Pools, p)
		return len(resp.Pools) >= limit, nil
	})
	return resp, err
}

func (q queryServer) PoolByDenoms(ctx context.Context, req *types.QueryPoolByDenomsRequest) (*types.QueryPoolResponse, error) {
	a, b := types.SortDenoms(req.DenomA, req.DenomB)
	id, err := q.PoolByPair.Get(ctx, collections.Join(a, b))
	if err != nil {
		return nil, fmt.Errorf("%w: %s/%s", types.ErrPoolNotFound, a, b)
	}
	return q.Pool(ctx, &types.QueryPoolRequest{PoolId: id})
}

func (q queryServer) Position(ctx context.Context, req *types.QueryPositionRequest) (*types.QueryPositionResponse, error) {
	owner, err := q.addressCodec.StringToBytes(req.Owner)
	if err != nil {
		return nil, err
	}
	pool, err := q.GetPool(ctx, req.PoolId)
	if err != nil {
		return nil, err
	}
	shares, err := q.GetShares(ctx, owner, req.PoolId)
	if err != nil {
		return nil, err
	}
	return &types.QueryPositionResponse{
		Position: types.Position{PoolId: req.PoolId, Owner: req.Owner, Shares: shares},
		AmountA:  types.MulDiv(shares, pool.ReserveA, pool.TotalShares),
		AmountB:  types.MulDiv(shares, pool.ReserveB, pool.TotalShares),
	}, nil
}

func (q queryServer) PositionsByOwner(ctx context.Context, req *types.QueryPositionsByOwnerRequest) (*types.QueryPositionsByOwnerResponse, error) {
	owner, err := q.addressCodec.StringToBytes(req.Owner)
	if err != nil {
		return nil, err
	}
	resp := &types.QueryPositionsByOwnerResponse{}
	rng := collections.NewPrefixedPairRange[[]byte, uint64](owner)
	err = q.Positions.Walk(ctx, rng, func(key collections.Pair[[]byte, uint64], shares math.Int) (bool, error) {
		resp.Positions = append(resp.Positions, types.Position{PoolId: key.K2(), Owner: req.Owner, Shares: shares})
		return false, nil
	})
	return resp, err
}

func (q queryServer) SimulateSwap(ctx context.Context, req *types.QuerySimulateSwapRequest) (*types.QuerySimulateSwapResponse, error) {
	amount, ok := math.NewIntFromString(req.AmountIn)
	if !ok {
		return nil, fmt.Errorf("%w: %q", types.ErrInvalidAmount, req.AmountIn)
	}
	denom, out, err := q.Keeper.SimulateSwap(ctx, req.DenomIn, amount, req.Routes)
	if err != nil {
		return nil, err
	}
	return &types.QuerySimulateSwapResponse{DenomOut: denom, AmountOut: out}, nil
}
