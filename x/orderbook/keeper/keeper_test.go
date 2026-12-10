package keeper_test

import (
	"context"
	"fmt"
	"math/rand"
	"testing"

	"github.com/stretchr/testify/require"

	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"

	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"

	"github.com/kaptra-xyz/kaptra/x/orderbook/keeper"
	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

type fakeBank struct{ bal map[string]sdk.Coins }

func modAddr(name string) sdk.AccAddress { return authtypes.NewModuleAddress(name) }

func (b *fakeBank) send(from, to sdk.AccAddress, amt sdk.Coins) error {
	have := b.bal[from.String()]
	res, neg := have.SafeSub(amt...)
	if neg {
		return fmt.Errorf("insufficient funds: have %s, need %s", have, amt)
	}
	b.bal[from.String()] = res
	b.bal[to.String()] = b.bal[to.String()].Add(amt...)
	return nil
}
func (b *fakeBank) GetBalance(_ context.Context, addr sdk.AccAddress, denom string) sdk.Coin {
	return sdk.NewCoin(denom, b.bal[addr.String()].AmountOf(denom))
}
func (b *fakeBank) HasSupply(_ context.Context, denom string) bool {
	for _, c := range b.bal {
		if c.AmountOf(denom).IsPositive() {
			return true
		}
	}
	return false
}
func (b *fakeBank) SendCoinsFromAccountToModule(_ context.Context, from sdk.AccAddress, mod string, amt sdk.Coins) error {
	return b.send(from, modAddr(mod), amt)
}
func (b *fakeBank) SendCoinsFromModuleToAccount(_ context.Context, mod string, to sdk.AccAddress, amt sdk.Coins) error {
	return b.send(modAddr(mod), to, amt)
}
func (b *fakeBank) SendCoinsFromModuleToModule(_ context.Context, from, to string, amt sdk.Coins) error {
	return b.send(modAddr(from), modAddr(to), amt)
}

type fakeAccounts struct{}

func (fakeAccounts) GetModuleAddress(name string) sdk.AccAddress                 { return modAddr(name) }
func (fakeAccounts) GetModuleAccount(context.Context, string) sdk.ModuleAccountI { return nil }

const (
	kptr = "ukptr"
	usdc = "uusdc"
	tok  = "factory/kptr1creator/apple"
	fees = "fee_collector"
)

func init() { sdk.GetConfig().SetBech32PrefixForAccount("kptr", "kptrpub") }

type suite struct {
	t    *testing.T
	ctx  sdk.Context
	k    keeper.Keeper
	msg  types.MsgServer
	q    types.QueryServer
	bank *fakeBank
	all  []sdk.AccAddress
}

func setup(t *testing.T) *suite {
	key := storetypes.NewKVStoreKey(types.StoreKey)
	tctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t"))
	enc := moduletestutil.MakeTestEncodingConfig()
	bank := &fakeBank{bal: map[string]sdk.Coins{}}
	k := keeper.NewKeeper(enc.Codec, runtime.NewKVStoreService(key), addresscodec.NewBech32Codec("kptr"),
		fakeAccounts{}, bank, fees, authtypes.NewModuleAddress("gov").String())
	gs := types.DefaultGenesis()
	gs.Params.QuoteDenoms = []string{usdc, kptr}
	require.NoError(t, k.InitGenesis(tctx.Ctx, *gs))
	return &suite{t: t, ctx: tctx.Ctx, k: k, msg: keeper.NewMsgServerImpl(k), q: keeper.NewQueryServerImpl(k), bank: bank}
}

func (s *suite) user(name string, coins ...sdk.Coin) sdk.AccAddress {
	a := sdk.AccAddress([]byte(fmt.Sprintf("user-%-14s", name)))
	s.bank.bal[a.String()] = s.bank.bal[a.String()].Add(sdk.NewCoins(coins...)...)
	s.all = append(s.all, a)
	return a
}

func (s *suite) bal(a sdk.AccAddress, d string) math.Int { return s.bank.bal[a.String()].AmountOf(d) }

func (s *suite) total(d string) math.Int {
	t := math.ZeroInt()
	for _, c := range s.bank.bal {
		t = t.Add(c.AmountOf(d))
	}
	return t
}

func dec(s string) math.LegacyDec { return math.LegacyMustNewDecFromStr(s) }

func (s *suite) place(owner sdk.AccAddress, side types.Side, price string, qty int64, tif types.TimeInForce) (*types.MsgPlaceOrderResponse, error) {
	r, err := s.msg.PlaceOrder(s.ctx, &types.MsgPlaceOrder{
		Owner: owner.String(), BaseDenom: kptr, QuoteDenom: usdc, Side: side,
		Price: dec(price), Quantity: math.NewInt(qty), TimeInForce: tif,
	})
	if err == nil {
		require.NoError(s.t, s.k.CheckEscrow(s.ctx))
	}
	return r, err
}

func (s *suite) book() *types.QueryBookResponse {
	b, err := s.q.Book(s.ctx, &types.QueryBookRequest{BaseDenom: kptr, QuoteDenom: usdc})
	require.NoError(s.t, err)
	return b
}

func TestRestAndMatchAtMakerPrice(t *testing.T) {
	s := setup(t)
	alice := s.user("alice", sdk.NewInt64Coin(kptr, 10_000_000))
	bob := s.user("bob", sdk.NewInt64Coin(usdc, 10_000_000))

	// alice sells 2 KPTR at 0.5 USDC and 1 KPTR at 0.6 USDC
	r, err := s.place(alice, types.SIDE_SELL, "0.5", 2_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	require.True(t, r.Resting)
	_, err = s.place(alice, types.SIDE_SELL, "0.6", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	b := s.book()
	require.Len(t, b.Asks, 2)
	require.Equal(t, "0.500000000000000000", b.Asks[0].Price.String())
	require.Equal(t, int64(7_000_000), s.bal(alice, kptr).Int64())

	// bob buys 2.5 KPTR up to 0.6: 2 at 0.5 and 0.5 at 0.6 = 1.3 USDC
	r, err = s.place(bob, types.SIDE_BUY, "0.6", 2_500_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	require.False(t, r.Resting)
	require.Equal(t, int64(2_500_000), r.Filled.Int64())
	require.Equal(t, int64(1_300_000), r.QuoteAmount.Int64())
	fee := int64(2_500) // 0.1% of 2.5 KPTR received
	require.Equal(t, fee, r.Fee.Int64())
	require.Equal(t, int64(2_500_000-fee), s.bal(bob, kptr).Int64())
	require.Equal(t, int64(10_000_000-1_300_000), s.bal(bob, usdc).Int64(), "unused escrow comes back")
	require.Equal(t, int64(1_300_000), s.bal(alice, usdc).Int64())
	require.Equal(t, fee, s.bal(modAddr(fees), kptr).Int64())

	b = s.book()
	require.Len(t, b.Asks, 1)
	require.Equal(t, int64(500_000), b.Asks[0].Quantity.Int64())
	require.Equal(t, "0.600000000000000000", b.Market.LastPrice.String())
	require.Equal(t, uint64(2), b.Market.Trades)
}

func TestPriceTimePriorityAndPartialRest(t *testing.T) {
	s := setup(t)
	a := s.user("a", sdk.NewInt64Coin(usdc, 10_000_000))
	b := s.user("b", sdk.NewInt64Coin(usdc, 10_000_000))
	c := s.user("c", sdk.NewInt64Coin(kptr, 10_000_000))
	_, err := s.place(a, types.SIDE_BUY, "1", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	_, err = s.place(b, types.SIDE_BUY, "1", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	_, err = s.place(b, types.SIDE_BUY, "0.9", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	bk := s.book()
	require.Len(t, bk.Bids, 2)
	require.Equal(t, int64(2_000_000), bk.Bids[0].Quantity.Int64())
	require.Equal(t, uint32(2), bk.Bids[0].Orders)

	// c sells 1.5 at 0.95: fills a (older) fully, b half, nothing at 0.9; the rest
	// is fully filled, so nothing rests.
	r, err := s.place(c, types.SIDE_SELL, "0.95", 1_500_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	require.Equal(t, int64(1_500_000), r.Filled.Int64())
	require.Equal(t, int64(1_000_000), s.bal(a, kptr).Int64())
	require.Equal(t, int64(500_000), s.bal(b, kptr).Int64())

	// c sells 2 more at 0.95: 0.5 fills b at 1, 1.5 rests at 0.95
	r, err = s.place(c, types.SIDE_SELL, "0.95", 2_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	require.True(t, r.Resting)
	require.Equal(t, int64(500_000), r.Filled.Int64())
	bk = s.book()
	require.Len(t, bk.Asks, 1)
	require.Equal(t, int64(1_500_000), bk.Asks[0].Quantity.Int64())
	require.Len(t, bk.Bids, 1)
	require.Equal(t, "0.900000000000000000", bk.Bids[0].Price.String())
}

func TestIOCPostOnlyCancelAndSelfTrade(t *testing.T) {
	s := setup(t)
	mm := s.user("mm", sdk.NewInt64Coin(kptr, 10_000_000), sdk.NewInt64Coin(usdc, 10_000_000))
	tr := s.user("tr", sdk.NewInt64Coin(usdc, 10_000_000))

	_, err := s.place(mm, types.SIDE_SELL, "2", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	// post-only that would cross is refused and nothing moves
	_, err = s.place(tr, types.SIDE_BUY, "2", 1_000_000, types.TIME_IN_FORCE_POST_ONLY)
	require.ErrorIs(t, err, types.ErrWouldTrade)
	require.Equal(t, int64(10_000_000), s.bal(tr, usdc).Int64())

	// IOC buys what it can and returns the rest
	r, err := s.place(tr, types.SIDE_BUY, "2.5", 3_000_000, types.TIME_IN_FORCE_IOC)
	require.NoError(t, err)
	require.False(t, r.Resting)
	require.Equal(t, int64(1_000_000), r.Filled.Int64())
	require.Equal(t, int64(8_000_000), s.bal(tr, usdc).Int64())
	require.Empty(t, s.book().Asks)

	// self-trade: mm's own buy removes mm's older sell instead of trading
	_, err = s.place(mm, types.SIDE_SELL, "3", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	r, err = s.place(mm, types.SIDE_BUY, "3", 1_000_000, types.TIME_IN_FORCE_GTC)
	require.NoError(t, err)
	require.True(t, r.Resting)
	require.True(t, r.Filled.IsZero())
	bk := s.book()
	require.Empty(t, bk.Asks)
	require.Len(t, bk.Bids, 1)

	// cancel returns the escrow; other people's orders can not be cancelled
	_, err = s.msg.CancelOrders(s.ctx, &types.MsgCancelOrders{Owner: tr.String(), OrderIds: []uint64{r.OrderId}})
	require.ErrorIs(t, err, types.ErrNotOwner)
	c, err := s.msg.CancelOrders(s.ctx, &types.MsgCancelOrders{Owner: mm.String(), All: true})
	require.NoError(t, err)
	require.Equal(t, []uint64{r.OrderId}, c.Cancelled)
	require.Equal(t, int64(10_000_000+2_000_000), s.bal(mm, usdc).Int64())
	require.Empty(t, s.book().Bids)
}

func TestMarketRules(t *testing.T) {
	s := setup(t)
	u := s.user("u", sdk.NewInt64Coin(usdc, 10_000_000), sdk.NewInt64Coin(kptr, 10_000_000))
	s.user("tokenholder", sdk.NewInt64Coin(tok, 1)) // the token exists
	// USDC/KPTR is the wrong way round: USDC is the stronger quote
	_, err := s.msg.PlaceOrder(s.ctx, &types.MsgPlaceOrder{Owner: u.String(), BaseDenom: usdc, QuoteDenom: kptr,
		Side: types.SIDE_BUY, Price: dec("1"), Quantity: math.NewInt(1_000_000)})
	require.ErrorIs(t, err, types.ErrInvalidMarket)
	// a token can be quoted in KPTR
	_, err = s.msg.PlaceOrder(s.ctx, &types.MsgPlaceOrder{Owner: u.String(), BaseDenom: tok, QuoteDenom: kptr,
		Side: types.SIDE_BUY, Price: dec("0.001"), Quantity: math.NewInt(100_000_000)})
	require.NoError(t, err)
	// too small
	_, err = s.place(u, types.SIDE_BUY, "1", 100, types.TIME_IN_FORCE_GTC)
	require.ErrorIs(t, err, types.ErrBelowNotional)
	ms, err := s.q.Markets(s.ctx, &types.QueryMarketsRequest{})
	require.NoError(t, err)
	require.Len(t, ms.Markets, 1)
	require.Equal(t, "0.001000000000000000", ms.Markets[0].BestBid)
}

// TestRandomConservation places and cancels random orders and checks that no
// coin is created or lost and the escrow always matches the book.
func TestRandomConservation(t *testing.T) {
	s := setup(t)
	rng := rand.New(rand.NewSource(7))
	var users []sdk.AccAddress
	for i := 0; i < 6; i++ {
		users = append(users, s.user(fmt.Sprint("r", i), sdk.NewInt64Coin(kptr, 1_000_000_000), sdk.NewInt64Coin(usdc, 1_000_000_000)))
	}
	totK, totU := s.total(kptr), s.total(usdc)
	for i := 0; i < 1500; i++ {
		u := users[rng.Intn(len(users))]
		if rng.Intn(6) == 0 {
			_, err := s.msg.CancelOrders(s.ctx, &types.MsgCancelOrders{Owner: u.String(), All: true})
			require.NoError(t, err)
			continue
		}
		side := types.SIDE_BUY
		if rng.Intn(2) == 0 {
			side = types.SIDE_SELL
		}
		price := fmt.Sprintf("%d.%03d", rng.Intn(2), rng.Intn(1000))
		qty := int64(rng.Intn(50_000_000) + 1)
		tif := types.TimeInForce(rng.Intn(3))
		_, _ = s.place(u, side, price, qty, tif)
		require.True(t, totK.Equal(s.total(kptr)), "KPTR conserved at step %d", i)
		require.True(t, totU.Equal(s.total(usdc)), "USDC conserved at step %d", i)
	}
	bk := s.book()
	require.Greater(t, bk.Market.Trades, uint64(100), "the random run must actually trade")
	if len(bk.Bids) > 0 && len(bk.Asks) > 0 {
		require.True(t, bk.Bids[0].Price.LT(bk.Asks[0].Price), "book is never crossed")
	}
	gs, err := s.k.ExportGenesis(s.ctx)
	require.NoError(t, err)
	require.NoError(t, gs.Validate())
}

// An order on a coin nobody holds must not create a market (a free, permanent
// record walked every block).
func TestNoMarketForMissingCoin(t *testing.T) {
	s := setup(t)
	buyer := s.user("ghostbuyer", sdk.NewInt64Coin(kptr, 100_000_000))
	_, err := s.k.PlaceOrder(s.ctx, buyer, "factory/kptr1nobody/ghost", kptr, types.SIDE_BUY,
		math.LegacyMustNewDecFromStr("1"), math.NewInt(10_000_000), types.TIME_IN_FORCE_GTC)
	require.ErrorIs(t, err, types.ErrInvalidMarket)
}
