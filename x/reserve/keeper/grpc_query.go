package keeper

import (
	"context"
	"errors"

	"cosmossdk.io/math"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/kaptra-xyz/kaptra/x/reserve/types"
)

type queryServer struct{ Keeper }

func NewQueryServerImpl(k Keeper) types.QueryServer { return queryServer{k} }

func (q queryServer) load(ctx context.Context) (types.Params, types.Pool, error) {
	params, err := q.Params.Get(ctx)
	if err != nil {
		return params, types.Pool{}, err
	}
	pool, err := q.CurrentPool(ctx)
	return params, pool, err
}

func (q queryServer) State(ctx context.Context, _ *types.QueryStateRequest) (*types.QueryStateResponse, error) {
	params, pool, err := q.load(ctx)
	if err != nil && !errors.Is(err, types.ErrNotOpen) {
		return nil, err
	}
	return &types.QueryStateResponse{Params: params, Pool: pool, Price: pool.Price(), Available: q.available(ctx)}, nil
}

func (q queryServer) Position(ctx context.Context, req *types.QueryPositionRequest) (*types.QueryPositionResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	addr, err := q.addressCodec.StringToBytes(req.Address)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	params, pool, err := q.load(ctx)
	if err != nil {
		return nil, err
	}
	pos, err := q.position(ctx, addr)
	if err != nil {
		return nil, err
	}
	out := &types.QueryPositionResponse{Position: pos, CanPay: math.ZeroInt(), Worth: math.ZeroInt()}
	if params.BuysEnabled {
		left := math.MinInt(params.MaxPerWallet.Sub(pos.Paid), params.MaxReserve.Sub(pool.Reserve))
		out.CanPay = math.MaxInt(left, math.ZeroInt())
	}
	if pos.Tokens.IsPositive() {
		if _, worth, err := pool.Sell(pos.Tokens, params.Fee); err == nil {
			out.Worth = worth
		}
	}
	return out, nil
}

func parse(s string) (math.Int, error) {
	v, ok := math.NewIntFromString(s)
	if !ok || !v.IsPositive() || v.BigInt().BitLen() > 100 {
		return v, status.Error(codes.InvalidArgument, "invalid amount")
	}
	return v, nil
}

func (q queryServer) QuoteBuy(ctx context.Context, req *types.QueryQuoteBuyRequest) (*types.QueryQuoteBuyResponse, error) {
	pay, err := parse(req.GetPay())
	if err != nil {
		return nil, err
	}
	params, pool, err := q.load(ctx)
	if err != nil {
		return nil, err
	}
	_, out, err := pool.Buy(pay, params.Fee)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	return &types.QueryQuoteBuyResponse{Tokens: out}, nil
}

func (q queryServer) QuoteSell(ctx context.Context, req *types.QueryQuoteSellRequest) (*types.QueryQuoteSellResponse, error) {
	tokens, err := parse(req.GetTokens())
	if err != nil {
		return nil, err
	}
	params, pool, err := q.load(ctx)
	if err != nil {
		return nil, err
	}
	_, paid, err := pool.Sell(tokens, params.Fee)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	return &types.QueryQuoteSellResponse{Paid: paid}, nil
}
