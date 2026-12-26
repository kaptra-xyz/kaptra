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
	// the stop price is not exported: it starts from the last price
	if err := k.SeedStopPrices(ctx); err != nil {
		return err
	}
	return k.QueueAllStops(ctx)
}

// SeedStopPrices starts the stop price of every market that has none from
// its last price, and lists the markets with waiting stops. Run by the
// v10-market-guard upgrade and by InitGenesis.
func (k Keeper) SeedStopPrices(ctx context.Context) error {
	if err := k.Markets.Walk(ctx, nil, func(key string, m types.Market) (bool, error) {
		if m.LastPrice.IsNil() || !m.LastPrice.IsPositive() {
			return false, nil
		}
		has, err := k.StopPrice.Has(ctx, key)
		if err != nil || has {
			return err != nil, err
		}
		return false, k.StopPrice.Set(ctx, key, m.LastPrice)
	}); err != nil {
		return err
	}
	return k.Stops.Walk(ctx, nil, func(_ uint64, o types.StopOrder) (bool, error) {
		return false, k.StopMarkets.Set(ctx, types.MarketKey(o.BaseDenom, o.QuoteDenom))
	})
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
