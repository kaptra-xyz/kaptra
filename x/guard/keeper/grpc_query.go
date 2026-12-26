package keeper

import (
	"context"

	"cosmossdk.io/collections"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/guard/types"
)

type queryServer struct{ Keeper }

func NewQueryServerImpl(k Keeper) types.QueryServer { return queryServer{k} }

func (q queryServer) Account(ctx context.Context, req *types.QueryAccountRequest) (*types.QueryAccountResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	a, err := sdk.AccAddressFromBech32(req.Address)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	res := &types.QueryAccountResponse{Transfers: []types.PendingTransfer{}}
	if g, err := q.Guards.Get(ctx, a); err == nil {
		res.Guard = &g
	}
	if c, err := q.Changes.Get(ctx, a); err == nil {
		res.Change = &c
	}
	if c, err := q.Exits.Get(ctx, a); err == nil {
		res.Exit = &c
	}
	rng := collections.NewPrefixedPairRange[sdk.AccAddress, uint64](a)
	err = q.ByOwner.Walk(ctx, rng, func(k collections.Pair[sdk.AccAddress, uint64]) (bool, error) {
		t, err := q.Transfers.Get(ctx, k.K2())
		if err != nil {
			return true, err
		}
		res.Transfers = append(res.Transfers, t)
		return false, nil
	})
	return res, err
}

func (q queryServer) Guarding(ctx context.Context, req *types.QueryGuardingRequest) (*types.QueryGuardingResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	g, err := sdk.AccAddressFromBech32(req.Guardian)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	res := &types.QueryGuardingResponse{Guards: []types.Guard{}}
	rng := collections.NewPrefixedPairRange[sdk.AccAddress, sdk.AccAddress](g)
	err = q.ByGuardian.Walk(ctx, rng, func(k collections.Pair[sdk.AccAddress, sdk.AccAddress]) (bool, error) {
		gd, err := q.Guards.Get(ctx, k.K2())
		if err != nil {
			return true, err
		}
		res.Guards = append(res.Guards, gd)
		return len(res.Guards) >= 200, nil
	})
	return res, err
}

func (q queryServer) Incoming(ctx context.Context, req *types.QueryIncomingRequest) (*types.QueryIncomingResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	a, err := sdk.AccAddressFromBech32(req.Address)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	res := &types.QueryIncomingResponse{Transfers: []types.PendingTransfer{}}
	res.RefuseProtected, _ = q.RefuseProtected.Has(ctx, a)
	rng := collections.NewPrefixedPairRange[sdk.AccAddress, uint64](a)
	err = q.ByReceiver.Walk(ctx, rng, func(k collections.Pair[sdk.AccAddress, uint64]) (bool, error) {
		t, err := q.Transfers.Get(ctx, k.K2())
		if err != nil {
			return true, err
		}
		res.Transfers = append(res.Transfers, t)
		return len(res.Transfers) >= types.MaxListed, nil
	})
	return res, err
}

func (q queryServer) Confirming(ctx context.Context, req *types.QueryConfirmingRequest) (*types.QueryConfirmingResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	c, err := sdk.AccAddressFromBech32(req.Confirmer)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}
	res := &types.QueryConfirmingResponse{Guards: []types.Guard{}, Transfers: []types.PendingTransfer{}, Changes: []types.PendingChange{}, Exits: []types.PendingChange{}}
	rng := collections.NewPrefixedPairRange[sdk.AccAddress, sdk.AccAddress](c)
	err = q.ByConfirmer.Walk(ctx, rng, func(k collections.Pair[sdk.AccAddress, sdk.AccAddress]) (bool, error) {
		owner := k.K2()
		g, err := q.Guards.Get(ctx, owner)
		if err != nil {
			return true, err
		}
		res.Guards = append(res.Guards, g)
		if ch, err := q.Changes.Get(ctx, owner); err == nil {
			res.Changes = append(res.Changes, ch)
		}
		if ex, err := q.Exits.Get(ctx, owner); err == nil {
			res.Exits = append(res.Exits, ex)
		}
		trng := collections.NewPrefixedPairRange[sdk.AccAddress, uint64](owner)
		if err := q.ByOwner.Walk(ctx, trng, func(tk collections.Pair[sdk.AccAddress, uint64]) (bool, error) {
			t, err := q.Transfers.Get(ctx, tk.K2())
			if err != nil {
				return true, err
			}
			if t.NeedsConfirm {
				res.Transfers = append(res.Transfers, t)
			}
			return len(res.Transfers) >= types.MaxListed, nil
		}); err != nil {
			return true, err
		}
		return len(res.Guards) >= types.MaxListed || len(res.Transfers) >= types.MaxListed, nil
	})
	return res, err
}

func (q queryServer) Transfer(ctx context.Context, req *types.QueryTransferRequest) (*types.QueryTransferResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	t, err := q.Transfers.Get(ctx, req.Id)
	if err != nil {
		return nil, status.Error(codes.NotFound, "no waiting transfer with this id (paid out, cancelled, rejected or expired)")
	}
	return &types.QueryTransferResponse{Transfer: &t}, nil
}
