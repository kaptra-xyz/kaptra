package keeper

import (
	"context"
	"fmt"

	"github.com/kaptra-xyz/kaptra/x/gateway/types"
)

type msgServer struct{ Keeper }

func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func (m msgServer) ConfirmDeposit(ctx context.Context, msg *types.MsgConfirmDeposit) (*types.MsgConfirmDepositResponse, error) {
	if err := m.Keeper.ConfirmDeposit(ctx, msg); err != nil {
		return nil, err
	}
	return &types.MsgConfirmDepositResponse{}, nil
}

func (m msgServer) RequestWithdrawal(ctx context.Context, msg *types.MsgRequestWithdrawal) (*types.MsgRequestWithdrawalResponse, error) {
	id, err := m.Keeper.RequestWithdrawal(ctx, msg)
	if err != nil {
		return nil, err
	}
	return &types.MsgRequestWithdrawalResponse{Id: id}, nil
}

func (m msgServer) CompleteWithdrawal(ctx context.Context, msg *types.MsgCompleteWithdrawal) (*types.MsgCompleteWithdrawalResponse, error) {
	if err := m.Keeper.CompleteWithdrawal(ctx, msg); err != nil {
		return nil, err
	}
	return &types.MsgCompleteWithdrawalResponse{}, nil
}

func (m msgServer) RefundWithdrawal(ctx context.Context, msg *types.MsgRefundWithdrawal) (*types.MsgRefundWithdrawalResponse, error) {
	if err := m.Keeper.RefundWithdrawal(ctx, msg); err != nil {
		return nil, err
	}
	return &types.MsgRefundWithdrawalResponse{}, nil
}

func (m msgServer) UpdateParams(ctx context.Context, msg *types.MsgUpdateParams) (*types.MsgUpdateParamsResponse, error) {
	if msg.Authority != m.authority {
		return nil, fmt.Errorf("invalid authority: expected %s, got %s", m.authority, msg.Authority)
	}
	if err := msg.Params.Validate(); err != nil {
		return nil, err
	}
	old, err := m.Params.Get(ctx)
	if err == nil && old.Denom != msg.Params.Denom {
		if s, err := m.stats(ctx); err == nil && !s.Outstanding().IsZero() {
			return nil, fmt.Errorf("the denom can not change while %s is outstanding", s.Outstanding())
		}
	}
	if err := m.Params.Set(ctx, msg.Params); err != nil {
		return nil, err
	}
	m.ensureMetadata(ctx, msg.Params.Denom)
	return &types.MsgUpdateParamsResponse{}, nil
}
