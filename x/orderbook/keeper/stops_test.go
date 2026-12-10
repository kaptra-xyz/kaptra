package keeper_test

import (
	"testing"

	"cosmossdk.io/math"
	"github.com/stretchr/testify/require"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

func (s *suite) stop(owner sdk.AccAddress, side types.Side, trigger, limit string, qty int64, tif types.TimeInForce) (uint64, error) {
	r, err := s.msg.PlaceStopOrder(s.ctx, &types.MsgPlaceStopOrder{
		Owner: owner.String(), BaseDenom: kptr, QuoteDenom: usdc, Side: side,
		TriggerPrice: dec(trigger), LimitPrice: dec(limit), Quantity: math.NewInt(qty), TimeInForce: tif,
	})
	if err != nil {
		return 0, err
	}
	require.NoError(s.t, s.k.CheckEscrow(s.ctx))
	return r.StopId, nil
}

func (s *suite) endBlock() {
	require.NoError(s.t, s.k.TriggerStops(s.ctx))
	require.NoError(s.t, s.k.CheckEscrow(s.ctx))
}

func (s *suite) stops(owner sdk.AccAddress) []types.StopOrder {
	r, err := s.q.StopOrders(s.ctx, &types.QueryStopOrdersRequest{Owner: owner.String()})
	require.NoError(s.t, err)
	return r.StopOrders
}

// trade sets the last price: a maker rests, a taker takes 1 KPTR.
func (s *suite) trade(maker, taker sdk.AccAddress, price string) {
	_, err := s.place(maker, types.SIDE_SELL, price, 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(s.t, err)
	_, err = s.place(taker, types.SIDE_BUY, price, 1_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(s.t, err)
}

func TestStopLossFiresAndSells(t *testing.T) {
	s := setup(t)
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("taker", sdk.NewInt64Coin(usdc, 100_000_000))
	alice := s.user("alice", sdk.NewInt64Coin(kptr, 10_000_000))
	s.trade(mm, tk, "0.5")

	// a sell stop at or above the last price would fire at once
	_, err := s.stop(alice, types.SIDE_SELL, "0.5", "0.45", 2_000_000, types.TIME_IN_FORCE_IOC)
	require.ErrorIs(t, err, types.ErrStopTriggered)

	id, err := s.stop(alice, types.SIDE_SELL, "0.4", "0.35", 2_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	require.Equal(t, int64(8_000_000), s.bal(alice, kptr).Int64(), "escrowed")
	require.Len(t, s.stops(alice), 1)

	// bids at 0.38 for the stop to sell into; the price is still 0.5, nothing fires
	_, err = s.place(mm, types.SIDE_BUY, "0.38", 5_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	s.endBlock()
	require.Len(t, s.stops(alice), 1)

	// the price falls to 0.4: the stop sells 2 KPTR into the 0.38 bid
	s.trade(mm, tk, "0.4")
	s.endBlock()
	require.Empty(t, s.stops(alice))
	_, err = s.k.Stops.Get(s.ctx, id)
	require.Error(t, err)
	require.Equal(t, int64(8_000_000), s.bal(alice, kptr).Int64())
	got := 2_000_000 * 38 / 100
	require.Equal(t, int64(got-got/1000), s.bal(alice, usdc).Int64(), "sold at 0.38 less the 0.1% fee")
}

func TestBuyStopLimitRestsAndCancel(t *testing.T) {
	s := setup(t)
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("taker", sdk.NewInt64Coin(usdc, 100_000_000))
	bob := s.user("bob", sdk.NewInt64Coin(usdc, 10_000_000))
	s.trade(mm, tk, "0.5")

	id1, err := s.stop(bob, types.SIDE_BUY, "0.6", "0.61", 4_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	id2, err := s.stop(bob, types.SIDE_BUY, "0.7", "0.7", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	require.Equal(t, int64(10_000_000-2_440_000-700_000), s.bal(bob, usdc).Int64())

	// cancel the second one: its escrow comes back
	r, err := s.msg.CancelStopOrders(s.ctx, &types.MsgCancelStopOrders{Owner: bob.String(), StopIds: []uint64{id2}})
	require.NoError(t, err)
	require.Equal(t, []uint64{id2}, r.Cancelled)
	require.Equal(t, int64(10_000_000-2_440_000), s.bal(bob, usdc).Int64())

	// someone else cannot cancel bob's stop
	_, err = s.msg.CancelStopOrders(s.ctx, &types.MsgCancelStopOrders{Owner: mm.String(), StopIds: []uint64{id1}})
	require.ErrorIs(t, err, types.ErrNotOwner)

	// the price rises to 0.6: the buy stop becomes a resting bid at 0.61 (nothing to buy)
	s.trade(mm, tk, "0.6")
	s.endBlock()
	require.Empty(t, s.stops(bob))
	orders, err := s.k.OrdersOf(s.ctx, bob, "", "")
	require.NoError(t, err)
	require.Len(t, orders, 1)
	require.Equal(t, "0.610000000000000000", orders[0].Price.String())
	require.Equal(t, int64(10_000_000-2_440_000), s.bal(bob, usdc).Int64())
}

func TestStopCascadeAndGenesis(t *testing.T) {
	s := setup(t)
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("taker", sdk.NewInt64Coin(usdc, 100_000_000))
	a := s.user("a", sdk.NewInt64Coin(kptr, 10_000_000))
	b := s.user("b", sdk.NewInt64Coin(kptr, 10_000_000))
	s.trade(mm, tk, "0.5")
	_, err := s.place(mm, types.SIDE_BUY, "0.45", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	_, err = s.place(mm, types.SIDE_BUY, "0.3", 5_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	// a fires at 0.48 and sells into 0.45; that trade fires b at 0.46
	_, err = s.stop(a, types.SIDE_SELL, "0.48", "0.4", 1_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	_, err = s.stop(b, types.SIDE_SELL, "0.46", "0.3", 1_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	// c waits far below
	_, err = s.stop(b, types.SIDE_SELL, "0.1", "0.1", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)

	gs, err := s.k.ExportGenesis(s.ctx)
	require.NoError(t, err)
	require.Len(t, gs.StopOrders, 3)
	require.Equal(t, uint64(4), gs.NextStopId)
	require.NoError(t, gs.Validate())

	s.trade(mm, tk, "0.48")
	s.endBlock()
	require.Empty(t, s.stops(a))
	left := s.stops(b)
	require.Len(t, left, 1)
	require.Equal(t, "0.100000000000000000", left[0].TriggerPrice.String())
	m, err := s.k.Markets.Get(s.ctx, types.MarketKey(kptr, usdc))
	require.NoError(t, err)
	require.Equal(t, "0.300000000000000000", m.LastPrice.String())
}

// An attacker fills the top of the book with its own bids, then sells at an
// absurd price: the self-trades use up max_fills before the prices meet. The
// rest of that sell must not stay in the book under the real bids, or a
// second account could buy it, print the absurd price and fire every stop.
func TestCrossingRemainderDoesNotRest(t *testing.T) {
	s := setup(t)
	p, err := s.k.Params.Get(s.ctx)
	require.NoError(t, err)
	p.MaxFills = 3
	require.NoError(t, s.k.Params.Set(s.ctx, p))

	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("taker", sdk.NewInt64Coin(usdc, 100_000_000))
	alice := s.user("alice", sdk.NewInt64Coin(kptr, 10_000_000))
	evil := s.user("evil", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	evil2 := s.user("evil2", sdk.NewInt64Coin(usdc, 100_000_000))
	s.trade(mm, tk, "0.5")
	// a real bid, and alice's stop-loss
	_, err = s.place(mm, types.SIDE_BUY, "0.49", 5_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	_, err = s.stop(alice, types.SIDE_SELL, "0.45", "0.44", 2_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)

	// evil's own bids above the real one
	for i := 0; i < 3; i++ {
		_, err = s.place(evil, types.SIDE_BUY, "0.495", 1_000_000, types.TIME_IN_FORCE_GTC)
		require.NoError(t, err)
	}
	// evil sells at 0.01: three self-trades use up max_fills
	r, err := s.place(evil, types.SIDE_SELL, "0.01", 2_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	require.False(t, r.Resting, "a crossing remainder must not rest")
	require.Empty(t, s.book().Asks)

	// so evil2 has nothing to buy at 0.01 and the last price stays 0.5
	r2, err := s.place(evil2, types.SIDE_BUY, "0.01", 2_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	require.True(t, r2.Filled.IsZero())
	s.endBlock()
	require.Len(t, s.stops(alice), 1, "alice's stop did not fire")
}
