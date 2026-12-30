package types

import "cosmossdk.io/collections"

const (
	ModuleName = "reserve"
	StoreKey   = ModuleName

	// NativeDenom is the coin the reserve sells.
	NativeDenom = "ukptr"

	// StockFloorDivisor: burns never take the curve's stock below
	// initial_stock / StockFloorDivisor, so burning cannot push the price to
	// infinity.
	StockFloorDivisor = 10
)

var (
	ParamsKey    = collections.NewPrefix(0)
	PoolKey      = collections.NewPrefix(1)
	PositionsKey = collections.NewPrefix(2)
)
