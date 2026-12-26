package keeper

import (
	"context"
	"encoding/hex"
	"errors"

	"cosmossdk.io/collections"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/kaptra-xyz/kaptra/x/capture/types"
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

func (q queryServer) Record(ctx context.Context, req *types.QueryRecordRequest) (*types.QueryRecordResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	r, err := q.Records.Get(ctx, req.Id)
	if errors.Is(err, collections.ErrNotFound) {
		return nil, status.Error(codes.NotFound, "record not found")
	} else if err != nil {
		return nil, err
	}
	return &types.QueryRecordResponse{Record: View(ctx, r)}, nil
}

func (q queryServer) ByHash(ctx context.Context, req *types.QueryByHashRequest) (*types.QueryRecordsResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	h, err := hex.DecodeString(req.Hash)
	if err != nil || len(h) != types.HashLen {
		return nil, status.Error(codes.InvalidArgument, "hash must be 64 hex characters (sha256)")
	}
	rng := collections.NewPrefixedPairRange[[]byte, uint64](h)
	return q.list(ctx, q.HashIndex, rng, types.MaxListLimit)
}

func (q queryServer) byAccount(ctx context.Context, set collections.KeySet[collections.Pair[[]byte, uint64]], req *types.QueryByAccountRequest) (*types.QueryRecordsResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	a, err := q.addressCodec.StringToBytes(req.Address)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	limit := int(req.Limit)
	if limit <= 0 {
		limit = types.DefaultListLimit
	}
	if limit > types.MaxListLimit {
		limit = types.MaxListLimit
	}
	rng := collections.NewPrefixedPairRange[[]byte, uint64](a).Descending()
	if req.StartAfter > 0 {
		rng = rng.EndExclusive(req.StartAfter)
	}
	return q.list(ctx, set, rng, limit)
}

func (q queryServer) list(ctx context.Context, set collections.KeySet[collections.Pair[[]byte, uint64]], rng collections.Ranger[collections.Pair[[]byte, uint64]], limit int) (*types.QueryRecordsResponse, error) {
	out := &types.QueryRecordsResponse{}
	err := set.Walk(ctx, rng, func(k collections.Pair[[]byte, uint64]) (bool, error) {
		r, err := q.Records.Get(ctx, k.K2())
		if err != nil {
			return true, err
		}
		out.Records = append(out.Records, View(ctx, r))
		return len(out.Records) >= limit, nil
	})
	return out, err
}

func (q queryServer) BySigner(ctx context.Context, req *types.QueryByAccountRequest) (*types.QueryRecordsResponse, error) {
	return q.byAccount(ctx, q.SignerIndex, req)
}

func (q queryServer) ByHolder(ctx context.Context, req *types.QueryByAccountRequest) (*types.QueryRecordsResponse, error) {
	return q.byAccount(ctx, q.HolderIndex, req)
}

func (q queryServer) Forwards(ctx context.Context, req *types.QueryForwardsRequest) (*types.QueryForwardsResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	out := &types.QueryForwardsResponse{}
	rng := collections.NewPrefixedPairRange[uint64, uint64](req.Id)
	err := q.Keeper.Forwards.Walk(ctx, rng, func(_ collections.Pair[uint64, uint64], f types.Forward) (bool, error) {
		out.Forwards = append(out.Forwards, f)
		return len(out.Forwards) >= types.MaxListLimit, nil
	})
	return out, err
}
