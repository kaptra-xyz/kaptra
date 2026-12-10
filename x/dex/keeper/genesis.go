package keeper

import (
	"context"

	"cosmossdk.io/collections"
	"cosmossdk.io/math"

	"github.com/kaptra-xyz/kaptra/x/dex/types"
)

// InitGenesis loads the genesis state.
func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	if err := k.NextPoolID.Set(ctx, gs.NextPoolId); err != nil {
		return err
	}
	for _, p := range gs.Pools {
		if err := k.Pools.Set(ctx, p.Id, p); err != nil {
			return err
		}
		if err := k.PoolByPair.Set(ctx, collections.Join(p.DenomA, p.DenomB), p.Id); err != nil {
			return err
		}
	}
	for _, pos := range gs.Positions {
		owner, err := k.addressCodec.StringToBytes(pos.Owner)
		if err != nil {
			return err
		}
		if err := k.Positions.Set(ctx, collections.Join(owner, pos.PoolId), pos.Shares); err != nil {
			return err
		}
	}
	// make sure the module account exists
	k.accountKeeper.GetModuleAccount(ctx, types.ModuleName)
	return nil
}

// ExportGenesis exports the state.
func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	next, err := k.NextPoolID.Peek(ctx)
	if err != nil {
		return nil, err
	}
	gs := &types.GenesisState{Params: p, NextPoolId: next}
	err = k.Pools.Walk(ctx, nil, func(_ uint64, pool types.Pool) (bool, error) {
		gs.Pools = append(gs.Pools, pool)
		return false, nil
	})
	if err != nil {
		return nil, err
	}
	err = k.Positions.Walk(ctx, nil, func(key collections.Pair[[]byte, uint64], shares math.Int) (bool, error) {
		owner, err := k.addressCodec.BytesToString(key.K1())
		if err != nil {
			return true, err
		}
		gs.Positions = append(gs.Positions, types.Position{PoolId: key.K2(), Owner: owner, Shares: shares})
		return false, nil
	})
	return gs, err
}
