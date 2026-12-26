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
	StopMarketsKey = collections.NewPrefix(10)
	StopPriceKey   = collections.NewPrefix(11)
	StopQueueKey   = collections.NewPrefix(12)
	StopQueuedKey  = collections.NewPrefix(13)
	StopTurnKey    = collections.NewPrefix(14)
)

// MaxStopsPerBlock caps the stop orders fired in one block; the rest fire in
// the next blocks.
const MaxStopsPerBlock = 100

// Limits of the end blocker since v18-market-guard-fixes. It pays no gas, so
// its work is bounded here: a stop takes at most MaxStopFillsPerTurn maker
// orders per turn (or max_fills, if less) and goes on at the next turn of its
// market; all stops together take MaxStopFillsPerBlock; and at most
// MaxStopMarketsPerBlock markets are looked at.
const (
	MaxStopFillsPerTurn    = 20
	MaxStopFillsPerBlock   = 500
	MaxStopMarketsPerBlock = 1000
)

// StopTriggerNotionalFactor: only a fill worth at least this many times the
// minimum order (params.min_notional of the quote) moves the price that stop
// orders watch, since v10-market-guard. A dust trade between two accounts of
// one person can no longer print a price inside the spread and fire someone
// else's stop.
const StopTriggerNotionalFactor = 20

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
