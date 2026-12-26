package keeper_test

import (
	"testing"

	"cosmossdk.io/math"
	"github.com/stretchr/testify/require"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

// v10-market-guard: the second external review (2026-12-10) showed these attacks.

// Many one-unit buys at a price with decimals no longer take the rounding
// from the resting seller: the taker pays it.
func TestTakerPaysRounding(t *testing.T) {
	s := setup(t)
	seller := s.user("seller", sdk.NewInt64Coin(kptr, 1_000_000))
	buyer := s.user("buyer", sdk.NewInt64Coin(usdc, 100_000_000))
	_, err := s.place(seller, types.SIDE_SELL, "1.9", 100_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	b0 := s.bal(buyer, usdc)
	for i := 0; i < 100; i++ {
		_, err := s.place(buyer, types.SIDE_BUY, "10000", 1, types.TIME_IN_FORCE_IOC)
		require.NoError(t, err)
	}
	require.Equal(t, int64(100), s.bal(buyer, kptr).Int64())
	require.True(t, b0.Sub(s.bal(buyer, usdc)).GTE(math.NewInt(190)), "at least the fair 190")
	require.True(t, s.bal(seller, usdc).GTE(math.NewInt(190)))
}

// A dust trade between two accounts of one person prints a price inside the
// spread, but stops watch only fills worth StopTriggerNotionalFactor minimum
// orders, so the stranger's stop keeps waiting.
func TestDustPrintDoesNotFireStops(t *testing.T) {
	s := setup(t)
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("tk", sdk.NewInt64Coin(usdc, 100_000_000))
	victim := s.user("victim", sdk.NewInt64Coin(kptr, 50_000_000))
	a1 := s.user("a1", sdk.NewInt64Coin(kptr, 1_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	a2 := s.user("a2", sdk.NewInt64Coin(usdc, 1_000_000))
	s.trade(mm, tk, "1.0")
	_, err := s.stop(victim, types.SIDE_SELL, "0.95", "0.10", 50_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	_, err = s.place(a1, types.SIDE_BUY, "0.10", 50_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	_, err = s.place(a1, types.SIDE_SELL, "0.93", 20_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	_, err = s.place(a2, types.SIDE_BUY, "0.93", 20_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	s.endBlock()
	require.Len(t, s.stops(victim), 1, "the stop still waits")
	// a real trade at that price does fire it
	s.trade(mm, tk, "0.93")
	s.endBlock()
	require.Empty(t, s.stops(victim))
}

// The stops of one market cannot hold back those of another: one stop per
// market side per round.
func TestStopsFireFairlyAcrossMarkets(t *testing.T) {
	s := setup(t)
	const early = "factory/kptr1attacker/aaa"
	att := s.user("att", sdk.NewInt64Coin(early, 1_000_000_000_000), sdk.NewInt64Coin(usdc, 1_000_000_000))
	att2 := s.user("att2", sdk.NewInt64Coin(early, 1_000_000_000_000), sdk.NewInt64Coin(usdc, 1_000_000_000))
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("tk", sdk.NewInt64Coin(usdc, 100_000_000))
	victim := s.user("victim", sdk.NewInt64Coin(kptr, 10_000_000))
	po := func(o sdk.AccAddress, side types.Side, price string, qty int64, tif types.TimeInForce) {
		_, err := s.k.PlaceOrder(s.ctx, o, early, usdc, side, dec(price), math.NewInt(qty), tif)
		require.NoError(t, err)
	}
	po(att, types.SIDE_SELL, "1", 1_000_000, types.TIME_IN_FORCE_GTC)
	po(att2, types.SIDE_BUY, "1", 1_000_000, types.TIME_IN_FORCE_IOC)
	for i := 0; i < 400; i++ {
		o := att
		if i%2 == 1 {
			o = att2
		}
		_, err := s.k.PlaceStopOrder(s.ctx, o, early, usdc, types.SIDE_SELL, dec("0.9"), dec("0.5"), math.NewInt(100_000), types.TIME_IN_FORCE_IOC)
		require.NoError(t, err)
	}
	s.trade(mm, tk, "1.0")
	_, err := s.stop(victim, types.SIDE_SELL, "0.9", "0.8", 10_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	_, err = s.place(mm, types.SIDE_BUY, "0.85", 20_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	po(att, types.SIDE_SELL, "0.9", 1_000_000, types.TIME_IN_FORCE_GTC)
	po(att2, types.SIDE_BUY, "0.9", 1_000_000, types.TIME_IN_FORCE_IOC)
	s.trade(mm, tk, "0.9")
	s.endBlock()
	require.Empty(t, s.stops(victim), "fired in the first block")
}

// The end blocker walks only markets with stops; a market leaves the list
// when its last stop goes.
func TestStopMarketsIndex(t *testing.T) {
	s := setup(t)
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("tk", sdk.NewInt64Coin(usdc, 100_000_000))
	alice := s.user("alice", sdk.NewInt64Coin(kptr, 10_000_000))
	s.trade(mm, tk, "0.5")
	key := types.MarketKey(kptr, usdc)
	has, err := s.k.StopMarkets.Has(s.ctx, key)
	require.NoError(t, err)
	require.False(t, has)
	id, err := s.stop(alice, types.SIDE_SELL, "0.4", "0.35", 2_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	has, _ = s.k.StopMarkets.Has(s.ctx, key)
	require.True(t, has)
	_, err = s.k.CancelStopOrders(s.ctx, alice, []uint64{id}, false, "", "")
	require.NoError(t, err)
	has, _ = s.k.StopMarkets.Has(s.ctx, key)
	require.False(t, has)
}
