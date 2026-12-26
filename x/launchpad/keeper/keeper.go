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

	"github.com/kaptra-xyz/kaptra/x/launchpad/types"
)

// Keeper runs bonding-curve launches. The module account holds, for every
// active launch, its unsold tokens, the tokens reserved for the exchange pool
// and the quote collected by the curve; plus the fees waiting for buyback.
type Keeper struct {
	cdc          codec.BinaryCodec
	authority    string
	addressCodec address.Codec

	accountKeeper types.AccountKeeper
	bankKeeper    types.BankKeeper
	tokenFactory  types.TokenFactoryKeeper
	dex           types.DexKeeper

	Schema     collections.Schema
	Params     collections.Item[types.Params]
	Launches   collections.Map[string, types.Launch]
	Order      collections.Map[uint64, string]
	Sequence   collections.Sequence
	Fees       collections.Map[string, types.FeeStats]
	KptrBurned collections.Item[math.Int]
	// RefPrice: quote denom -> moving average of the KPTR price (ukptr per
	// one base unit of the quote) in its exchange pool, updated every block.
	RefPrice collections.Map[string, math.LegacyDec]
	// RefSince: quote denom -> height at which RefPrice started.
	RefSince collections.Map[string, int64]
	// CreatorLocked: denom -> the creator's share, held by the module until the
	// curve sells out and the token moves to the exchange (v7-creator-lock). A
	// share paid at launch could be sold into the curve and take the buyers'
	// money. Launches made before v7 paid it at
	// launch and have no entry here.
	CreatorLocked collections.Map[string, math.Int]
	// CreatorVest: denom -> the creator's share after the token moved to the
	// exchange, paid out evenly over CreatorVestSeconds (v10-market-guard).
	CreatorVest collections.Map[string, types.CreatorLock]
}

func NewKeeper(cdc codec.BinaryCodec, storeService storetypes.KVStoreService, addressCodec address.Codec,
	ak types.AccountKeeper, bk types.BankKeeper, tf types.TokenFactoryKeeper, dex types.DexKeeper, authority string,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc: cdc, authority: authority, addressCodec: addressCodec,
		accountKeeper: ak, bankKeeper: bk, tokenFactory: tf, dex: dex,
		Params:        collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		Launches:      collections.NewMap(sb, types.LaunchesKey, "launches", collections.StringKey, codec.CollValue[types.Launch](cdc)),
		Order:         collections.NewMap(sb, types.OrderKey, "order", collections.Uint64Key, collections.StringValue),
		Sequence:      collections.NewSequence(sb, types.SequenceKey, "sequence"),
		Fees:          collections.NewMap(sb, types.FeesKey, "fees", collections.StringKey, codec.CollValue[types.FeeStats](cdc)),
		KptrBurned:    collections.NewItem(sb, types.KptrBurnedKey, "kptr_burned", sdk.IntValue),
		RefPrice:      collections.NewMap(sb, types.RefPriceKey, "ref_price", collections.StringKey, sdk.LegacyDecValue),
		RefSince:      collections.NewMap(sb, types.RefSinceKey, "ref_since", collections.StringKey, collections.Int64Value),
		CreatorLocked: collections.NewMap(sb, types.CreatorLockedKey, "creator_locked", collections.StringKey, sdk.IntValue),
		CreatorVest:   collections.NewMap(sb, types.CreatorVestKey, "creator_vest", collections.StringKey, codec.CollValue[types.CreatorLock](cdc)),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) GetAuthority() string { return k.authority }

func (k Keeper) moduleAddr() sdk.AccAddress {
	return k.accountKeeper.GetModuleAddress(types.ModuleName)
}

// ---------------------------------------------------------------- genesis

func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	k.accountKeeper.GetModuleAccount(ctx, types.ModuleName)
	for _, l := range gs.Launches {
		if err := k.addLaunch(ctx, l); err != nil {
			return err
		}
	}
	for _, f := range gs.Fees {
		if err := k.Fees.Set(ctx, f.Denom, f); err != nil {
			return err
		}
	}
	for _, c := range gs.CreatorLocks {
		if c.VestEnd == 0 {
			if err := k.CreatorLocked.Set(ctx, c.Denom, c.Locked); err != nil {
				return err
			}
		} else if err := k.CreatorVest.Set(ctx, c.Denom, c); err != nil {
			return err
		}
	}
	for _, r := range gs.RefPrices {
		if err := k.RefPrice.Set(ctx, r.Denom, r.Price); err != nil {
			return err
		}
		if err := k.RefSince.Set(ctx, r.Denom, r.Since); err != nil {
			return err
		}
	}
	burned := gs.KptrBurned
	if burned.IsNil() {
		burned = math.ZeroInt()
	}
	return k.KptrBurned.Set(ctx, burned)
}

func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	gs := &types.GenesisState{Params: p}
	err = k.Order.Walk(ctx, nil, func(_ uint64, denom string) (bool, error) {
		l, err := k.Launches.Get(ctx, denom)
		gs.Launches = append(gs.Launches, l)
		return err != nil, err
	})
	if err != nil {
		return nil, err
	}
	err = k.Fees.Walk(ctx, nil, func(_ string, f types.FeeStats) (bool, error) {
		gs.Fees = append(gs.Fees, f)
		return false, nil
	})
	if err != nil {
		return nil, err
	}
	if err := k.CreatorLocked.Walk(ctx, nil, func(denom string, amt math.Int) (bool, error) {
		l, err := k.Launches.Get(ctx, denom)
		if err != nil {
			return true, err
		}
		gs.CreatorLocks = append(gs.CreatorLocks, types.CreatorLock{Denom: denom, Creator: l.Creator, Locked: amt, VestTotal: amt})
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.CreatorVest.Walk(ctx, nil, func(_ string, c types.CreatorLock) (bool, error) {
		gs.CreatorLocks = append(gs.CreatorLocks, c)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.RefPrice.Walk(ctx, nil, func(denom string, price math.LegacyDec) (bool, error) {
		since, err := k.RefSince.Get(ctx, denom)
		if errors.Is(err, collections.ErrNotFound) {
			since, err = 0, nil
		}
		gs.RefPrices = append(gs.RefPrices, types.RefPrice{Denom: denom, Price: price, Since: since})
		return err != nil, err
	}); err != nil {
		return nil, err
	}
	gs.KptrBurned, err = k.KptrBurned.Get(ctx)
	return gs, err
}

func (k Keeper) addLaunch(ctx context.Context, l types.Launch) error {
	if err := k.Launches.Set(ctx, l.Denom, l); err != nil {
		return err
	}
	n, err := k.Sequence.Next(ctx)
	if err != nil {
		return err
	}
	return k.Order.Set(ctx, n, l.Denom)
}

// ---------------------------------------------------------------- fees

func (k Keeper) feeStats(ctx context.Context, denom string) (types.FeeStats, error) {
	f, err := k.Fees.Get(ctx, denom)
	if err == nil {
		return f, nil
	}
	z := math.ZeroInt()
	return types.FeeStats{Denom: denom, Collected: z, ToTreasury: z, PendingBuyback: z, SpentOnBuyback: z}, nil
}

// distributeFee splits a fee that is already in the module account: the
// treasury share is sent out, the rest waits for buyback.
func (k Keeper) distributeFee(ctx context.Context, p types.Params, denom string, fee math.Int) error {
	if fee.IsNil() || !fee.IsPositive() {
		return nil
	}
	f, err := k.feeStats(ctx, denom)
	if err != nil {
		return err
	}
	f.Collected = f.Collected.Add(fee)
	toTreasury := math.ZeroInt()
	if p.Treasury != "" {
		toTreasury = p.TreasuryRatio.MulInt(fee).TruncateInt()
		// the buyback trades only quotes the launchpad accepts: a fee in any
		// other coin would wait for it forever, so it all goes to the
		// treasury (v10-market-guard)
		if !isQuote(p, denom) {
			toTreasury = fee
		}
		if toTreasury.IsPositive() {
			addr, err := k.addressCodec.StringToBytes(p.Treasury)
			if err != nil {
				return err
			}
			if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, addr, sdk.NewCoins(sdk.NewCoin(denom, toTreasury))); err != nil {
				return err
			}
		}
	}
	f.ToTreasury = f.ToTreasury.Add(toTreasury)
	f.PendingBuyback = f.PendingBuyback.Add(fee.Sub(toTreasury))
	return k.Fees.Set(ctx, denom, f)
}

func isQuote(p types.Params, denom string) bool {
	for _, q := range p.Quotes {
		if q.Denom == denom {
			return true
		}
	}
	return false
}

// Buyback guard. The buyback sells fees for KPTR with no one watching the
// price, so without a guard anyone could push the KPTR price up right before
// it (or list a tiny pool at an absurd price) and pocket the fees. The guard
// keeps a slow moving average of each pool's price, updated at the start of
// every block, and refuses to buy below it by more than BuybackMaxDeviation.
// A one-block price push barely moves the average, so the buyback just skips
// that block and the fees wait.
var (
	// BuybackPriceSmoothing is the weight of the new price in the average
	// (1/20: the average follows a lasting price change within ~1-2 minutes).
	BuybackPriceSmoothing = math.LegacyNewDecWithPrec(5, 2)
	// BuybackMaxDeviation is how much worse than the average a buyback may
	// execute. One buyback moves the pool by at most ~0.5% plus the 0.3% fee.
	BuybackMaxDeviation = math.LegacyNewDecWithPrec(3, 2)
)

// BuybackWarmupBlocks is how long a pool's average must exist before the
// buyback trades in it (about 8 minutes of 5-second blocks).
const BuybackWarmupBlocks = int64(100)

// BuybackMinPoolQuote: the buyback trades only in a KPTR pool holding at
// least this much of the quote (5,000 USDC or USDT, 6 decimals), since
// v7-creator-lock.
var BuybackMinPoolQuote = math.NewInt(5_000_000_000)

// BuybackMinPoolKptr: the pool must also hold at least 10,000 KPTR, since
// v10-market-guard. A pool with 5,000 USDC against a pinch of KPTR prices
// KPTR at thousands of dollars: the buyback would pay that price and the
// dollar fee would cost almost no KPTR.
var BuybackMinPoolKptr = math.NewInt(10_000_000_000)

// BuybackMaxStep: the reference price moves at most 1% per block, since
// v10-market-guard, so a price pushed for one block cannot move the dollar
// fee or the buyback (it took ~50 blocks of a pushed price before).
var BuybackMaxStep = math.LegacyNewDecWithPrec(1, 2)

// CreatorVestSeconds: once the token is on the exchange the creator's share
// is paid out evenly over 90 days, since v10-market-guard, so it cannot be
// sold into the new pool at once.
const CreatorVestSeconds = int64(90 * 24 * 3600)

// poolReserves returns the reserves of the quote/KPTR pool.
func (k Keeper) poolReserves(ctx context.Context, quote string) (id uint64, rQuote, rKptr math.Int, found bool, err error) {
	id, rQuote, found, err = k.dex.PoolForPair(ctx, quote, types.NativeDenom)
	if err != nil || !found {
		return 0, math.Int{}, math.Int{}, false, err
	}
	_, rKptr, _, err = k.dex.PoolForPair(ctx, types.NativeDenom, quote)
	if err != nil {
		return 0, math.Int{}, math.Int{}, false, err
	}
	if !rQuote.IsPositive() || !rKptr.IsPositive() {
		return 0, math.Int{}, math.Int{}, false, nil
	}
	return id, rQuote, rKptr, true, nil
}

// UpdateBuybackPrices runs at the start of every block, before any
// transaction: it moves the reference price of every accepted quote's KPTR
// pool towards the pool's current price.
func (k Keeper) UpdateBuybackPrices(ctx context.Context) error {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return err
	}
	height := sdk.UnwrapSDKContext(ctx).BlockHeight()
	for _, q := range p.Quotes {
		_, rQuote, rKptr, found, err := k.poolReserves(ctx, q.Denom)
		if err != nil {
			return err
		}
		if !found {
			continue
		}
		spot := math.LegacyNewDecFromInt(rKptr).QuoInt(rQuote)
		ref, err := k.RefPrice.Get(ctx, q.Denom)
		if errors.Is(err, collections.ErrNotFound) || (err == nil && !ref.IsPositive()) {
			if err := k.RefSince.Set(ctx, q.Denom, height); err != nil {
				return err
			}
			ref = spot
		} else if err != nil {
			return err
		} else {
			step := spot.Sub(ref).Mul(BuybackPriceSmoothing)
			if lim := ref.Mul(BuybackMaxStep); step.Abs().GT(lim) {
				if step.IsNegative() {
					step = lim.Neg()
				} else {
					step = lim
				}
			}
			ref = ref.Add(step)
		}
		if err := k.RefPrice.Set(ctx, q.Denom, ref); err != nil {
			return err
		}
	}
	return nil
}

// KptrPerUsdUnit prices KPTR for the token factory's dollar fee: ukptr per
// base unit of a dollar stablecoin, from the same moving average the buyback
// trusts (warmed up, pool of at least BuybackMinPoolQuote). Of several ready
// stablecoins it takes the price that asks the most KPTR, so pushing one pool
// can only make the fee dearer. False when no pool is ready.
func (k Keeper) KptrPerUsdUnit(ctx context.Context, usdDenoms []string) (math.LegacyDec, bool, error) {
	best, found := math.LegacyZeroDec(), false
	height := sdk.UnwrapSDKContext(ctx).BlockHeight()
	for _, d := range usdDenoms {
		ref, err := k.RefPrice.Get(ctx, d)
		if errors.Is(err, collections.ErrNotFound) {
			continue
		} else if err != nil {
			return math.LegacyDec{}, false, err
		}
		since, err := k.RefSince.Get(ctx, d)
		if errors.Is(err, collections.ErrNotFound) {
			continue
		} else if err != nil {
			return math.LegacyDec{}, false, err
		}
		if height-since < BuybackWarmupBlocks || !ref.IsPositive() {
			continue
		}
		_, reserve, rKptr, ok, err := k.poolReserves(ctx, d)
		if err != nil {
			return math.LegacyDec{}, false, err
		}
		if !ok || reserve.LT(BuybackMinPoolQuote) || rKptr.LT(BuybackMinPoolKptr) {
			continue
		}
		if ref.GT(best) {
			best, found = ref, true
		}
	}
	return best, found, nil
}

// CollectFee takes a fee paid elsewhere (the token factory's dollar creation
// fee) into the launchpad fee pool: the treasury share is sent out, the rest
// waits for the KPTR buyback and burn.
func (k Keeper) CollectFee(ctx context.Context, payer sdk.AccAddress, fee sdk.Coin) error {
	if !fee.IsPositive() {
		return nil
	}
	if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, payer, types.ModuleName, sdk.NewCoins(fee)); err != nil {
		return err
	}
	p, err := k.Params.Get(ctx)
	if err != nil {
		return err
	}
	return k.distributeFee(ctx, p, fee.Denom, fee.Amount)
}

// buybackMinOut returns the least KPTR that amt of quote must buy, or false
// if the pool's reference price is not ready yet.
func (k Keeper) buybackMinOut(ctx context.Context, quote string, amt math.Int) (math.Int, bool, error) {
	ref, err := k.RefPrice.Get(ctx, quote)
	if errors.Is(err, collections.ErrNotFound) {
		return math.Int{}, false, nil
	} else if err != nil {
		return math.Int{}, false, err
	}
	since, err := k.RefSince.Get(ctx, quote)
	if errors.Is(err, collections.ErrNotFound) {
		return math.Int{}, false, nil
	} else if err != nil {
		return math.Int{}, false, err
	}
	if sdk.UnwrapSDKContext(ctx).BlockHeight()-since < BuybackWarmupBlocks || !ref.IsPositive() {
		return math.Int{}, false, nil
	}
	minOut := ref.MulInt(amt).Mul(math.LegacyOneDec().Sub(BuybackMaxDeviation)).TruncateInt()
	if !minOut.IsPositive() {
		minOut = math.OneInt()
	}
	return minOut, true, nil
}

// Buyback swaps a capped part of the pending fees to KPTR through the
// exchange and burns it. It runs at the end of every block; a failed swap
// is skipped and retried next block, it never halts the chain. It trades
// only at a price close to the pool's moving average (see above).
func (k Keeper) Buyback(ctx context.Context) error {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	p, err := k.Params.Get(ctx)
	if err != nil {
		return err
	}
	var stats []types.FeeStats
	if err := k.Fees.Walk(ctx, nil, func(_ string, f types.FeeStats) (bool, error) {
		if f.PendingBuyback.IsPositive() {
			stats = append(stats, f)
		}
		return false, nil
	}); err != nil {
		return err
	}
	for _, f := range stats {
		id, reserve, rKptr, found, err := k.poolReserves(ctx, f.Denom)
		if err != nil || !found || rKptr.LT(BuybackMinPoolKptr) {
			continue
		}
		// a thin pool can be created with any price and its average waited out:
		// buy back only in a pool deep enough that a false price costs its
		// creator more than the buyback could pay
		if reserve.LT(BuybackMinPoolQuote) {
			continue
		}
		amt := p.BuybackMaxPoolShare.MulInt(reserve).TruncateInt()
		if amt.GT(f.PendingBuyback) {
			amt = f.PendingBuyback
		}
		if !amt.IsPositive() {
			continue
		}
		minOut, ready, err := k.buybackMinOut(ctx, f.Denom, amt)
		if err != nil {
			return err
		}
		if !ready {
			continue
		}
		cacheCtx, write := sdkCtx.CacheContext()
		out, err := k.dex.SwapExactIn(cacheCtx, k.moduleAddr(), f.Denom, amt, []uint64{id}, types.NativeDenom, minOut)
		if err == nil && out.IsPositive() {
			err = k.bankKeeper.BurnCoins(cacheCtx, types.ModuleName, sdk.NewCoins(sdk.NewCoin(types.NativeDenom, out)))
		}
		if err != nil {
			sdkCtx.Logger().Info("launchpad buyback skipped", "denom", f.Denom, "err", err)
			continue
		}
		write()
		f.PendingBuyback = f.PendingBuyback.Sub(amt)
		f.SpentOnBuyback = f.SpentOnBuyback.Add(amt)
		if err := k.Fees.Set(ctx, f.Denom, f); err != nil {
			return err
		}
		burned, err := k.KptrBurned.Get(ctx)
		if err != nil {
			return err
		}
		if err := k.KptrBurned.Set(ctx, burned.Add(out)); err != nil {
			return err
		}
		sdkCtx.EventManager().EmitEvent(sdk.NewEvent("launchpad_buyback",
			sdk.NewAttribute("spent", amt.String()+f.Denom), sdk.NewAttribute("kptr_burned", out.String()+types.NativeDenom)))
	}
	return nil
}

// ReleaseCreatorShares pays every vesting creator what has come due since
// the token moved to the exchange. It runs at the end of every block.
func (k Keeper) ReleaseCreatorShares(ctx context.Context) error {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	now := sdkCtx.BlockTime().Unix()
	var due []types.CreatorLock
	if err := k.CreatorVest.Walk(ctx, nil, func(_ string, c types.CreatorLock) (bool, error) {
		due = append(due, c)
		return false, nil
	}); err != nil {
		return err
	}
	for _, c := range due {
		vested := c.VestTotal
		if now < c.VestEnd {
			elapsed := now - c.VestStart
			if elapsed < 0 {
				elapsed = 0
			}
			vested = c.VestTotal.MulRaw(elapsed).QuoRaw(c.VestEnd - c.VestStart)
		}
		pay := vested.Sub(c.VestTotal.Sub(c.Locked))
		if pay.GT(c.Locked) {
			pay = c.Locked
		}
		if !pay.IsPositive() {
			continue
		}
		creator, err := k.addressCodec.StringToBytes(c.Creator)
		if err != nil {
			return err
		}
		if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, creator, sdk.NewCoins(sdk.NewCoin(c.Denom, pay))); err != nil {
			return err
		}
		c.Locked = c.Locked.Sub(pay)
		if c.Locked.IsZero() {
			err = k.CreatorVest.Remove(ctx, c.Denom)
		} else {
			err = k.CreatorVest.Set(ctx, c.Denom, c)
		}
		if err != nil {
			return err
		}
		sdkCtx.EventManager().EmitEvent(sdk.NewEvent("launchpad_creator_share",
			sdk.NewAttribute("denom", c.Denom), sdk.NewAttribute("creator", c.Creator),
			sdk.NewAttribute("tokens", pay.String()), sdk.NewAttribute("still_locked", c.Locked.String())))
	}
	return nil
}

// CanCreatePool is the exchange's listing guard: nobody may list a token
// that is still on its bonding curve against the curve's quote currency.
// That pool is created by the launchpad when the curve sells out; if
// someone listed it first, the final buy would fail and the launch would
// be stuck forever.
func (k Keeper) CanCreatePool(ctx context.Context, denomA, denomB string) error {
	for _, pair := range [][2]string{{denomA, denomB}, {denomB, denomA}} {
		l, err := k.Launches.Get(ctx, pair[0])
		if errors.Is(err, collections.ErrNotFound) {
			continue
		} else if err != nil {
			return err
		}
		if !l.Graduated && l.QuoteDenom == pair[1] {
			return fmt.Errorf("%w: %s is still on its bonding curve; its %s pool is created automatically when the curve sells out",
				types.ErrReservedListing, l.Denom, l.QuoteDenom)
		}
	}
	return nil
}

// ---------------------------------------------------------------- trading

func (k Keeper) getActive(ctx context.Context, denom string) (types.Launch, error) {
	l, err := k.Launches.Get(ctx, denom)
	if err != nil {
		return l, fmt.Errorf("%w: %s", types.ErrLaunchNotFound, denom)
	}
	if l.Graduated {
		return l, types.ErrGraduated
	}
	return l, nil
}

// buy executes a buy; the caller checks slippage.
func (k Keeper) buy(ctx context.Context, p types.Params, buyer sdk.AccAddress, l types.Launch, gross math.Int) (types.BuyResult, bool, error) {
	r, err := l.Buy(gross, p.TradeFee)
	if err != nil {
		return r, false, err
	}
	spent := gross.Sub(r.Refund)
	if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, buyer, types.ModuleName, sdk.NewCoins(sdk.NewCoin(l.QuoteDenom, spent))); err != nil {
		return r, false, err
	}
	if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, buyer, sdk.NewCoins(sdk.NewCoin(l.Denom, r.TokensOut))); err != nil {
		return r, false, err
	}
	l.QuoteReserve = l.QuoteReserve.Add(r.Net)
	l.TokensSold = l.TokensSold.Add(r.TokensOut)
	l.Trades++
	if err := k.distributeFee(ctx, p, l.QuoteDenom, r.Fee); err != nil {
		return r, false, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("launchpad_buy",
		sdk.NewAttribute("denom", l.Denom), sdk.NewAttribute("buyer", buyer.String()),
		sdk.NewAttribute("tokens", r.TokensOut.String()), sdk.NewAttribute("quote", spent.String()+l.QuoteDenom),
		sdk.NewAttribute("price", l.Price().String())))
	graduated := false
	if !l.Remaining().IsPositive() {
		if err := k.graduate(ctx, p, &l); err != nil {
			return r, false, err
		}
		graduated = true
	}
	return r, graduated, k.Launches.Set(ctx, l.Denom, l)
}

// graduate moves a sold-out curve to the exchange: the tokens kept back and
// the raised quote (minus the graduation fee) form a pool whose shares stay
// in the launchpad account forever, so the liquidity can not be pulled.
func (k Keeper) graduate(ctx context.Context, p types.Params, l *types.Launch) error {
	fee := l.GraduationFee
	if half := l.QuoteReserve.QuoRaw(2); fee.GT(half) {
		fee = half
	}
	poolQuote := l.QuoteReserve.Sub(fee)
	poolTokens := l.PoolTokens()
	id, _, err := k.dex.CreatePoolFromModule(ctx, k.moduleAddr(), l.Denom, poolTokens, l.QuoteDenom, poolQuote)
	if err != nil {
		return fmt.Errorf("moving %s to the exchange: %w", l.Denom, err)
	}
	if err := k.distributeFee(ctx, p, l.QuoteDenom, fee); err != nil {
		return err
	}
	// the creator's share, held since the launch, goes to the creator now
	locked, err := k.CreatorLocked.Get(ctx, l.Denom)
	if err != nil && !errors.Is(err, collections.ErrNotFound) {
		return err
	}
	if err == nil {
		// the creator's share is paid out evenly from now on (ReleaseCreatorShares)
		if locked.IsPositive() {
			now := sdk.UnwrapSDKContext(ctx).BlockTime().Unix()
			if err := k.CreatorVest.Set(ctx, l.Denom, types.CreatorLock{Denom: l.Denom, Creator: l.Creator,
				Locked: locked, VestTotal: locked, VestStart: now, VestEnd: now + CreatorVestSeconds}); err != nil {
				return err
			}
		}
		if err := k.CreatorLocked.Remove(ctx, l.Denom); err != nil {
			return err
		}
	}
	l.QuoteReserve = math.ZeroInt()
	l.Graduated = true
	l.PoolId = id
	l.GraduatedHeight = sdk.UnwrapSDKContext(ctx).BlockHeight()
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("launchpad_graduated",
		sdk.NewAttribute("denom", l.Denom), sdk.NewAttribute("pool_id", fmt.Sprint(id)),
		sdk.NewAttribute("pool_quote", poolQuote.String()+l.QuoteDenom), sdk.NewAttribute("pool_tokens", poolTokens.String())))
	return nil
}

// ---------------------------------------------------------------- views

func (k Keeper) View(ctx context.Context, l types.Launch) types.LaunchView {
	v := types.LaunchView{Launch: l, Progress: l.Progress()}
	if md, ok := k.bankKeeper.GetDenomMetaData(ctx, l.Denom); ok {
		v.Name, v.Symbol, v.Description, v.Uri = md.Name, md.Symbol, md.Description, md.URI
	}
	qdec := uint32(6)
	if p, err := k.Params.Get(ctx); err == nil {
		if q, ok := p.Quote(l.QuoteDenom); ok {
			qdec = q.Decimals
		}
	}
	// price of a whole token in whole quote units: quote/token reserves
	// scaled by the decimals; from the curve, or from the pool after graduation.
	quote, tokens := l.VirtualQuote.Add(l.QuoteReserve), l.VirtualTokens.Sub(l.TokensSold)
	if l.Graduated {
		_, quoteRes, found, err1 := k.dex.PoolForPair(ctx, l.QuoteDenom, l.Denom)
		_, tokRes, _, err2 := k.dex.PoolForPair(ctx, l.Denom, l.QuoteDenom)
		if err1 == nil && err2 == nil && found && tokRes.IsPositive() {
			quote, tokens = quoteRes, tokRes
		}
	}
	den := tokens.Mul(math.NewIntWithDecimal(1, int(qdec)))
	v.Price = math.LegacyNewDecFromInt(quote.Mul(math.NewIntWithDecimal(1, types.TokenDecimals))).QuoInt(den)
	v.MarketCap = math.LegacyNewDecFromInt(quote.Mul(l.TotalSupply)).QuoInt(den)
	return v
}
