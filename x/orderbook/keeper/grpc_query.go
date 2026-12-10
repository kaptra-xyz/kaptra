package keeper

import (
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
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

func (q queryServer) Order(ctx context.Context, req *types.QueryOrderRequest) (*types.QueryOrderResponse, error) {
	o, err := q.Keeper.Orders.Get(ctx, req.Id)
	if errors.Is(err, collections.ErrNotFound) {
		return nil, fmt.Errorf("%w: %d (filled, cancelled or never placed)", types.ErrOrderNotFound, req.Id)
	} else if err != nil {
		return nil, err
	}
	return &types.QueryOrderResponse{Order: o}, nil
}

func (q queryServer) Orders(ctx context.Context, req *types.QueryOrdersRequest) (*types.QueryOrdersResponse, error) {
	owner, err := q.addressCodec.StringToBytes(req.Owner)
	if err != nil {
		return nil, fmt.Errorf("%w: owner: %s", types.ErrInvalidRequest, err)
	}
	if (req.BaseDenom == "") != (req.QuoteDenom == "") {
		return nil, fmt.Errorf("%w: give both base_denom and quote_denom or neither", types.ErrInvalidRequest)
	}
	out, err := q.OrdersOf(ctx, owner, req.BaseDenom, req.QuoteDenom)
	if err != nil {
		return nil, err
	}
	return &types.QueryOrdersResponse{Orders: out}, nil
}

func (q queryServer) Book(ctx context.Context, req *types.QueryBookRequest) (*types.QueryBookResponse, error) {
	depth := int(req.Depth)
	if depth == 0 {
		depth = 50
	}
	if depth > types.MaxBookDepth {
		depth = types.MaxBookDepth
	}
	bids, err := q.Levels(ctx, req.BaseDenom, req.QuoteDenom, types.SIDE_BUY, depth)
	if err != nil {
		return nil, err
	}
	asks, err := q.Levels(ctx, req.BaseDenom, req.QuoteDenom, types.SIDE_SELL, depth)
	if err != nil {
		return nil, err
	}
	m, err := q.market(ctx, req.BaseDenom, req.QuoteDenom)
	if err != nil {
		return nil, err
	}
	return &types.QueryBookResponse{Bids: bids, Asks: asks, Market: m, Height: sdk.UnwrapSDKContext(ctx).BlockHeight()}, nil
}

func (q queryServer) Markets(ctx context.Context, _ *types.QueryMarketsRequest) (*types.QueryMarketsResponse, error) {
	var out []types.MarketView
	err := q.Keeper.Markets.Walk(ctx, nil, func(_ string, m types.Market) (bool, error) {
		v := types.MarketView{Market: m}
		if o, ok, err := q.best(ctx, m.BaseDenom, m.QuoteDenom, types.SIDE_BUY); err != nil {
			return true, err
		} else if ok {
			v.BestBid = o.Price.String()
		}
		if o, ok, err := q.best(ctx, m.BaseDenom, m.QuoteDenom, types.SIDE_SELL); err != nil {
			return true, err
		} else if ok {
			v.BestAsk = o.Price.String()
		}
		out = append(out, v)
		return false, nil
	})
	if err != nil {
		return nil, err
	}
	return &types.QueryMarketsResponse{Markets: out}, nil
}

func (q queryServer) StopOrders(ctx context.Context, req *types.QueryStopOrdersRequest) (*types.QueryStopOrdersResponse, error) {
	owner, err := q.addressCodec.StringToBytes(req.Owner)
	if err != nil {
		return nil, fmt.Errorf("%w: owner: %s", types.ErrInvalidRequest, err)
	}
	if (req.BaseDenom == "") != (req.QuoteDenom == "") {
		return nil, fmt.Errorf("%w: give both base_denom and quote_denom or neither", types.ErrInvalidRequest)
	}
	out, err := q.StopsOf(ctx, owner, req.BaseDenom, req.QuoteDenom)
	if err != nil {
		return nil, err
	}
	return &types.QueryStopOrdersResponse{StopOrders: out}, nil
}
