package keeper

import (
	"context"
	"errors"

	"cosmossdk.io/collections"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/kaptra-xyz/kaptra/x/payments/types"
)

type queryServer struct{ Keeper }

func NewQueryServerImpl(k Keeper) types.QueryServer { return queryServer{k} }

func (q queryServer) Params(ctx context.Context, _ *types.QueryParamsRequest) (*types.QueryParamsResponse, error) {
	p, err := q.Keeper.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &types.QueryParamsResponse{Params: p}, nil
}

func (q queryServer) Payment(ctx context.Context, req *types.QueryPaymentRequest) (*types.QueryPaymentResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	m, err := q.addressCodec.StringToBytes(req.Merchant)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	p, err := q.Payments.Get(ctx, collections.Join(m, req.InvoiceId))
	if errors.Is(err, collections.ErrNotFound) {
		return nil, status.Error(codes.NotFound, "invoice not paid")
	} else if err != nil {
		return nil, err
	}
	return &types.QueryPaymentResponse{Payment: p}, nil
}

func (q queryServer) MerchantStats(ctx context.Context, req *types.QueryMerchantStatsRequest) (*types.QueryMerchantStatsResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	m, err := q.addressCodec.StringToBytes(req.Merchant)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	s, err := q.Stats.Get(ctx, m)
	if errors.Is(err, collections.ErrNotFound) {
		s = types.MerchantStats{Merchant: req.Merchant}
	} else if err != nil {
		return nil, err
	}
	return &types.QueryMerchantStatsResponse{Stats: s}, nil
}
