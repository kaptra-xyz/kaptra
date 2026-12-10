package keeper_test

import "cosmossdk.io/collections"

func collectionsJoin(a, b string) collections.Pair[string, string] { return collections.Join(a, b) }
