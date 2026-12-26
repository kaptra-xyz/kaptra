package keeper_test

import (
	"context"
	"fmt"
	"math/rand"
	"testing"
	"time"

	"cosmossdk.io/core/address"
	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	"github.com/stretchr/testify/require"

	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"

	dexkeeper "github.com/kaptra-xyz/kaptra/x/dex/keeper"
	dextypes "github.com/kaptra-xyz/kaptra/x/dex/types"
	"github.com/kaptra-xyz/kaptra/x/launchpad/keeper"
	"github.com/kaptra-xyz/kaptra/x/launchpad/types"
	tfkeeper "github.com/kaptra-xyz/kaptra/x/tokenfactory/keeper"
	tftypes "github.com/kaptra-xyz/kaptra/x/tokenfactory/types"

	"github.com/kaptra-xyz/kaptra/app"
)

const usdc = "ibc/USDC"

var unit = math.NewInt(1_000_000)

func usd(n int64) math.Int { return math.NewInt(n).Mul(unit) }

// ---------------------------------------------------------------- fakes

type bank struct {
	bal    map[string]sdk.Coins
	supply sdk.Coins
	meta   map[string]banktypes.Metadata
}

func modAddr(n string) sdk.AccAddress { return authtypes.NewModuleAddress(n) }

func (b *bank) fund(a sdk.AccAddress, c sdk.Coins) {
	b.bal[a.String()] = b.bal[a.String()].Add(c...)
	b.supply = b.supply.Add(c...)
}
func (b *bank) send(from, to sdk.AccAddress, amt sdk.Coins) error {
	res, neg := b.bal[from.String()].SafeSub(amt...)
	if neg {
		return fmt.Errorf("insufficient funds: have %s, need %s", b.bal[from.String()], amt)
	}
	b.bal[from.String()] = res
	b.bal[to.String()] = b.bal[to.String()].Add(amt...)
	return nil
}
func (b *bank) GetBalance(_ context.Context, a sdk.AccAddress, d string) sdk.Coin {
	return sdk.NewCoin(d, b.bal[a.String()].AmountOf(d))
}
func (b *bank) GetSupply(_ context.Context, d string) sdk.Coin {
	return sdk.NewCoin(d, b.supply.AmountOf(d))
}
func (b *bank) GetDenomMetaData(_ context.Context, d string) (banktypes.Metadata, bool) {
	m, ok := b.meta[d]
	return m, ok
}
func (b *bank) SetDenomMetaData(_ context.Context, m banktypes.Metadata) { b.meta[m.Base] = m }
func (b *bank) MintCoins(_ context.Context, mod string, amt sdk.Coins) error {
	if err := app.NativeMintRestriction(nil, amt); err != nil {
		return err
	}
	b.fund(modAddr(mod), amt)
	return nil
}
func (b *bank) BurnCoins(_ context.Context, mod string, amt sdk.Coins) error {
	if err := b.send(modAddr(mod), modAddr("burned"), amt); err != nil {
		return err
	}
	b.bal[modAddr("burned").String()] = nil
	b.supply = b.supply.Sub(amt...)
	return nil
}
func (b *bank) SendCoinsFromAccountToModule(_ context.Context, a sdk.AccAddress, m string, c sdk.Coins) error {
	return b.send(a, modAddr(m), c)
}
func (b *bank) SendCoinsFromModuleToAccount(_ context.Context, m string, a sdk.AccAddress, c sdk.Coins) error {
	return b.send(modAddr(m), a, c)
}
func (b *bank) SendCoinsFromModuleToModule(_ context.Context, f, t string, c sdk.Coins) error {
	return b.send(modAddr(f), modAddr(t), c)
}

type accounts struct{ ac address.Codec }

func (accounts) GetModuleAddress(n string) sdk.AccAddress { return modAddr(n) }
func (accounts) GetModuleAccount(_ context.Context, n string) sdk.ModuleAccountI {
	return authtypes.NewEmptyModuleAccount(n)
}
func (a accounts) AddressCodec() address.Codec { return a.ac }

// dexAdapter mirrors app.launchpadDex (unexported there).
type dexAdapter struct{ dexkeeper.Keeper }

func (d dexAdapter) PoolForPair(ctx context.Context, a, b string) (uint64, math.Int, bool, error) {
	x, y := dextypes.SortDenoms(a, b)
	id, err := d.PoolByPair.Get(ctx, collectionsJoin(x, y))
	if err != nil {
		return 0, math.Int{}, false, nil
	}
	p, err := d.GetPool(ctx, id)
	if err != nil {
		return 0, math.Int{}, false, err
	}
	if p.DenomA == a {
		return id, p.ReserveA, true, nil
	}
	return id, p.ReserveB, true, nil
}

// ---------------------------------------------------------------- fixture

type fx struct {
	ctx      sdk.Context
	k        keeper.Keeper
	msg      types.MsgServer
	q        types.QueryServer
	dex      dexkeeper.Keeper
	tf       tfkeeper.Keeper
	bank     *bank
	alice    sdk.AccAddress
	bob      sdk.AccAddress
	treasury sdk.AccAddress
}

func setup(t *testing.T) fx {
	t.Helper()
	keys := storetypes.NewKVStoreKeys(types.StoreKey, tftypes.StoreKey, dextypes.StoreKey)
	ctx := testutil.DefaultContextWithKeys(keys, nil, nil).WithBlockHeight(5)
	cdc := moduletestutil.MakeTestEncodingConfig().Codec
	ac := addresscodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix())
	b := &bank{bal: map[string]sdk.Coins{}, meta: map[string]banktypes.Metadata{}}
	gov := modAddr("gov").String()

	tf := tfkeeper.NewKeeper(cdc, runtime.NewKVStoreService(keys[tftypes.StoreKey]), ac, accounts{ac}, b, authtypes.FeeCollectorName, gov)
	require.NoError(t, tf.InitGenesis(ctx, *tftypes.DefaultGenesis()))
	dk := dexkeeper.NewKeeper(cdc, runtime.NewKVStoreService(keys[dextypes.StoreKey]), ac, accounts{ac}, b, gov)
	require.NoError(t, dk.InitGenesis(ctx, *dextypes.DefaultGenesis()))
	k := keeper.NewKeeper(cdc, runtime.NewKVStoreService(keys[types.StoreKey]), ac, accounts{ac}, b, tf, dexAdapter{dk}, gov)

	treasury := sdk.AccAddress("treasury____________")
	gs := types.DefaultGenesis()
	gs.Params.Quotes = []types.QuoteConfig{types.DefaultQuote(usdc, "USDC")}
	gs.Params.Treasury = treasury.String()
	require.NoError(t, k.InitGenesis(ctx, *gs))

	f := fx{ctx: ctx, k: k, msg: keeper.NewMsgServerImpl(k), q: keeper.NewQueryServerImpl(k), dex: dk, tf: tf, bank: b,
		alice: sdk.AccAddress("alice_______________"), bob: sdk.AccAddress("bob_________________"), treasury: treasury}
	b.fund(f.alice, sdk.NewCoins(sdk.NewCoin(usdc, usd(100_000)), sdk.NewCoin("ukptr", usd(10_000))))
	b.fund(f.bob, sdk.NewCoins(sdk.NewCoin(usdc, usd(100_000))))
	return f
}

func (f fx) launch(t *testing.T, sym string, initial math.Int) string {
	t.Helper()
	r, err := f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: "lp" + sym, Name: sym + " coin",
		Symbol: sym, QuoteDenom: usdc, InitialBuy: initial})
	require.NoError(t, err)
	return r.Denom
}

// checkBalances: the module holds exactly what the curves and pending fees need.
func (f fx) checkBalances(t *testing.T) {
	t.Helper()
	needQuote := math.ZeroInt()
	mod := modAddr(types.ModuleName)
	require.NoError(t, f.k.Launches.Walk(f.ctx, nil, func(_ string, l types.Launch) (bool, error) {
		needQuote = needQuote.Add(l.QuoteReserve)
		tokens := math.ZeroInt()
		if !l.Graduated {
			tokens = l.TotalSupply.Sub(l.CreatorShare()).Sub(l.TokensSold)
			if locked, err := f.k.CreatorLocked.Get(f.ctx, l.Denom); err == nil {
				tokens = tokens.Add(locked) // held for the creator until the curve sells out
			}
		} else {
			_, err := f.k.CreatorLocked.Get(f.ctx, l.Denom)
			require.Error(t, err, "a graduated launch holds no creator share")
			if v, err := f.k.CreatorVest.Get(f.ctx, l.Denom); err == nil {
				tokens = v.Locked // paid out to the creator over CreatorVestSeconds
			}
		}
		require.Equal(t, tokens.String(), f.bank.GetBalance(f.ctx, mod, l.Denom).Amount.String(), l.Denom)
		return false, nil
	}))
	fs, err := f.k.Fees.Get(f.ctx, usdc)
	if err == nil {
		needQuote = needQuote.Add(fs.PendingBuyback)
	}
	require.Equal(t, needQuote.String(), f.bank.GetBalance(f.ctx, mod, usdc).Amount.String())
}

// ---------------------------------------------------------------- tests

func TestLaunchIsLockedAndFeeIsSplit(t *testing.T) {
	f := setup(t)
	denom := f.launch(t, "MOON", math.ZeroInt())
	require.Equal(t, "factory/"+f.alice.String()+"/lpMOON", denom)
	require.Equal(t, usd(99_998).String(), f.bank.GetBalance(f.ctx, f.alice, usdc).Amount.String())
	require.Equal(t, usd(1).String(), f.bank.GetBalance(f.ctx, f.treasury, usdc).Amount.String())
	fs, _ := f.k.Fees.Get(f.ctx, usdc)
	require.Equal(t, usd(1).String(), fs.PendingBuyback.String())
	require.True(t, f.bank.GetBalance(f.ctx, f.alice, denom).IsZero(), "creator gets nothing for free")
	f.checkBalances(t)

	v, err := f.q.Launch(f.ctx, &types.QueryLaunchRequest{Denom: "moon"})
	require.NoError(t, err)
	require.Equal(t, "MOON", v.Launch.Symbol)
	// start price 5000/1.073e9 USDC, market cap ~4,660 USDC
	require.Equal(t, "4659.832246039142590866", v.Launch.MarketCap.String())

	_, err = f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: "xx2", Name: "x", Symbol: "MOON", QuoteDenom: usdc})
	require.ErrorIs(t, err, tftypes.ErrSymbolTaken)
	_, err = f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: "xx3", Name: "x", Symbol: "OTHER", QuoteDenom: "ukptr"})
	require.ErrorIs(t, err, types.ErrQuoteNotAccepted)
}

func TestBuySellRoundTrip(t *testing.T) {
	f := setup(t)
	denom := f.launch(t, "PEPE", usd(10)) // creator's initial buy
	r, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: denom, QuoteAmount: usd(1_000)})
	require.NoError(t, err)
	got := r.TokensOut
	require.True(t, got.IsPositive())
	f.checkBalances(t)

	_, err = f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: denom, QuoteAmount: usd(1), MinTokensOut: usd(1_000_000_000)})
	require.ErrorIs(t, err, types.ErrSlippage)

	s, err := f.msg.Sell(f.ctx, &types.MsgSell{Seller: f.bob.String(), Denom: denom, TokenAmount: got})
	require.NoError(t, err)
	// lost about 2% to fees, never gained
	require.True(t, s.QuoteOut.LT(usd(1_000)))
	require.True(t, s.QuoteOut.GT(usd(975)), s.QuoteOut.String())
	f.checkBalances(t)

	_, err = f.msg.Sell(f.ctx, &types.MsgSell{Seller: f.bob.String(), Denom: denom, TokenAmount: math.OneInt()})
	require.Error(t, err)
}

func TestGraduationMovesToLockedPool(t *testing.T) {
	f := setup(t)
	denom := f.launch(t, "GRAD", math.ZeroInt())
	before := f.bank.GetBalance(f.ctx, f.bob, usdc).Amount
	r, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: denom, QuoteAmount: usd(50_000)})
	require.NoError(t, err)
	require.True(t, r.Graduated)
	require.Equal(t, math.NewInt(793_100_000).Mul(unit).String(), r.TokensOut.String())
	spent := before.Sub(f.bank.GetBalance(f.ctx, f.bob, usdc).Amount)
	require.Equal(t, r.QuoteSpent.String(), spent.String())
	require.True(t, spent.LT(usd(14_400)) && spent.GT(usd(14_000)), spent.String()) // ~14,168 + 1% fee

	l, err := f.k.Launches.Get(f.ctx, denom)
	require.NoError(t, err)
	require.True(t, l.Graduated)
	pool, err := f.dex.GetPool(f.ctx, l.PoolId)
	require.NoError(t, err)
	tokRes, quoteRes := pool.ReserveA, pool.ReserveB
	if pool.DenomA != denom {
		tokRes, quoteRes = quoteRes, tokRes
	}
	require.Equal(t, math.NewInt(206_900_000).Mul(unit).String(), tokRes.String())
	require.True(t, quoteRes.GT(usd(13_800)) && quoteRes.LT(usd(13_900)), quoteRes.String())
	shares, err := f.dex.GetShares(f.ctx, modAddr(types.ModuleName), l.PoolId)
	require.NoError(t, err)
	require.True(t, shares.IsPositive(), "the pool shares stay in the launchpad account")

	_, err = f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: denom, QuoteAmount: usd(1)})
	require.ErrorIs(t, err, types.ErrGraduated)
	f.checkBalances(t)

	st, err := f.q.Stats(f.ctx, &types.QueryStatsRequest{})
	require.NoError(t, err)
	require.Equal(t, uint64(1), st.Graduated)
}

// nextBlock moves to the next block and runs the launchpad's BeginBlock.
func (f *fx) nextBlock(t *testing.T) {
	t.Helper()
	f.ctx = f.ctx.WithBlockHeight(f.ctx.BlockHeight() + 1)
	require.NoError(t, f.k.UpdateBuybackPrices(f.ctx))
}

func (f *fx) warmUp(t *testing.T) {
	t.Helper()
	for i := int64(0); i <= keeper.BuybackWarmupBlocks; i++ {
		f.nextBlock(t)
	}
}

func (f fx) pending(t *testing.T) math.Int {
	t.Helper()
	fs, err := f.k.Fees.Get(f.ctx, usdc)
	require.NoError(t, err)
	return fs.PendingBuyback
}

// the older buyback tests use 1,000-USDC pools; the depth rule has its own test
func shallowPoolsOK(t *testing.T) {
	old, oldK := keeper.BuybackMinPoolQuote, keeper.BuybackMinPoolKptr
	keeper.BuybackMinPoolQuote, keeper.BuybackMinPoolKptr = usd(1_000), usd(100)
	t.Cleanup(func() { keeper.BuybackMinPoolQuote, keeper.BuybackMinPoolKptr = old, oldK })
}

func TestBuybackBurnsKptr(t *testing.T) {
	shallowPoolsOK(t)
	f := setup(t)
	f.launch(t, "FEES", usd(5_000))
	pending := f.pending(t)
	require.True(t, pending.IsPositive())

	// no KPTR/USDC pool yet: nothing happens
	f.nextBlock(t)
	require.NoError(t, f.k.Buyback(f.ctx))
	require.Equal(t, pending.String(), f.pending(t).String())

	// alice lists KPTR/USDC: 1,000 KPTR + 1,000 USDC (pays the 100 KPTR pool fee)
	_, _, err := f.dex.CreatePool(f.ctx, f.alice, "ukptr", usd(1_000), usdc, usd(1_000))
	require.NoError(t, err)

	// a brand-new pool is not trusted until its reference price has warmed up
	f.nextBlock(t)
	require.NoError(t, f.k.Buyback(f.ctx))
	require.Equal(t, pending.String(), f.pending(t).String(), "no buyback during warm-up")

	f.warmUp(t)
	supplyBefore := f.bank.GetSupply(f.ctx, "ukptr").Amount
	require.NoError(t, f.k.Buyback(f.ctx))
	spent := pending.Sub(f.pending(t))
	require.Equal(t, usd(5).String(), spent.String(), "capped at 0.5% of the pool's USDC per block")
	burned, _ := f.k.KptrBurned.Get(f.ctx)
	require.True(t, burned.IsPositive())
	require.Equal(t, supplyBefore.Sub(burned).String(), f.bank.GetSupply(f.ctx, "ukptr").Amount.String())
	f.checkBalances(t)

	// the buybacks move the price themselves; the guard paces them, but with
	// time they spend everything
	for i := 0; i < 2000 && f.pending(t).IsPositive(); i++ {
		f.nextBlock(t)
		require.NoError(t, f.k.Buyback(f.ctx))
	}
	require.True(t, f.pending(t).IsZero())
	f.checkBalances(t)
}

// Someone pushes the KPTR price up right before the buyback, to sell the
// KPTR back to the fees at a premium. The buyback refuses to trade.
func TestBuybackRefusesManipulatedPrice(t *testing.T) {
	shallowPoolsOK(t)
	f := setup(t)
	f.launch(t, "FEES", usd(5_000))
	pending := f.pending(t)
	poolID, _, err := f.dex.CreatePool(f.ctx, f.alice, "ukptr", usd(1_000), usdc, usd(1_000))
	require.NoError(t, err)
	f.warmUp(t)

	// bob buys KPTR with 300 USDC: KPTR gets ~70% more expensive
	got, err := f.dex.SwapExactIn(f.ctx, f.bob, usdc, usd(300), []uint64{poolID}, "ukptr", math.ZeroInt())
	require.NoError(t, err)
	require.NoError(t, f.k.Buyback(f.ctx))
	require.Equal(t, pending.String(), f.pending(t).String(), "no buyback at a pushed price")

	// one more block of the pushed price is not enough either
	f.nextBlock(t)
	require.NoError(t, f.k.Buyback(f.ctx))
	require.Equal(t, pending.String(), f.pending(t).String())

	// bob sells the KPTR back: the price returns and the buyback resumes
	_, err = f.dex.SwapExactIn(f.ctx, f.bob, "ukptr", got, []uint64{poolID}, usdc, math.ZeroInt())
	require.NoError(t, err)
	f.nextBlock(t)
	require.NoError(t, f.k.Buyback(f.ctx))
	require.True(t, f.pending(t).LT(pending), "buyback resumes once the price is back")
	f.checkBalances(t)
}

// A tiny pool listed at an absurd price must not absorb the fees either.
func TestBuybackIgnoresAbsurdPool(t *testing.T) {
	f := setup(t)
	f.launch(t, "FEES", usd(5_000))
	pending := f.pending(t)
	// 1,000 USDC against 0.002 KPTR: KPTR at 500,000 USDC
	_, _, err := f.dex.CreatePool(f.ctx, f.alice, "ukptr", math.NewInt(2_000), usdc, usd(1_000))
	require.NoError(t, err)
	f.nextBlock(t)
	require.NoError(t, f.k.Buyback(f.ctx))
	require.Equal(t, pending.String(), f.pending(t).String(), "fresh pool: warm-up")
}

// Attack scenario: a thin pool at an absurd price, then wait
// out the warm-up. The average is the absurd price itself, so only the pool's
// depth protects the fees: a pool under BuybackMinPoolQuote is never used.
func TestBuybackIgnoresThinPoolAfterWarmUp(t *testing.T) {
	f := setup(t)
	f.launch(t, "FEES", usd(5_000))
	pending := f.pending(t)
	_, _, err := f.dex.CreatePool(f.ctx, f.alice, "ukptr", math.NewInt(20_000), usdc, usd(100)) // 100 USDC vs 0.02 KPTR
	require.NoError(t, err)
	f.warmUp(t)
	f.nextBlock(t)
	require.NoError(t, f.k.Buyback(f.ctx))
	require.Equal(t, pending.String(), f.pending(t).String(), "thin pool: no buyback")
}

// Nobody can list a token against its curve's quote before it graduates:
// the final buy would fail and the launch would be stuck.
func TestCurvePairCanNotBeListedEarly(t *testing.T) {
	f := setup(t)
	f.dex.SetListingGuard(f.k)
	dp, err := f.dex.Params.Get(f.ctx)
	require.NoError(t, err)
	dp.QuoteDenoms = append(dp.QuoteDenoms, usdc)
	require.NoError(t, f.dex.Params.Set(f.ctx, dp))

	denom := f.launch(t, "SNIPE", usd(100))
	bal := f.bank.GetBalance(f.ctx, f.alice, denom).Amount
	_, _, err = f.dex.CreatePool(f.ctx, f.alice, denom, bal.QuoRaw(2), usdc, usd(10))
	require.ErrorIs(t, err, types.ErrReservedListing)
	// either order of denoms
	_, _, err = f.dex.CreatePool(f.ctx, f.alice, usdc, usd(10), denom, bal.QuoRaw(2))
	require.ErrorIs(t, err, types.ErrReservedListing)
	// a KPTR pair is fine
	_, _, err = f.dex.CreatePool(f.ctx, f.alice, denom, bal.QuoRaw(2), "ukptr", usd(10))
	require.NoError(t, err)

	// the curve still graduates into its own pool
	r, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: denom, QuoteAmount: usd(50_000)})
	require.NoError(t, err)
	require.True(t, r.Graduated)
	require.NoError(t, f.k.CanCreatePool(f.ctx, denom, usdc))
	f.checkBalances(t)
}

func TestRandomTradesKeepTheBooks(t *testing.T) {
	f := setup(t)
	denom := f.launch(t, "RAND", math.ZeroInt())
	rng := rand.New(rand.NewSource(7))
	traders := []sdk.AccAddress{f.alice, f.bob}
	for i := 0; i < 300; i++ {
		who := traders[rng.Intn(2)]
		if rng.Intn(3) > 0 {
			_, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: who.String(), Denom: denom, QuoteAmount: math.NewInt(rng.Int63n(200_000_000) + 1)})
			if err != nil {
				require.ErrorIs(t, err, types.ErrGraduated)
				break
			}
		} else if bal := f.bank.GetBalance(f.ctx, who, denom).Amount; bal.IsPositive() {
			amt := bal.QuoRaw(rng.Int63n(4) + 1)
			if amt.IsPositive() {
				_, err := f.msg.Sell(f.ctx, &types.MsgSell{Seller: who.String(), Denom: denom, TokenAmount: amt})
				require.NoError(t, err)
			}
		}
		f.checkBalances(t)
	}
	// everybody sells everything: the curve can pay all of them
	for _, who := range traders {
		if bal := f.bank.GetBalance(f.ctx, who, denom).Amount; bal.IsPositive() {
			_, err := f.msg.Sell(f.ctx, &types.MsgSell{Seller: who.String(), Denom: denom, TokenAmount: bal})
			require.NoError(t, err)
		}
	}
	l, _ := f.k.Launches.Get(f.ctx, denom)
	require.True(t, l.TokensSold.IsZero())
	require.True(t, l.QuoteReserve.GTE(math.ZeroInt()))
	f.checkBalances(t)
}

func TestParamsValidation(t *testing.T) {
	p := types.DefaultParams()
	require.NoError(t, p.Validate())
	p.Quotes = []types.QuoteConfig{types.DefaultQuote("ukptr", "KPTR")}
	require.Error(t, p.Validate())
	p = types.DefaultParams()
	p.CurveSupply = p.TotalSupply
	require.Error(t, p.Validate())
	p = types.DefaultParams()
	p.TreasuryRatio = math.LegacyNewDec(2)
	require.Error(t, p.Validate())
}

// A game studio picks its own supply and keeps a share: the curve raises the
// same quote as a default launch, only the price per token scales.
func TestLaunchWithOwnSupplyAndCreatorShare(t *testing.T) {
	f := setup(t)
	total := math.NewInt(10_000_000).Mul(unit) // 10 million coins
	r, err := f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: "gold", Name: "Game Gold",
		Symbol: "GOLD", QuoteDenom: usdc, TotalSupply: total, CreatorShare: math.LegacyNewDecWithPrec(2, 1)})
	require.NoError(t, err)
	denom := r.Denom
	require.Equal(t, math.NewInt(2_000_000).Mul(unit).String(), r.CreatorTokens.String())
	// v7-creator-lock: the share waits in the module until the curve sells out
	require.True(t, f.bank.GetBalance(f.ctx, f.alice, denom).Amount.IsZero())
	require.Equal(t, total.String(), f.bank.GetSupply(f.ctx, denom).Amount.String())
	l, err := f.k.Launches.Get(f.ctx, denom)
	require.NoError(t, err)
	require.Equal(t, math.NewInt(6_344_800).Mul(unit).String(), l.CurveSupply.String()) // 79.31% of 8M
	require.Equal(t, math.NewInt(8_584_000).Mul(unit).String(), l.VirtualTokens.String())
	f.checkBalances(t)

	// start market cap counts the whole supply: 5000/8.584M per coin * 10M coins
	v, err := f.q.Launch(f.ctx, &types.QueryLaunchRequest{Denom: denom})
	require.NoError(t, err)
	require.Equal(t, "5824.790307548928238583", v.Launch.MarketCap.String())

	b, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: denom, QuoteAmount: usd(50_000)})
	require.NoError(t, err)
	require.True(t, b.Graduated)
	require.True(t, b.QuoteSpent.LT(usd(14_400)) && b.QuoteSpent.GT(usd(14_000)), b.QuoteSpent.String())
	l, _ = f.k.Launches.Get(f.ctx, denom)
	pool, err := f.dex.GetPool(f.ctx, l.PoolId)
	require.NoError(t, err)
	tokRes := pool.ReserveA
	if pool.DenomA != denom {
		tokRes = pool.ReserveB
	}
	require.Equal(t, math.NewInt(1_655_200).Mul(unit).String(), tokRes.String()) // 8M - curve
	// the creator's share is paid out evenly over 90 days after graduation
	require.Equal(t, r.CreatorTokens.String(), f.bank.GetBalance(f.ctx, modAddr(types.ModuleName), denom).Amount.String())
	require.True(t, f.bank.GetBalance(f.ctx, f.alice, denom).Amount.IsZero(), "nothing to sell into the new pool at once")
	f.checkBalances(t)
	start := f.ctx.BlockTime()
	f.ctx = f.ctx.WithBlockTime(start.Add(time.Duration(keeper.CreatorVestSeconds/3) * time.Second))
	require.NoError(t, f.k.ReleaseCreatorShares(f.ctx))
	require.Equal(t, r.CreatorTokens.QuoRaw(3).String(), f.bank.GetBalance(f.ctx, f.alice, denom).Amount.String(), "a third after 30 days")
	f.checkBalances(t)
	f.ctx = f.ctx.WithBlockTime(start.Add(time.Duration(keeper.CreatorVestSeconds+1) * time.Second))
	require.NoError(t, f.k.ReleaseCreatorShares(f.ctx))
	require.Equal(t, r.CreatorTokens.String(), f.bank.GetBalance(f.ctx, f.alice, denom).Amount.String(), "all of it after 90 days")
	require.True(t, f.bank.GetBalance(f.ctx, modAddr(types.ModuleName), denom).IsZero())
	_, err = f.k.CreatorVest.Get(f.ctx, denom)
	require.Error(t, err)
	f.checkBalances(t)

	// the share still held survives an export and import of the state
}

func TestLaunchSupplyBounds(t *testing.T) {
	f := setup(t)
	try := func(sub string, total math.Int, share math.LegacyDec) error {
		_, err := f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: sub, Name: sub,
			Symbol: sub, QuoteDenom: usdc, TotalSupply: total, CreatorShare: share})
		return err
	}
	require.ErrorIs(t, try("AAA", usd(999), math.LegacyDec{}), types.ErrInvalidAmount)
	require.ErrorIs(t, try("BBB", types.MaxLaunchSupply.AddRaw(1), math.LegacyDec{}), types.ErrInvalidAmount)
	require.ErrorIs(t, try("CCC", usd(1_000_000), math.LegacyNewDecWithPrec(21, 2)), types.ErrInvalidAmount)
	require.ErrorIs(t, try("DDD", usd(1_000_000), math.LegacyNewDec(-1)), types.ErrInvalidAmount)
	require.NoError(t, try("EEE", types.MinLaunchSupply, math.LegacyNewDecWithPrec(2, 1)))
	require.NoError(t, try("FFF", types.MaxLaunchSupply, math.LegacyDec{}))
	// the smallest launch still sells out and graduates cleanly
	l, err := f.k.Launches.Get(f.ctx, "factory/"+f.alice.String()+"/EEE")
	require.NoError(t, err)
	b, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: l.Denom, QuoteAmount: usd(50_000)})
	require.NoError(t, err)
	require.True(t, b.Graduated)
	m, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: "factory/" + f.alice.String() + "/FFF", QuoteAmount: usd(50_000)})
	require.NoError(t, err)
	require.True(t, m.Graduated)
	f.checkBalances(t)
}

// Launches stored before v6-launch-supply have no creator_tokens field.
func TestOldLaunchWithoutCreatorField(t *testing.T) {
	f := setup(t)
	denom := f.launch(t, "OLD", math.ZeroInt())
	l, err := f.k.Launches.Get(f.ctx, denom)
	require.NoError(t, err)
	bz, err := l.Marshal()
	require.NoError(t, err)
	// drop field 16 (the last one): tag 0x82 0x01, length 1, "0"
	require.Equal(t, []byte{0x82, 0x01, 0x01, '0'}, bz[len(bz)-4:])
	bz = bz[:len(bz)-4]
	var old types.Launch
	require.NoError(t, old.Unmarshal(bz))
	require.True(t, old.CreatorTokens.IsNil())
	require.NoError(t, f.k.Launches.Set(f.ctx, denom, old))
	b, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: denom, QuoteAmount: usd(50_000)})
	require.NoError(t, err)
	require.True(t, b.Graduated)
	_, err = f.q.Launch(f.ctx, &types.QueryLaunchRequest{Denom: denom})
	require.NoError(t, err)
	f.checkBalances(t)
}

// Attack scenario: a creator with a free 20% share could sell
// it into the curve and walk away with the buyers' money. Since v7 the share
// is held until the curve sells out, so the creator has nothing to sell.
func TestCreatorCanNotSellShareIntoCurve(t *testing.T) {
	f := setup(t)
	r, err := f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: "rug", Name: "Rug",
		Symbol: "RUG", QuoteDenom: usdc, CreatorShare: math.LegacyNewDecWithPrec(2, 1)})
	require.NoError(t, err)
	_, err = f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: r.Denom, QuoteAmount: usd(14_000)})
	require.NoError(t, err)
	_, err = f.msg.Sell(f.ctx, &types.MsgSell{Seller: f.alice.String(), Denom: r.Denom, TokenAmount: r.CreatorTokens})
	require.Error(t, err)
	f.checkBalances(t)
}

// v9-usd-fee: the token factory's creation fee is $10, paid 1:1 in USDC (to
// the treasury and the buyback, like launchpad fees) or in KPTR at the
// buyback's moving-average price, falling back to the fixed 100 KPTR while
// there is no deep, warmed-up KPTR pool.
func TestTokenFactoryUsdFee(t *testing.T) {
	f := setup(t)
	f.tf.SetFeeRouter(f.k)
	tfMsg, tfQ := tfkeeper.NewMsgServerImpl(f.tf), tfkeeper.NewQueryServerImpl(f.tf)
	p := tftypes.DefaultParams()
	p.UsdDenoms = []string{usdc}
	require.NoError(t, f.tf.Params.Set(f.ctx, p))
	create := func(sub, sym, feeDenom string) error {
		_, err := tfMsg.CreateDenom(f.ctx, &tftypes.MsgCreateDenom{Sender: f.alice.String(), Subdenom: sub, Name: sym, Symbol: sym,
			Decimals: 6, InitialSupply: math.NewInt(1), MaxSupply: math.ZeroInt(), FeeDenom: feeDenom})
		return err
	}
	fees := func() (sdk.Coins, bool) {
		r, err := tfQ.CreationFee(f.ctx, &tftypes.QueryCreationFeeRequest{})
		require.NoError(t, err)
		require.Equal(t, usd(10).String(), r.UsdFee.String())
		return r.Options, r.KptrMarketPrice
	}

	// no KPTR market yet: $10 in USDC or the fixed 100 KPTR
	opts, market := fees()
	require.False(t, market)
	require.Equal(t, "10000000"+usdc+",100000000ukptr", opts.String())

	usdcBefore, kptrSupply := f.bank.bal[f.alice.String()].AmountOf(usdc), f.bank.supply.AmountOf("ukptr")
	require.NoError(t, create("dollar", "DOLLAR", usdc))
	require.Equal(t, usdcBefore.Sub(usd(10)).String(), f.bank.bal[f.alice.String()].AmountOf(usdc).String())
	require.Equal(t, usd(5).String(), f.bank.bal[f.treasury.String()].AmountOf(usdc).String(), "half to the treasury")
	require.Equal(t, usd(5).String(), f.pending(t).String(), "half waits for the KPTR buyback")

	require.NoError(t, create("oldway", "OLDWAY", "")) // empty = KPTR, like old clients
	require.Equal(t, kptrSupply.Sub(math.NewInt(100_000_000)).String(), f.bank.supply.AmountOf("ukptr").String(), "fixed 100 KPTR burned")

	require.ErrorIs(t, create("eth", "ETHX", "ueth"), tftypes.ErrInvalidFeeDenom)

	// a deep KPTR/USDC pool, 2 KPTR per USDC: once warmed up, $10 = 20 KPTR
	f.bank.fund(f.alice, sdk.NewCoins(sdk.NewCoin("ukptr", usd(20_000))))
	_, _, err := f.dex.CreatePool(f.ctx, f.alice, "ukptr", usd(20_000), usdc, usd(10_000))
	require.NoError(t, err)
	f.nextBlock(t)
	_, market = fees()
	require.False(t, market, "a fresh pool is not trusted")
	f.warmUp(t)
	opts, market = fees()
	require.True(t, market)
	require.Equal(t, usd(20).String(), opts.AmountOf("ukptr").String())
	kptrSupply = f.bank.supply.AmountOf("ukptr")
	require.NoError(t, create("market", "MARKET", "ukptr"))
	require.Equal(t, kptrSupply.Sub(usd(20)).String(), f.bank.supply.AmountOf("ukptr").String())

	// usd_fee 0 restores the old fixed fee: USDC is no longer accepted
	p.UsdFee = math.ZeroInt()
	require.NoError(t, f.tf.Params.Set(f.ctx, p))
	require.ErrorIs(t, create("nousd", "NOUSD", usdc), tftypes.ErrInvalidFeeDenom)
	require.NoError(t, create("fixed", "FIXED", ""))
}
