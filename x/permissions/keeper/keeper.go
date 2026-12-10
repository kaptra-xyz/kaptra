package keeper

import (
	"bytes"
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/core/store"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/permissions/types"
)

// Keeper stores the validator allowlist.
type Keeper struct {
	cdc          codec.BinaryCodec
	addressCodec address.Codec
	// authority is the governance module account address.
	authority string

	stakingKeeper types.StakingKeeper

	Schema  collections.Schema
	Params  collections.Item[types.Params]
	Allowed collections.Map[[]byte, string] // operator account address -> note
}

// NewKeeper creates the permissions keeper.
func NewKeeper(cdc codec.BinaryCodec, storeService storetypes.KVStoreService, addressCodec address.Codec, authority string) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc:          cdc,
		addressCodec: addressCodec,
		authority:    authority,
		Params:       collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		Allowed:      collections.NewMap(sb, types.AllowedValidators, "allowed_validators", collections.BytesKey, collections.StringValue),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

// SetStakingKeeper wires the staking keeper (it is created after this keeper
// because staking needs our hooks).
func (k *Keeper) SetStakingKeeper(sk types.StakingKeeper) { k.stakingKeeper = sk }

// GetAuthority returns the governance authority address.
func (k Keeper) GetAuthority() string { return k.authority }

// IsAllowed reports whether the account address may operate a validator.
func (k Keeper) IsAllowed(ctx context.Context, addr []byte) (bool, error) {
	return k.Allowed.Has(ctx, addr)
}

// checkAuthority accepts governance or the configured admin.
func (k Keeper) checkAuthority(ctx context.Context, signer string, allowAdmin bool) error {
	if signer == k.authority {
		return nil
	}
	if allowAdmin {
		p, err := k.Params.Get(ctx)
		if err != nil && !errors.Is(err, collections.ErrNotFound) {
			return err
		}
		if p.Admin != "" && p.Admin == signer {
			return nil
		}
	}
	return fmt.Errorf("%w: %s", types.ErrUnauthorized, signer)
}

// InitGenesis loads the genesis state.
func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	for _, v := range gs.AllowedValidators {
		bz, err := k.addressCodec.StringToBytes(v.Address)
		if err != nil {
			return err
		}
		if err := k.Allowed.Set(ctx, bz, v.Note); err != nil {
			return err
		}
	}
	return nil
}

// ExportGenesis exports the current state.
func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	list, err := k.allowedList(ctx)
	if err != nil {
		return nil, err
	}
	return &types.GenesisState{Params: p, AllowedValidators: list}, nil
}

func (k Keeper) allowedList(ctx context.Context) ([]types.AllowedValidator, error) {
	out := []types.AllowedValidator{}
	err := k.Allowed.Walk(ctx, nil, func(key []byte, note string) (bool, error) {
		addr, err := k.addressCodec.BytesToString(key)
		if err != nil {
			return true, err
		}
		out = append(out, types.AllowedValidator{Address: addr, Note: note})
		return false, nil
	})
	return out, err
}

// hasOtherActiveValidator reports whether addr currently runs an active
// (bonded, not jailed) validator and whether at least one other active
// validator with an allowlisted operator exists. Validators that were revoked
// earlier in the same block are still bonded but are not counted, because the
// EndBlocker is about to jail them.
func (k Keeper) hasOtherActiveValidator(ctx context.Context, addr []byte) (targetActive, otherActive bool, err error) {
	vals, err := k.stakingKeeper.GetAllValidators(ctx)
	if err != nil {
		return false, false, err
	}
	for _, v := range vals {
		if v.IsJailed() || !v.IsBonded() {
			continue
		}
		valAddr, err := sdk.ValAddressFromBech32(v.OperatorAddress)
		if err != nil {
			return false, false, err
		}
		if bytes.Equal(valAddr, addr) {
			targetActive = true
			continue
		}
		ok, err := k.IsAllowed(ctx, valAddr)
		if err != nil {
			return false, false, err
		}
		if ok {
			otherActive = true
		}
	}
	return targetActive, otherActive, nil
}

// EndBlocker jails every active validator whose operator is not on the
// allowlist (e.g. it was revoked, or it unjailed itself after a revoke).
func (k Keeper) EndBlocker(ctx context.Context) error {
	vals, err := k.stakingKeeper.GetAllValidators(ctx)
	if err != nil {
		return err
	}
	for _, v := range vals {
		if v.IsJailed() {
			continue
		}
		valAddr, err := sdk.ValAddressFromBech32(v.OperatorAddress)
		if err != nil {
			return err
		}
		ok, err := k.IsAllowed(ctx, valAddr)
		if err != nil {
			return err
		}
		if ok {
			continue
		}
		consAddr, err := v.GetConsAddr()
		if err != nil {
			return err
		}
		if err := k.stakingKeeper.Jail(ctx, consAddr); err != nil {
			return err
		}
		sdk.UnwrapSDKContext(ctx).Logger().Info("jailed validator that is not on the allowlist", "operator", v.OperatorAddress)
	}
	return nil
}
