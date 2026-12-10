package app

import (
	"context"
	"errors"

	"cosmossdk.io/collections"
	"cosmossdk.io/math"

	dexkeeper "github.com/kaptra-xyz/kaptra/x/dex/keeper"
	dextypes "github.com/kaptra-xyz/kaptra/x/dex/types"
)

// launchpadDex adapts the dex keeper to what the launchpad needs.
type launchpadDex struct{ dexkeeper.Keeper }

// PoolForPair returns the pool of two denoms and its reserve of denomA.
func (d launchpadDex) PoolForPair(ctx context.Context, denomA, denomB string) (uint64, math.Int, bool, error) {
	a, b := dextypes.SortDenoms(denomA, denomB)
	id, err := d.PoolByPair.Get(ctx, collections.Join(a, b))
	if errors.Is(err, collections.ErrNotFound) {
		return 0, math.Int{}, false, nil
	}
	if err != nil {
		return 0, math.Int{}, false, err
	}
	pool, err := d.GetPool(ctx, id)
	if err != nil {
		return 0, math.Int{}, false, err
	}
	if pool.DenomA == denomA {
		return id, pool.ReserveA, true, nil
	}
	return id, pool.ReserveB, true, nil
}
