package keeper

import (
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"
	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

// Stop orders wait off the book with their escrow held by the module. When the
// stop price of the market (the last fill worth at least
// StopTriggerNotionalFactor minimum orders, since v10-market-guard) reaches the trigger (at or below it for a
// sell, at or above it for a buy), the end blocker returns the escrow and
// places the order at the limit price in the owner's name. A stop that cannot
// be placed then (balance, limits) is dropped with its escrow returned.

func stopEscrowDenom(o types.StopOrder) string {
	if o.Side == types.SIDE_BUY {
		return o.QuoteDenom
	}
	return o.BaseDenom
}

// stopKey orders the stops of one side so that the first to fire comes first:
// sell stops from the highest trigger down, buy stops from the lowest up.
// A stop that has fired and is not done comes before all of them.
func stopKey(o types.StopOrder) BookKey {
	if o.Triggered {
		return collections.Join3(types.SideKey(o.BaseDenom, o.QuoteDenom, o.Side), []byte{}, o.Id)
	}
	return collections.Join3(types.SideKey(o.BaseDenom, o.QuoteDenom, o.Side), types.PriceKey(o.TriggerPrice, opposite(o.Side)), o.Id)
}

// stopReached tells whether a stop on side fires at the last price.
func stopReached(side types.Side, trigger, last math.LegacyDec) bool {
	if last.IsNil() || !last.IsPositive() {
		return false
	}
	if side == types.SIDE_SELL {
		return last.LTE(trigger)
	}
	return last.GTE(trigger)
}

func (k Keeper) countStops(ctx context.Context, owner sdk.AccAddress, limit uint32) (uint32, error) {
	it, err := k.OwnerStops.Iterate(ctx, collections.NewPrefixedPairRange[[]byte, uint64](owner))
	if err != nil {
		return 0, err
	}
	defer it.Close()
	var n uint32
	for ; it.Valid() && n < limit; it.Next() {
		n++
	}
	return n, nil
}

// PlaceStopOrder escrows a stop order. It refuses a stop that would fire at once.
func (k Keeper) PlaceStopOrder(ctx context.Context, owner sdk.AccAddress, base, quote string, side types.Side,
	trigger, limit math.LegacyDec, qty math.Int, tif types.TimeInForce,
) (uint64, error) {
	params, err := k.Params.Get(ctx)
	if err != nil {
		return 0, err
	}
	if err := params.ValidateMarket(base, quote); err != nil {
		return 0, err
	}
	if side != types.SIDE_BUY && side != types.SIDE_SELL {
		return 0, fmt.Errorf("%w: side must be buy or sell", types.ErrInvalidRequest)
	}
	if tif != types.TIME_IN_FORCE_GTC && tif != types.TIME_IN_FORCE_IOC {
		return 0, fmt.Errorf("%w: a stop becomes a gtc or ioc order", types.ErrInvalidRequest)
	}
	if err := types.ValidatePrice(trigger); err != nil {
		return 0, fmt.Errorf("trigger: %w", err)
	}
	if err := types.ValidatePrice(limit); err != nil {
		return 0, fmt.Errorf("limit: %w", err)
	}
	if qty.IsNil() || !qty.IsPositive() {
		return 0, fmt.Errorf("%w: quantity must be positive", types.ErrInvalidAmount)
	}
	if n := types.QuoteFor(qty, limit); n.LT(params.MinNotional) {
		return 0, fmt.Errorf("%w: %s%s < %s%s", types.ErrBelowNotional, n, quote, params.MinNotional, quote)
	}
	if !k.bankKeeper.HasSupply(ctx, base) {
		return 0, fmt.Errorf("%w: there is no coin %s", types.ErrInvalidMarket, base)
	}
	sp, err := k.stopPriceOf(ctx, types.MarketKey(base, quote))
	if err != nil {
		return 0, err
	}
	if !sp.IsPositive() {
		return 0, fmt.Errorf("%w: %s/%s has no trade a stop could watch yet", types.ErrInvalidMarket, base, quote)
	}
	if stopReached(side, trigger, sp) {
		return 0, fmt.Errorf("%w: last price %s, place a normal order instead", types.ErrStopTriggered, sp)
	}
	n, err := k.countStops(ctx, owner, params.MaxOpenOrders)
	if err != nil {
		return 0, err
	}
	if n >= params.MaxOpenOrders {
		return 0, fmt.Errorf("%w: at most %d stop orders", types.ErrTooManyOrders, params.MaxOpenOrders)
	}
	o := types.StopOrder{
		Owner: owner.String(), BaseDenom: base, QuoteDenom: quote, Side: side,
		TriggerPrice: trigger, LimitPrice: limit, Quantity: qty, Escrow: qty, TimeInForce: tif,
	}
	if side == types.SIDE_BUY {
		o.Escrow = types.QuoteForUp(qty, limit)
	}
	if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, owner, types.ModuleName,
		sdk.NewCoins(sdk.NewCoin(stopEscrowDenom(o), o.Escrow))); err != nil {
		return 0, err
	}
	id, err := k.NextStopID.Next(ctx)
	if err != nil {
		return 0, err
	}
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	o.Id, o.CreatedHeight, o.CreatedTime = id, sdkCtx.BlockHeight(), sdkCtx.BlockTime().Unix()
	if err := k.setStop(ctx, o, owner); err != nil {
		return 0, err
	}
	sdkCtx.EventManager().EmitEvent(sdk.NewEvent("stop_placed",
		sdk.NewAttribute("stop_id", fmt.Sprint(id)),
		sdk.NewAttribute("owner", o.Owner),
		sdk.NewAttribute("base", base),
		sdk.NewAttribute("quote", quote),
		sdk.NewAttribute("side", side.String()),
		sdk.NewAttribute("trigger_price", trigger.String()),
		sdk.NewAttribute("limit_price", limit.String()),
		sdk.NewAttribute("quantity", qty.String()),
		sdk.NewAttribute("time_in_force", tif.String()),
	))
	return id, nil
}

func (k Keeper) setStop(ctx context.Context, o types.StopOrder, owner sdk.AccAddress) error {
	if err := k.Stops.Set(ctx, o.Id, o); err != nil {
		return err
	}
	if err := k.StopIndex.Set(ctx, stopKey(o)); err != nil {
		return err
	}
	if err := k.StopMarkets.Set(ctx, types.MarketKey(o.BaseDenom, o.QuoteDenom)); err != nil {
		return err
	}
	return k.OwnerStops.Set(ctx, collections.Join([]byte(owner), o.Id))
}

// stopPriceOf returns the price the stops of a market watch, zero when no
// fill has set it yet (then no stop fires).
func (k Keeper) stopPriceOf(ctx context.Context, marketKey string) (math.LegacyDec, error) {
	p, err := k.StopPrice.Get(ctx, marketKey)
	if errors.Is(err, collections.ErrNotFound) {
		return math.LegacyZeroDec(), nil
	}
	return p, err
}

// hasStops tells whether one side of a market has a waiting stop.
func (k Keeper) hasStops(ctx context.Context, base, quote string, side types.Side) (bool, error) {
	it, err := k.StopIndex.Iterate(ctx, collections.NewPrefixedTripleRange[string, []byte, uint64](types.SideKey(base, quote, side)))
	if err != nil {
		return false, err
	}
	defer it.Close()
	return it.Valid(), nil
}

// removeStop deletes a stop and returns its escrow to the owner.
func (k Keeper) removeStop(ctx context.Context, o types.StopOrder, owner sdk.AccAddress) error {
	if err := k.Stops.Remove(ctx, o.Id); err != nil {
		return err
	}
	if err := k.StopIndex.Remove(ctx, stopKey(o)); err != nil {
		return err
	}
	if err := k.OwnerStops.Remove(ctx, collections.Join([]byte(owner), o.Id)); err != nil {
		return err
	}
	left := false
	for _, side := range []types.Side{types.SIDE_SELL, types.SIDE_BUY} {
		has, err := k.hasStops(ctx, o.BaseDenom, o.QuoteDenom, side)
		if err != nil {
			return err
		}
		left = left || has
	}
	if !left {
		if err := k.StopMarkets.Remove(ctx, types.MarketKey(o.BaseDenom, o.QuoteDenom)); err != nil {
			return err
		}
	}
	if o.Escrow.IsPositive() {
		return k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, owner,
			sdk.NewCoins(sdk.NewCoin(stopEscrowDenom(o), o.Escrow)))
	}
	return nil
}

// StopsOf lists the waiting stops of owner, in one market when base/quote are set.
func (k Keeper) StopsOf(ctx context.Context, owner sdk.AccAddress, base, quote string) ([]types.StopOrder, error) {
	it, err := k.OwnerStops.Iterate(ctx, collections.NewPrefixedPairRange[[]byte, uint64](owner))
	if err != nil {
		return nil, err
	}
	defer it.Close()
	var out []types.StopOrder
	for ; it.Valid(); it.Next() {
		key, err := it.Key()
		if err != nil {
			return nil, err
		}
		o, err := k.Stops.Get(ctx, key.K2())
		if err != nil {
			return nil, err
		}
		if base != "" && (o.BaseDenom != base || o.QuoteDenom != quote) {
			continue
		}
		out = append(out, o)
	}
	return out, nil
}

// CancelStopOrders cancels stops of owner by id and/or all of them (in a market).
func (k Keeper) CancelStopOrders(ctx context.Context, owner sdk.AccAddress, ids []uint64, all bool, base, quote string) ([]uint64, error) {
	if len(ids) > types.MaxCancelIDs {
		return nil, fmt.Errorf("%w: at most %d ids", types.ErrInvalidRequest, types.MaxCancelIDs)
	}
	if !all && len(ids) == 0 {
		return nil, fmt.Errorf("%w: no stop orders given", types.ErrInvalidRequest)
	}
	if (base == "") != (quote == "") {
		return nil, fmt.Errorf("%w: give both base and quote or neither", types.ErrInvalidRequest)
	}
	targets := append([]uint64{}, ids...)
	if all {
		open, err := k.StopsOf(ctx, owner, base, quote)
		if err != nil {
			return nil, err
		}
		for _, o := range open {
			targets = append(targets, o.Id)
		}
	}
	ownerStr := owner.String()
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	var done []uint64
	seen := map[uint64]bool{}
	for _, id := range targets {
		if seen[id] {
			continue
		}
		seen[id] = true
		o, err := k.Stops.Get(ctx, id)
		if errors.Is(err, collections.ErrNotFound) {
			continue // already fired or cancelled
		} else if err != nil {
			return nil, err
		}
		if o.Owner != ownerStr {
			return nil, fmt.Errorf("%w: stop order %d", types.ErrNotOwner, id)
		}
		if err := k.removeStop(ctx, o, owner); err != nil {
			return nil, err
		}
		sdkCtx.EventManager().EmitEvent(sdk.NewEvent("stop_cancelled",
			sdk.NewAttribute("stop_id", fmt.Sprint(id)),
			sdk.NewAttribute("owner", o.Owner),
			sdk.NewAttribute("base", o.BaseDenom),
			sdk.NewAttribute("quote", o.QuoteDenom),
		))
		done = append(done, id)
	}
	return done, nil
}

// nextStop returns the first stop of one market side if the stop price reaches it.
func (k Keeper) nextStop(ctx context.Context, base, quote string, price math.LegacyDec, side types.Side) (types.StopOrder, bool, error) {
	it, err := k.StopIndex.Iterate(ctx, collections.NewPrefixedTripleRange[string, []byte, uint64](types.SideKey(base, quote, side)))
	if err != nil {
		return types.StopOrder{}, false, err
	}
	defer it.Close()
	if !it.Valid() {
		return types.StopOrder{}, false, nil
	}
	key, err := it.Key()
	if err != nil {
		return types.StopOrder{}, false, err
	}
	o, err := k.Stops.Get(ctx, key.K3())
	if err != nil {
		return types.StopOrder{}, false, fmt.Errorf("stop index points at missing stop %d: %w", key.K3(), err)
	}
	return o, o.Triggered || stopReached(side, o.TriggerPrice, price), nil
}

// queueStops puts a market with waiting stops at the end of the end blocker's
// queue, once.
func (k Keeper) queueStops(ctx context.Context, market string) error {
	if has, err := k.StopMarkets.Has(ctx, market); err != nil || !has {
		return err
	}
	if queued, err := k.StopQueued.Has(ctx, market); err != nil || queued {
		return err
	}
	turn, err := k.StopTurn.Next(ctx)
	if err != nil {
		return err
	}
	if err := k.StopQueued.Set(ctx, market, turn); err != nil {
		return err
	}
	return k.StopQueue.Set(ctx, collections.Join(turn, market))
}

// QueueAllStops queues every market with waiting stops. Run by the
// v18-market-guard-fixes upgrade and by InitGenesis.
func (k Keeper) QueueAllStops(ctx context.Context) error {
	var keys []string
	if err := k.StopMarkets.Walk(ctx, nil, func(key string) (bool, error) {
		keys = append(keys, key)
		return false, nil
	}); err != nil {
		return err
	}
	for _, key := range keys {
		if err := k.queueStops(ctx, key); err != nil {
			return err
		}
	}
	return nil
}

// nextStopMarket takes the first market off the queue.
func (k Keeper) nextStopMarket(ctx context.Context) (string, bool, error) {
	it, err := k.StopQueue.Iterate(ctx, nil)
	if err != nil {
		return "", false, err
	}
	if !it.Valid() {
		return "", false, it.Close()
	}
	key, err := it.Key()
	if cerr := it.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return "", false, err
	}
	if err := k.StopQueue.Remove(ctx, key); err != nil {
		return "", false, err
	}
	return key.K2(), true, k.StopQueued.Remove(ctx, key.K2())
}

// TriggerStops fires the stops the stop prices have reached. It takes the
// markets from a queue: a market enters it when its stop price moves, fires
// one stop per side per turn, and goes to the end of the queue while it has
// more to fire. So idle stops cost nothing, and no market can hold back
// another for longer than one turn of the queue. What the limits of one block
// (MaxStopsPerBlock, MaxStopFillsPerBlock) leave goes on in the next. A fired
// stop can move the price and fire more.
func (k Keeper) TriggerStops(ctx context.Context) error {
	params, err := k.Params.Get(ctx)
	if err != nil {
		return err
	}
	params.MaxFills = min(params.MaxFills, types.MaxStopFillsPerTurn)
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	fired, fills := 0, uint32(0)
	for n := 0; n < types.MaxStopMarketsPerBlock && fired < types.MaxStopsPerBlock && fills < types.MaxStopFillsPerBlock; n++ {
		market, ok, err := k.nextStopMarket(ctx)
		if err != nil {
			return err
		}
		if !ok {
			return nil
		}
		base, quote, err := types.SplitMarketKey(market)
		if err != nil {
			return err
		}
		progress := false
		for _, side := range []types.Side{types.SIDE_SELL, types.SIDE_BUY} {
			price, err := k.stopPriceOf(ctx, market)
			if err != nil {
				return err
			}
			o, ok, err := k.nextStop(ctx, base, quote, price, side)
			if err != nil {
				return err
			}
			if !ok {
				continue
			}
			used, err := k.fireStop(sdkCtx, params, o, price)
			if err != nil {
				return err
			}
			fired++
			fills += used
			progress = true
		}
		if progress {
			if err := k.queueStops(ctx, market); err != nil {
				return err
			}
		}
	}
	return nil
}

// fireStop places a stop's order. When the fill limit cuts it short, what is
// left stays a stop that has already fired and goes on at the next turn.
func (k Keeper) fireStop(ctx sdk.Context, params types.Params, o types.StopOrder, last math.LegacyDec) (uint32, error) {
	owner, err := k.addressCodec.StringToBytes(o.Owner)
	if err != nil {
		return 0, err
	}
	if err := k.removeStop(ctx, o, owner); err != nil {
		return 0, err
	}
	cache, write := ctx.CacheContext()
	res, perr := k.placeStop(cache, params, owner, o)
	attrs := []sdk.Attribute{
		sdk.NewAttribute("stop_id", fmt.Sprint(o.Id)),
		sdk.NewAttribute("owner", o.Owner),
		sdk.NewAttribute("base", o.BaseDenom),
		sdk.NewAttribute("quote", o.QuoteDenom),
		sdk.NewAttribute("side", o.Side.String()),
		sdk.NewAttribute("trigger_price", o.TriggerPrice.String()),
		sdk.NewAttribute("last_price", last.String()),
	}
	if perr != nil {
		ctx.EventManager().EmitEvent(sdk.NewEvent("stop_failed", append(attrs, sdk.NewAttribute("error", perr.Error()))...))
		return 0, nil
	}
	write()
	left := math.ZeroInt()
	if res.capped {
		if left, err = k.keepFired(ctx, o, owner, res); err != nil {
			return 0, err
		}
	}
	ctx.EventManager().EmitEvent(sdk.NewEvent("stop_triggered", append(attrs,
		sdk.NewAttribute("order_id", fmt.Sprint(res.OrderID)),
		sdk.NewAttribute("filled", res.Filled.String()),
		sdk.NewAttribute("resting", fmt.Sprint(res.Resting)),
		sdk.NewAttribute("left", left.String()))...))
	return res.fills, nil
}

// placeStop turns a panic into an error: the end blocker must not halt the
// chain over one order.
func (k Keeper) placeStop(ctx sdk.Context, params types.Params, owner sdk.AccAddress, o types.StopOrder) (res PlaceResult, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panic: %v", r)
		}
	}()
	if !o.Triggered && types.QuoteFor(o.Quantity, o.LimitPrice).LT(params.MinNotional) {
		return res, types.ErrBelowNotional
	}
	return k.place(ctx, params, owner, o.BaseDenom, o.QuoteDenom, o.Side, o.LimitPrice, o.Quantity, o.TimeInForce, true)
}

// keepFired locks what a fired stop has left again and returns that quantity,
// zero when nothing (or nothing worth selling) is left or the owner's account
// can no longer pay it in.
func (k Keeper) keepFired(ctx sdk.Context, o types.StopOrder, owner sdk.AccAddress, res PlaceResult) (math.Int, error) {
	o.Quantity, o.Escrow, o.Triggered = o.Quantity.Sub(res.Filled), res.refund, true
	if o.Side == types.SIDE_BUY {
		o.Quantity = math.MinInt(o.Quantity, types.Affordable(o.Escrow, o.LimitPrice))
	}
	if !o.Quantity.IsPositive() || !types.QuoteFor(o.Quantity, o.LimitPrice).IsPositive() {
		return math.ZeroInt(), nil
	}
	cache, write := ctx.CacheContext()
	if err := k.bankKeeper.SendCoinsFromAccountToModule(cache, owner, types.ModuleName,
		sdk.NewCoins(sdk.NewCoin(stopEscrowDenom(o), o.Escrow))); err != nil {
		return math.ZeroInt(), nil //nolint:nilerr // the coins are back with the owner, the stop ends here
	}
	if err := k.setStop(cache, o, owner); err != nil {
		return math.ZeroInt(), err
	}
	write()
	return o.Quantity, nil
}
