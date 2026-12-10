package keeper

import (
	"context"
	"strings"

	"cosmossdk.io/collections"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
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

func (q queryServer) Token(ctx context.Context, req *types.QueryTokenRequest) (*types.QueryTokenResponse, error) {
	denom := req.Denom
	if !types.IsFactoryDenom(denom) {
		d, err := q.Symbols.Get(ctx, strings.ToUpper(denom))
		if err != nil {
			return nil, status.Errorf(codes.NotFound, "token %q not found", req.Denom)
		}
		denom = d
	}
	d, err := q.Denoms.Get(ctx, denom)
	if err != nil {
		return nil, status.Errorf(codes.NotFound, "token %q not found", req.Denom)
	}
	return &types.QueryTokenResponse{Token: q.TokenView(ctx, d)}, nil
}

func (q queryServer) Tokens(ctx context.Context, req *types.QueryTokensRequest) (*types.QueryTokensResponse, error) {
	limit := req.Limit
	if limit == 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	var denoms []string
	if req.Creator != "" {
		rng := collections.NewPrefixedPairRange[string, string](req.Creator)
		err := q.ByCreator.Walk(ctx, rng, func(key collections.Pair[string, string]) (bool, error) {
			denoms = append(denoms, key.K2())
			return false, nil
		})
		if err != nil {
			return nil, err
		}
	} else {
		rng := new(collections.Range[uint64]).Descending()
		err := q.Order.Walk(ctx, rng, func(_ uint64, denom string) (bool, error) {
			denoms = append(denoms, denom)
			return false, nil
		})
		if err != nil {
			return nil, err
		}
	}
	resp := &types.QueryTokensResponse{Total: uint64(len(denoms))}
	for i := req.Offset; i < uint64(len(denoms)) && i < req.Offset+limit; i++ {
		d, err := q.Denoms.Get(ctx, denoms[i])
		if err != nil {
			return nil, err
		}
		resp.Tokens = append(resp.Tokens, q.TokenView(ctx, d))
	}
	return resp, nil
}

func (q queryServer) CreationFee(ctx context.Context, _ *types.QueryCreationFeeRequest) (*types.QueryCreationFeeResponse, error) {
	p, err := q.Keeper.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	opts, market, err := q.CreationFeeOptions(ctx, p)
	if err != nil {
		return nil, err
	}
	return &types.QueryCreationFeeResponse{Options: opts, UsdFee: p.UsdFeeOrZero(), KptrMarketPrice: market}, nil
}
