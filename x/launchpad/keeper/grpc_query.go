package keeper

import (
	"context"
	"strings"

	"cosmossdk.io/collections"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/kaptra-xyz/kaptra/x/launchpad/types"
)

type queryServer struct{ Keeper }

func NewQueryServerImpl(k Keeper) types.QueryServer { return queryServer{k} }

var _ types.QueryServer = queryServer{}

func (q queryServer) Params(ctx context.Context, _ *types.QueryParamsRequest) (*types.QueryParamsResponse, error) {
	p, err := q.Keeper.Params.Get(ctx)
	return &types.QueryParamsResponse{Params: p}, err
}

func (q queryServer) Launch(ctx context.Context, req *types.QueryLaunchRequest) (*types.QueryLaunchResponse, error) {
	l, err := q.Keeper.Launches.Get(ctx, req.Denom)
	if err != nil && !strings.Contains(req.Denom, "/") {
		// look up by symbol
		var found bool
		_ = q.Keeper.Launches.Walk(ctx, nil, func(_ string, x types.Launch) (bool, error) {
			if md, ok := q.bankKeeper.GetDenomMetaData(ctx, x.Denom); ok && strings.EqualFold(md.Symbol, req.Denom) {
				l, found = x, true
				return true, nil
			}
			return false, nil
		})
		if found {
			err = nil
		}
	}
	if err != nil {
		return nil, status.Errorf(codes.NotFound, "launch %q not found", req.Denom)
	}
	return &types.QueryLaunchResponse{Launch: q.View(ctx, l)}, nil
}

func (q queryServer) Launches(ctx context.Context, req *types.QueryLaunchesRequest) (*types.QueryLaunchesResponse, error) {
	limit := req.Limit
	if limit == 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	resp := &types.QueryLaunchesResponse{}
	var idx uint64
	err := q.Order.Walk(ctx, new(collections.Range[uint64]).Descending(), func(_ uint64, denom string) (bool, error) {
		l, err := q.Keeper.Launches.Get(ctx, denom)
		if err != nil {
			return true, err
		}
		if (req.Status == "active" && l.Graduated) || (req.Status == "graduated" && !l.Graduated) {
			return false, nil
		}
		if idx >= req.Offset && idx < req.Offset+limit {
			resp.Launches = append(resp.Launches, q.View(ctx, l))
		}
		idx++
		return false, nil
	})
	resp.Total = idx
	return resp, err
}

func (q queryServer) Stats(ctx context.Context, _ *types.QueryStatsRequest) (*types.QueryStatsResponse, error) {
	resp := &types.QueryStatsResponse{}
	if err := q.Fees.Walk(ctx, nil, func(_ string, f types.FeeStats) (bool, error) {
		resp.Fees = append(resp.Fees, f)
		return false, nil
	}); err != nil {
		return nil, err
	}
	burned, err := q.KptrBurned.Get(ctx)
	if err != nil {
		return nil, err
	}
	resp.KptrBurned = burned
	err = q.Keeper.Launches.Walk(ctx, nil, func(_ string, l types.Launch) (bool, error) {
		resp.Launches++
		if l.Graduated {
			resp.Graduated++
		}
		return false, nil
	})
	return resp, err
}
