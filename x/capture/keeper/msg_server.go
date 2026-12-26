package keeper

import (
	"context"
	"fmt"

	"github.com/kaptra-xyz/kaptra/x/capture/types"
)

type msgServer struct{ Keeper }

func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func (m msgServer) Capture(ctx context.Context, msg *types.MsgCapture) (*types.MsgCaptureResponse, error) {
	id, err := m.Keeper.Capture(ctx, msg)
	if err != nil {
		return nil, err
	}
	return &types.MsgCaptureResponse{Id: id}, nil
}

func (m msgServer) Sign(ctx context.Context, msg *types.MsgSign) (*types.MsgSignResponse, error) {
	done, err := m.Keeper.Sign(ctx, msg)
	if err != nil {
		return nil, err
	}
	return &types.MsgSignResponse{Complete: done}, nil
}

func (m msgServer) Decline(ctx context.Context, msg *types.MsgDecline) (*types.MsgDeclineResponse, error) {
	return &types.MsgDeclineResponse{}, m.Keeper.Decline(ctx, msg)
}

func (m msgServer) Cancel(ctx context.Context, msg *types.MsgCancel) (*types.MsgCancelResponse, error) {
	return &types.MsgCancelResponse{}, m.Keeper.Cancel(ctx, msg)
}

func (m msgServer) Forward(ctx context.Context, msg *types.MsgForward) (*types.MsgForwardResponse, error) {
	return &types.MsgForwardResponse{}, m.Keeper.Forward(ctx, msg)
}

func (m msgServer) Revoke(ctx context.Context, msg *types.MsgRevoke) (*types.MsgRevokeResponse, error) {
	return &types.MsgRevokeResponse{}, m.Keeper.Revoke(ctx, msg)
}

func (m msgServer) UpdateParams(ctx context.Context, msg *types.MsgUpdateParams) (*types.MsgUpdateParamsResponse, error) {
	if msg.Authority != m.authority {
		return nil, fmt.Errorf("invalid authority: expected %s, got %s", m.authority, msg.Authority)
	}
	if err := msg.Params.Validate(); err != nil {
		return nil, err
	}
	if err := m.Params.Set(ctx, msg.Params); err != nil {
		return nil, err
	}
	return &types.MsgUpdateParamsResponse{}, nil
}
