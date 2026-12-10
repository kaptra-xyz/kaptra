// Package keeper implements the Kaptra dex: constant-product (x*y=k) pools in
// the style of Uniswap v2. Pool reserves are held by the dex module account
// and tracked in state; liquidity shares are tracked in state too, so the
// module never mints coins.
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

	"github.com/kaptra-xyz/kaptra/x/dex/types"
)

// Keeper of the dex module.
type Keeper struct {
	cdc          codec.BinaryCodec
	addressCodec address.Codec
	authority    string

	accountKeeper types.AccountKeeper
	bankKeeper    types.BankKeeper

	Schema     collections.Schema
	Params     collections.Item[types.Params]
	NextPoolID collections.Sequence
	Pools      collections.Map[uint64, types.Pool]
	// PoolByPair maps (denom_a, denom_b), sorted, to the pool id.
	PoolByPair collections.Map[collections.Pair[string, string], uint64]
	// Positions maps (owner, pool id) to the owner's shares.
	Positions collections.Map[collections.Pair[[]byte, uint64], math.Int]

	// guard is shared by every copy of the keeper, so that a guard set after
	// the keeper was handed to other modules applies everywhere.
	guard *listingGuard
}

// ListingGuard lets another module refuse a public pool for a pair (the
// launchpad reserves the pool of a token that is still on its curve).
type ListingGuard interface {
	CanCreatePool(ctx context.Context, denomA, denomB string) error
}

type listingGuard struct{ g ListingGuard }

// SetListingGuard installs the guard consulted by MsgCreatePool.
func (k Keeper) SetListingGuard(g ListingGuard) { k.guard.g = g }

// NewKeeper creates the dex keeper.
func NewKeeper(
	cdc codec.BinaryCodec,
	storeService storetypes.KVStoreService,
	addressCodec address.Codec,
	ak types.AccountKeeper,
	bk types.BankKeeper,
	authority string,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc:           cdc,
		addressCodec:  addressCodec,
		authority:     authority,
		accountKeeper: ak,
		bankKeeper:    bk,
		Params:        collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		NextPoolID:    collections.NewSequence(sb, types.NextPoolIDKey, "next_pool_id"),
		Pools:         collections.NewMap(sb, types.PoolsKey, "pools", collections.Uint64Key, codec.CollValue[types.Pool](cdc)),
		PoolByPair: collections.NewMap(sb, types.PoolByPairKey, "pool_by_pair",
			collections.PairKeyCodec(collections.StringKey, collections.StringKey), collections.Uint64Value),
		Positions: collections.NewMap(sb, types.PositionsKey, "positions",
			collections.PairKeyCodec(collections.BytesKey, collections.Uint64Key), sdk.IntValue),
		guard: &listingGuard{},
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

func (k Keeper) moduleAddr() sdk.AccAddress {
	return k.accountKeeper.GetModuleAddress(types.ModuleName)
}

// GetPool returns a pool by id.
func (k Keeper) GetPool(ctx context.Context, id uint64) (types.Pool, error) {
	p, err := k.Pools.Get(ctx, id)
	if errors.Is(err, collections.ErrNotFound) {
		return p, fmt.Errorf("%w: %d", types.ErrPoolNotFound, id)
	}
	return p, err
}

// GetShares returns the shares of owner in a pool (zero if none).
func (k Keeper) GetShares(ctx context.Context, owner sdk.AccAddress, poolID uint64) (math.Int, error) {
	s, err := k.Positions.Get(ctx, collections.Join([]byte(owner), poolID))
	if errors.Is(err, collections.ErrNotFound) {
		return math.ZeroInt(), nil
	}
	return s, err
}

func (k Keeper) setShares(ctx context.Context, owner sdk.AccAddress, poolID uint64, s math.Int) error {
	key := collections.Join([]byte(owner), poolID)
	if s.IsZero() {
		return k.Positions.Remove(ctx, key)
	}
	return k.Positions.Set(ctx, key, s)
}

func validAmount(a math.Int) bool { return !a.IsNil() && a.IsPositive() }

// CreatePool lists a pair: the creator pays the (burned) creation fee and
// deposits the first liquidity, which sets the initial price.
func (k Keeper) CreatePool(ctx context.Context, creator sdk.AccAddress, denomX string, amountX math.Int, denomY string, amountY math.Int) (uint64, math.Int, error) {
	return k.createPool(ctx, creator, denomX, amountX, denomY, amountY, true)
}

// CreatePoolFromModule is CreatePool for other modules (e.g. a launchpad that
// migrates a token to the exchange): no creation fee and no quote_denoms
// check, the caller is responsible for which pairs it lists. creator is the
// account that pays the deposit and receives the shares (usually the calling
// module's account). It must not be exposed to users through a message.
func (k Keeper) CreatePoolFromModule(ctx context.Context, creator sdk.AccAddress, denomX string, amountX math.Int, denomY string, amountY math.Int) (uint64, math.Int, error) {
	return k.createPool(ctx, creator, denomX, amountX, denomY, amountY, false)
}

func (k Keeper) createPool(ctx context.Context, creator sdk.AccAddress, denomX string, amountX math.Int, denomY string, amountY math.Int, public bool) (uint64, math.Int, error) {
	params, err := k.Params.Get(ctx)
	if err != nil {
		return 0, math.Int{}, err
	}
	for _, d := range []string{denomX, denomY} {
		if err := sdk.ValidateDenom(d); err != nil {
			return 0, math.Int{}, fmt.Errorf("%w: %s", types.ErrInvalidDenom, err)
		}
	}
	if denomX == denomY {
		return 0, math.Int{}, fmt.Errorf("%w: both sides are %s", types.ErrInvalidDenom, denomX)
	}
	if !validAmount(amountX) || !validAmount(amountY) {
		return 0, math.Int{}, fmt.Errorf("%w: both amounts must be positive", types.ErrInvalidAmount)
	}
	if public && !params.IsQuoteDenom(denomX) && !params.IsQuoteDenom(denomY) {
		return 0, math.Int{}, fmt.Errorf("%w: allowed %v", types.ErrNoQuoteDenom, params.QuoteDenoms)
	}
	if public && k.guard != nil && k.guard.g != nil {
		if err := k.guard.g.CanCreatePool(ctx, denomX, denomY); err != nil {
			return 0, math.Int{}, err
		}
	}
	denomA, denomB := types.SortDenoms(denomX, denomY)
	amountA, amountB := amountX, amountY
	if denomA != denomX {
		amountA, amountB = amountY, amountX
	}
	pair := collections.Join(denomA, denomB)
	if has, err := k.PoolByPair.Has(ctx, pair); err != nil {
		return 0, math.Int{}, err
	} else if has {
		return 0, math.Int{}, fmt.Errorf("%w: %s/%s", types.ErrPoolExists, denomA, denomB)
	}

	shares := types.SqrtInt(amountA.Mul(amountB))
	if shares.LTE(types.MinimumLiquidity) {
		return 0, math.Int{}, fmt.Errorf("%w: sqrt(amount_a*amount_b) must exceed %s", types.ErrInsufficientLiq, types.MinimumLiquidity)
	}

	// creation fee: collected by the module and burned
	feeBurned := math.ZeroInt()
	if public && params.PoolCreationFee.IsPositive() {
		feeBurned = params.PoolCreationFee
		fee := sdk.NewCoins(sdk.NewCoin(params.FeeDenom, params.PoolCreationFee))
		if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, creator, types.ModuleName, fee); err != nil {
			return 0, math.Int{}, fmt.Errorf("pool creation fee %s: %w", fee, err)
		}
		if err := k.bankKeeper.BurnCoins(ctx, types.ModuleName, fee); err != nil {
			return 0, math.Int{}, err
		}
	}
	deposit := sdk.NewCoins(sdk.NewCoin(denomA, amountA), sdk.NewCoin(denomB, amountB))
	if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, creator, types.ModuleName, deposit); err != nil {
		return 0, math.Int{}, err
	}

	id, err := k.NextPoolID.Next(ctx)
	if err != nil {
		return 0, math.Int{}, err
	}
	pool := types.Pool{
		Id: id, DenomA: denomA, DenomB: denomB,
		ReserveA: amountA, ReserveB: amountB,
		TotalShares: shares, Creator: creator.String(),
	}
	if err := k.Pools.Set(ctx, id, pool); err != nil {
		return 0, math.Int{}, err
	}
	if err := k.PoolByPair.Set(ctx, pair, id); err != nil {
		return 0, math.Int{}, err
	}
	// MinimumLiquidity stays in TotalShares but belongs to nobody.
	userShares := shares.Sub(types.MinimumLiquidity)
	if err := k.setShares(ctx, creator, id, userShares); err != nil {
		return 0, math.Int{}, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("pool_created",
		sdk.NewAttribute("pool_id", fmt.Sprint(id)),
		sdk.NewAttribute("creator", creator.String()),
		sdk.NewAttribute("deposit", deposit.String()),
		sdk.NewAttribute("shares", userShares.String()),
		sdk.NewAttribute("fee_burned", feeBurned.String()+params.FeeDenom),
	))
	return id, userShares, nil
}

// AddLiquidity deposits at the current price. It takes the largest deposit
// that fits into maxA/maxB, rounding the deposit up in favour of the pool.
func (k Keeper) AddLiquidity(ctx context.Context, sender sdk.AccAddress, poolID uint64, maxA, maxB, minShares math.Int) (shares, amountA, amountB math.Int, err error) {
	pool, err := k.GetPool(ctx, poolID)
	if err != nil {
		return
	}
	if !validAmount(maxA) || !validAmount(maxB) {
		err = fmt.Errorf("%w: both amounts must be positive", types.ErrInvalidAmount)
		return
	}
	if minShares.IsNil() {
		minShares = math.ZeroInt()
	}
	if !pool.ReserveA.IsPositive() || !pool.ReserveB.IsPositive() {
		err = types.ErrEmptyPool
		return
	}
	shares = math.MinInt(
		types.MulDiv(maxA, pool.TotalShares, pool.ReserveA),
		types.MulDiv(maxB, pool.TotalShares, pool.ReserveB),
	)
	if !shares.IsPositive() {
		err = fmt.Errorf("%w: deposit too small for a single share", types.ErrInvalidAmount)
		return
	}
	if shares.LT(minShares) {
		err = fmt.Errorf("%w: %s shares < min %s", types.ErrSlippage, shares, minShares)
		return
	}
	amountA = types.MulDivUp(shares, pool.ReserveA, pool.TotalShares)
	amountB = types.MulDivUp(shares, pool.ReserveB, pool.TotalShares)
	deposit := sdk.NewCoins(sdk.NewCoin(pool.DenomA, amountA), sdk.NewCoin(pool.DenomB, amountB))
	if err = k.bankKeeper.SendCoinsFromAccountToModule(ctx, sender, types.ModuleName, deposit); err != nil {
		return
	}
	pool.ReserveA = pool.ReserveA.Add(amountA)
	pool.ReserveB = pool.ReserveB.Add(amountB)
	pool.TotalShares = pool.TotalShares.Add(shares)
	if err = k.Pools.Set(ctx, poolID, pool); err != nil {
		return
	}
	cur, err := k.GetShares(ctx, sender, poolID)
	if err != nil {
		return
	}
	if err = k.setShares(ctx, sender, poolID, cur.Add(shares)); err != nil {
		return
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("liquidity_added",
		sdk.NewAttribute("pool_id", fmt.Sprint(poolID)),
		sdk.NewAttribute("sender", sender.String()),
		sdk.NewAttribute("deposit", deposit.String()),
		sdk.NewAttribute("shares", shares.String()),
	))
	return shares, amountA, amountB, nil
}

// RemoveLiquidity returns the owner's part of both reserves, rounded down.
func (k Keeper) RemoveLiquidity(ctx context.Context, sender sdk.AccAddress, poolID uint64, shares, minA, minB math.Int) (amountA, amountB math.Int, err error) {
	pool, err := k.GetPool(ctx, poolID)
	if err != nil {
		return
	}
	if !validAmount(shares) {
		err = fmt.Errorf("%w: shares must be positive", types.ErrInvalidAmount)
		return
	}
	cur, err := k.GetShares(ctx, sender, poolID)
	if err != nil {
		return
	}
	if cur.LT(shares) {
		err = fmt.Errorf("%w: have %s, want %s", types.ErrInsufficientShare, cur, shares)
		return
	}
	amountA = types.MulDiv(shares, pool.ReserveA, pool.TotalShares)
	amountB = types.MulDiv(shares, pool.ReserveB, pool.TotalShares)
	if (!minA.IsNil() && amountA.LT(minA)) || (!minB.IsNil() && amountB.LT(minB)) {
		err = fmt.Errorf("%w: would receive %s%s and %s%s", types.ErrSlippage, amountA, pool.DenomA, amountB, pool.DenomB)
		return
	}
	pool.ReserveA = pool.ReserveA.Sub(amountA)
	pool.ReserveB = pool.ReserveB.Sub(amountB)
	pool.TotalShares = pool.TotalShares.Sub(shares)
	if err = k.Pools.Set(ctx, poolID, pool); err != nil {
		return
	}
	if err = k.setShares(ctx, sender, poolID, cur.Sub(shares)); err != nil {
		return
	}
	out := sdk.NewCoins(sdk.NewCoin(pool.DenomA, amountA), sdk.NewCoin(pool.DenomB, amountB))
	if !out.IsZero() {
		if err = k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, sender, out); err != nil {
			return
		}
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("liquidity_removed",
		sdk.NewAttribute("pool_id", fmt.Sprint(poolID)),
		sdk.NewAttribute("sender", sender.String()),
		sdk.NewAttribute("withdrawn", out.String()),
		sdk.NewAttribute("shares", shares.String()),
	))
	return amountA, amountB, nil
}

// route walks the pools and returns the final denom and amount. With
// commit=true it also updates the pool reserves.
func (k Keeper) route(ctx context.Context, denomIn string, amountIn math.Int, routes []uint64, commit bool) (string, math.Int, error) {
	if len(routes) == 0 || len(routes) > types.MaxRouteLength {
		return "", math.Int{}, fmt.Errorf("%w: 1 to %d pools", types.ErrInvalidRoute, types.MaxRouteLength)
	}
	if !validAmount(amountIn) {
		return "", math.Int{}, fmt.Errorf("%w: amount_in must be positive", types.ErrInvalidAmount)
	}
	params, err := k.Params.Get(ctx)
	if err != nil {
		return "", math.Int{}, err
	}
	seen := map[uint64]bool{}
	denom, amount := denomIn, amountIn
	for _, id := range routes {
		if seen[id] {
			return "", math.Int{}, fmt.Errorf("%w: pool %d used twice", types.ErrInvalidRoute, id)
		}
		seen[id] = true
		pool, err := k.GetPool(ctx, id)
		if err != nil {
			return "", math.Int{}, err
		}
		rIn, rOut, denomOut, err := pool.Reserves(denom)
		if err != nil {
			return "", math.Int{}, fmt.Errorf("%w: %s", types.ErrInvalidRoute, err)
		}
		out := types.SwapOut(rIn, rOut, amount, params.SwapFee)
		if !out.IsPositive() {
			return "", math.Int{}, fmt.Errorf("%w: output of pool %d rounds to zero", types.ErrInvalidAmount, id)
		}
		if commit {
			if denom == pool.DenomA {
				pool.ReserveA = pool.ReserveA.Add(amount)
				pool.ReserveB = pool.ReserveB.Sub(out)
			} else {
				pool.ReserveB = pool.ReserveB.Add(amount)
				pool.ReserveA = pool.ReserveA.Sub(out)
			}
			if err := k.Pools.Set(ctx, id, pool); err != nil {
				return "", math.Int{}, err
			}
			// one event per pool, so price charts can be built from the chain
			sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("pool_swap",
				sdk.NewAttribute("pool_id", fmt.Sprint(id)),
				sdk.NewAttribute("denom_in", denom),
				sdk.NewAttribute("amount_in", amount.String()),
				sdk.NewAttribute("denom_out", denomOut),
				sdk.NewAttribute("amount_out", out.String()),
				sdk.NewAttribute("reserve_a", pool.ReserveA.String()),
				sdk.NewAttribute("reserve_b", pool.ReserveB.String()),
			))
		}
		denom, amount = denomOut, out
	}
	return denom, amount, nil
}

// SimulateSwap returns the output of a swap without changing state.
func (k Keeper) SimulateSwap(ctx context.Context, denomIn string, amountIn math.Int, routes []uint64) (string, math.Int, error) {
	return k.route(ctx, denomIn, amountIn, routes, false)
}

// SwapExactIn sells amountIn of denomIn along routes.
func (k Keeper) SwapExactIn(ctx context.Context, sender sdk.AccAddress, denomIn string, amountIn math.Int, routes []uint64, denomOut string, minOut math.Int) (math.Int, error) {
	if err := sdk.ValidateDenom(denomIn); err != nil {
		return math.Int{}, fmt.Errorf("%w: %s", types.ErrInvalidDenom, err)
	}
	// Check everything before any state changes, so the keeper is safe to
	// call even outside of a transaction that reverts on error.
	gotDenom, out, err := k.route(ctx, denomIn, amountIn, routes, false)
	if err != nil {
		return math.Int{}, err
	}
	if gotDenom != denomOut {
		return math.Int{}, fmt.Errorf("%w: route ends in %s, expected %s", types.ErrInvalidRoute, gotDenom, denomOut)
	}
	if !minOut.IsNil() && out.LT(minOut) {
		return math.Int{}, fmt.Errorf("%w: %s%s < min %s", types.ErrSlippage, out, denomOut, minOut)
	}
	in := sdk.NewCoins(sdk.NewCoin(denomIn, amountIn))
	if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, sender, types.ModuleName, in); err != nil {
		return math.Int{}, err
	}
	if _, committed, err := k.route(ctx, denomIn, amountIn, routes, true); err != nil {
		return math.Int{}, err
	} else if !committed.Equal(out) {
		return math.Int{}, fmt.Errorf("swap result changed: %s != %s", committed, out)
	}
	if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, sender, sdk.NewCoins(sdk.NewCoin(denomOut, out))); err != nil {
		return math.Int{}, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("swap",
		sdk.NewAttribute("sender", sender.String()),
		sdk.NewAttribute("routes", fmt.Sprint(routes)),
		sdk.NewAttribute("token_in", in.String()),
		sdk.NewAttribute("token_out", out.String()+denomOut),
	))
	return out, nil
}

// CheckReserves verifies that the module account holds at least the sum of
// all pool reserves for every denom. It is the module's main invariant.
func (k Keeper) CheckReserves(ctx context.Context) error {
	need := map[string]math.Int{}
	add := func(d string, a math.Int) {
		if cur, ok := need[d]; ok {
			need[d] = cur.Add(a)
		} else {
			need[d] = a
		}
	}
	err := k.Pools.Walk(ctx, nil, func(_ uint64, p types.Pool) (bool, error) {
		add(p.DenomA, p.ReserveA)
		add(p.DenomB, p.ReserveB)
		return false, nil
	})
	if err != nil {
		return err
	}
	addr := k.moduleAddr()
	for d, a := range need {
		if bal := k.bankKeeper.GetBalance(ctx, addr, d); bal.Amount.LT(a) {
			return fmt.Errorf("dex reserves broken: module holds %s, pools need %s%s", bal, a, d)
		}
	}
	return nil
}
