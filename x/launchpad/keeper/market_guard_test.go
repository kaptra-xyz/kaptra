package keeper_test

import (
	"testing"

	"cosmossdk.io/math"
	"github.com/stretchr/testify/require"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/launchpad/types"
	tfkeeper "github.com/kaptra-xyz/kaptra/x/tokenfactory/keeper"
	tftypes "github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
)

// v10-market-guard: the second external review (2026-12-10) showed these attacks.

// The creator's share is not paid at graduation, so it cannot be dumped into
// the new pool the moment the buyers' money lands there.
func TestCreatorCannotDumpAtGraduation(t *testing.T) {
	f := setup(t)
	r, err := f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: "rug", Name: "Rug",
		Symbol: "RUG", QuoteDenom: usdc, CreatorShare: math.LegacyNewDecWithPrec(2, 1)})
	require.NoError(t, err)
	b, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: r.Denom, QuoteAmount: usd(50_000)})
	require.NoError(t, err)
	require.True(t, b.Graduated)
	require.NoError(t, f.k.ReleaseCreatorShares(f.ctx))
	require.True(t, f.bank.GetBalance(f.ctx, f.alice, r.Denom).Amount.IsZero())
	f.checkBalances(t)
}

// Export and import keep the creator shares and the reference prices.
func TestGenesisKeepsCreatorSharesAndPrices(t *testing.T) {
	f := setup(t)
	held, err := f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: "held", Name: "Held",
		Symbol: "HELD", QuoteDenom: usdc, CreatorShare: math.LegacyNewDecWithPrec(2, 1)})
	require.NoError(t, err)
	vest, err := f.msg.Launch(f.ctx, &types.MsgLaunch{Creator: f.alice.String(), Subdenom: "vest", Name: "Vest",
		Symbol: "VEST", QuoteDenom: usdc, CreatorShare: math.LegacyNewDecWithPrec(1, 1)})
	require.NoError(t, err)
	_, err = f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.bob.String(), Denom: vest.Denom, QuoteAmount: usd(50_000)})
	require.NoError(t, err)
	shallowPoolsOK(t)
	_, _, err = f.dex.CreatePool(f.ctx, f.alice, "ukptr", usd(1_000), usdc, usd(1_000))
	require.NoError(t, err)
	f.warmUp(t)

	gs, err := f.k.ExportGenesis(f.ctx)
	require.NoError(t, err)
	require.Len(t, gs.CreatorLocks, 2)
	require.Len(t, gs.RefPrices, 1)
	g := setup(t)
	g.bank.bal, g.bank.supply, g.bank.meta = f.bank.bal, f.bank.supply, f.bank.meta
	require.NoError(t, g.k.InitGenesis(g.ctx, *gs))
	locked, err := g.k.CreatorLocked.Get(g.ctx, held.Denom)
	require.NoError(t, err)
	require.Equal(t, held.CreatorTokens.String(), locked.String())
	v, err := g.k.CreatorVest.Get(g.ctx, vest.Denom)
	require.NoError(t, err)
	require.Equal(t, vest.CreatorTokens.String(), v.VestTotal.String())
	p1, _ := f.k.RefPrice.Get(f.ctx, usdc)
	p2, err := g.k.RefPrice.Get(g.ctx, usdc)
	require.NoError(t, err)
	require.Equal(t, p1.String(), p2.String())
	again, err := g.k.ExportGenesis(g.ctx)
	require.NoError(t, err)
	require.Equal(t, gs.CreatorLocks, again.CreatorLocks)
}

func creationKptrFee(t *testing.T, f fx) math.Int {
	r, err := tfkeeper.NewQueryServerImpl(f.tf).CreationFee(f.ctx, &tftypes.QueryCreationFeeRequest{})
	require.NoError(t, err)
	return r.Options.AmountOf("ukptr")
}

func usdFeeOn(t *testing.T, f fx) {
	f.tf.SetFeeRouter(f.k)
	p := tftypes.DefaultParams()
	p.UsdDenoms = []string{usdc}
	require.NoError(t, f.tf.Params.Set(f.ctx, p))
}

// A pool of 5,000 USDC against a pinch of KPTR is not a price.
func TestUsdFeeIgnoresPoolWithoutKptr(t *testing.T) {
	f := setup(t)
	usdFeeOn(t, f)
	f.bank.fund(f.bob, sdk.NewCoins(sdk.NewCoin("ukptr", usd(200))))
	_, _, err := f.dex.CreatePool(f.ctx, f.bob, "ukptr", math.NewInt(300_000), usdc, usd(5_000))
	require.NoError(t, err)
	f.warmUp(t)
	require.Equal(t, "100000000", creationKptrFee(t, f).String(), "the fixed 100 KPTR, not ~0")
}

// A price pushed for one block barely moves the fee, and the fee never leaves
// 1/5..5 times the fixed fee.
func TestUsdFeeSpikeAndBand(t *testing.T) {
	f := setup(t)
	usdFeeOn(t, f)
	f.bank.fund(f.alice, sdk.NewCoins(sdk.NewCoin("ukptr", usd(100_000))))
	id, _, err := f.dex.CreatePool(f.ctx, f.alice, "ukptr", usd(100_000), usdc, usd(10_000)) // 10 KPTR per USDC
	require.NoError(t, err)
	f.warmUp(t)
	before := creationKptrFee(t, f)
	require.Equal(t, usd(100).String(), before.String())
	f.bank.fund(f.bob, sdk.NewCoins(sdk.NewCoin("ukptr", usd(3_000_000))))
	got, err := f.dex.SwapExactIn(f.ctx, f.bob, "ukptr", usd(3_000_000), []uint64{id}, usdc, math.ZeroInt())
	require.NoError(t, err)
	f.nextBlock(t)
	_, err = f.dex.SwapExactIn(f.ctx, f.bob, usdc, got, []uint64{id}, "ukptr", math.ZeroInt())
	require.NoError(t, err)
	after := creationKptrFee(t, f)
	require.True(t, after.LTE(before.MulRaw(102).QuoRaw(100)), "one block moves the fee by at most ~1%%: %s", after)

	// a pool where KPTR is 100x cheaper still asks at most 5x the fixed fee
	g := setup(t)
	usdFeeOn(t, g)
	g.bank.fund(g.alice, sdk.NewCoins(sdk.NewCoin("ukptr", usd(10_000_000))))
	_, _, err = g.dex.CreatePool(g.ctx, g.alice, "ukptr", usd(10_000_000), usdc, usd(10_000))
	require.NoError(t, err)
	g.warmUp(t)
	require.Equal(t, usd(500).String(), creationKptrFee(t, g).String())
}

// The buyback does not pay a price set by a pool with almost no KPTR.
func TestBuybackIgnoresPoolWithoutKptr(t *testing.T) {
	f := setup(t)
	denom := f.launch(t, "FEES", math.ZeroInt())
	_, err := f.msg.Buy(f.ctx, &types.MsgBuy{Buyer: f.alice.String(), Denom: denom, QuoteAmount: usd(10_000)})
	require.NoError(t, err)
	pend := f.pending(t)
	f.bank.fund(f.bob, sdk.NewCoins(sdk.NewCoin("ukptr", usd(200))))
	_, _, err = f.dex.CreatePool(f.ctx, f.bob, "ukptr", math.NewInt(300_000), usdc, usd(5_000))
	require.NoError(t, err)
	f.warmUp(t)
	for i := 0; i < 10; i++ {
		f.nextBlock(t)
		require.NoError(t, f.k.Buyback(f.ctx))
	}
	require.Equal(t, pend.String(), f.pending(t).String())
}

// A fee in a dollar coin the launchpad does not trade goes to the treasury
// instead of waiting for a buyback that never comes.
func TestFeeInNonQuoteGoesToTreasury(t *testing.T) {
	f := setup(t)
	const kusdc = "ukusdc"
	f.bank.fund(f.alice, sdk.NewCoins(sdk.NewCoin(kusdc, usd(100))))
	require.NoError(t, f.k.CollectFee(f.ctx, f.alice, sdk.NewCoin(kusdc, usd(10))))
	fs, err := f.k.Fees.Get(f.ctx, kusdc)
	require.NoError(t, err)
	require.True(t, fs.PendingBuyback.IsZero())
	require.Equal(t, usd(10).String(), f.bank.bal[f.treasury.String()].AmountOf(kusdc).String())
}
