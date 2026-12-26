package keeper_test

import (
	"context"
	"fmt"
	"testing"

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

	"github.com/kaptra-xyz/kaptra/x/tokenfactory/keeper"
	"github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
)

// ---------------------------------------------------------------- mocks

type mockAccounts struct{ codec address.Codec }

func (mockAccounts) GetModuleAddress(name string) sdk.AccAddress {
	return authtypes.NewModuleAddress(name)
}
func (mockAccounts) GetModuleAccount(_ context.Context, name string) sdk.ModuleAccountI {
	return authtypes.NewEmptyModuleAccount(name)
}
func (m mockAccounts) AddressCodec() address.Codec { return m.codec }

type mockBank struct {
	balances map[string]math.Int // addr|denom
	supply   map[string]math.Int
	meta     map[string]banktypes.Metadata
}

func newMockBank() *mockBank {
	return &mockBank{balances: map[string]math.Int{}, supply: map[string]math.Int{}, meta: map[string]banktypes.Metadata{}}
}

func (b *mockBank) bal(addr sdk.AccAddress, denom string) math.Int {
	if v, ok := b.balances[string(addr)+"|"+denom]; ok {
		return v
	}
	return math.ZeroInt()
}

func (b *mockBank) move(from, to sdk.AccAddress, amt sdk.Coins) error {
	for _, c := range amt {
		if b.bal(from, c.Denom).LT(c.Amount) {
			return fmt.Errorf("insufficient funds: %s", c)
		}
	}
	for _, c := range amt {
		b.balances[string(from)+"|"+c.Denom] = b.bal(from, c.Denom).Sub(c.Amount)
		b.balances[string(to)+"|"+c.Denom] = b.bal(to, c.Denom).Add(c.Amount)
	}
	return nil
}

func (b *mockBank) GetSupply(_ context.Context, denom string) sdk.Coin {
	s, ok := b.supply[denom]
	if !ok {
		s = math.ZeroInt()
	}
	return sdk.NewCoin(denom, s)
}
func (b *mockBank) GetDenomMetaData(_ context.Context, denom string) (banktypes.Metadata, bool) {
	m, ok := b.meta[denom]
	return m, ok
}
func (b *mockBank) SetDenomMetaData(_ context.Context, m banktypes.Metadata) { b.meta[m.Base] = m }
func (b *mockBank) MintCoins(_ context.Context, module string, amt sdk.Coins) error {
	if amt.AmountOf("ukptr").IsPositive() {
		return fmt.Errorf("native mint refused")
	}
	addr := authtypes.NewModuleAddress(module)
	for _, c := range amt {
		b.balances[string(addr)+"|"+c.Denom] = b.bal(addr, c.Denom).Add(c.Amount)
		b.supply[c.Denom] = b.GetSupply(nil, c.Denom).Amount.Add(c.Amount)
	}
	return nil
}
func (b *mockBank) BurnCoins(_ context.Context, module string, amt sdk.Coins) error {
	addr := authtypes.NewModuleAddress(module)
	for _, c := range amt {
		if b.bal(addr, c.Denom).LT(c.Amount) {
			return fmt.Errorf("insufficient funds to burn")
		}
		b.balances[string(addr)+"|"+c.Denom] = b.bal(addr, c.Denom).Sub(c.Amount)
		b.supply[c.Denom] = b.GetSupply(nil, c.Denom).Amount.Sub(c.Amount)
	}
	return nil
}
func (b *mockBank) SendCoinsFromModuleToAccount(_ context.Context, m string, to sdk.AccAddress, amt sdk.Coins) error {
	return b.move(authtypes.NewModuleAddress(m), to, amt)
}
func (b *mockBank) SendCoinsFromAccountToModule(_ context.Context, from sdk.AccAddress, m string, amt sdk.Coins) error {
	return b.move(from, authtypes.NewModuleAddress(m), amt)
}
func (b *mockBank) SendCoinsFromModuleToModule(_ context.Context, from, to string, amt sdk.Coins) error {
	return b.move(authtypes.NewModuleAddress(from), authtypes.NewModuleAddress(to), amt)
}

// ---------------------------------------------------------------- fixture

type fixture struct {
	ctx   sdk.Context
	k     keeper.Keeper
	msg   types.MsgServer
	query types.QueryServer
	bank  *mockBank
	alice string
	bob   string
	gov   string
}

func setup(t *testing.T) fixture {
	t.Helper()
	key := storetypes.NewKVStoreKey(types.StoreKey)
	tctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t"))
	ctx := tctx.Ctx.WithBlockHeight(10)
	enc := moduletestutil.MakeTestEncodingConfig()
	ac := addresscodec.NewBech32Codec("kptr")
	bank := newMockBank()
	gov, _ := ac.BytesToString(authtypes.NewModuleAddress("gov"))
	k := keeper.NewKeeper(enc.Codec, runtime.NewKVStoreService(key), ac, mockAccounts{ac}, bank, authtypes.FeeCollectorName, gov)
	require.NoError(t, k.InitGenesis(ctx, *types.DefaultGenesis()))

	alice, _ := ac.BytesToString(sdk.AccAddress("alice_______________"))
	bob, _ := ac.BytesToString(sdk.AccAddress("bob_________________"))
	bank.balances["alice_______________|ukptr"] = math.NewInt(1_000_000_000)
	bank.supply["ukptr"] = math.NewInt(1_000_000_000)
	return fixture{ctx: ctx, k: k, msg: keeper.NewMsgServerImpl(k), query: keeper.NewQueryServerImpl(k), bank: bank, alice: alice, bob: bob, gov: gov}
}

func (f fixture) create(t *testing.T, sub, symbol string, initial, max int64, fixed bool) string {
	t.Helper()
	resp, err := f.msg.CreateDenom(f.ctx, &types.MsgCreateDenom{
		Sender: f.alice, Subdenom: sub, Name: "Test " + symbol, Symbol: symbol, Decimals: 6,
		InitialSupply: math.NewInt(initial), MaxSupply: math.NewInt(max), FixedSupply: fixed,
	})
	require.NoError(t, err)
	return resp.NewTokenDenom
}

// ---------------------------------------------------------------- tests

func TestCreateChargesFeeAndMints(t *testing.T) {
	f := setup(t)
	denom := f.create(t, "coffee", "COFFEE", 5_000_000, 0, false)
	require.Equal(t, "factory/"+f.alice+"/coffee", denom)

	alice := sdk.AccAddress("alice_______________")
	// 100 KPTR fee, burned entirely by default
	require.Equal(t, int64(900_000_000), f.bank.bal(alice, "ukptr").Int64())
	require.Equal(t, int64(900_000_000), f.bank.supply["ukptr"].Int64())
	require.Equal(t, int64(5_000_000), f.bank.bal(alice, denom).Int64())

	md := f.bank.meta[denom]
	require.Equal(t, "COFFEE", md.Symbol)
	require.Equal(t, "coffee", md.Display)
	require.Equal(t, uint32(6), md.DenomUnits[1].Exponent)
	require.NoError(t, md.Validate())

	resp, err := f.query.Token(f.ctx, &types.QueryTokenRequest{Denom: "coffee"}) // by symbol, any case
	require.NoError(t, err)
	require.Equal(t, denom, resp.Token.Info.Denom)
	require.Equal(t, uint32(6), resp.Token.Decimals)
	require.False(t, resp.Token.SupplyLocked)
}

func TestFeeSplit(t *testing.T) {
	f := setup(t)
	p := types.DefaultParams()
	p.FeeBurnRatio = math.LegacyNewDecWithPrec(25, 2)
	_, err := f.msg.UpdateParams(f.ctx, &types.MsgUpdateParams{Authority: f.gov, Params: p})
	require.NoError(t, err)
	_, err = f.msg.UpdateParams(f.ctx, &types.MsgUpdateParams{Authority: f.alice, Params: p})
	require.ErrorIs(t, err, types.ErrInvalidAuthority)

	f.create(t, "tea", "TEA", 1, 0, false)
	require.Equal(t, int64(75_000_000), f.bank.bal(authtypes.NewModuleAddress(authtypes.FeeCollectorName), "ukptr").Int64())
	require.Equal(t, int64(975_000_000), f.bank.supply["ukptr"].Int64())
}

func TestCreateWithoutFeeFails(t *testing.T) {
	f := setup(t)
	_, err := f.msg.CreateDenom(f.ctx, &types.MsgCreateDenom{
		Sender: f.bob, Subdenom: "poor", Name: "Poor", Symbol: "POOR",
		InitialSupply: math.NewInt(1), MaxSupply: math.ZeroInt(),
	})
	require.ErrorContains(t, err, "creation fee")
}

func TestValidation(t *testing.T) {
	f := setup(t)
	base := types.MsgCreateDenom{Sender: f.alice, Subdenom: "good", Name: "Good", Symbol: "GOOD",
		InitialSupply: math.NewInt(10), MaxSupply: math.ZeroInt()}
	cases := map[string]func(m *types.MsgCreateDenom){
		"short subdenom":   func(m *types.MsgCreateDenom) { m.Subdenom = "ab" },
		"slash subdenom":   func(m *types.MsgCreateDenom) { m.Subdenom = "a/b/c" },
		"lowercase symbol": func(m *types.MsgCreateDenom) { m.Symbol = "good" },
		"reserved KPTR":    func(m *types.MsgCreateDenom) { m.Symbol = "KPTR" },
		"reserved USDC":    func(m *types.MsgCreateDenom) { m.Symbol = "USDC" },
		"no name":          func(m *types.MsgCreateDenom) { m.Name = "" },
		"bad uri":          func(m *types.MsgCreateDenom) { m.Uri = "javascript:alert(1)" },
		"decimals 19":      func(m *types.MsgCreateDenom) { m.Decimals = 19 },
		"initial > max":    func(m *types.MsgCreateDenom) { m.MaxSupply = math.NewInt(5) },
		"fixed zero":       func(m *types.MsgCreateDenom) { m.FixedSupply = true; m.InitialSupply = math.ZeroInt() },
	}
	for name, mut := range cases {
		m := base
		mut(&m)
		_, err := f.msg.CreateDenom(f.ctx, &m)
		require.Error(t, err, name)
	}
	// nothing was charged for the failed attempts (the handler fails before the fee)
	require.Equal(t, int64(1_000_000_000), f.bank.bal(sdk.AccAddress("alice_______________"), "ukptr").Int64())
}

func TestDuplicates(t *testing.T) {
	f := setup(t)
	f.create(t, "one", "ONE", 1, 0, false)
	_, err := f.msg.CreateDenom(f.ctx, &types.MsgCreateDenom{Sender: f.alice, Subdenom: "one", Name: "x", Symbol: "OTHER",
		InitialSupply: math.ZeroInt(), MaxSupply: math.ZeroInt()})
	require.Error(t, err)
	_, err = f.msg.CreateDenom(f.ctx, &types.MsgCreateDenom{Sender: f.alice, Subdenom: "two", Name: "x", Symbol: "ONE",
		InitialSupply: math.ZeroInt(), MaxSupply: math.ZeroInt()})
	require.ErrorIs(t, err, types.ErrSymbolTaken)
}

func TestMintRespectsAdminAndMaxSupply(t *testing.T) {
	f := setup(t)
	denom := f.create(t, "capped", "CAP", 100, 150, false)

	_, err := f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.bob, Amount: sdk.NewInt64Coin(denom, 1)})
	require.ErrorIs(t, err, types.ErrUnauthorized)

	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.alice, Amount: sdk.NewInt64Coin(denom, 50), MintToAddress: f.bob})
	require.NoError(t, err)
	require.Equal(t, int64(50), f.bank.bal(sdk.AccAddress("bob_________________"), denom).Int64())

	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.alice, Amount: sdk.NewInt64Coin(denom, 1)})
	require.ErrorIs(t, err, types.ErrMaxSupply)

	// admin can not mint KPTR or someone else's token
	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.alice, Amount: sdk.NewInt64Coin("ukptr", 1)})
	require.ErrorIs(t, err, types.ErrDenomNotFound)
}

func TestFixedSupplyAndFreeze(t *testing.T) {
	f := setup(t)
	fixed := f.create(t, "fixed", "FIX", 1000, 0, true)
	_, err := f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.alice, Amount: sdk.NewInt64Coin(fixed, 1)})
	require.ErrorIs(t, err, types.ErrMintingDisabled)
	tok, err := f.query.Token(f.ctx, &types.QueryTokenRequest{Denom: fixed})
	require.NoError(t, err)
	require.True(t, tok.Token.SupplyLocked)
	require.Equal(t, int64(1000), tok.Token.Info.MaxSupply.Int64())

	open := f.create(t, "open", "OPEN", 10, 0, false)
	_, err = f.msg.DisableMinting(f.ctx, &types.MsgDisableMinting{Sender: f.bob, Denom: open})
	require.ErrorIs(t, err, types.ErrUnauthorized)
	_, err = f.msg.DisableMinting(f.ctx, &types.MsgDisableMinting{Sender: f.alice, Denom: open})
	require.NoError(t, err)
	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.alice, Amount: sdk.NewInt64Coin(open, 1)})
	require.ErrorIs(t, err, types.ErrMintingDisabled)
}

func TestSetMaxSupply(t *testing.T) {
	f := setup(t)
	denom := f.create(t, "dollar", "DLR", 100, 0, false)
	set := func(who string, max int64) error {
		_, err := f.msg.SetMaxSupply(f.ctx, &types.MsgSetMaxSupply{Sender: who, Denom: denom, MaxSupply: math.NewInt(max)})
		return err
	}
	require.ErrorIs(t, set(f.bob, 500), types.ErrUnauthorized)
	require.ErrorIs(t, set(f.alice, 0), types.ErrInvalidAmount)
	require.ErrorIs(t, set(f.alice, 99), types.ErrMaxSupply)
	require.NoError(t, set(f.alice, 150))
	require.ErrorIs(t, set(f.alice, 151), types.ErrMaxSupply)
	require.NoError(t, set(f.alice, 120))

	_, err := f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.alice, Amount: sdk.NewInt64Coin(denom, 21)})
	require.ErrorIs(t, err, types.ErrMaxSupply)
	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.alice, Amount: sdk.NewInt64Coin(denom, 20)})
	require.NoError(t, err)
	tok, err := f.query.Token(f.ctx, &types.QueryTokenRequest{Denom: denom})
	require.NoError(t, err)
	require.Equal(t, int64(120), tok.Token.Info.MaxSupply.Int64())
}

func TestChangeAndRenounceAdmin(t *testing.T) {
	f := setup(t)
	denom := f.create(t, "handover", "HAND", 10, 0, false)
	_, err := f.msg.ChangeAdmin(f.ctx, &types.MsgChangeAdmin{Sender: f.alice, Denom: denom, NewAdmin: f.bob})
	require.NoError(t, err)
	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.alice, Amount: sdk.NewInt64Coin(denom, 1)})
	require.ErrorIs(t, err, types.ErrUnauthorized)
	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.bob, Amount: sdk.NewInt64Coin(denom, 1)})
	require.NoError(t, err)

	_, err = f.msg.ChangeAdmin(f.ctx, &types.MsgChangeAdmin{Sender: f.bob, Denom: denom, NewAdmin: ""})
	require.NoError(t, err)
	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.bob, Amount: sdk.NewInt64Coin(denom, 1)})
	require.ErrorIs(t, err, types.ErrUnauthorized)
	_, err = f.msg.SetMetadata(f.ctx, &types.MsgSetMetadata{Sender: f.bob, Denom: denom, Name: "x", Symbol: "HAND"})
	require.ErrorIs(t, err, types.ErrUnauthorized)

	tok, err := f.query.Token(f.ctx, &types.QueryTokenRequest{Denom: denom})
	require.NoError(t, err)
	require.True(t, tok.Token.AdminRenounced)
	require.True(t, tok.Token.SupplyLocked)
}

func TestSetMetadataKeepsDecimalsAndFreesSymbol(t *testing.T) {
	f := setup(t)
	denom := f.create(t, "meta", "OLD", 10, 0, false)
	_, err := f.msg.SetMetadata(f.ctx, &types.MsgSetMetadata{Sender: f.alice, Denom: denom, Name: "New name", Symbol: "NEW", Uri: "https://example.org/logo.png"})
	require.NoError(t, err)
	md := f.bank.meta[denom]
	require.Equal(t, "NEW", md.Symbol)
	require.Equal(t, "new", md.Display)
	require.Equal(t, uint32(6), md.DenomUnits[1].Exponent)
	f.create(t, "again", "OLD", 1, 0, false) // OLD is free again
	_, err = f.msg.SetMetadata(f.ctx, &types.MsgSetMetadata{Sender: f.alice, Denom: denom, Name: "x", Symbol: "OLD"})
	require.ErrorIs(t, err, types.ErrSymbolTaken)
}

func TestBurnByHolder(t *testing.T) {
	f := setup(t)
	denom := f.create(t, "burnable", "BRN", 100, 0, true)
	_, err := f.msg.Burn(f.ctx, &types.MsgBurn{Sender: f.alice, Amount: sdk.NewInt64Coin(denom, 40)})
	require.NoError(t, err)
	require.Equal(t, int64(60), f.bank.supply[denom].Int64())
	_, err = f.msg.Burn(f.ctx, &types.MsgBurn{Sender: f.bob, Amount: sdk.NewInt64Coin(denom, 1)})
	require.Error(t, err)
	// KPTR can not be burned through the factory
	_, err = f.msg.Burn(f.ctx, &types.MsgBurn{Sender: f.alice, Amount: sdk.NewInt64Coin("ukptr", 1)})
	require.ErrorIs(t, err, types.ErrDenomNotFound)
}

func TestListingAndGenesisRoundTrip(t *testing.T) {
	f := setup(t)
	a := f.create(t, "first", "AAA", 1, 0, false)
	b := f.create(t, "second", "BBB", 1, 0, true)

	resp, err := f.query.Tokens(f.ctx, &types.QueryTokensRequest{})
	require.NoError(t, err)
	require.Equal(t, uint64(2), resp.Total)
	require.Equal(t, b, resp.Tokens[0].Info.Denom) // newest first
	require.Equal(t, a, resp.Tokens[1].Info.Denom)

	byCreator, err := f.query.Tokens(f.ctx, &types.QueryTokensRequest{Creator: f.alice, Limit: 1})
	require.NoError(t, err)
	require.Equal(t, uint64(2), byCreator.Total)
	require.Len(t, byCreator.Tokens, 1)

	gs, err := f.k.ExportGenesis(f.ctx)
	require.NoError(t, err)
	require.NoError(t, gs.Validate())
	require.Len(t, gs.Denoms, 2)

	g := setup(t)
	g.bank.meta = f.bank.meta
	require.NoError(t, g.k.InitGenesis(g.ctx, *gs))
	tok, err := g.query.Token(g.ctx, &types.QueryTokenRequest{Denom: "BBB"})
	require.NoError(t, err)
	require.True(t, tok.Token.Info.MintingDisabled)
}

func TestCreateLockedToken(t *testing.T) {
	f := setup(t)
	to := authtypes.NewModuleAddress("launchpad")
	denom, err := f.k.CreateLockedToken(f.ctx, f.bob, "moon", "Moon", "MOON", "", "", 6, math.NewInt(1_000), to)
	require.NoError(t, err)
	require.Equal(t, int64(1_000), f.bank.bal(to, denom).Int64())
	tok, err := f.query.Token(f.ctx, &types.QueryTokenRequest{Denom: "MOON"})
	require.NoError(t, err)
	require.True(t, tok.Token.SupplyLocked)
	require.True(t, tok.Token.AdminRenounced)
	require.True(t, tok.Token.Info.MintingDisabled)
	// bob paid no KPTR (he has none) and can not mint
	_, err = f.msg.Mint(f.ctx, &types.MsgMint{Sender: f.bob, Amount: sdk.NewInt64Coin(denom, 1)})
	require.ErrorIs(t, err, types.ErrUnauthorized)
	_, err = f.k.CreateLockedToken(f.ctx, f.bob, "moon2", "Moon", "MOON", "", "", 6, math.NewInt(1), to)
	require.ErrorIs(t, err, types.ErrSymbolTaken)
	_, err = f.k.CreateLockedToken(f.ctx, f.bob, "usdc", "Fake", "USDC", "", "", 6, math.NewInt(1), to)
	require.ErrorIs(t, err, types.ErrSymbolReserved)
}
