package keeper_test

import (
	"context"
	"errors"
	"testing"

	storetypes "cosmossdk.io/store/types"

	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/crypto/keys/ed25519"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"

	"github.com/kaptra-xyz/kaptra/x/permissions/keeper"
	"github.com/kaptra-xyz/kaptra/x/permissions/types"
)

// fakeStaking is an in-memory stand-in for the staking keeper.
type fakeStaking struct {
	vals   []stakingtypes.Validator
	jailed []string
}

func (f *fakeStaking) GetAllValidators(context.Context) ([]stakingtypes.Validator, error) {
	return f.vals, nil
}

func (f *fakeStaking) Jail(_ context.Context, cons sdk.ConsAddress) error {
	f.jailed = append(f.jailed, cons.String())
	return nil
}

const (
	gov   = "gov"
	admin = "admin"
)

type fixture struct {
	ctx     sdk.Context
	k       keeper.Keeper
	srv     types.MsgServer
	staking *fakeStaking
}

func setup(t *testing.T) *fixture {
	t.Helper()
	key := storetypes.NewKVStoreKey(types.StoreKey)
	ctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t")).Ctx
	cdc := moduletestutil.MakeTestEncodingConfig().Codec
	prefix := sdk.GetConfig().GetBech32AccountAddrPrefix()
	k := keeper.NewKeeper(cdc, runtime.NewKVStoreService(key), addresscodec.NewBech32Codec(prefix), gov)
	st := &fakeStaking{}
	k.SetStakingKeeper(st)
	if err := k.InitGenesis(ctx, types.GenesisState{Params: types.Params{Admin: admin}}); err != nil {
		t.Fatal(err)
	}
	return &fixture{ctx: ctx, k: k, srv: keeper.NewMsgServerImpl(k), staking: st}
}

func addr(b byte) sdk.AccAddress {
	bz := make([]byte, 20)
	bz[0] = b
	return bz
}

func bonded(a sdk.AccAddress) stakingtypes.Validator {
	return stakingtypes.Validator{OperatorAddress: sdk.ValAddress(a).String(), Status: stakingtypes.Bonded}
}

func (f *fixture) allow(t *testing.T, a sdk.AccAddress) {
	t.Helper()
	if _, err := f.srv.AllowValidator(f.ctx, &types.MsgAllowValidator{Authority: admin, Address: a.String()}); err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) revoke(a sdk.AccAddress) error {
	_, err := f.srv.RevokeValidator(f.ctx, &types.MsgRevokeValidator{Authority: admin, Address: a.String()})
	return err
}

func TestOnlyAdminOrGovernanceEditsAllowlist(t *testing.T) {
	f := setup(t)
	_, err := f.srv.AllowValidator(f.ctx, &types.MsgAllowValidator{Authority: "stranger", Address: addr(1).String()})
	if !errors.Is(err, types.ErrUnauthorized) {
		t.Fatalf("stranger: got %v, want ErrUnauthorized", err)
	}
	for _, who := range []string{admin, gov} {
		a := addr(byte(len(who)))
		if _, err := f.srv.AllowValidator(f.ctx, &types.MsgAllowValidator{Authority: who, Address: a.String()}); err != nil {
			t.Fatalf("%s: %v", who, err)
		}
	}
	// the admin can not replace itself: params belong to governance only
	_, err = f.srv.UpdateParams(f.ctx, &types.MsgUpdateParams{Authority: admin, Params: types.Params{Admin: admin}})
	if !errors.Is(err, types.ErrUnauthorized) {
		t.Fatalf("admin updating params: got %v, want ErrUnauthorized", err)
	}
}

func TestHookRejectsUnlistedOperator(t *testing.T) {
	f := setup(t)
	f.allow(t, addr(1))
	if err := f.k.Hooks().AfterValidatorCreated(f.ctx, sdk.ValAddress(addr(1))); err != nil {
		t.Fatalf("listed operator rejected: %v", err)
	}
	if err := f.k.Hooks().AfterValidatorCreated(f.ctx, sdk.ValAddress(addr(2))); !errors.Is(err, types.ErrNotAllowed) {
		t.Fatalf("unlisted operator: got %v, want ErrNotAllowed", err)
	}
}

// The allowlist can hold addresses without a validator, so counting list
// entries is not enough: the last *active* validator must stay.
func TestRevokeKeepsOneActiveValidator(t *testing.T) {
	f := setup(t)
	a, b, idle := addr(1), addr(2), addr(3)
	f.allow(t, a)
	f.allow(t, b)
	f.allow(t, idle) // listed, but never created a validator
	f.staking.vals = []stakingtypes.Validator{bonded(a), bonded(b)}

	if err := f.revoke(a); err != nil {
		t.Fatalf("revoking one of two active validators: %v", err)
	}
	// a is still bonded until the end of the block but no longer counts
	if err := f.revoke(b); !errors.Is(err, types.ErrLastValidator) {
		t.Fatalf("revoking the last active validator: got %v, want ErrLastValidator", err)
	}
	if err := f.revoke(idle); err != nil {
		t.Fatalf("revoking an address without a validator: %v", err)
	}
}

func TestRevokeIgnoresJailedAndUnbondedValidators(t *testing.T) {
	f := setup(t)
	a, b, c := addr(1), addr(2), addr(3)
	f.allow(t, a)
	f.allow(t, b)
	f.allow(t, c)
	jailed := bonded(b)
	jailed.Jailed = true
	unbonded := bonded(c)
	unbonded.Status = stakingtypes.Unbonded
	f.staking.vals = []stakingtypes.Validator{bonded(a), jailed, unbonded}

	if err := f.revoke(a); !errors.Is(err, types.ErrLastValidator) {
		t.Fatalf("got %v, want ErrLastValidator: the other validators do not produce blocks", err)
	}
	if err := f.revoke(b); err != nil {
		t.Fatalf("revoking a jailed validator: %v", err)
	}
}

func withConsKey(t *testing.T, a sdk.AccAddress) stakingtypes.Validator {
	t.Helper()
	v, err := stakingtypes.NewValidator(sdk.ValAddress(a).String(), ed25519.GenPrivKey().PubKey(), stakingtypes.Description{})
	if err != nil {
		t.Fatal(err)
	}
	v.Status = stakingtypes.Bonded
	return v
}

func TestEndBlockerJailsOnlyUnlistedValidators(t *testing.T) {
	f := setup(t)
	a, b, c := addr(1), addr(2), addr(3)
	f.allow(t, a)
	listed, unlisted, alreadyJailed := withConsKey(t, a), withConsKey(t, b), withConsKey(t, c)
	alreadyJailed.Jailed = true
	f.staking.vals = []stakingtypes.Validator{listed, unlisted, alreadyJailed}

	if err := f.k.EndBlocker(f.ctx); err != nil {
		t.Fatal(err)
	}
	cons, err := unlisted.GetConsAddr()
	if err != nil {
		t.Fatal(err)
	}
	want := sdk.ConsAddress(cons).String()
	if len(f.staking.jailed) != 1 || f.staking.jailed[0] != want {
		t.Fatalf("jailed %v, want only %s", f.staking.jailed, want)
	}
}
