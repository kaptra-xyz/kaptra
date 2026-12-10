package keeper

import (
	"context"

	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

// InitGenesis loads the genesis state.
func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	if err := k.NextOrderID.Set(ctx, gs.NextOrderId); err != nil {
		return err
	}
	for _, m := range gs.Markets {
		if err := k.Markets.Set(ctx, types.MarketKey(m.BaseDenom, m.QuoteDenom), m); err != nil {
			return err
		}
	}
	for _, o := range gs.Orders {
		owner, err := k.addressCodec.StringToBytes(o.Owner)
		if err != nil {
			return err
		}
		if err := k.setOrder(ctx, o, owner); err != nil {
			return err
		}
	}
	next := gs.NextStopId
	if next == 0 {
		next = 1
	}
	if err := k.NextStopID.Set(ctx, next); err != nil {
		return err
	}
	for _, o := range gs.StopOrders {
		owner, err := k.addressCodec.StringToBytes(o.Owner)
		if err != nil {
			return err
		}
		if err := k.setStop(ctx, o, owner); err != nil {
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
	next, err := k.NextOrderID.Peek(ctx)
	if err != nil {
		return nil, err
	}
	gs := &types.GenesisState{Params: p, NextOrderId: next}
	if err := k.Orders.Walk(ctx, nil, func(_ uint64, o types.Order) (bool, error) {
		gs.Orders = append(gs.Orders, o)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.Markets.Walk(ctx, nil, func(_ string, m types.Market) (bool, error) {
		gs.Markets = append(gs.Markets, m)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if gs.NextStopId, err = k.NextStopID.Peek(ctx); err != nil {
		return nil, err
	}
	err = k.Stops.Walk(ctx, nil, func(_ uint64, o types.StopOrder) (bool, error) {
		gs.StopOrders = append(gs.StopOrders, o)
		return false, nil
	})
	return gs, err
}
