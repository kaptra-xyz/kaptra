package keeper

import (
	"context"
	"errors"

	"cosmossdk.io/collections"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/kaptra-xyz/kaptra/x/gateway/types"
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

func (q queryServer) Deposit(ctx context.Context, req *types.QueryDepositRequest) (*types.QueryDepositResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	src, err := types.NormalizeSourceTx(req.SourceTx)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	d, err := q.Deposits.Get(ctx, collections.Join(req.Chain, src))
	if errors.Is(err, collections.ErrNotFound) {
		return nil, status.Error(codes.NotFound, "deposit not credited")
	} else if err != nil {
		return nil, err
	}
	return &types.QueryDepositResponse{Deposit: d}, nil
}

func (q queryServer) Withdrawal(ctx context.Context, req *types.QueryWithdrawalRequest) (*types.QueryWithdrawalResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	w, err := q.Keeper.Withdrawals.Get(ctx, req.Id)
	if errors.Is(err, collections.ErrNotFound) {
		return nil, status.Error(codes.NotFound, "withdrawal not found")
	} else if err != nil {
		return nil, err
	}
	return &types.QueryWithdrawalResponse{Withdrawal: w}, nil
}

func (q queryServer) Withdrawals(ctx context.Context, req *types.QueryWithdrawalsRequest) (*types.QueryWithdrawalsResponse, error) {
	if req == nil {
		req = &types.QueryWithdrawalsRequest{}
	}
	limit := int(req.Limit)
	if limit <= 0 || limit > types.MaxWithdrawalsPage {
		limit = types.MaxWithdrawalsPage
	}
	out := &types.QueryWithdrawalsResponse{}
	rng := new(collections.Range[uint64]).StartExclusive(req.AfterId)
	err := q.Keeper.Withdrawals.Walk(ctx, rng, func(_ uint64, w types.Withdrawal) (bool, error) {
		if req.Status != types.WITHDRAWAL_STATUS_UNSPECIFIED && w.Status != req.Status {
			return false, nil
		}
		if req.Sender != "" && w.Sender != req.Sender {
			return false, nil
		}
		out.Withdrawals = append(out.Withdrawals, w)
		return len(out.Withdrawals) >= limit, nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (q queryServer) Stats(ctx context.Context, _ *types.QueryStatsRequest) (*types.QueryStatsResponse, error) {
	s, err := q.stats(ctx)
	if err != nil {
		return nil, err
	}
	p, err := q.Keeper.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &types.QueryStatsResponse{Stats: s, Denom: p.Denom}, nil
}
