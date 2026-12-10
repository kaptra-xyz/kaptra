package keeper

import (
	"context"
	"fmt"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"

	"github.com/kaptra-xyz/kaptra/x/permissions/types"
)

var _ stakingtypes.StakingHooks = Hooks{}

// Hooks blocks creation of validators whose operator is not allowlisted.
// Because it is a staking hook, it applies to every path that creates a
// validator: plain txs, authz-wrapped txs and genesis transactions.
type Hooks struct{ k Keeper }

// Hooks returns the staking hooks of the permissions module.
func (k Keeper) Hooks() Hooks { return Hooks{k} }

func (h Hooks) AfterValidatorCreated(ctx context.Context, valAddr sdk.ValAddress) error {
	ok, err := h.k.IsAllowed(ctx, valAddr)
	if err != nil {
		return err
	}
	if !ok {
		addr, _ := h.k.addressCodec.BytesToString(valAddr)
		return fmt.Errorf("%w: %s", types.ErrNotAllowed, addr)
	}
	return nil
}

func (Hooks) BeforeValidatorModified(context.Context, sdk.ValAddress) error { return nil }
func (Hooks) AfterValidatorRemoved(context.Context, sdk.ConsAddress, sdk.ValAddress) error {
	return nil
}
func (Hooks) AfterValidatorBonded(context.Context, sdk.ConsAddress, sdk.ValAddress) error { return nil }
func (Hooks) AfterValidatorBeginUnbonding(context.Context, sdk.ConsAddress, sdk.ValAddress) error {
	return nil
}
func (Hooks) BeforeDelegationCreated(context.Context, sdk.AccAddress, sdk.ValAddress) error {
	return nil
}
func (Hooks) BeforeDelegationSharesModified(context.Context, sdk.AccAddress, sdk.ValAddress) error {
	return nil
}
func (Hooks) BeforeDelegationRemoved(context.Context, sdk.AccAddress, sdk.ValAddress) error {
	return nil
}
func (Hooks) AfterDelegationModified(context.Context, sdk.AccAddress, sdk.ValAddress) error {
	return nil
}
func (Hooks) BeforeValidatorSlashed(context.Context, sdk.ValAddress, math.LegacyDec) error {
	return nil
}
func (Hooks) AfterUnbondingInitiated(context.Context, uint64) error { return nil }
