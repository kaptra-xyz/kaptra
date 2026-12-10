package keeper

import (
	"context"
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/permissions/types"
)

type msgServer struct{ Keeper }

// NewMsgServerImpl returns the Msg service implementation.
func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func (m msgServer) AllowValidator(ctx context.Context, msg *types.MsgAllowValidator) (*types.MsgAllowValidatorResponse, error) {
	if err := m.checkAuthority(ctx, msg.Authority, true); err != nil {
		return nil, err
	}
	bz, err := m.addressCodec.StringToBytes(msg.Address)
	if err != nil {
		return nil, fmt.Errorf("invalid address: %w", err)
	}
	has, err := m.Allowed.Has(ctx, bz)
	if err != nil {
		return nil, err
	}
	if has {
		return nil, types.ErrAlreadyListed
	}
	if err := m.Allowed.Set(ctx, bz, msg.Note); err != nil {
		return nil, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("validator_allowed",
		sdk.NewAttribute("address", msg.Address), sdk.NewAttribute("note", msg.Note), sdk.NewAttribute("by", msg.Authority)))
	return &types.MsgAllowValidatorResponse{}, nil
}

func (m msgServer) RevokeValidator(ctx context.Context, msg *types.MsgRevokeValidator) (*types.MsgRevokeValidatorResponse, error) {
	if err := m.checkAuthority(ctx, msg.Authority, true); err != nil {
		return nil, err
	}
	bz, err := m.addressCodec.StringToBytes(msg.Address)
	if err != nil {
		return nil, fmt.Errorf("invalid address: %w", err)
	}
	has, err := m.Allowed.Has(ctx, bz)
	if err != nil {
		return nil, err
	}
	if !has {
		return nil, types.ErrNotListed
	}
	list, err := m.allowedList(ctx)
	if err != nil {
		return nil, err
	}
	if len(list) <= 1 {
		return nil, types.ErrLastValidator
	}
	// The allowlist may hold addresses that do not run a validator, so the
	// check above is not enough: revoking the last active validator would
	// leave the chain with an empty validator set and halt it for good.
	targetActive, otherActive, err := m.hasOtherActiveValidator(ctx, bz)
	if err != nil {
		return nil, err
	}
	if targetActive && !otherActive {
		return nil, types.ErrLastValidator
	}
	if err := m.Allowed.Remove(ctx, bz); err != nil {
		return nil, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("validator_revoked",
		sdk.NewAttribute("address", msg.Address), sdk.NewAttribute("by", msg.Authority)))
	return &types.MsgRevokeValidatorResponse{}, nil
}

func (m msgServer) UpdateParams(ctx context.Context, msg *types.MsgUpdateParams) (*types.MsgUpdateParamsResponse, error) {
	if err := m.checkAuthority(ctx, msg.Authority, false); err != nil {
		return nil, err
	}
	if err := msg.Params.Validate(); err != nil {
		return nil, err
	}
	if err := m.Params.Set(ctx, msg.Params); err != nil {
		return nil, err
	}
	return &types.MsgUpdateParamsResponse{}, nil
}
