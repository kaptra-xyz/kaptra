// Package keeper implements the Kaptra order book: limit orders with
// price-time priority, matched on placement. Escrow of every resting order is
// held by the module account; nothing is minted. Makers trade at their own
// price, the taker pays a small fee that goes to stakers.
package keeper

import (
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/core/store"
	"cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

// BookKey is (market side, price key, order id).
type BookKey = collections.Triple[string, []byte, uint64]

// Keeper of the order book module.
type Keeper struct {
	cdc          codec.BinaryCodec
	addressCodec address.Codec
	authority    string
	feeCollector string

	accountKeeper types.AccountKeeper
	bankKeeper    types.BankKeeper

	Schema      collections.Schema
	Params      collections.Item[types.Params]
	NextOrderID collections.Sequence
	Orders      collections.Map[uint64, types.Order]
	// Book holds every resting order, best price first, then oldest first.
	Book collections.KeySet[BookKey]
	// OwnerOrders indexes resting orders by owner.
	OwnerOrders collections.KeySet[collections.Pair[[]byte, uint64]]
	Markets     collections.Map[string, types.Market]

	NextStopID collections.Sequence
	Stops      collections.Map[uint64, types.StopOrder]
	// StopIndex holds waiting stops per market side, the first to fire first.
	StopIndex  collections.KeySet[BookKey]
	OwnerStops collections.KeySet[collections.Pair[[]byte, uint64]]
	// StopMarkets: the markets that have at least one waiting stop, so the
	// end blocker walks only those and not every market ever made
	// (v10-market-guard).
	StopMarkets collections.KeySet[string]
	// StopPrice: market -> the price stop orders watch: the last fill worth
	// at least StopTriggerNotionalFactor minimum orders (v10-market-guard).
	StopPrice collections.Map[string, math.LegacyDec]
	// StopQueue: (turn, market) of the markets whose stop price moved since
	// the end blocker last looked, or that still have stops to fire. Idle
	// markets are not in it and cost nothing (v18-market-guard-fixes).
	StopQueue  collections.KeySet[collections.Pair[uint64, string]]
	StopQueued collections.Map[string, uint64]
	StopTurn   collections.Sequence
}

// NewKeeper creates the order book keeper. feeCollector is the module that
// receives taker fees (the fee collector, paid out to stakers).
func NewKeeper(
	cdc codec.BinaryCodec,
	storeService storetypes.KVStoreService,
	addressCodec address.Codec,
	ak types.AccountKeeper,
	bk types.BankKeeper,
	feeCollector string,
	authority string,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc:           cdc,
		addressCodec:  addressCodec,
		authority:     authority,
		feeCollector:  feeCollector,
		accountKeeper: ak,
		bankKeeper:    bk,
		Params:        collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		NextOrderID:   collections.NewSequence(sb, types.NextOrderIDKey, "next_order_id"),
		Orders:        collections.NewMap(sb, types.OrdersKey, "orders", collections.Uint64Key, codec.CollValue[types.Order](cdc)),
		Book: collections.NewKeySet(sb, types.BookKey, "book",
			collections.TripleKeyCodec(collections.StringKey, collections.BytesKey, collections.Uint64Key)),
		OwnerOrders: collections.NewKeySet(sb, types.OwnerOrdersKey, "owner_orders",
			collections.PairKeyCodec(collections.BytesKey, collections.Uint64Key)),
		Markets:    collections.NewMap(sb, types.MarketsKey, "markets", collections.StringKey, codec.CollValue[types.Market](cdc)),
		NextStopID: collections.NewSequence(sb, types.NextStopIDKey, "next_stop_id"),
		Stops:      collections.NewMap(sb, types.StopsKey, "stops", collections.Uint64Key, codec.CollValue[types.StopOrder](cdc)),
		StopIndex: collections.NewKeySet(sb, types.StopIndexKey, "stop_index",
			collections.TripleKeyCodec(collections.StringKey, collections.BytesKey, collections.Uint64Key)),
		OwnerStops: collections.NewKeySet(sb, types.OwnerStopsKey, "owner_stops",
			collections.PairKeyCodec(collections.BytesKey, collections.Uint64Key)),
		StopMarkets: collections.NewKeySet(sb, types.StopMarketsKey, "stop_markets", collections.StringKey),
		StopPrice:   collections.NewMap(sb, types.StopPriceKey, "stop_price", collections.StringKey, sdk.LegacyDecValue),
		StopQueue: collections.NewKeySet(sb, types.StopQueueKey, "stop_queue",
			collections.PairKeyCodec(collections.Uint64Key, collections.StringKey)),
		StopQueued: collections.NewMap(sb, types.StopQueuedKey, "stop_queued", collections.StringKey, collections.Uint64Value),
		StopTurn:   collections.NewSequence(sb, types.StopTurnKey, "stop_turn"),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

// GetAuthority returns the governance authority address.
func (k Keeper) GetAuthority() string { return k.authority }

func bookKey(o types.Order) BookKey {
	return collections.Join3(types.SideKey(o.BaseDenom, o.QuoteDenom, o.Side), types.PriceKey(o.Price, o.Side), o.Id)
}

func opposite(s types.Side) types.Side {
	if s == types.SIDE_BUY {
		return types.SIDE_SELL
	}
	return types.SIDE_BUY
}

// best returns the best resting order on one side of a market.
func (k Keeper) best(ctx context.Context, base, quote string, side types.Side) (types.Order, bool, error) {
	it, err := k.Book.Iterate(ctx, collections.NewPrefixedTripleRange[string, []byte, uint64](types.SideKey(base, quote, side)))
	if err != nil {
		return types.Order{}, false, err
	}
	defer it.Close()
	if !it.Valid() {
		return types.Order{}, false, nil
	}
	key, err := it.Key()
	if err != nil {
		return types.Order{}, false, err
	}
	o, err := k.Orders.Get(ctx, key.K3())
	if err != nil {
		return types.Order{}, false, fmt.Errorf("book points at missing order %d: %w", key.K3(), err)
	}
	return o, true, nil
}

func crosses(takerSide types.Side, limit, makerPrice math.LegacyDec) bool {
	if takerSide == types.SIDE_BUY {
		return makerPrice.LTE(limit)
	}
	return makerPrice.GTE(limit)
}

func (k Keeper) countOpen(ctx context.Context, owner sdk.AccAddress, limit uint32) (uint32, error) {
	it, err := k.OwnerOrders.Iterate(ctx, collections.NewPrefixedPairRange[[]byte, uint64](owner))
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

// PlaceResult is what PlaceOrder did.
type PlaceResult struct {
	OrderID     uint64
	Filled      math.Int
	QuoteAmount math.Int
	Fee         math.Int
	Resting     bool

	fills  uint32   // maker orders taken or removed
	capped bool     // stopped by the fill limit while the prices still meet
	refund math.Int // escrow given back
}

// PlaceOrder escrows the order, matches it against the best opposite orders
// and rests (GTC), returns (IOC) or refuses (POST_ONLY) the rest.
func (k Keeper) PlaceOrder(ctx context.Context, owner sdk.AccAddress, base, quote string, side types.Side,
	price math.LegacyDec, qty math.Int, tif types.TimeInForce,
) (PlaceResult, error) {
	params, err := k.Params.Get(ctx)
	if err != nil {
		return PlaceResult{}, err
	}
	return k.place(ctx, params, owner, base, quote, side, price, qty, tif, false)
}

// place is PlaceOrder with given params. more is set for a fired stop: what
// the fill limit leaves is not rested but returned with res.capped, for the
// next turn, and it may be below the minimum order.
func (k Keeper) place(ctx context.Context, params types.Params, owner sdk.AccAddress, base, quote string, side types.Side,
	price math.LegacyDec, qty math.Int, tif types.TimeInForce, more bool,
) (res PlaceResult, err error) {
	if err := params.ValidateMarket(base, quote); err != nil {
		return res, err
	}
	// a market record is kept forever and walked every block (stops): an order
	// on a coin that does not exist would create one for free (v7-creator-lock)
	if !k.bankKeeper.HasSupply(ctx, base) {
		return res, fmt.Errorf("%w: there is no coin %s", types.ErrInvalidMarket, base)
	}
	if side != types.SIDE_BUY && side != types.SIDE_SELL {
		return res, fmt.Errorf("%w: side must be buy or sell", types.ErrInvalidRequest)
	}
	if tif != types.TIME_IN_FORCE_GTC && tif != types.TIME_IN_FORCE_IOC && tif != types.TIME_IN_FORCE_POST_ONLY {
		return res, fmt.Errorf("%w: unknown time in force", types.ErrInvalidRequest)
	}
	if err := types.ValidatePrice(price); err != nil {
		return res, err
	}
	if qty.IsNil() || !qty.IsPositive() {
		return res, fmt.Errorf("%w: quantity must be positive", types.ErrInvalidAmount)
	}
	if n := types.QuoteFor(qty, price); !more && n.LT(params.MinNotional) {
		return res, fmt.Errorf("%w: %s%s < %s%s", types.ErrBelowNotional, n, quote, params.MinNotional, quote)
	}
	best, has, err := k.best(ctx, base, quote, opposite(side))
	if err != nil {
		return res, err
	}
	if tif == types.TIME_IN_FORCE_POST_ONLY && has && crosses(side, price, best.Price) {
		return res, fmt.Errorf("%w: best opposite price %s", types.ErrWouldTrade, best.Price)
	}
	if tif != types.TIME_IN_FORCE_IOC {
		n, err := k.countOpen(ctx, owner, params.MaxOpenOrders)
		if err != nil {
			return res, err
		}
		if n >= params.MaxOpenOrders {
			return res, fmt.Errorf("%w: at most %d", types.ErrTooManyOrders, params.MaxOpenOrders)
		}
	}

	// escrow: quote rounded up for a buy, base for a sell
	escrowDenom, escrow := base, qty
	if side == types.SIDE_BUY {
		escrowDenom, escrow = quote, types.QuoteForUp(qty, price)
	}
	if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, owner, types.ModuleName,
		sdk.NewCoins(sdk.NewCoin(escrowDenom, escrow))); err != nil {
		return res, err
	}

	id, err := k.NextOrderID.Next(ctx)
	if err != nil {
		return res, err
	}
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	res = PlaceResult{OrderID: id, Filled: math.ZeroInt(), QuoteAmount: math.ZeroInt(), Fee: math.ZeroInt(), refund: math.ZeroInt()}
	rem := qty
	received := math.ZeroInt() // base for a buy, quote for a sell
	market, err := k.market(ctx, base, quote)
	if err != nil {
		return res, err
	}
	ownerStr := owner.String()
	var stopPrice math.LegacyDec

	for ; rem.IsPositive() && res.fills < params.MaxFills; res.fills++ {
		maker, ok, err := k.best(ctx, base, quote, opposite(side))
		if err != nil {
			return res, err
		}
		if !ok || !crosses(side, price, maker.Price) {
			break
		}
		if maker.Owner == ownerStr { // no self-trade: the older order leaves the book
			if err := k.removeOrder(ctx, maker, "self_trade"); err != nil {
				return res, err
			}
			continue
		}
		fill := math.MinInt(rem, maker.Remaining)
		quoteAmt := types.QuoteFor(fill, maker.Price)
		if side == types.SIDE_BUY && quoteAmt.IsPositive() {
			// the taker pays the rounding, never the resting seller: many
			// tiny buys at a price with decimals would otherwise each take
			// up to one base unit of quote from the maker (v10-market-guard)
			quoteAmt = types.QuoteForUp(fill, maker.Price)
			if quoteAmt.GT(escrow) {
				// the rounding of earlier fills used up the last units: buy
				// what is still paid for
				fill = types.Affordable(escrow, maker.Price)
				if !fill.IsPositive() {
					break
				}
				quoteAmt = types.QuoteForUp(fill, maker.Price)
			}
		}
		if side == types.SIDE_SELL && quoteAmt.GT(maker.Escrow) {
			// a buy that rested a few units short before v18: it must not
			// stand in the way of the orders behind it
			if err := k.removeOrder(ctx, maker, "short_escrow"); err != nil {
				return res, err
			}
			continue
		}
		if !quoteAmt.IsPositive() {
			if !types.QuoteFor(maker.Remaining, maker.Price).IsPositive() {
				if err := k.removeOrder(ctx, maker, "dust"); err != nil {
					return res, err
				}
				continue
			}
			break // our remainder is too small to buy anything
		}
		makerAddr, err := k.addressCodec.StringToBytes(maker.Owner)
		if err != nil {
			return res, err
		}
		var makerGets sdk.Coin
		if side == types.SIDE_BUY {
			makerGets = sdk.NewCoin(quote, quoteAmt)
			maker.Escrow = maker.Escrow.Sub(fill)
			escrow = escrow.Sub(quoteAmt)
			received = received.Add(fill)
		} else {
			makerGets = sdk.NewCoin(base, fill)
			maker.Escrow = maker.Escrow.Sub(quoteAmt)
			escrow = escrow.Sub(fill)
			received = received.Add(quoteAmt)
		}
		if maker.Escrow.IsNegative() || escrow.IsNegative() {
			return res, fmt.Errorf("escrow underflow in order %d or %d", maker.Id, id)
		}
		if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, makerAddr, sdk.NewCoins(makerGets)); err != nil {
			return res, err
		}
		maker.Remaining = maker.Remaining.Sub(fill)
		rem = rem.Sub(fill)
		res.Filled = res.Filled.Add(fill)
		res.QuoteAmount = res.QuoteAmount.Add(quoteAmt)

		market.LastPrice = maker.Price
		if quoteAmt.GTE(params.MinNotional.MulRaw(types.StopTriggerNotionalFactor)) {
			stopPrice = maker.Price
		}
		market.LastHeight = sdkCtx.BlockHeight()
		market.VolumeBase = market.VolumeBase.Add(fill)
		market.VolumeQuote = market.VolumeQuote.Add(quoteAmt)
		market.Trades++

		sdkCtx.EventManager().EmitEvent(sdk.NewEvent("trade",
			sdk.NewAttribute("base", base),
			sdk.NewAttribute("quote", quote),
			sdk.NewAttribute("price", maker.Price.String()),
			sdk.NewAttribute("quantity", fill.String()),
			sdk.NewAttribute("quote_amount", quoteAmt.String()),
			sdk.NewAttribute("taker_side", side.String()),
			sdk.NewAttribute("taker", ownerStr),
			sdk.NewAttribute("maker", maker.Owner),
			sdk.NewAttribute("taker_order", fmt.Sprint(id)),
			sdk.NewAttribute("maker_order", fmt.Sprint(maker.Id)),
			sdk.NewAttribute("maker_remaining", maker.Remaining.String()),
		))
		if maker.Remaining.IsZero() {
			if err := k.removeOrder(ctx, maker, "filled"); err != nil {
				return res, err
			}
		} else if err := k.Orders.Set(ctx, maker.Id, maker); err != nil {
			return res, err
		}
	}
	if res.Filled.IsPositive() {
		if err := k.Markets.Set(ctx, types.MarketKey(base, quote), market); err != nil {
			return res, err
		}
	}
	if !stopPrice.IsNil() {
		if err := k.StopPrice.Set(ctx, types.MarketKey(base, quote), stopPrice); err != nil {
			return res, err
		}
		if err := k.queueStops(ctx, types.MarketKey(base, quote)); err != nil {
			return res, err
		}
	}

	// the taker's receipt, less the fee
	if received.IsPositive() {
		recvDenom := base
		if side == types.SIDE_SELL {
			recvDenom = quote
		}
		res.Fee = params.TakerFee.MulInt(received).TruncateInt()
		if res.Fee.IsPositive() {
			if err := k.bankKeeper.SendCoinsFromModuleToModule(ctx, types.ModuleName, k.feeCollector,
				sdk.NewCoins(sdk.NewCoin(recvDenom, res.Fee))); err != nil {
				return res, err
			}
		}
		if net := received.Sub(res.Fee); net.IsPositive() {
			if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, owner,
				sdk.NewCoins(sdk.NewCoin(recvDenom, net))); err != nil {
				return res, err
			}
		}
	}

	if side == types.SIDE_BUY && rem.IsPositive() {
		// each fill rounded the cost up, so the escrow may no longer cover
		// all of the rest: an order that rests short would fail every sell
		// that reaches it
		rem = math.MinInt(rem, types.Affordable(escrow, price))
	}
	if more && rem.IsPositive() && res.fills >= params.MaxFills {
		opp, ok, err := k.best(ctx, base, quote, opposite(side))
		if err != nil {
			return res, err
		}
		res.capped = ok && crosses(side, price, opp.Price)
	}
	rest := !res.capped && tif != types.TIME_IN_FORCE_IOC && rem.IsPositive() && types.QuoteFor(rem, price).IsPositive()
	if rest {
		// Never rest an order that still crosses the book (the loop above can
		// stop at max_fills, or on self-trades, before the prices meet). A
		// crossed book would let anyone print a trade at any price with a
		// second account, move the last price and fire other people's stops.
		if opp, ok, err := k.best(ctx, base, quote, opposite(side)); err != nil {
			return res, err
		} else if ok && crosses(side, price, opp.Price) {
			rest = false
			sdkCtx.EventManager().EmitEvent(sdk.NewEvent("order_rest_refused",
				sdk.NewAttribute("order_id", fmt.Sprint(id)),
				sdk.NewAttribute("reason", "would cross the book"),
				sdk.NewAttribute("returned", rem.String()),
			))
		}
	}
	if rest {
		o := types.Order{
			Id: id, Owner: ownerStr, BaseDenom: base, QuoteDenom: quote, Side: side,
			Price: price, Quantity: qty, Remaining: rem, Escrow: escrow,
			CreatedHeight: sdkCtx.BlockHeight(), CreatedTime: sdkCtx.BlockTime().Unix(),
		}
		if err := k.setOrder(ctx, o, owner); err != nil {
			return res, err
		}
		if !res.Filled.IsPositive() {
			if err := k.Markets.Set(ctx, types.MarketKey(base, quote), market); err != nil {
				return res, err
			}
		}
		res.Resting = true
	} else if escrow.IsPositive() {
		res.refund = escrow
		if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, owner,
			sdk.NewCoins(sdk.NewCoin(escrowDenom, escrow))); err != nil {
			return res, err
		}
	}
	sdkCtx.EventManager().EmitEvent(sdk.NewEvent("order_placed",
		sdk.NewAttribute("order_id", fmt.Sprint(id)),
		sdk.NewAttribute("owner", ownerStr),
		sdk.NewAttribute("base", base),
		sdk.NewAttribute("quote", quote),
		sdk.NewAttribute("side", side.String()),
		sdk.NewAttribute("price", price.String()),
		sdk.NewAttribute("quantity", qty.String()),
		sdk.NewAttribute("time_in_force", tif.String()),
		sdk.NewAttribute("filled", res.Filled.String()),
		sdk.NewAttribute("resting", fmt.Sprint(res.Resting)),
	))
	return res, nil
}

func (k Keeper) market(ctx context.Context, base, quote string) (types.Market, error) {
	m, err := k.Markets.Get(ctx, types.MarketKey(base, quote))
	if errors.Is(err, collections.ErrNotFound) {
		return types.Market{
			BaseDenom: base, QuoteDenom: quote, LastPrice: math.LegacyZeroDec(),
			VolumeBase: math.ZeroInt(), VolumeQuote: math.ZeroInt(),
		}, nil
	}
	return m, err
}

func (k Keeper) setOrder(ctx context.Context, o types.Order, owner sdk.AccAddress) error {
	if err := k.Orders.Set(ctx, o.Id, o); err != nil {
		return err
	}
	if err := k.Book.Set(ctx, bookKey(o)); err != nil {
		return err
	}
	return k.OwnerOrders.Set(ctx, collections.Join([]byte(owner), o.Id))
}

// removeOrder takes an order out of the book and returns what is left of its escrow.
func (k Keeper) removeOrder(ctx context.Context, o types.Order, reason string) error {
	owner, err := k.addressCodec.StringToBytes(o.Owner)
	if err != nil {
		return err
	}
	if err := k.Orders.Remove(ctx, o.Id); err != nil {
		return err
	}
	if err := k.Book.Remove(ctx, bookKey(o)); err != nil {
		return err
	}
	if err := k.OwnerOrders.Remove(ctx, collections.Join(owner, o.Id)); err != nil {
		return err
	}
	denom := o.BaseDenom
	if o.Side == types.SIDE_BUY {
		denom = o.QuoteDenom
	}
	if o.Escrow.IsPositive() {
		if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, owner,
			sdk.NewCoins(sdk.NewCoin(denom, o.Escrow))); err != nil {
			return err
		}
	}
	if reason != "filled" {
		sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("order_cancelled",
			sdk.NewAttribute("order_id", fmt.Sprint(o.Id)),
			sdk.NewAttribute("owner", o.Owner),
			sdk.NewAttribute("base", o.BaseDenom),
			sdk.NewAttribute("quote", o.QuoteDenom),
			sdk.NewAttribute("refund", o.Escrow.String()+denom),
			sdk.NewAttribute("reason", reason),
		))
	}
	return nil
}

// CancelOrders cancels orders of owner by id and/or all of them in a market.
func (k Keeper) CancelOrders(ctx context.Context, owner sdk.AccAddress, ids []uint64, all bool, base, quote string) ([]uint64, error) {
	if len(ids) > types.MaxCancelIDs {
		return nil, fmt.Errorf("%w: at most %d ids", types.ErrInvalidRequest, types.MaxCancelIDs)
	}
	if !all && len(ids) == 0 {
		return nil, fmt.Errorf("%w: no orders given", types.ErrInvalidRequest)
	}
	if (base == "") != (quote == "") {
		return nil, fmt.Errorf("%w: give both base and quote or neither", types.ErrInvalidRequest)
	}
	ownerStr := owner.String()
	targets := append([]uint64{}, ids...)
	if all {
		open, err := k.OrdersOf(ctx, owner, base, quote)
		if err != nil {
			return nil, err
		}
		for _, o := range open {
			targets = append(targets, o.Id)
		}
	}
	var done []uint64
	seen := map[uint64]bool{}
	for _, id := range targets {
		if seen[id] {
			continue
		}
		seen[id] = true
		o, err := k.Orders.Get(ctx, id)
		if errors.Is(err, collections.ErrNotFound) {
			continue // already filled or cancelled
		} else if err != nil {
			return nil, err
		}
		if o.Owner != ownerStr {
			return nil, fmt.Errorf("%w: order %d", types.ErrNotOwner, id)
		}
		if err := k.removeOrder(ctx, o, "cancelled"); err != nil {
			return nil, err
		}
		done = append(done, id)
	}
	return done, nil
}

// OrdersOf lists the resting orders of owner, in one market when base/quote are set.
func (k Keeper) OrdersOf(ctx context.Context, owner sdk.AccAddress, base, quote string) ([]types.Order, error) {
	it, err := k.OwnerOrders.Iterate(ctx, collections.NewPrefixedPairRange[[]byte, uint64](owner))
	if err != nil {
		return nil, err
	}
	defer it.Close()
	var out []types.Order
	for ; it.Valid(); it.Next() {
		key, err := it.Key()
		if err != nil {
			return nil, err
		}
		o, err := k.Orders.Get(ctx, key.K2())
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

// Levels returns up to depth aggregated price levels of one side.
func (k Keeper) Levels(ctx context.Context, base, quote string, side types.Side, depth int) ([]types.Level, error) {
	it, err := k.Book.Iterate(ctx, collections.NewPrefixedTripleRange[string, []byte, uint64](types.SideKey(base, quote, side)))
	if err != nil {
		return nil, err
	}
	defer it.Close()
	var out []types.Level
	for ; it.Valid(); it.Next() {
		key, err := it.Key()
		if err != nil {
			return nil, err
		}
		o, err := k.Orders.Get(ctx, key.K3())
		if err != nil {
			return nil, err
		}
		if n := len(out); n > 0 && out[n-1].Price.Equal(o.Price) {
			out[n-1].Quantity = out[n-1].Quantity.Add(o.Remaining)
			out[n-1].Orders++
			continue
		}
		if len(out) == depth {
			break
		}
		out = append(out, types.Level{Price: o.Price, Quantity: o.Remaining, Orders: 1})
	}
	return out, nil
}

// CheckEscrow verifies that the module account holds at least the escrow of
// every resting order. It is the module's main invariant.
func (k Keeper) CheckEscrow(ctx context.Context) error {
	need := map[string]math.Int{}
	err := k.Orders.Walk(ctx, nil, func(_ uint64, o types.Order) (bool, error) {
		d := o.BaseDenom
		if o.Side == types.SIDE_BUY {
			d = o.QuoteDenom
		}
		if cur, ok := need[d]; ok {
			need[d] = cur.Add(o.Escrow)
		} else {
			need[d] = o.Escrow
		}
		return false, nil
	})
	if err != nil {
		return err
	}
	err = k.Stops.Walk(ctx, nil, func(_ uint64, o types.StopOrder) (bool, error) {
		d := stopEscrowDenom(o)
		if cur, ok := need[d]; ok {
			need[d] = cur.Add(o.Escrow)
		} else {
			need[d] = o.Escrow
		}
		return false, nil
	})
	if err != nil {
		return err
	}
	addr := k.accountKeeper.GetModuleAddress(types.ModuleName)
	for d, a := range need {
		if bal := k.bankKeeper.GetBalance(ctx, addr, d); bal.Amount.LT(a) {
			return fmt.Errorf("order book escrow broken: module holds %s, orders need %s%s", bal, a, d)
		}
	}
	return nil
}
