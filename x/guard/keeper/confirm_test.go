package keeper_test

import (
	"context"
	"errors"
	"testing"
	"time"

	storetypes "cosmossdk.io/store/types"

	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"

	"github.com/kaptra-xyz/kaptra/x/guard/keeper"
	"github.com/kaptra-xyz/kaptra/x/guard/types"
)

type fakeBank struct{ bal map[string]sdk.Coins }

func modAddr(name string) sdk.AccAddress { return authtypes.NewModuleAddress(name) }

func (b *fakeBank) move(from, to sdk.AccAddress, amt sdk.Coins) error {
	left, neg := b.bal[string(from)].SafeSub(amt...)
	if neg {
		return errors.New("insufficient funds")
	}
	b.bal[string(from)] = left
	b.bal[string(to)] = b.bal[string(to)].Add(amt...)
	return nil
}
func (b *fakeBank) SendCoinsFromAccountToModule(_ context.Context, from sdk.AccAddress, m string, amt sdk.Coins) error {
	return b.move(from, modAddr(m), amt)
}
func (b *fakeBank) SendCoinsFromModuleToAccount(_ context.Context, m string, to sdk.AccAddress, amt sdk.Coins) error {
	return b.move(modAddr(m), to, amt)
}
func (b *fakeBank) BlockedAddr(sdk.AccAddress) bool { return false }

type fakeAccounts struct{}

func (fakeAccounts) GetAccount(context.Context, sdk.AccAddress) sdk.AccountI { return nil }
func (fakeAccounts) SetAccount(context.Context, sdk.AccountI)                {}
func (fakeAccounts) GetModuleAddress(name string) sdk.AccAddress             { return modAddr(name) }

var (
	alice  = sdk.AccAddress("alice_______________")
	phone  = sdk.AccAddress("alice_phone_________")
	shop   = sdk.AccAddress("shop________________")
	thief  = sdk.AccAddress("thief_______________")
	friend = sdk.AccAddress("friend______________")
)

func kptr(n int64) sdk.Coins { return sdk.NewCoins(sdk.NewInt64Coin("ukptr", n)) }

func setup(t *testing.T) (sdk.Context, keeper.Keeper, types.MsgServer, types.QueryServer, *fakeBank) {
	t.Helper()
	sdk.GetConfig().SetBech32PrefixForAccount("cosmos", "cosmospub")
	key := storetypes.NewKVStoreKey(types.StoreKey)
	ctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t")).Ctx.WithBlockTime(time.Unix(1_000_000, 0))
	cdc := moduletestutil.MakeTestEncodingConfig().Codec
	bank := &fakeBank{bal: map[string]sdk.Coins{string(alice): kptr(1_000_000)}}
	k := keeper.NewKeeper(cdc, runtime.NewKVStoreService(key), fakeAccounts{}, bank)
	if err := k.InitGenesis(ctx, *types.DefaultGenesis()); err != nil {
		t.Fatal(err)
	}
	return ctx, k, keeper.NewMsgServerImpl(k), keeper.NewQueryServerImpl(k), bank
}

func protect(t *testing.T, ctx sdk.Context, ms types.MsgServer) {
	t.Helper()
	if _, err := ms.SetGuard(ctx, &types.MsgSetGuard{Owner: alice.String(), TransferDelay: 900, Confirmer: phone.String()}); err != nil {
		t.Fatal(err)
	}
}

func send(t *testing.T, ctx sdk.Context, ms types.MsgServer, to sdk.AccAddress, n int64) uint64 {
	t.Helper()
	res, err := ms.ScheduleSend(ctx, &types.MsgScheduleSend{Owner: alice.String(), To: to.String(), Amount: kptr(n)})
	if err != nil {
		t.Fatal(err)
	}
	return res.Id
}

func TestProtectedTransferConfirmedIsFinal(t *testing.T) {
	ctx, k, ms, qs, bank := setup(t)
	protect(t, ctx, ms)
	id := send(t, ctx, ms, shop, 100)

	// the receiver sees it, frozen, and does not have the coins yet
	in, err := qs.Incoming(ctx, &types.QueryIncomingRequest{Address: shop.String()})
	if err != nil || len(in.Transfers) != 1 || !in.Transfers[0].NeedsConfirm {
		t.Fatalf("incoming: %v %+v", err, in)
	}
	if !bank.bal[string(shop)].IsZero() {
		t.Fatal("receiver got coins before confirmation")
	}
	// the second key sees what waits for it
	cf, err := qs.Confirming(ctx, &types.QueryConfirmingRequest{Confirmer: phone.String()})
	if err != nil || len(cf.Transfers) != 1 || len(cf.Guards) != 1 {
		t.Fatalf("confirming: %v %+v", err, cf)
	}
	// only the second key can confirm
	if _, err := ms.Confirm(ctx, &types.MsgConfirm{Confirmer: alice.String(), Owner: alice.String(), TransferId: id}); err == nil {
		t.Fatal("owner key confirmed alone")
	}
	if _, err := ms.Confirm(ctx, &types.MsgConfirm{Confirmer: phone.String(), Owner: alice.String(), TransferId: id}); err != nil {
		t.Fatal(err)
	}
	if !bank.bal[string(shop)].Equal(kptr(100)) {
		t.Fatalf("receiver has %s", bank.bal[string(shop)])
	}
	// final: nobody can cancel or reject it any more, and expiry does nothing
	if _, err := ms.Cancel(ctx, &types.MsgCancel{Signer: alice.String(), Owner: alice.String(), TransferId: id}); err == nil {
		t.Fatal("confirmed transfer cancelled")
	}
	if _, err := ms.Reject(ctx, &types.MsgReject{Receiver: shop.String(), TransferId: id}); err == nil {
		t.Fatal("confirmed transfer rejected")
	}
	if err := k.EndBlock(ctx.WithBlockTime(ctx.BlockTime().Add(time.Hour))); err != nil {
		t.Fatal(err)
	}
	if !bank.bal[string(shop)].Equal(kptr(100)) || !bank.bal[string(alice)].Equal(kptr(999_900)) {
		t.Fatal("balances moved after confirmation")
	}
	in, _ = qs.Incoming(ctx, &types.QueryIncomingRequest{Address: shop.String()})
	if len(in.Transfers) != 0 {
		t.Fatal("confirmed transfer still listed")
	}
}

func TestProtectedTransferExpiresBack(t *testing.T) {
	ctx, k, ms, qs, bank := setup(t)
	protect(t, ctx, ms)
	id := send(t, ctx, ms, shop, 100)
	if err := k.EndBlock(ctx.WithBlockTime(ctx.BlockTime().Add(899 * time.Second))); err != nil {
		t.Fatal(err)
	}
	if _, err := qs.Transfer(ctx, &types.QueryTransferRequest{Id: id}); err != nil {
		t.Fatal("expired too early")
	}
	if err := k.EndBlock(ctx.WithBlockTime(ctx.BlockTime().Add(900 * time.Second))); err != nil {
		t.Fatal(err)
	}
	if !bank.bal[string(alice)].Equal(kptr(1_000_000)) || !bank.bal[string(shop)].IsZero() {
		t.Fatalf("not refunded: alice %s shop %s", bank.bal[string(alice)], bank.bal[string(shop)])
	}
	if _, err := ms.Confirm(ctx, &types.MsgConfirm{Confirmer: phone.String(), Owner: alice.String(), TransferId: id}); err == nil {
		t.Fatal("expired transfer confirmed")
	}
}

func TestReceiverRejectsAndRefuses(t *testing.T) {
	ctx, _, ms, qs, bank := setup(t)
	protect(t, ctx, ms)
	id := send(t, ctx, ms, shop, 100)
	if _, err := ms.Reject(ctx, &types.MsgReject{Receiver: friend.String(), TransferId: id}); err == nil {
		t.Fatal("someone else rejected")
	}
	if _, err := ms.Reject(ctx, &types.MsgReject{Receiver: shop.String(), TransferId: id}); err != nil {
		t.Fatal(err)
	}
	if !bank.bal[string(alice)].Equal(kptr(1_000_000)) {
		t.Fatal("reject did not refund")
	}
	if _, err := ms.SetReceivePolicy(ctx, &types.MsgSetReceivePolicy{Address: shop.String(), RefuseProtected: true}); err != nil {
		t.Fatal(err)
	}
	_, err := ms.ScheduleSend(ctx, &types.MsgScheduleSend{Owner: alice.String(), To: shop.String(), Amount: kptr(5)})
	if !errors.Is(err, types.ErrRefused) {
		t.Fatalf("want refused, got %v", err)
	}
	in, _ := qs.Incoming(ctx, &types.QueryIncomingRequest{Address: shop.String()})
	if !in.RefuseProtected {
		t.Fatal("policy not shown")
	}
	if _, err := ms.SetReceivePolicy(ctx, &types.MsgSetReceivePolicy{Address: shop.String(), RefuseProtected: false}); err != nil {
		t.Fatal(err)
	}
	send(t, ctx, ms, shop, 5)
}

func TestThiefWithMainKeyOnly(t *testing.T) {
	ctx, k, ms, _, bank := setup(t)
	protect(t, ctx, ms)
	// direct sends are refused by the bank restriction
	if _, err := k.SendRestriction(ctx, alice, thief, kptr(1)); err == nil {
		t.Fatal("plain send allowed")
	}
	// a transfer to the thief never pays without the second key
	send(t, ctx, ms, thief, 500_000)
	// removing the guard waits a week, and the second key can stop it
	res, err := ms.RemoveGuard(ctx, &types.MsgRemoveGuard{Owner: alice.String()})
	if err != nil {
		t.Fatal(err)
	}
	if res.ApplyAt != ctx.BlockTime().Unix()+types.UnconfirmedChangeDelay {
		t.Fatalf("remove applies at %d", res.ApplyAt)
	}
	if err := k.EndBlock(ctx.WithBlockTime(ctx.BlockTime().Add(time.Hour))); err != nil {
		t.Fatal(err)
	}
	if !bank.bal[string(thief)].IsZero() || !k.IsGuarded(ctx, alice) {
		t.Fatal("thief got coins or the guard")
	}
	if _, err := ms.Cancel(ctx, &types.MsgCancel{Signer: phone.String(), Owner: alice.String()}); err != nil {
		t.Fatal(err)
	}
	if _, err := ms.Cancel(ctx, &types.MsgCancel{Signer: thief.String(), Owner: alice.String()}); err == nil {
		t.Fatal("stranger cancelled")
	}
}

func TestSecondKeyConfirmsChange(t *testing.T) {
	ctx, k, ms, _, _ := setup(t)
	protect(t, ctx, ms)
	if _, err := ms.RemoveGuard(ctx, &types.MsgRemoveGuard{Owner: alice.String()}); err != nil {
		t.Fatal(err)
	}
	c, err := k.Changes.Get(ctx, alice)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ms.Confirm(ctx, &types.MsgConfirm{Confirmer: phone.String(), Owner: alice.String(), ChangeId: c.Id}); err != nil {
		t.Fatal(err)
	}
	if k.IsGuarded(ctx, alice) {
		t.Fatal("guard still on")
	}
}

func TestGuardValidation(t *testing.T) {
	ctx, _, ms, _, _ := setup(t)
	if _, err := ms.SetGuard(ctx, &types.MsgSetGuard{Owner: alice.String(), TransferDelay: 900, Confirmer: alice.String()}); err == nil {
		t.Fatal("own address as second key")
	}
	protect(t, ctx, ms)
	if _, err := ms.ScheduleSend(ctx, &types.MsgScheduleSend{Owner: alice.String(), To: alice.String(), Amount: kptr(1)}); err == nil {
		t.Fatal("protected transfer to self")
	}
}

func TestPlainGuardUnchanged(t *testing.T) {
	ctx, k, ms, _, bank := setup(t)
	if _, err := ms.SetGuard(ctx, &types.MsgSetGuard{Owner: alice.String(), TransferDelay: 60}); err != nil {
		t.Fatal(err)
	}
	id := send(t, ctx, ms, friend, 10)
	if _, err := ms.Confirm(ctx, &types.MsgConfirm{Confirmer: phone.String(), Owner: alice.String(), TransferId: id}); err == nil {
		t.Fatal("confirm without a second key")
	}
	if err := k.EndBlock(ctx.WithBlockTime(ctx.BlockTime().Add(time.Minute))); err != nil {
		t.Fatal(err)
	}
	if !bank.bal[string(friend)].Equal(kptr(10)) {
		t.Fatal("plain guarded transfer not paid after the delay")
	}
}

func TestGenesisRoundTrip(t *testing.T) {
	ctx, k, ms, _, _ := setup(t)
	protect(t, ctx, ms)
	send(t, ctx, ms, shop, 7)
	if _, err := ms.SetReceivePolicy(ctx, &types.MsgSetReceivePolicy{Address: friend.String(), RefuseProtected: true}); err != nil {
		t.Fatal(err)
	}
	gs, err := k.ExportGenesis(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := gs.Validate(); err != nil {
		t.Fatal(err)
	}
	ctx2, k2, _, qs2, _ := setup(t)
	if err := k2.InitGenesis(ctx2, *gs); err != nil {
		t.Fatal(err)
	}
	in, err := qs2.Incoming(ctx2, &types.QueryIncomingRequest{Address: shop.String()})
	if err != nil || len(in.Transfers) != 1 || !in.Transfers[0].NeedsConfirm {
		t.Fatalf("receiver index lost: %v %+v", err, in)
	}
	cf, _ := qs2.Confirming(ctx2, &types.QueryConfirmingRequest{Confirmer: phone.String()})
	if len(cf.Transfers) != 1 {
		t.Fatal("confirmer index lost")
	}
	in2, _ := qs2.Incoming(ctx2, &types.QueryIncomingRequest{Address: friend.String()})
	if !in2.RefuseProtected {
		t.Fatal("receive policy lost")
	}
	// empty state (the mainnet genesis) round-trips too
	ctx3, k3, _, _, _ := setup(t)
	empty, err := k3.ExportGenesis(ctx3)
	if err != nil || empty.Validate() != nil || len(empty.RefuseProtected) != 0 {
		t.Fatalf("empty genesis: %v %+v", err, empty)
	}
}
