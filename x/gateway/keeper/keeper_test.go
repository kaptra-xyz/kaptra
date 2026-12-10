package keeper_test

import (
	"context"
	"errors"
	"testing"

	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"

	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"

	"github.com/kaptra-xyz/kaptra/x/gateway/keeper"
	"github.com/kaptra-xyz/kaptra/x/gateway/types"
)

const gov = "gov"

type fakeBank struct {
	bal    map[string]sdk.Coins
	supply sdk.Coins
	meta   map[string]banktypes.Metadata
}

var modAddr = sdk.AccAddress("module:gateway______")

func (b *fakeBank) MintCoins(_ context.Context, _ string, amt sdk.Coins) error {
	b.bal[string(modAddr)] = b.bal[string(modAddr)].Add(amt...)
	b.supply = b.supply.Add(amt...)
	return nil
}
func (b *fakeBank) BurnCoins(_ context.Context, _ string, amt sdk.Coins) error {
	left, neg := b.bal[string(modAddr)].SafeSub(amt...)
	if neg {
		return errors.New("burn: insufficient funds")
	}
	b.bal[string(modAddr)] = left
	b.supply = b.supply.Sub(amt...)
	return nil
}
func (b *fakeBank) move(from, to sdk.AccAddress, amt sdk.Coins) error {
	left, neg := b.bal[string(from)].SafeSub(amt...)
	if neg {
		return errors.New("insufficient funds")
	}
	b.bal[string(from)] = left
	b.bal[string(to)] = b.bal[string(to)].Add(amt...)
	return nil
}
func (b *fakeBank) SendCoinsFromModuleToAccount(_ context.Context, _ string, to sdk.AccAddress, amt sdk.Coins) error {
	return b.move(modAddr, to, amt)
}
func (b *fakeBank) SendCoinsFromAccountToModule(_ context.Context, from sdk.AccAddress, _ string, amt sdk.Coins) error {
	return b.move(from, modAddr, amt)
}
func (b *fakeBank) BlockedAddr(a sdk.AccAddress) bool { return a.Equals(modAddr) }
func (b *fakeBank) GetDenomMetaData(_ context.Context, d string) (banktypes.Metadata, bool) {
	m, ok := b.meta[d]
	return m, ok
}
func (b *fakeBank) SetDenomMetaData(_ context.Context, m banktypes.Metadata) { b.meta[m.Base] = m }

var (
	operator = sdk.AccAddress("operator____________")
	stranger = sdk.AccAddress("stranger____________")
	alice    = sdk.AccAddress("alice_______________")
	evmAddr  = "0x1111111111111111111111111111111111111111"
)

func setup(t *testing.T) (sdk.Context, keeper.Keeper, types.MsgServer, *fakeBank) {
	t.Helper()
	sdk.GetConfig().SetBech32PrefixForAccount("cosmos", "cosmospub")
	key := storetypes.NewKVStoreKey(types.StoreKey)
	ctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t")).Ctx
	cdc := moduletestutil.MakeTestEncodingConfig().Codec
	bank := &fakeBank{bal: map[string]sdk.Coins{}, meta: map[string]banktypes.Metadata{}}
	k := keeper.NewKeeper(cdc, runtime.NewKVStoreService(key), addresscodec.NewBech32Codec("cosmos"), bank, gov)
	gs := types.DefaultGenesis()
	gs.Params.Operators = []string{operator.String()}
	if err := k.InitGenesis(ctx, *gs); err != nil {
		t.Fatal(err)
	}
	return ctx, k, keeper.NewMsgServerImpl(k), bank
}

func deposit(src string, amt int64) *types.MsgConfirmDeposit {
	return &types.MsgConfirmDeposit{
		Operator: operator.String(), Chain: "base", SourceTx: src, Recipient: alice.String(),
		Amount: math.NewInt(amt), Reference: "cos_test",
	}
}

func usdc(n int64) sdk.Coins { return sdk.NewCoins(sdk.NewInt64Coin("uusdc", n)) }

func TestDepositMintsOnceAndSetsMetadata(t *testing.T) {
	ctx, k, ms, bank := setup(t)
	if _, ok := bank.meta["uusdc"]; !ok {
		t.Fatal("metadata for uusdc not set at genesis")
	}
	if _, err := ms.ConfirmDeposit(ctx, deposit("0xABC:1", 25_000_000)); err != nil {
		t.Fatal(err)
	}
	if !bank.bal[string(alice)].Equal(usdc(25_000_000)) {
		t.Fatalf("alice has %s", bank.bal[string(alice)])
	}
	// same transfer again, written differently: refused
	if _, err := ms.ConfirmDeposit(ctx, deposit("0xabc:1", 25_000_000)); !errors.Is(err, types.ErrDuplicateDeposit) {
		t.Fatalf("want duplicate, got %v", err)
	}
	d, err := k.Deposits.Get(ctx, collectionsJoin("base", "0xabc:1"))
	if err != nil || !d.Amount.Equal(math.NewInt(25_000_000)) || d.Reference != "cos_test" {
		t.Fatalf("receipt %v %v", d, err)
	}
	s, _ := k.Stats.Get(ctx)
	if !s.Deposited.Equal(math.NewInt(25_000_000)) || s.Deposits != 1 {
		t.Fatalf("stats %v", s)
	}
}

func TestDepositChecks(t *testing.T) {
	ctx, k, ms, _ := setup(t)
	m := deposit("0x1:0", 1)
	m.Operator = stranger.String()
	if _, err := ms.ConfirmDeposit(ctx, m); !errors.Is(err, types.ErrNotOperator) {
		t.Fatalf("stranger: %v", err)
	}
	m = deposit("0x1:0", 1)
	m.Chain = "solana"
	if _, err := ms.ConfirmDeposit(ctx, m); !errors.Is(err, types.ErrUnknownChain) {
		t.Fatalf("chain: %v", err)
	}
	if _, err := ms.ConfirmDeposit(ctx, deposit("0x1:0", 10_000_000_001)); !errors.Is(err, types.ErrDepositTooHigh) {
		t.Fatalf("cap: %v", err)
	}
	if _, err := ms.ConfirmDeposit(ctx, deposit("0x1:0", 0)); !errors.Is(err, types.ErrInvalidAmount) {
		t.Fatalf("zero: %v", err)
	}
	if _, err := ms.ConfirmDeposit(ctx, deposit("bad tx", 1)); !errors.Is(err, types.ErrInvalidSourceTx) {
		t.Fatalf("source tx: %v", err)
	}
	m = deposit("0x1:0", 1)
	m.Recipient = sdk.AccAddress(modAddr).String()
	if _, err := ms.ConfirmDeposit(ctx, m); err == nil {
		t.Fatal("blocked recipient accepted")
	}
	p, _ := k.Params.Get(ctx)
	p.Paused = true
	if _, err := ms.UpdateParams(ctx, &types.MsgUpdateParams{Authority: gov, Params: p}); err != nil {
		t.Fatal(err)
	}
	if _, err := ms.ConfirmDeposit(ctx, deposit("0x1:0", 1)); !errors.Is(err, types.ErrPaused) {
		t.Fatalf("paused: %v", err)
	}
}

func TestWithdrawCompleteRefund(t *testing.T) {
	ctx, k, ms, bank := setup(t)
	if _, err := ms.ConfirmDeposit(ctx, deposit("0xd1:0", 10_000_000)); err != nil {
		t.Fatal(err)
	}
	// the faucet's free test dollars do not let anyone drain the reserve
	bank.bal[string(alice)] = bank.bal[string(alice)].Add(usdc(50_000_000)...)

	w := &types.MsgRequestWithdrawal{Sender: alice.String(), Amount: math.NewInt(4_000_000), Chain: "base", Address: evmAddr}
	r, err := ms.RequestWithdrawal(ctx, w)
	if err != nil || r.Id != 1 {
		t.Fatalf("withdraw: %v %v", r, err)
	}
	if !bank.bal[string(alice)].Equal(usdc(56_000_000)) || !bank.supply.Equal(usdc(6_000_000)) {
		t.Fatalf("after burn: alice %s supply %s", bank.bal[string(alice)], bank.supply)
	}
	big := &types.MsgRequestWithdrawal{Sender: alice.String(), Amount: math.NewInt(6_000_001), Chain: "base", Address: evmAddr}
	if _, err := ms.RequestWithdrawal(ctx, big); !errors.Is(err, types.ErrInvalidAmount) {
		t.Fatalf("over the deposits: %v", err)
	}
	small := &types.MsgRequestWithdrawal{Sender: alice.String(), Amount: math.NewInt(999_999), Chain: "base", Address: evmAddr}
	if _, err := ms.RequestWithdrawal(ctx, small); !errors.Is(err, types.ErrWithdrawalTooLow) {
		t.Fatalf("minimum: %v", err)
	}
	bad := &types.MsgRequestWithdrawal{Sender: alice.String(), Amount: math.NewInt(2_000_000), Chain: "base", Address: "0x12"}
	if _, err := ms.RequestWithdrawal(ctx, bad); !errors.Is(err, types.ErrInvalidAddress) {
		t.Fatalf("address: %v", err)
	}

	r2, err := ms.RequestWithdrawal(ctx, &types.MsgRequestWithdrawal{Sender: alice.String(), Amount: math.NewInt(2_000_000), Chain: "base", Address: evmAddr})
	if err != nil || r2.Id != 2 {
		t.Fatalf("second: %v %v", r2, err)
	}
	if _, err := ms.CompleteWithdrawal(ctx, &types.MsgCompleteWithdrawal{Operator: stranger.String(), Id: 1, DestTx: "0xpaid"}); !errors.Is(err, types.ErrNotOperator) {
		t.Fatalf("stranger complete: %v", err)
	}
	if _, err := ms.CompleteWithdrawal(ctx, &types.MsgCompleteWithdrawal{Operator: operator.String(), Id: 1, DestTx: "0xPAID"}); err != nil {
		t.Fatal(err)
	}
	if _, err := ms.CompleteWithdrawal(ctx, &types.MsgCompleteWithdrawal{Operator: operator.String(), Id: 1, DestTx: "0xpaid"}); !errors.Is(err, types.ErrNotPending) {
		t.Fatalf("twice: %v", err)
	}
	if _, err := ms.RefundWithdrawal(ctx, &types.MsgRefundWithdrawal{Operator: operator.String(), Id: 2, Note: "address rejected"}); err != nil {
		t.Fatal(err)
	}
	if !bank.bal[string(alice)].Equal(usdc(56_000_000)) {
		t.Fatalf("refund: alice %s", bank.bal[string(alice)])
	}
	s, _ := k.Stats.Get(ctx)
	if !s.Withdrawn.Equal(math.NewInt(4_000_000)) || !s.Pending.IsZero() || !s.Outstanding().Equal(math.NewInt(6_000_000)) {
		t.Fatalf("stats %+v", s)
	}
	w1, _ := k.Withdrawals.Get(ctx, 1)
	w2, _ := k.Withdrawals.Get(ctx, 2)
	if w1.Status != types.WITHDRAWAL_STATUS_COMPLETED || w1.DestTx != "0xpaid" || w2.Status != types.WITHDRAWAL_STATUS_REFUNDED {
		t.Fatalf("statuses %v %v", w1, w2)
	}

	q := keeper.NewQueryServerImpl(k)
	list, err := q.Withdrawals(ctx, &types.QueryWithdrawalsRequest{Status: types.WITHDRAWAL_STATUS_REFUNDED})
	if err != nil || len(list.Withdrawals) != 1 || list.Withdrawals[0].Id != 2 {
		t.Fatalf("query %v %v", list, err)
	}
	all, _ := q.Withdrawals(ctx, &types.QueryWithdrawalsRequest{AfterId: 1})
	if len(all.Withdrawals) != 1 {
		t.Fatalf("after_id %v", all)
	}

	// export / import round trip keeps the books and the id sequence
	gs, err := k.ExportGenesis(ctx)
	if err != nil || gs.Validate() != nil || gs.NextWithdrawalId != 3 || len(gs.Withdrawals) != 2 || len(gs.Deposits) != 1 {
		t.Fatalf("export %+v %v", gs, err)
	}
}

func TestUpdateParams(t *testing.T) {
	ctx, k, ms, _ := setup(t)
	p, _ := k.Params.Get(ctx)
	if _, err := ms.UpdateParams(ctx, &types.MsgUpdateParams{Authority: "someone", Params: p}); err == nil {
		t.Fatal("non-gov accepted")
	}
	if _, err := ms.ConfirmDeposit(ctx, deposit("0xd:0", 5)); err != nil {
		t.Fatal(err)
	}
	p.Denom = "uother"
	if _, err := ms.UpdateParams(ctx, &types.MsgUpdateParams{Authority: gov, Params: p}); err == nil {
		t.Fatal("denom changed while dollars are outstanding")
	}
	p.Denom = "uusdc"
	p.Operators = []string{"nonsense"}
	if _, err := ms.UpdateParams(ctx, &types.MsgUpdateParams{Authority: gov, Params: p}); err == nil {
		t.Fatal("bad operator accepted")
	}
}
