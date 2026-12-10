package types

import (
	"fmt"
	"strings"

	"cosmossdk.io/collections"
)

const (
	// ModuleName is the name of the order book module. Its module account
	// holds the escrow of every resting order.
	ModuleName = "orderbook"
	StoreKey   = ModuleName

	// MaxBookDepth caps the levels per side returned by the Book query.
	MaxBookDepth = 200
	// MaxCancelIDs caps the ids in one MsgCancelOrders.
	MaxCancelIDs = 200
)

var (
	ParamsKey      = collections.NewPrefix(0)
	NextOrderIDKey = collections.NewPrefix(1)
	OrdersKey      = collections.NewPrefix(2)
	BookKey        = collections.NewPrefix(3)
	OwnerOrdersKey = collections.NewPrefix(4)
	MarketsKey     = collections.NewPrefix(5)
	NextStopIDKey  = collections.NewPrefix(6)
	StopsKey       = collections.NewPrefix(7)
	StopIndexKey   = collections.NewPrefix(8)
	OwnerStopsKey  = collections.NewPrefix(9)
)

// MaxStopsPerBlock caps the stop orders fired in one block; the rest fire in
// the next blocks.
const MaxStopsPerBlock = 100

// MarketKey is the state key of a market: "base|quote". Denoms never contain '|'.
func MarketKey(base, quote string) string { return base + "|" + quote }

// SplitMarketKey reverses MarketKey.
func SplitMarketKey(k string) (base, quote string, err error) {
	i := strings.IndexByte(k, '|')
	if i < 0 {
		return "", "", fmt.Errorf("bad market key %q", k)
	}
	return k[:i], k[i+1:], nil
}

// SideKey is the book prefix of one side of a market.
func SideKey(base, quote string, side Side) string {
	if side == SIDE_BUY {
		return MarketKey(base, quote) + "|b"
	}
	return MarketKey(base, quote) + "|a"
}
