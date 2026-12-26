package keeper_test

import (
	"fmt"
	"testing"

	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	"github.com/stretchr/testify/require"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

// v18-market-guard-fixes: findings of the validator's review (2026-12-22).

// A buy that takes two asks at a price with decimals pays the rounding twice.
// What rests must still be covered by its escrow: it used to rest one unit
// short, and every sell that reached it failed.
func TestPartlyFilledBuyStaysCovered(t *testing.T) {
	s := setup(t)
	a := s.user("a", sdk.NewInt64Coin(kptr, 1_000_000))
	evil := s.user("evil", sdk.NewInt64Coin(usdc, 1_000_000))
	honest := s.user("honest", sdk.NewInt64Coin(usdc, 1_000_000))
	seller := s.user("seller", sdk.NewInt64Coin(kptr, 1_000_000))
	for i := 0; i < 2; i++ {
		_, err := s.place(a, types.SIDE_SELL, "1.5", 10_001, types.TIME_IN_FORCE_GTC)
		require.NoError(t, err)
	}
	r, err := s.place(evil, types.SIDE_BUY, "1.5", 30_002, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	require.True(t, r.Resting)
	_, err = s.place(honest, types.SIDE_BUY, "1.4", 50_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)

	r, err = s.place(seller, types.SIDE_SELL, "1.4", 40_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err, "the sell must pass")
	require.Equal(t, int64(40_000), r.Filled.Int64())
	orders, err := s.k.OrdersOf(s.ctx, evil, "", "")
	require.NoError(t, err)
	require.Empty(t, orders)
}

// Random books: every resting buy is covered at all times and no order fails.
func TestRestingBuysAlwaysCovered(t *testing.T) {
	s := setup(t)
	var users []sdk.AccAddress
	for i := 0; i < 6; i++ {
		users = append(users, s.user(fmt.Sprint(i), sdk.NewInt64Coin(kptr, 1_000_000_000), sdk.NewInt64Coin(usdc, 1_000_000_000)))
	}
	p, err := s.k.Params.Get(s.ctx)
	require.NoError(t, err)
	p.MaxOpenOrders = 10_000
	require.NoError(t, s.k.Params.Set(s.ctx, p))
	kp, us := s.total(kptr), s.total(usdc)
	for i := 0; i < 3000; i++ {
		side := types.SIDE_BUY
		if i*7%3 == 0 {
			side = types.SIDE_SELL
		}
		price := fmt.Sprintf("1.%06d", (i*7919)%200_000)
		_, err := s.k.PlaceOrder(s.ctx, users[(i*31)%6], kptr, usdc, side, dec(price), math.NewInt(int64(10_000+(i*104729)%50_000)), types.TIME_IN_FORCE_GTC)
		require.NoError(t, err)
		if i%50 != 0 {
			continue
		}
		require.NoError(t, s.k.CheckEscrow(s.ctx))
		require.NoError(t, s.k.Orders.Walk(s.ctx, nil, func(_ uint64, o types.Order) (bool, error) {
			if o.Side == types.SIDE_BUY {
				require.True(t, o.Escrow.GTE(types.QuoteFor(o.Remaining, o.Price)), "order %d", o.Id)
			}
			return false, nil
		}))
	}
	require.Equal(t, kp, s.total(kptr))
	require.Equal(t, us, s.total(usdc))
}

// An order left short by the old code does not block the market: it goes back
// to its owner and the sell trades with the next one.
func TestShortOrderFromBeforeLeavesTheBook(t *testing.T) {
	s := setup(t)
	evil := s.user("evil", sdk.NewInt64Coin(usdc, 1_000_000))
	honest := s.user("honest", sdk.NewInt64Coin(usdc, 1_000_000))
	seller := s.user("seller", sdk.NewInt64Coin(kptr, 1_000_000))
	r, err := s.place(evil, types.SIDE_BUY, "1.5", 10_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	_, err = s.place(honest, types.SIDE_BUY, "1.4", 50_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	o, err := s.k.Orders.Get(s.ctx, r.OrderId)
	require.NoError(t, err)
	o.Escrow = o.Escrow.SubRaw(1)
	require.NoError(t, s.k.Orders.Set(s.ctx, o.Id, o))

	r, err = s.place(seller, types.SIDE_SELL, "1.4", 40_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	require.Equal(t, int64(40_000), r.Filled.Int64())
	require.Equal(t, int64(999_999), s.bal(evil, usdc).Int64(), "refunded what was locked")
}

// A stop needs a coin that exists and a market that has traded.
func TestStopNeedsRealMarket(t *testing.T) {
	s := setup(t)
	evil := s.user("evil", sdk.NewInt64Coin(usdc, 100_000_000), sdk.NewInt64Coin(tok, 100_000_000))
	for _, base := range []string{"nosuchcoin", tok} {
		_, err := s.k.PlaceStopOrder(s.ctx, evil, base, usdc, types.SIDE_BUY, dec("2"), dec("2"), math.NewInt(1_000_000), types.TIME_IN_FORCE_IOC)
		require.ErrorIs(t, err, types.ErrInvalidMarket, base)
	}
}

// Waiting stops cost the end blocker nothing until the price of their market
// moves, however many markets have them.
func TestIdleStopMarketsCostNothing(t *testing.T) {
	s := setup(t)
	evil := s.user("evil", sdk.NewInt64Coin(usdc, 1_000_000_000_000))
	evil2 := s.user("evil2", sdk.NewInt64Coin(usdc, 1_000_000_000_000))
	gasOf := func() uint64 {
		ctx := s.ctx.WithGasMeter(newMeter())
		require.NoError(t, s.k.TriggerStops(ctx))
		return ctx.GasMeter().GasConsumed()
	}
	before := gasOf()
	for i := 0; i < 300; i++ {
		if i == 150 {
			evil = evil2
		}
		base := fmt.Sprintf("factory/kptr1evil/t%d", i)
		s.bank.bal[evil.String()] = s.bank.bal[evil.String()].Add(sdk.NewInt64Coin(base, 1))
		require.NoError(t, s.k.StopPrice.Set(s.ctx, types.MarketKey(base, usdc), dec("1")))
		_, err := s.k.PlaceStopOrder(s.ctx, evil, base, usdc, types.SIDE_BUY, dec("2"), dec("2"), math.NewInt(1_000_000), types.TIME_IN_FORCE_IOC)
		require.NoError(t, err)
	}
	require.Equal(t, before, gasOf())
}

// A wall of small bids cannot eat a stop: what max_fills left goes on.
func TestStopGoesThroughDustWall(t *testing.T) {
	s := setup(t)
	p, err := s.k.Params.Get(s.ctx)
	require.NoError(t, err)
	p.MaxFills = 20
	require.NoError(t, s.k.Params.Set(s.ctx, p))
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("tk", sdk.NewInt64Coin(usdc, 100_000_000))
	evil := s.user("evil", sdk.NewInt64Coin(usdc, 100_000_000))
	victim := s.user("victim", sdk.NewInt64Coin(kptr, 10_000_000))
	s.trade(mm, tk, "1.0")
	_, err = s.stop(victim, types.SIDE_SELL, "0.9", "0.7", 10_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	for i := 0; i < 190; i++ {
		_, err = s.place(evil, types.SIDE_BUY, "0.85", 12_000, types.TIME_IN_FORCE_GTC)
		require.NoError(t, err)
	}
	_, err = s.place(mm, types.SIDE_BUY, "0.84", 20_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	s.trade(mm, tk, "0.9")
	s.endBlock()
	require.Empty(t, s.stops(victim))
	require.True(t, s.bal(victim, kptr).IsZero(), "all sold, %s left", s.bal(victim, kptr))
}

// Markets with ready stops take turns, also from block to block: the queue
// does not start again from the first letter of the alphabet.
func TestReadyMarketsTakeTurns(t *testing.T) {
	s := setup(t)
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 100_000_000), sdk.NewInt64Coin(usdc, 100_000_000))
	tk := s.user("tk", sdk.NewInt64Coin(usdc, 100_000_000))
	victim := s.user("victim", sdk.NewInt64Coin(kptr, 10_000_000))
	const markets, each = 150, 6
	var ev []sdk.AccAddress
	for i := 0; i < 5; i++ {
		ev = append(ev, s.user(fmt.Sprintf("ev%d", i), sdk.NewInt64Coin(usdc, 1_000_000_000_000)))
	}
	po := func(o sdk.AccAddress, base string, side types.Side, price string, tif types.TimeInForce) {
		_, err := s.k.PlaceOrder(s.ctx, o, base, usdc, side, dec(price), math.NewInt(1_000_000), tif)
		require.NoError(t, err)
	}
	var bases []string
	for i := 0; i < markets; i++ {
		base := fmt.Sprintf("factory/kptr1evil/t%03d", i)
		bases = append(bases, base)
		for _, e := range ev {
			s.bank.bal[e.String()] = s.bank.bal[e.String()].Add(sdk.NewInt64Coin(base, 1_000_000_000))
		}
		po(ev[0], base, types.SIDE_SELL, "1", types.TIME_IN_FORCE_GTC)
		po(ev[1], base, types.SIDE_BUY, "1", types.TIME_IN_FORCE_IOC)
		for j := 0; j < each; j++ {
			_, err := s.k.PlaceStopOrder(s.ctx, ev[(i+j)%5], base, usdc, types.SIDE_SELL, dec("0.9"), dec("0.5"), math.NewInt(100_000), types.TIME_IN_FORCE_IOC)
			require.NoError(t, err)
		}
	}
	s.trade(mm, tk, "1.0")
	_, err := s.stop(victim, types.SIDE_SELL, "0.9", "0.8", 10_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	_, err = s.place(mm, types.SIDE_BUY, "0.85", 20_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	for _, base := range bases {
		po(ev[0], base, types.SIDE_SELL, "0.9", types.TIME_IN_FORCE_GTC)
		po(ev[1], base, types.SIDE_BUY, "0.9", types.TIME_IN_FORCE_IOC)
	}
	s.trade(mm, tk, "0.9")
	blocks := 0
	for ; len(s.stops(victim)) > 0; blocks++ {
		require.Less(t, blocks, 20)
		s.endBlock()
	}
	require.LessOrEqual(t, blocks, 2, "one turn of 150 markets at 100 stops a block")
}

func newMeter() storetypes.GasMeter { return storetypes.NewInfiniteGasMeter() }

// What one block leaves of a fired stop goes on in the next, also when the
// price has moved back and after an export; the coins always add up.
func TestFiredStopGoesOnNextBlock(t *testing.T) {
	for _, side := range []types.Side{types.SIDE_SELL, types.SIDE_BUY} {
		s := setup(t)
		mm := s.user("mm", sdk.NewInt64Coin(kptr, 1_000_000_000), sdk.NewInt64Coin(usdc, 1_000_000_000))
		tk := s.user("tk", sdk.NewInt64Coin(usdc, 100_000_000))
		victim := s.user("victim", sdk.NewInt64Coin(kptr, 20_000_000), sdk.NewInt64Coin(usdc, 40_000_000))
		s.trade(mm, tk, "1.0")
		trigger, limit, wall, back := "0.9", "0.7", "0.85333333", "1.0"
		makerSide, sell := types.SIDE_BUY, side == types.SIDE_SELL
		if !sell {
			trigger, limit, wall, makerSide = "1.1", "1.3", "1.15333333", types.SIDE_SELL
		}
		_, err := s.stop(victim, side, trigger, limit, 10_000_000, types.TIME_IN_FORCE_IOC)
		require.NoError(t, err)
		for i := 0; i < 800; i++ { // more than one block's fills
			m := mm
			if i >= 200 {
				m = s.user(fmt.Sprintf("m%d", i/200), sdk.NewInt64Coin(kptr, 10_000_000), sdk.NewInt64Coin(usdc, 10_000_000))
			}
			if i%200 == 199 {
				continue // room for the trades below
			}
			_, err = s.place(m, makerSide, wall, 12_001, types.TIME_IN_FORCE_GTC)
			require.NoError(t, err)
		}
		kp, us := s.total(kptr), s.total(usdc)
		require.NoError(t, s.k.StopPrice.Set(s.ctx, types.MarketKey(kptr, usdc), dec(trigger)))
		require.NoError(t, s.k.QueueAllStops(s.ctx))
		s.endBlock()
		left := s.stops(victim)
		require.Len(t, left, 1)
		require.True(t, left[0].Triggered)
		require.True(t, left[0].Quantity.LT(math.NewInt(10_000_000)))

		require.NoError(t, s.k.StopPrice.Set(s.ctx, types.MarketKey(kptr, usdc), dec(back)))
		gs, err := s.k.ExportGenesis(s.ctx)
		require.NoError(t, err)
		require.NoError(t, gs.Validate())
		s2 := setup(t)
		s2.bank.bal = s.bank.bal
		require.NoError(t, s2.k.InitGenesis(s2.ctx, *gs))
		s2.endBlock()
		require.Empty(t, s2.stops(victim), "done in the second block")
		require.Equal(t, kp, s2.total(kptr))
		require.Equal(t, us, s2.total(usdc))
		sold := s2.bal(victim, kptr).Sub(math.NewInt(20_000_000)).Abs()
		require.True(t, sold.GT(math.NewInt(9_400_000)), "took the whole wall: %s", sold)
	}
}
