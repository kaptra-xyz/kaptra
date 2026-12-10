package keeper_test

import (
	"context"
	"errors"
	"testing"

	storetypes "cosmossdk.io/store/types"

	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"

	"github.com/kaptra-xyz/kaptra/x/payments/keeper"
	"github.com/kaptra-xyz/kaptra/x/payments/types"
)

const gov = "gov"

type fakeBank struct{ bal map[string]sdk.Coins }

func (b *fakeBank) SendCoins(_ context.Context, from, to sdk.AccAddress, amt sdk.Coins) error {
	have := b.bal[string(from)]
	left, neg := have.SafeSub(amt...)
	if neg {
		return errors.New("insufficient funds")
	}
	b.bal[string(from)] = left
	b.bal[string(to)] = b.bal[string(to)].Add(amt...)
	return nil
}
func (b *fakeBank) BlockedAddr(sdk.AccAddress) bool { return false }

type fakeDistr struct {
	bank *fakeBank
	pool sdk.Coins
}

func (d *fakeDistr) FundCommunityPool(ctx context.Context, amt sdk.Coins, from sdk.AccAddress) error {
	if err := d.bank.SendCoins(ctx, from, sdk.AccAddress("pool"), amt); err != nil {
		return err
	}
	d.pool = d.pool.Add(amt...)
	return nil
}

// fakeAgents allows agent "a" to spend for owner "o" up to budget.
type fakeAgents struct {
	owner, agent sdk.AccAddress
	budget       sdk.Coins
}

func (f *fakeAgents) Spend(_ context.Context, owner, agent, _ string, amt sdk.Coins) (sdk.AccAddress, error) {
	if owner != f.owner.String() || agent != f.agent.String() {
		return nil, errors.New("no grant")
	}
	left, neg := f.budget.SafeSub(amt...)
	if neg {
		return nil, errors.New("over budget")
	}
	f.budget = left
	return f.owner, nil
}

var (
	payer    = sdk.AccAddress("payer_______________")
	merchant = sdk.AccAddress("merchant____________")
	owner    = sdk.AccAddress("owner_______________")
	agentKey = sdk.AccAddress("agent_______________")
)

func setup(t *testing.T) (sdk.Context, keeper.Keeper, types.MsgServer, *fakeBank, *fakeDistr, *fakeAgents) {
	t.Helper()
	sdk.GetConfig().SetBech32PrefixForAccount("cosmos", "cosmospub")
	key := storetypes.NewKVStoreKey(types.StoreKey)
	ctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t")).Ctx
	cdc := moduletestutil.MakeTestEncodingConfig().Codec
	bank := &fakeBank{bal: map[string]sdk.Coins{
		string(payer): sdk.NewCoins(sdk.NewInt64Coin("ukptr", 1_000_000)),
		string(owner): sdk.NewCoins(sdk.NewInt64Coin("ukptr", 1_000_000)),
	}}
	distr := &fakeDistr{bank: bank}
	agents := &fakeAgents{owner: owner, agent: agentKey, budget: sdk.NewCoins(sdk.NewInt64Coin("ukptr", 15_000))}
	k := keeper.NewKeeper(cdc, runtime.NewKVStoreService(key), addresscodec.NewBech32Codec("cosmos"), bank, distr, agents, gov)
	if err := k.Params.Set(ctx, types.DefaultParams()); err != nil {
		t.Fatal(err)
	}
	return ctx, k, keeper.NewMsgServerImpl(k), bank, distr, agents
}

func coins(n int64) sdk.Coins { return sdk.NewCoins(sdk.NewInt64Coin("ukptr", n)) }

func TestPayInvoiceSplitsFeeAndRefusesReplay(t *testing.T) {
	ctx, k, srv, bank, distr, _ := setup(t)
	msg := &types.MsgPayInvoice{Payer: payer.String(), Merchant: merchant.String(), InvoiceId: "inv-1", Amount: coins(10_000)}
	res, err := srv.PayInvoice(ctx, msg)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Fee.Equal(coins(100)) || !distr.pool.Equal(coins(100)) {
		t.Fatalf("fee %s pool %s, want 100ukptr", res.Fee, distr.pool)
	}
	if got := bank.bal[string(merchant)]; !got.Equal(coins(9_900)) {
		t.Fatalf("merchant got %s", got)
	}
	if got := bank.bal[string(payer)]; !got.Equal(coins(990_000)) {
		t.Fatalf("payer has %s", got)
	}
	if _, err := srv.PayInvoice(ctx, msg); !errors.Is(err, types.ErrAlreadyPaid) {
		t.Fatalf("second payment: %v", err)
	}
	st, _ := keeper.NewQueryServerImpl(k).MerchantStats(ctx, &types.QueryMerchantStatsRequest{Merchant: merchant.String()})
	if st.Stats.Payments != 1 || !st.Stats.Received.Equal(coins(9_900)) || !st.Stats.Fees.Equal(coins(100)) {
		t.Fatalf("stats %+v", st.Stats)
	}
	p, err := keeper.NewQueryServerImpl(k).Payment(ctx, &types.QueryPaymentRequest{Merchant: merchant.String(), InvoiceId: "inv-1"})
	if err != nil || p.Payment.Payer != payer.String() {
		t.Fatalf("receipt %+v %v", p, err)
	}
}

func TestTinyPaymentHasNoFee(t *testing.T) {
	ctx, _, srv, bank, _, _ := setup(t)
	if _, err := srv.PayInvoice(ctx, &types.MsgPayInvoice{Payer: payer.String(), Merchant: merchant.String(), InvoiceId: "x", Amount: coins(99)}); err != nil {
		t.Fatal(err)
	}
	if got := bank.bal[string(merchant)]; !got.Equal(coins(99)) {
		t.Fatalf("merchant got %s", got)
	}
}

func TestExpiryIDAndSelfPayment(t *testing.T) {
	ctx, _, srv, _, _, _ := setup(t)
	ctx = ctx.WithBlockTime(ctx.BlockTime().Add(1e9 * 100))
	base := types.MsgPayInvoice{Payer: payer.String(), Merchant: merchant.String(), InvoiceId: "a", Amount: coins(10)}

	m := base
	m.ValidUntil = ctx.BlockTime().Unix() - 1
	if _, err := srv.PayInvoice(ctx, &m); !errors.Is(err, types.ErrInvoiceExpired) {
		t.Fatalf("expired: %v", err)
	}
	m = base
	m.InvoiceId = "has space"
	if _, err := srv.PayInvoice(ctx, &m); !errors.Is(err, types.ErrInvalidInvoiceID) {
		t.Fatalf("bad id: %v", err)
	}
	m = base
	m.Amount = sdk.Coins{}
	if _, err := srv.PayInvoice(ctx, &m); !errors.Is(err, types.ErrInvalidAmount) {
		t.Fatalf("zero amount: %v", err)
	}
	m = base
	m.Merchant = payer.String()
	if _, err := srv.PayInvoice(ctx, &m); !errors.Is(err, types.ErrSelfPayment) {
		t.Fatalf("self payment: %v", err)
	}
}

func TestAgentPaysFromOwnerWithinBudget(t *testing.T) {
	ctx, _, srv, bank, distr, agents := setup(t)
	pay := func(id string, n int64) error {
		_, err := srv.AgentPayInvoice(ctx, &types.MsgAgentPayInvoice{
			Agent: agentKey.String(), Owner: owner.String(), Merchant: merchant.String(), InvoiceId: id, Amount: coins(n)})
		return err
	}
	if err := pay("1", 10_000); err != nil {
		t.Fatal(err)
	}
	if got := bank.bal[string(owner)]; !got.Equal(coins(990_000)) {
		t.Fatalf("owner has %s", got)
	}
	if !distr.pool.Equal(coins(100)) || !agents.budget.Equal(coins(5_000)) {
		t.Fatalf("pool %s budget %s", distr.pool, agents.budget)
	}
	if err := pay("2", 10_000); err == nil {
		t.Fatal("agent overspent its budget")
	}
}

func TestUpdateParams(t *testing.T) {
	ctx, k, srv, _, _, _ := setup(t)
	if _, err := srv.UpdateParams(ctx, &types.MsgUpdateParams{Authority: "x", Params: types.Params{FeeBps: 50}}); err == nil {
		t.Fatal("stranger changed the fee")
	}
	if _, err := srv.UpdateParams(ctx, &types.MsgUpdateParams{Authority: gov, Params: types.Params{FeeBps: 1001}}); err == nil {
		t.Fatal("fee above 10% accepted")
	}
	if _, err := srv.UpdateParams(ctx, &types.MsgUpdateParams{Authority: gov, Params: types.Params{FeeBps: 50}}); err != nil {
		t.Fatal(err)
	}
	if p, _ := k.Params.Get(ctx); p.FeeBps != 50 {
		t.Fatalf("fee %d", p.FeeBps)
	}
}
