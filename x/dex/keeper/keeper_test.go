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

	"github.com/kaptra-xyz/kaptra/x/dex/keeper"
	"github.com/kaptra-xyz/kaptra/x/dex/types"
)

// fakeBank is a minimal in-memory bank.
type fakeBank struct {
	bal    map[string]sdk.Coins
	supply sdk.Coins
}

func newFakeBank() *fakeBank { return &fakeBank{bal: map[string]sdk.Coins{}} }

func modAddr(name string) sdk.AccAddress { return authtypes.NewModuleAddress(name) }

func (b *fakeBank) fund(addr sdk.AccAddress, coins sdk.Coins) {
	b.bal[addr.String()] = b.bal[addr.String()].Add(coins...)
	b.supply = b.supply.Add(coins...)
}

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
func (b *fakeBank) GetSupply(_ context.Context, denom string) sdk.Coin {
	return sdk.NewCoin(denom, b.supply.AmountOf(denom))
}
func (b *fakeBank) SendCoinsFromAccountToModule(_ context.Context, from sdk.AccAddress, mod string, amt sdk.Coins) error {
	return b.send(from, modAddr(mod), amt)
}
func (b *fakeBank) SendCoinsFromModuleToAccount(_ context.Context, mod string, to sdk.AccAddress, amt sdk.Coins) error {
	return b.send(modAddr(mod), to, amt)
}
func (b *fakeBank) BurnCoins(_ context.Context, mod string, amt sdk.Coins) error {
	if err := b.send(modAddr(mod), modAddr("burned"), amt); err != nil {
		return err
	}
	b.bal[modAddr("burned").String()] = nil
	b.supply = b.supply.Sub(amt...)
	return nil
}

type fakeAccounts struct{}

func (fakeAccounts) GetModuleAddress(name string) sdk.AccAddress { return modAddr(name) }
func (fakeAccounts) GetModuleAccount(context.Context, string) sdk.ModuleAccountI {
	return nil
}

const (
	kptr  = "ukptr"
	tokA  = "factory/kptr1creator/apple"
	tokB  = "factory/kptr1creator/berry"
	usdc  = "ibc/USDC"
	kptr1 = 1_000_000
)

func init() {
	cfg := sdk.GetConfig()
	cfg.SetBech32PrefixForAccount("kptr", "kptrpub")
}

type suite struct {
	t    *testing.T
	ctx  sdk.Context
	k    keeper.Keeper
	msg  types.MsgServer
	bank *fakeBank
}

func setup(t *testing.T) *suite {
	key := storetypes.NewKVStoreKey(types.StoreKey)
	tctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t"))
	enc := moduletestutil.MakeTestEncodingConfig()
	bank := newFakeBank()
	k := keeper.NewKeeper(enc.Codec, runtime.NewKVStoreService(key), addresscodec.NewBech32Codec("kptr"),
		fakeAccounts{}, bank, authtypes.NewModuleAddress("gov").String())
	require.NoError(t, k.InitGenesis(tctx.Ctx, *types.DefaultGenesis()))
	return &suite{t: t, ctx: tctx.Ctx, k: k, msg: keeper.NewMsgServerImpl(k), bank: bank}
}

func (s *suite) user(name string, coins ...sdk.Coin) sdk.AccAddress {
	a := sdk.AccAddress([]byte(fmt.Sprintf("user-%-14s", name)))
	s.bank.fund(a, sdk.NewCoins(coins...))
	return a
}

func (s *suite) bal(a sdk.AccAddress, d string) math.Int { return s.bank.bal[a.String()].AmountOf(d) }

func (s *suite) pool(id uint64) types.Pool {
	p, err := s.k.GetPool(s.ctx, id)
	require.NoError(s.t, err)
	return p
}

func I(n int64) math.Int { return math.NewInt(n) }

func coin(d string, n int64) sdk.Coin { return sdk.NewInt64Coin(d, n) }

func TestCreatePool(t *testing.T) {
	s := setup(t)
	alice := s.user("alice", coin(kptr, 10_000*kptr1), coin(tokA, 1_000_000))
	supplyBefore := s.bank.supply.AmountOf(kptr)

	resp, err := s.msg.CreatePool(s.ctx, &types.MsgCreatePool{
		Creator: alice.String(), DenomA: tokA, AmountA: I(40_000), DenomB: kptr, AmountB: I(1_000 * kptr1),
	})
	require.NoError(t, err)
	require.Equal(t, uint64(1), resp.PoolId)

	p := s.pool(1)
	// denoms are sorted: "factory/..." < "ukptr"
	require.Equal(t, tokA, p.DenomA)
	require.Equal(t, kptr, p.DenomB)
	require.Equal(t, I(40_000), p.ReserveA)
	require.Equal(t, I(1_000*kptr1), p.ReserveB)
	// shares = sqrt(40_000 * 1e9) = 6_324_555, minus 1000 locked
	require.Equal(t, I(6_324_555), p.TotalShares)
	require.Equal(t, I(6_323_555), resp.Shares)

	// 100 KPTR listing fee was burned
	require.Equal(t, supplyBefore.Sub(I(100*kptr1)), s.bank.supply.AmountOf(kptr))
	require.Equal(t, I((10_000-1_000-100)*kptr1), s.bal(alice, kptr))
	require.NoError(t, s.k.CheckReserves(s.ctx))

	// the same pair can not be listed twice, in any order
	_, err = s.msg.CreatePool(s.ctx, &types.MsgCreatePool{
		Creator: alice.String(), DenomA: kptr, AmountA: I(kptr1), DenomB: tokA, AmountB: I(kptr1),
	})
	require.ErrorIs(t, err, types.ErrPoolExists)

	// a pool must have KPTR on one side
	s.bank.fund(alice, sdk.NewCoins(coin(tokB, 1_000_000)))
	_, err = s.msg.CreatePool(s.ctx, &types.MsgCreatePool{
		Creator: alice.String(), DenomA: tokA, AmountA: I(100_000), DenomB: tokB, AmountB: I(100_000),
	})
	require.ErrorIs(t, err, types.ErrNoQuoteDenom)

	// too little liquidity
	_, err = s.msg.CreatePool(s.ctx, &types.MsgCreatePool{
		Creator: alice.String(), DenomA: tokB, AmountA: I(10), DenomB: kptr, AmountB: I(100_000),
	})
	require.ErrorIs(t, err, types.ErrInsufficientLiq)

	// same denom on both sides
	_, err = s.msg.CreatePool(s.ctx, &types.MsgCreatePool{
		Creator: alice.String(), DenomA: kptr, AmountA: I(kptr1), DenomB: kptr, AmountB: I(kptr1),
	})
	require.ErrorIs(t, err, types.ErrInvalidDenom)

	// can not pay the fee: nothing changes
	poor := s.user("poor", coin(tokB, 1_000_000), coin(kptr, 50*kptr1))
	_, err = s.msg.CreatePool(s.ctx, &types.MsgCreatePool{
		Creator: poor.String(), DenomA: tokB, AmountA: I(100_000), DenomB: kptr, AmountB: I(10 * kptr1),
	})
	require.Error(t, err)
}

func TestSwap(t *testing.T) {
	s := setup(t)
	alice := s.user("alice", coin(kptr, 10_000*kptr1), coin(tokA, 10_000_000))
	_, _, err := s.k.CreatePool(s.ctx, alice, tokA, I(1_000_000), kptr, I(1_000_000))
	require.NoError(t, err)

	bob := s.user("bob", coin(kptr, 10_000))
	k0 := s.pool(1).ReserveA.Mul(s.pool(1).ReserveB)

	// out = 1_000_000 * 10_000*0.997 / (1_000_000 + 9_970) = 9871.1... -> 9871
	sim, err := keeper.NewQueryServerImpl(s.k).SimulateSwap(s.ctx, &types.QuerySimulateSwapRequest{DenomIn: kptr, AmountIn: "10000", Routes: []uint64{1}})
	require.NoError(t, err)
	require.Equal(t, I(9871), sim.AmountOut)
	require.Equal(t, tokA, sim.DenomOut)

	// slippage protection
	_, err = s.msg.SwapExactIn(s.ctx, &types.MsgSwapExactIn{
		Sender: bob.String(), DenomIn: kptr, AmountIn: I(10_000), Routes: []uint64{1}, DenomOut: tokA, MinAmountOut: I(9872),
	})
	require.ErrorIs(t, err, types.ErrSlippage)

	// wrong expected denom
	_, err = s.msg.SwapExactIn(s.ctx, &types.MsgSwapExactIn{
		Sender: bob.String(), DenomIn: kptr, AmountIn: I(10_000), Routes: []uint64{1}, DenomOut: kptr, MinAmountOut: I(1),
	})
	require.ErrorIs(t, err, types.ErrInvalidRoute)

	resp, err := s.msg.SwapExactIn(s.ctx, &types.MsgSwapExactIn{
		Sender: bob.String(), DenomIn: kptr, AmountIn: I(10_000), Routes: []uint64{1}, DenomOut: tokA, MinAmountOut: I(9871),
	})
	require.NoError(t, err)
	require.Equal(t, I(9871), resp.AmountOut)
	require.Equal(t, I(9871), s.bal(bob, tokA))
	require.True(t, s.bal(bob, kptr).IsZero())

	p := s.pool(1)
	require.True(t, p.ReserveA.Mul(p.ReserveB).GT(k0), "fee must grow x*y")
	require.NoError(t, s.k.CheckReserves(s.ctx))

	// can not spend what you do not have
	_, err = s.msg.SwapExactIn(s.ctx, &types.MsgSwapExactIn{
		Sender: bob.String(), DenomIn: kptr, AmountIn: I(1), Routes: []uint64{1}, DenomOut: tokA,
	})
	require.Error(t, err)
	require.Equal(t, p, s.pool(1), "failed swap must not touch the pool")
}

func TestMultiHop(t *testing.T) {
	s := setup(t)
	alice := s.user("alice", coin(kptr, 100_000*kptr1), coin(tokA, 10_000_000), coin(tokB, 10_000_000))
	_, _, err := s.k.CreatePool(s.ctx, alice, tokA, I(1_000_000), kptr, I(2_000_000))
	require.NoError(t, err)
	_, _, err = s.k.CreatePool(s.ctx, alice, tokB, I(5_000_000), kptr, I(1_000_000))
	require.NoError(t, err)

	carol := s.user("carol", coin(tokA, 1_000))
	// A -> KPTR in pool 1, KPTR -> B in pool 2
	h1 := types.SwapOut(I(1_000_000), I(2_000_000), I(1_000), math.LegacyNewDecWithPrec(3, 3))
	h2 := types.SwapOut(I(1_000_000), I(5_000_000), h1, math.LegacyNewDecWithPrec(3, 3))
	out, err := s.k.SwapExactIn(s.ctx, carol, tokA, I(1_000), []uint64{1, 2}, tokB, I(1))
	require.NoError(t, err)
	require.Equal(t, h2, out)
	require.Equal(t, h2, s.bal(carol, tokB))
	require.NoError(t, s.k.CheckReserves(s.ctx))

	_, err = s.k.SwapExactIn(s.ctx, carol, tokB, I(10), []uint64{2, 2}, tokB, I(0))
	require.ErrorIs(t, err, types.ErrInvalidRoute)
	_, err = s.k.SwapExactIn(s.ctx, carol, tokB, I(10), []uint64{1}, kptr, I(0))
	require.ErrorIs(t, err, types.ErrInvalidRoute)
	_, err = s.k.SwapExactIn(s.ctx, carol, tokB, I(10), nil, kptr, I(0))
	require.ErrorIs(t, err, types.ErrInvalidRoute)
	_, err = s.k.SwapExactIn(s.ctx, carol, tokB, I(10), []uint64{9}, kptr, I(0))
	require.ErrorIs(t, err, types.ErrPoolNotFound)
}

func TestLiquidity(t *testing.T) {
	s := setup(t)
	alice := s.user("alice", coin(kptr, 10_000*kptr1), coin(tokA, 10_000_000))
	_, _, err := s.k.CreatePool(s.ctx, alice, tokA, I(1_000_000), kptr, I(4_000_000))
	require.NoError(t, err)

	dave := s.user("dave", coin(kptr, 1_000_000), coin(tokA, 1_000_000))
	// at price 1 A = 4 KPTR only 250_000 A fit next to 1_000_000 KPTR
	resp, err := s.msg.AddLiquidity(s.ctx, &types.MsgAddLiquidity{
		Sender: dave.String(), PoolId: 1, MaxAmountA: I(1_000_000), MaxAmountB: I(1_000_000), MinShares: I(1),
	})
	require.NoError(t, err)
	require.Equal(t, I(250_000), resp.AmountA)
	require.Equal(t, I(1_000_000), resp.AmountB)
	require.Equal(t, I(500_000), resp.Shares) // total 2_000_000 * 1/4
	require.Equal(t, I(750_000), s.bal(dave, tokA))

	// slippage on shares
	_, err = s.msg.AddLiquidity(s.ctx, &types.MsgAddLiquidity{
		Sender: dave.String(), PoolId: 1, MaxAmountA: I(1000), MaxAmountB: I(4000), MinShares: I(10_000),
	})
	require.ErrorIs(t, err, types.ErrSlippage)

	// someone trades, dave earns fees
	eve := s.user("eve", coin(kptr, 2_000_000))
	_, err = s.k.SwapExactIn(s.ctx, eve, kptr, I(2_000_000), []uint64{1}, tokA, I(1))
	require.NoError(t, err)
	_, err = s.k.SwapExactIn(s.ctx, eve, tokA, s.bal(eve, tokA), []uint64{1}, kptr, I(1))
	require.NoError(t, err)

	// can not withdraw more than owned
	_, err = s.msg.RemoveLiquidity(s.ctx, &types.MsgRemoveLiquidity{Sender: dave.String(), PoolId: 1, Shares: I(500_001)})
	require.ErrorIs(t, err, types.ErrInsufficientShare)

	q := keeper.NewQueryServerImpl(s.k)
	pos, err := q.Position(s.ctx, &types.QueryPositionRequest{PoolId: 1, Owner: dave.String()})
	require.NoError(t, err)

	rm, err := s.msg.RemoveLiquidity(s.ctx, &types.MsgRemoveLiquidity{
		Sender: dave.String(), PoolId: 1, Shares: I(500_000), MinAmountA: pos.AmountA, MinAmountB: pos.AmountB,
	})
	require.NoError(t, err)
	require.Equal(t, pos.AmountA, rm.AmountA)
	// value at the pool price grew thanks to fees
	p := s.pool(1)
	valueIn := I(250_000).Mul(p.ReserveB).Quo(p.ReserveA).Add(I(1_000_000))
	valueOut := rm.AmountA.Mul(p.ReserveB).Quo(p.ReserveA).Add(rm.AmountB)
	require.True(t, valueOut.GT(valueIn), "LP should earn fees: in %s out %s", valueIn, valueOut)

	// position is gone
	ps, err := q.PositionsByOwner(s.ctx, &types.QueryPositionsByOwnerRequest{Owner: dave.String()})
	require.NoError(t, err)
	require.Empty(t, ps.Positions)
	require.NoError(t, s.k.CheckReserves(s.ctx))

	// the creator can withdraw everything except the locked minimum
	aliceShares, err := s.k.GetShares(s.ctx, alice, 1)
	require.NoError(t, err)
	_, _, err = s.k.RemoveLiquidity(s.ctx, alice, 1, aliceShares, math.Int{}, math.Int{})
	require.NoError(t, err)
	p = s.pool(1)
	require.Equal(t, types.MinimumLiquidity, p.TotalShares)
	require.True(t, p.ReserveA.IsPositive() && p.ReserveB.IsPositive())
	require.NoError(t, s.k.CheckReserves(s.ctx))
}

// TestRandomOps runs random operations and checks the invariants after each:
// the module holds every reserve, x*y never drops on a swap, shares add up,
// and an add+remove round trip never pays out more than was put in.
func TestRandomOps(t *testing.T) {
	s := setup(t)
	r := rand.New(rand.NewSource(42))
	whale := s.user("whale", coin(kptr, 1_000_000*kptr1), coin(tokA, 1_000_000_000_000), coin(tokB, 1_000_000_000_000))
	_, _, err := s.k.CreatePool(s.ctx, whale, tokA, I(3_000_000_000), kptr, I(7_000_000_000))
	require.NoError(t, err)
	_, _, err = s.k.CreatePool(s.ctx, whale, tokB, I(11), kptr, I(1_000_000_000))
	require.NoError(t, err)

	users := make([]sdk.AccAddress, 5)
	for i := range users {
		users[i] = s.user(fmt.Sprintf("u%d", i), coin(kptr, 10_000*kptr1), coin(tokA, 10_000_000_000), coin(tokB, 1_000))
	}
	denoms := []string{tokA, tokB, kptr}
	for i := 0; i < 3000; i++ {
		u := users[r.Intn(len(users))]
		poolID := uint64(1 + r.Intn(2))
		before := s.pool(poolID)
		switch r.Intn(4) {
		case 0, 1: // swap
			p := before
			d := p.DenomA
			if r.Intn(2) == 0 {
				d = p.DenomB
			}
			amt := I(1 + r.Int63n(s.bal(u, d).Int64()/10+1))
			_, err := s.k.SwapExactIn(s.ctx, u, d, amt, []uint64{poolID}, map[bool]string{true: p.DenomB, false: p.DenomA}[d == p.DenomA], I(0))
			if err == nil {
				after := s.pool(poolID)
				require.True(t, after.ReserveA.Mul(after.ReserveB).GTE(before.ReserveA.Mul(before.ReserveB)), "x*y dropped")
			}
		case 2: // add then maybe remove
			a := I(1 + r.Int63n(1_000_000))
			b := I(1 + r.Int63n(1_000_000))
			sh, inA, inB, err := s.k.AddLiquidity(s.ctx, u, poolID, a, b, I(0))
			if err == nil && r.Intn(2) == 0 {
				outA, outB, err := s.k.RemoveLiquidity(s.ctx, u, poolID, sh, math.Int{}, math.Int{})
				require.NoError(t, err)
				require.True(t, outA.LTE(inA) && outB.LTE(inB), "round trip profit: in %s/%s out %s/%s", inA, inB, outA, outB)
			}
		case 3: // remove part
			sh, err := s.k.GetShares(s.ctx, u, poolID)
			require.NoError(t, err)
			if sh.IsPositive() {
				_, _, err := s.k.RemoveLiquidity(s.ctx, u, poolID, I(1+r.Int63n(sh.Int64())), math.Int{}, math.Int{})
				require.NoError(t, err)
			}
		}
		require.NoError(t, s.k.CheckReserves(s.ctx))
		// exact accounting: module balance == sum of reserves
		for _, d := range denoms {
			sum := math.ZeroInt()
			for _, id := range []uint64{1, 2} {
				p := s.pool(id)
				if p.DenomA == d {
					sum = sum.Add(p.ReserveA)
				}
				if p.DenomB == d {
					sum = sum.Add(p.ReserveB)
				}
			}
			require.Equal(t, sum, s.bal(modAddr(types.ModuleName), d))
		}
	}
	gs, err := s.k.ExportGenesis(s.ctx)
	require.NoError(t, err)
	require.NoError(t, gs.Validate(), "shares must add up")
}

func TestGenesisRoundTrip(t *testing.T) {
	s := setup(t)
	alice := s.user("alice", coin(kptr, 10_000*kptr1), coin(tokA, 10_000_000))
	_, _, err := s.k.CreatePool(s.ctx, alice, tokA, I(1_000_000), kptr, I(4_000_000))
	require.NoError(t, err)
	gs, err := s.k.ExportGenesis(s.ctx)
	require.NoError(t, err)
	require.NoError(t, gs.Validate())
	require.Equal(t, uint64(2), gs.NextPoolId)

	s2 := setup(t)
	require.NoError(t, s2.k.InitGenesis(s2.ctx, *gs))
	gs2, err := s2.k.ExportGenesis(s2.ctx)
	require.NoError(t, err)
	require.Equal(t, gs, gs2)

	// broken share accounting is rejected
	gs.Positions[0].Shares = gs.Positions[0].Shares.AddRaw(1)
	require.Error(t, gs.Validate())
}

func TestUpdateParams(t *testing.T) {
	s := setup(t)
	p := types.DefaultParams()
	p.QuoteDenoms = append(p.QuoteDenoms, usdc)
	_, err := s.msg.UpdateParams(s.ctx, &types.MsgUpdateParams{Authority: s.user("x").String(), Params: p})
	require.ErrorIs(t, err, types.ErrUnauthorized)
	_, err = s.msg.UpdateParams(s.ctx, &types.MsgUpdateParams{Authority: s.k.GetAuthority(), Params: p})
	require.NoError(t, err)

	// now a token can be paired with the stablecoin
	alice := s.user("alice", coin(kptr, 1_000*kptr1), coin(tokA, 10_000_000), coin(usdc, 10_000_000))
	_, _, err = s.k.CreatePool(s.ctx, alice, tokA, I(1_000_000), usdc, I(1_000_000))
	require.NoError(t, err)

	bad := types.DefaultParams()
	bad.SwapFee = math.LegacyNewDecWithPrec(2, 1)
	_, err = s.msg.UpdateParams(s.ctx, &types.MsgUpdateParams{Authority: s.k.GetAuthority(), Params: bad})
	require.Error(t, err)
}

func TestCreatePoolFromModule(t *testing.T) {
	s := setup(t)
	lp := modAddr("launchpad")
	s.bank.fund(lp, sdk.NewCoins(coin(tokA, 1_000_000), coin(usdc, 5_000_000)))
	supply := s.bank.supply.AmountOf(kptr)
	// no KPTR side and no listing fee
	id, shares, err := s.k.CreatePoolFromModule(s.ctx, lp, tokA, I(1_000_000), usdc, I(5_000_000))
	require.NoError(t, err)
	require.Equal(t, supply, s.bank.supply.AmountOf(kptr))
	got, err := s.k.GetShares(s.ctx, lp, id)
	require.NoError(t, err)
	require.Equal(t, shares, got)
	require.True(t, s.bal(lp, tokA).IsZero())
	require.NoError(t, s.k.CheckReserves(s.ctx))
	// the pair is still unique for both paths
	_, _, err = s.k.CreatePoolFromModule(s.ctx, lp, usdc, I(1), tokA, I(1))
	require.ErrorIs(t, err, types.ErrPoolExists)
}
