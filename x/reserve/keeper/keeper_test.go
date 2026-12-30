package keeper_test

import (
	"context"
	"errors"
	"math/rand"
	"testing"

	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	"github.com/stretchr/testify/require"

	"github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"

	"github.com/kaptra-xyz/kaptra/x/reserve/keeper"
	"github.com/kaptra-xyz/kaptra/x/reserve/types"
)

const (
	usd  = "kusdt"
	kptr = types.NativeDenom
	gov  = "gov"
	unit = int64(1_000_000)
)

var modAddr = sdk.AccAddress("module:reserve______")

// bank keeps balances and derives the supply from them.
type bank struct{ bal map[string]sdk.Coins }

func (b *bank) GetSupply(_ context.Context, denom string) sdk.Coin {
	sum := math.ZeroInt()
	for _, c := range b.bal {
		sum = sum.Add(c.AmountOf(denom))
	}
	return sdk.NewCoin(denom, sum)
}
func (b *bank) GetBalance(_ context.Context, a sdk.AccAddress, denom string) sdk.Coin {
	return sdk.NewCoin(denom, b.bal[string(a)].AmountOf(denom))
}
func (b *bank) take(a sdk.AccAddress, amt sdk.Coins) error {
	left, neg := b.bal[string(a)].SafeSub(amt...)
	if neg {
		return errors.New("insufficient funds")
	}
	b.bal[string(a)] = left
	return nil
}
func (b *bank) move(from, to sdk.AccAddress, amt sdk.Coins) error {
	if err := b.take(from, amt); err != nil {
		return err
	}
	b.bal[string(to)] = b.bal[string(to)].Add(amt...)
	return nil
}
func (b *bank) BurnCoins(_ context.Context, _ string, amt sdk.Coins) error {
	return b.take(modAddr, amt)
}
func (b *bank) SendCoinsFromModuleToAccount(_ context.Context, _ string, to sdk.AccAddress, amt sdk.Coins) error {
	return b.move(modAddr, to, amt)
}
func (b *bank) SendCoinsFromAccountToModule(_ context.Context, from sdk.AccAddress, _ string, amt sdk.Coins) error {
	return b.move(from, modAddr, amt)
}
func (b *bank) BlockedAddr(sdk.AccAddress) bool { return false }

// pool is the community pool.
type pool struct{ b *bank }

var poolAddr = sdk.AccAddress("community pool______")

func (p pool) FundCommunityPool(_ context.Context, amt sdk.Coins, from sdk.AccAddress) error {
	return p.b.move(from, poolAddr, amt)
}

type accounts struct{}

func (accounts) GetModuleAddress(string) sdk.AccAddress { return modAddr }

type fixture struct {
	t    *testing.T
	ctx  context.Context
	k    keeper.Keeper
	srv  types.MsgServer
	bank *bank
}

func acc(i int) sdk.AccAddress { return sdk.AccAddress{19: byte(i + 1)} }

func (f *fixture) usd(i int) math.Int  { return f.bank.GetBalance(f.ctx, acc(i), usd).Amount }
func (f *fixture) kptr(i int) math.Int { return f.bank.GetBalance(f.ctx, acc(i), kptr).Amount }

// setup opens the reserve at $0.001: $500 virtual, 500,000 KPTR in stock. Every
// account has $1,000 and 1,000,000 KPTR it did not buy here.
func setup(t *testing.T, p types.Params) *fixture {
	t.Helper()
	key := storetypes.NewKVStoreKey(types.StoreKey)
	ctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t")).Ctx
	b := &bank{bal: map[string]sdk.Coins{}}
	for i := 0; i < 20; i++ {
		b.bal[string(acc(i))] = sdk.NewCoins(sdk.NewInt64Coin(usd, 1000*unit), sdk.NewInt64Coin(kptr, 1_000_000*unit))
	}
	k := keeper.NewKeeper(moduletestutil.MakeTestEncodingConfig().Codec, runtime.NewKVStoreService(key),
		address.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix()), accounts{}, b, pool{b}, gov)
	require.NoError(t, k.InitGenesis(ctx, *types.DefaultGenesis()))
	f := &fixture{t: t, ctx: ctx, k: k, srv: keeper.NewMsgServerImpl(k), bank: b}
	open := &types.MsgOpen{Authority: gov, QuoteDenom: usd, VirtualQuote: math.NewInt(500 * unit), Stock: math.NewInt(500_000 * unit), Params: p}
	_, err := f.srv.Open(ctx, open)
	require.ErrorIs(t, err, types.ErrOutOfStock)
	require.NoError(t, k.Stock(ctx, acc(19).String(), math.NewInt(500_000*unit)))
	_, err = f.srv.Open(ctx, open)
	require.NoError(t, err)
	_, err = f.srv.Open(ctx, open)
	require.ErrorIs(t, err, types.ErrAlreadyOpen)
	return f
}

func params(perWallet, total int64) types.Params {
	p := types.DefaultParams()
	p.BuysEnabled, p.MaxPerWallet, p.MaxReserve = true, math.NewInt(perWallet*unit), math.NewInt(total*unit)
	return p
}

func (f *fixture) buy(i int, dollars int64) math.Int {
	f.t.Helper()
	out, err := f.k.Buy(f.ctx, acc(i).String(), math.NewInt(dollars*unit), math.ZeroInt())
	require.NoError(f.t, err)
	return out
}

func (f *fixture) price() math.LegacyDec {
	p, err := f.k.CurrentPool(f.ctx)
	require.NoError(f.t, err)
	return p.Price()
}

// check compares the books with the coins and asks whether everyone can leave.
func (f *fixture) check() {
	f.t.Helper()
	p, err := f.k.CurrentPool(f.ctx)
	require.NoError(f.t, err)
	require.NoError(f.t, p.Validate())
	require.Equal(f.t, p.Reserve.String(), f.bank.GetBalance(f.ctx, modAddr, usd).Amount.String())
	gs, err := f.k.ExportGenesis(f.ctx)
	require.NoError(f.t, err)
	require.NoError(f.t, gs.Validate())
}

func TestDollarsAndBurnsMoveThePrice(t *testing.T) {
	f := setup(t, params(100, 500))
	require.Equal(t, "0.001000000000000000", f.price().String())
	p0 := f.price()

	got := f.buy(0, 10)
	require.True(t, got.GT(math.NewInt(9_600*unit)) && got.LT(math.NewInt(9_900*unit)), got.String())
	p1 := f.price()
	require.True(t, p1.GT(p0), "dollars in raise the price")

	f.buy(1, 100)
	p2 := f.price()
	paid, err := f.k.Sell(f.ctx, acc(1).String(), f.kptr(1).SubRaw(1_000_000*unit), math.ZeroInt())
	require.NoError(t, err)
	require.True(t, paid.LT(math.NewInt(100*unit)) && paid.GT(math.NewInt(97*unit)), paid.String())
	p3 := f.price()
	require.True(t, p3.LT(p2), "dollars out lower the price")
	require.True(t, p3.GTE(p1), "the fee stays in the reserve")

	// a buyer burns what they bought
	require.NoError(t, f.k.Burn(f.ctx, acc(0).String(), math.NewInt(5_000*unit)))
	p4 := f.price()
	require.True(t, p4.GT(p3), "a burn raises the price")
	f.check()

	// KPTR burned by the network counts too, as far as the dollars cover it
	require.NoError(t, f.bank.take(acc(5), sdk.NewCoins(sdk.NewInt64Coin(kptr, 1_000*unit))))
	require.True(t, f.price().GT(p4))
	f.check()

	// dollars given for nothing raise it as well
	p5 := f.price()
	require.NoError(t, f.k.TopUp(f.ctx, acc(3).String(), math.NewInt(5*unit)))
	require.True(t, f.price().GT(p5))
	f.check()
}

func TestOnlyBoughtCoinsSellBack(t *testing.T) {
	f := setup(t, params(1, 500))
	f.buy(0, 1)
	// a validator with a million KPTR of rewards gets nothing from the reserve
	_, err := f.k.Sell(f.ctx, acc(2).String(), math.NewInt(unit), math.ZeroInt())
	require.ErrorIs(t, err, types.ErrNotBought)
	// nor does a buyer beyond what they bought
	pos, err := f.k.Positions.Get(f.ctx, acc(0))
	require.NoError(t, err)
	_, err = f.k.Sell(f.ctx, acc(0).String(), pos.Tokens.AddRaw(1), math.ZeroInt())
	require.ErrorIs(t, err, types.ErrNotBought)
}

func TestLimits(t *testing.T) {
	f := setup(t, params(2, 5))
	one := math.NewInt(unit)
	buy := func(i int, pay, min math.Int) error {
		_, err := f.k.Buy(f.ctx, acc(i).String(), pay, min)
		return err
	}
	f.buy(0, 2)
	require.ErrorIs(t, buy(0, one, math.ZeroInt()), types.ErrWalletLimit)
	f.buy(1, 2)
	require.ErrorIs(t, buy(2, one.MulRaw(2), math.ZeroInt()), types.ErrReserveLimit)
	require.ErrorIs(t, buy(2, one, math.NewInt(1_000*unit)), types.ErrSlippage)
	require.ErrorIs(t, buy(2, math.NewInt(10), math.ZeroInt()), types.ErrInvalidAmount)
	require.ErrorIs(t, buy(2, one.Neg(), math.ZeroInt()), types.ErrInvalidAmount)
	require.ErrorIs(t, buy(2, math.Int{}, math.ZeroInt()), types.ErrInvalidAmount)

	// selling half frees half of the limit
	pos, err := f.k.Positions.Get(f.ctx, acc(0))
	require.NoError(t, err)
	_, err = f.k.Sell(f.ctx, acc(0).String(), pos.Tokens.QuoRaw(2), math.ZeroInt())
	require.NoError(t, err)
	f.buy(0, 1)
	f.check()
}

func TestGovernanceCannotTakeTheDollars(t *testing.T) {
	f := setup(t, params(100, 500))
	f.buy(0, 100)
	f.buy(1, 50)
	_, err := f.srv.UpdateParams(f.ctx, &types.MsgUpdateParams{Authority: acc(0).String(), Params: params(1, 1)})
	require.Error(t, err)
	_, err = f.srv.Recall(f.ctx, &types.MsgRecall{Authority: acc(0).String(), Recipient: acc(9).String()})
	require.Error(t, err)
	_, err = f.srv.Recall(f.ctx, &types.MsgRecall{Authority: gov, Recipient: acc(9).String()})
	require.ErrorIs(t, err, types.ErrBuysOn)

	off := params(100, 500)
	off.BuysEnabled = false
	_, err = f.srv.UpdateParams(f.ctx, &types.MsgUpdateParams{Authority: gov, Params: off})
	require.NoError(t, err)
	before := f.usd(9)
	_, err = f.srv.Recall(f.ctx, &types.MsgRecall{Authority: gov, Recipient: acc(9).String()})
	require.NoError(t, err)
	require.Equal(t, before, f.usd(9))
	_, err = f.k.Buy(f.ctx, acc(2).String(), math.NewInt(unit), math.ZeroInt())
	require.ErrorIs(t, err, types.ErrBuysOff)

	// both buyers still leave with their dollars
	for i := 0; i < 2; i++ {
		pos, err := f.k.Positions.Get(f.ctx, acc(i))
		require.NoError(t, err)
		_, err = f.k.Sell(f.ctx, acc(i).String(), pos.Tokens, math.ZeroInt())
		require.NoError(t, err)
	}
	require.True(t, f.usd(0).Add(f.usd(1)).GT(math.NewInt(1995*unit)))
	f.check()
}

// Half of the fee goes to the treasury at once: the trader pays the same, and
// the treasury never gets more than that.
func TestTreasuryShare(t *testing.T) {
	half := params(100, 500)
	half.TreasuryShare = math.LegacyNewDecWithPrec(5, 1)
	a, b := setup(t, params(100, 500)), setup(t, half)
	require.Equal(t, a.buy(0, 100).String(), b.buy(0, 100).String())
	treasury := func(f *fixture) math.Int { return f.bank.GetBalance(f.ctx, poolAddr, usd).Amount }
	require.True(t, treasury(a).IsZero())
	require.Equal(t, "500000", treasury(b).String()) // $100 x 1% / 2
	pos, err := b.k.Positions.Get(b.ctx, acc(0))
	require.NoError(t, err)
	_, err = b.k.Sell(b.ctx, acc(0).String(), pos.Tokens, math.ZeroInt())
	require.NoError(t, err)
	// about $99 comes back out: half a percent of it more, rounded down
	require.True(t, treasury(b).GTE(math.NewInt(995_000)) && treasury(b).LT(math.NewInt(996_000)), treasury(b).String())
	b.check()

	for _, bad := range []string{"-0.1", "1.1"} {
		half.TreasuryShare = math.LegacyMustNewDecFromStr(bad)
		require.Error(t, half.Validate())
	}
	half.TreasuryShare = math.LegacyDec{}
	require.NoError(t, half.Validate())
}

// Random trades, burns and top-ups: the books always match the coins, everyone
// can leave at any moment, and a group of accounts never takes out more than
// all buyers and donors put in.
func TestRandomRunsStaySolvent(t *testing.T) {
	for seed := int64(0); seed < 150; seed++ {
		r := rand.New(rand.NewSource(seed))
		p := params(1000, 100_000)
		if seed%3 == 0 {
			p.Fee = math.LegacyZeroDec()
		}
		// part of the fee, all of it, or a network whose params have no such field yet
		p.TreasuryShare = []math.LegacyDec{{}, math.LegacyNewDecWithPrec(5, 1), math.LegacyOneDec(), math.LegacyZeroDec()}[seed%4]
		p.MinTrade = math.OneInt()
		f := setup(t, p)
		for step := 0; step < 60; step++ {
			i, amt := r.Intn(8), math.NewInt(1+r.Int63n(1+r.Int63n(300*unit)))
			switch r.Intn(6) {
			case 0, 1:
				_, _ = f.k.Buy(f.ctx, acc(i).String(), amt, math.ZeroInt())
			case 2, 3:
				if pos, err := f.k.Positions.Get(f.ctx, acc(i)); err == nil {
					n := math.NewInt(1 + r.Int63n(pos.Tokens.Int64()))
					_, _ = f.k.Sell(f.ctx, acc(i).String(), n, math.ZeroInt())
				}
			case 4:
				_ = f.k.Burn(f.ctx, acc(i).String(), amt.MulRaw(1+r.Int63n(500)))
			case 5:
				if r.Intn(4) == 0 {
					_ = f.k.TopUp(f.ctx, acc(i).String(), amt)
				}
			}
			f.check()
		}
		for i := 0; i < 8; i++ {
			pos, err := f.k.Positions.Get(f.ctx, acc(i))
			if err != nil {
				continue
			}
			if _, err := f.k.Sell(f.ctx, acc(i).String(), pos.Tokens, math.ZeroInt()); err != nil {
				// only a crumb worth less than one base unit may be refused
				require.ErrorIs(t, err, types.ErrInvalidAmount)
				require.True(t, f.price().MulInt(pos.Tokens).LTE(math.LegacyNewDec(3)), "seed %d: %s left", seed, pos.Tokens)
			}
			f.check()
		}
	}
}

// One person with several accounts cannot earn by burning their own coins,
// burning rewards or topping up while other people hold positions.
func TestBurningDoesNotPay(t *testing.T) {
	for seed := int64(0); seed < 300; seed++ {
		r := rand.New(rand.NewSource(seed))
		p := params(1000, 100_000)
		p.Fee = math.LegacyZeroDec() // the best case for the attacker
		f := setup(t, p)
		f.buy(5, 1+r.Int63n(900)) // an honest buyer before
		start := f.usd(0).Add(f.usd(1))
		f.buy(0, 1+r.Int63n(900))
		f.buy(1, 1+r.Int63n(900))
		pos, err := f.k.Positions.Get(f.ctx, acc(0))
		require.NoError(t, err)
		require.NoError(t, f.k.Burn(f.ctx, acc(0).String(), math.NewInt(1+r.Int63n(pos.Tokens.Int64()))))
		if r.Intn(2) == 0 {
			require.NoError(t, f.k.Burn(f.ctx, acc(2).String(), math.NewInt(1+r.Int63n(200_000*unit))))
		}
		for i := 0; i < 2; i++ {
			if pos, err := f.k.Positions.Get(f.ctx, acc(i)); err == nil {
				_, _ = f.k.Sell(f.ctx, acc(i).String(), pos.Tokens, math.ZeroInt())
			}
		}
		require.True(t, f.usd(0).Add(f.usd(1)).LTE(start), "seed %d: %s -> %s", seed, start, f.usd(0).Add(f.usd(1)))
		f.check()
	}
}

func TestQueries(t *testing.T) {
	f := setup(t, params(2, 500))
	q := keeper.NewQueryServerImpl(f.k)
	quote, err := q.QuoteBuy(f.ctx, &types.QueryQuoteBuyRequest{Pay: "1000000"})
	require.NoError(t, err)
	require.Equal(t, quote.Tokens.String(), f.buy(0, 1).String())
	pos, err := q.Position(f.ctx, &types.QueryPositionRequest{Address: acc(0).String()})
	require.NoError(t, err)
	require.Equal(t, "1000000", pos.CanPay.String())
	paid, err := f.k.Sell(f.ctx, acc(0).String(), pos.Position.Tokens, math.ZeroInt())
	require.NoError(t, err)
	require.Equal(t, pos.Worth.String(), paid.String())
	for _, bad := range []string{"", "-1", "0", "x", "9999999999999999999999999999999999999999999999"} {
		_, err := q.QuoteBuy(f.ctx, &types.QueryQuoteBuyRequest{Pay: bad})
		require.Error(t, err)
	}
	_, err = q.State(f.ctx, nil)
	require.NoError(t, err)
}

// The numbers of docs/kptr-reserve.md.
func TestExampleNumbers(t *testing.T) {
	f := setup(t, params(1000, 500))
	for _, step := range []int64{1, 9, 40, 50, 150, 250} {
		first := f.buy(0, step)
		p, _ := f.k.CurrentPool(f.ctx)
		q, _, _, _ := p.Buy(math.NewInt(unit), types.DefaultParams())
		t.Logf("spent $%d: got %s KPTR; reserve $%s price $%s next $1 buys %s KPTR sold %s", step, first.QuoRaw(unit), p.Reserve.QuoRaw(unit), p.Price(), p.Stock.Sub(q.Stock).QuoRaw(unit), p.Sold.QuoRaw(unit))
		if p.Reserve.Equal(math.NewInt(100 * unit)) {
			before := p.Price()
			require.NoError(t, f.k.Burn(f.ctx, acc(0).String(), math.NewInt(10_000*unit)))
			t.Logf("  burned 10,000 bought KPTR: price %s -> %s", before, f.price())
		}
	}
}
