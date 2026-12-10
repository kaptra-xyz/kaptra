package types

import "cosmossdk.io/collections"

const (
	// ModuleName is the name of the agent module.
	ModuleName = "agent"
	StoreKey   = ModuleName

	// SecondsPerDay defines the length of a spending-limit day.
	SecondsPerDay = 86400
)

var (
	GrantsKey     = collections.NewPrefix(0)
	AgentIndexKey = collections.NewPrefix(1)
	UsageKey      = collections.NewPrefix(2)
)
