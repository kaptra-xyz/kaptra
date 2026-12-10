package types

import "cosmossdk.io/collections"

const (
	// ModuleName is the name of the dex module. Its module account holds the
	// reserves of every pool.
	ModuleName = "dex"
	// StoreKey is the store key of the dex module.
	StoreKey = ModuleName

	// MaxRouteLength is the most pools a single swap may pass through.
	MaxRouteLength = 4
)

var (
	ParamsKey     = collections.NewPrefix(0)
	NextPoolIDKey = collections.NewPrefix(1)
	PoolsKey      = collections.NewPrefix(2)
	PoolByPairKey = collections.NewPrefix(3)
	PositionsKey  = collections.NewPrefix(4)
)
