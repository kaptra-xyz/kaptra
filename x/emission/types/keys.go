package types

import "cosmossdk.io/collections"

const (
	// ModuleName is the name of the emission module. Its module account holds
	// the staking reward reserve.
	ModuleName = "emission"
	StoreKey   = ModuleName

	// DefaultDenom is the base unit of KPTR (1 KPTR = 10^6 ukptr).
	DefaultDenom = "ukptr"
)

var (
	ParamsKey        = collections.NewPrefix(0)
	StartHeightKey   = collections.NewPrefix(1)
	TotalBurnedKey   = collections.NewPrefix(2)
	TotalReleasedKey = collections.NewPrefix(3)
)
