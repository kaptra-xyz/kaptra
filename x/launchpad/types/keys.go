package types

import "cosmossdk.io/collections"

const (
	ModuleName = "launchpad"
	StoreKey   = ModuleName
	// TokenDecimals of every launched token.
	TokenDecimals = 6
	// NativeDenom is KPTR, bought back with fees and burned.
	NativeDenom = "ukptr"
)

var (
	ParamsKey     = collections.NewPrefix(0)
	LaunchesKey   = collections.NewPrefix(1)
	OrderKey      = collections.NewPrefix(2)
	SequenceKey   = collections.NewPrefix(3)
	FeesKey       = collections.NewPrefix(4)
	KptrBurnedKey = collections.NewPrefix(5)
	// RefPriceKey and RefSinceKey hold the slow reference price of every
	// quote/KPTR pool that the buyback trades against (see BuybackGuard*).
	RefPriceKey = collections.NewPrefix(6)
	RefSinceKey = collections.NewPrefix(7)
	// CreatorLockedKey holds the creator's share of a launch until its curve
	// sells out (v7-creator-lock).
	CreatorLockedKey = collections.NewPrefix(8)
	// CreatorVestKey holds the creator's share after the token moved to the
	// exchange, paid out evenly over CreatorVestSeconds (v10-market-guard).
	CreatorVestKey = collections.NewPrefix(9)
)
