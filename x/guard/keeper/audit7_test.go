package keeper_test

import (
	"testing"
	"time"

	storetypes "cosmossdk.io/store/types"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/guard/keeper"
	"github.com/kaptra-xyz/kaptra/x/guard/types"
)

// v18-market-guard-fixes: findings of the validator's review (2026-12-22).

const day = 24 * time.Hour

func must[T any](t *testing.T) func(T, error) T {
	return func(v T, err error) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
}

func end(t *testing.T, ctx sdk.Context, k keeper.Keeper, after time.Duration) {
	t.Helper()
	if err := k.EndBlock(ctx.WithBlockTime(ctx.BlockTime().Add(after))); err != nil {
		t.Fatal(err)
	}
}

// The owner asks for something harmless, the second key looks at it, a thief
// with the main key puts another change in its place: the confirmation does
// not apply it.
func TestConfirmationHoldsForOneChange(t *testing.T) {
	ctx, k, ms, qs, _ := setup(t)
	protect(t, ctx, ms)
	must[*types.MsgSetGuardResponse](t)(ms.SetGuard(ctx, &types.MsgSetGuard{Owner: alice.String(), TransferDelay: 1800, Confirmer: phone.String()}))
	seen := must[*types.QueryConfirmingResponse](t)(qs.Confirming(ctx, &types.QueryConfirmingRequest{Confirmer: phone.String()})).Changes[0]
	must[*types.MsgCancelResponse](t)(ms.Cancel(ctx, &types.MsgCancel{Signer: alice.String(), Owner: alice.String()}))
	must[*types.MsgRemoveGuardResponse](t)(ms.RemoveGuard(ctx, &types.MsgRemoveGuard{Owner: alice.String()}))
	for _, id := range []uint64{0, seen.Id} {
		if _, err := ms.Confirm(ctx, &types.MsgConfirm{Confirmer: phone.String(), Owner: alice.String(), ChangeId: id}); err == nil {
			t.Fatalf("confirmed with change id %d", id)
		}
	}
	if !k.IsGuarded(ctx, alice) {
		t.Fatal("the second key confirmed a change it never saw")
	}
	now := must[*types.QueryAccountResponse](t)(qs.Account(ctx, &types.QueryAccountRequest{Address: alice.String()})).Change
	must[*types.MsgConfirmResponse](t)(ms.Confirm(ctx, &types.MsgConfirm{Confirmer: phone.String(), Owner: alice.String(), ChangeId: now.Id}))
	if k.IsGuarded(ctx, alice) {
		t.Fatal("not applied by its own id")
	}
}

// A change stored before the upgrade has no id; the handler gives it one.
func TestNumberChanges(t *testing.T) {
	ctx, k, ms, _, _ := setup(t)
	protect(t, ctx, ms)
	must[*types.MsgRemoveGuardResponse](t)(ms.RemoveGuard(ctx, &types.MsgRemoveGuard{Owner: alice.String()}))
	c := must[types.PendingChange](t)(k.Changes.Get(ctx, alice))
	c.Id = 0
	if err := k.Changes.Set(ctx, alice, c); err != nil {
		t.Fatal(err)
	}
	if err := k.NumberChanges(ctx); err != nil {
		t.Fatal(err)
	}
	if c = must[types.PendingChange](t)(k.Changes.Get(ctx, alice)); c.Id == 0 {
		t.Fatal("no id")
	}
}

// The second key cancels every ordinary removal, but not the one without it.
func TestSecondKeyCannotFreezeForever(t *testing.T) {
	ctx, k, ms, qs, _ := setup(t)
	must[*types.MsgSetGuardResponse](t)(ms.SetGuard(ctx, &types.MsgSetGuard{Owner: alice.String(), TransferDelay: 900, Confirmer: phone.String(), Guardian: friend.String(), RecoveryDelay: 3600}))
	exit := &types.MsgRemoveGuard{Owner: alice.String(), WithoutSecondKey: true}
	must[*types.MsgRemoveGuardResponse](t)(ms.RemoveGuard(ctx, exit))
	if _, err := ms.RemoveGuard(ctx, exit); err == nil {
		t.Fatal("asked twice")
	}
	for _, who := range []sdk.AccAddress{phone, friend, thief} {
		if _, err := ms.Cancel(ctx, &types.MsgCancel{Signer: who.String(), Owner: alice.String(), Exit: true}); err == nil {
			t.Fatalf("%s stopped it", who)
		}
		if _, err := ms.Cancel(ctx, &types.MsgCancel{Signer: who.String(), Owner: alice.String()}); err == nil {
			t.Fatal("stopped through the ordinary cancel")
		}
	}
	cf := must[*types.QueryConfirmingResponse](t)(qs.Confirming(ctx, &types.QueryConfirmingRequest{Confirmer: phone.String()}))
	if len(cf.Exits) != 1 {
		t.Fatal("the second key does not see it")
	}
	// ordinary changes go on beside it
	must[*types.MsgRemoveGuardResponse](t)(ms.RemoveGuard(ctx, &types.MsgRemoveGuard{Owner: alice.String()}))
	must[*types.MsgCancelResponse](t)(ms.Cancel(ctx, &types.MsgCancel{Signer: phone.String(), Owner: alice.String()}))

	gs := must[*types.GenesisState](t)(k.ExportGenesis(ctx))
	ctx2, k2, _, _, _ := setup(t)
	if err := k2.InitGenesis(ctx2, *gs); err != nil {
		t.Fatal(err)
	}
	end(t, ctx, k, 30*day-time.Second)
	if !k.IsGuarded(ctx, alice) {
		t.Fatal("too early")
	}
	end(t, ctx, k, 30*day)
	end(t, ctx2, k2, 30*day)
	if k.IsGuarded(ctx, alice) || k2.IsGuarded(ctx2, alice) {
		t.Fatal("still guarded after 30 days")
	}
}

// The owner stops a removal a thief asked for with the main key; a new key
// ends it too.
func TestOwnerStopsExit(t *testing.T) {
	ctx, k, ms, _, _ := setup(t)
	protect(t, ctx, ms)
	exit := &types.MsgRemoveGuard{Owner: alice.String(), WithoutSecondKey: true}
	must[*types.MsgRemoveGuardResponse](t)(ms.RemoveGuard(ctx, exit))
	must[*types.MsgCancelResponse](t)(ms.Cancel(ctx, &types.MsgCancel{Signer: alice.String(), Owner: alice.String(), Exit: true}))
	end(t, ctx, k, 31*day)
	if !k.IsGuarded(ctx, alice) {
		t.Fatal("removed after the cancel")
	}
	// without a second key or guardian there is nothing to go around
	must[*types.MsgSetGuardResponse](t)(ms.SetGuard(ctx, &types.MsgSetGuard{Owner: shop.String(), TransferDelay: 60}))
	if _, err := ms.RemoveGuard(ctx, &types.MsgRemoveGuard{Owner: shop.String(), WithoutSecondKey: true}); err == nil {
		t.Fatal("exit from a plain guard")
	}
}

// A flood of tiny transfers does not hold back somebody's change.
func TestTransferFloodDoesNotHoldChanges(t *testing.T) {
	ctx, k, ms, _, bank := setup(t)
	must[*types.MsgSetGuardResponse](t)(ms.SetGuard(ctx, &types.MsgSetGuard{Owner: alice.String(), TransferDelay: 60}))
	gas := ctx.GasMeter().GasConsumed()
	for i := byte(0); i < 7; i++ {
		e := sdk.AccAddress(append([]byte("evil_______________"), i))
		bank.bal[string(e)] = kptr(1000)
		must[*types.MsgSetGuardResponse](t)(ms.SetGuard(ctx, &types.MsgSetGuard{Owner: e.String(), TransferDelay: 60}))
		for j := 0; j < 100; j++ {
			must[*types.MsgScheduleSendResponse](t)(ms.ScheduleSend(ctx, &types.MsgScheduleSend{Owner: e.String(), To: e.String(), Amount: kptr(1)}))
		}
	}
	if used := ctx.GasMeter().GasConsumed() - gas; used < 700*types.ReleaseGas {
		t.Fatalf("the flood paid %d gas", used)
	}
	must[*types.MsgRemoveGuardResponse](t)(ms.RemoveGuard(ctx, &types.MsgRemoveGuard{Owner: alice.String()}))
	end(t, ctx, k, time.Minute)
	if k.IsGuarded(ctx, alice) {
		t.Fatal("the change waits behind other people's transfers")
	}
}

func TestFeeGasPerBlock(t *testing.T) {
	ctx, k, ms, _, _ := setup(t)
	protect(t, ctx, ms)
	ctx = ctx.WithBlockHeight(5).WithGasMeter(storetypes.NewInfiniteGasMeter())
	for i, c := range []struct {
		h   int64
		gas uint64
		ok  bool
	}{{5, 600_000, true}, {5, 400_000, true}, {5, 1, false}, {6, 1_000_001, false}, {6, 1_000_000, true}, {7, ^uint64(0), false}} {
		if err := k.UseFeeGas(ctx.WithBlockHeight(c.h), alice, c.gas); (err == nil) != c.ok {
			t.Fatalf("%d: %v", i, err)
		}
	}
}
