package types

import "cosmossdk.io/collections"

const (
	// ModuleName is the name of the tokenfactory module.
	ModuleName = "tokenfactory"
	// StoreKey is the store key of the tokenfactory module.
	StoreKey = ModuleName
	// DenomPrefix starts every denom created by the factory.
	DenomPrefix = "factory"
)

var (
	ParamsKey       = collections.NewPrefix(0)
	DenomsKey       = collections.NewPrefix(1)
	SymbolsKey      = collections.NewPrefix(2)
	CreatorIndexKey = collections.NewPrefix(3)
	OrderKey        = collections.NewPrefix(4)
	SequenceKey     = collections.NewPrefix(5)
)
