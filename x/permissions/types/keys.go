package types

import "cosmossdk.io/collections"

const (
	// ModuleName is the name of the permissions module.
	ModuleName = "permissions"
	// StoreKey is the store key of the permissions module.
	StoreKey = ModuleName
)

var (
	ParamsKey         = collections.NewPrefix(0)
	AllowedValidators = collections.NewPrefix(1)
)
