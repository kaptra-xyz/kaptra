package keeper

import (
	"context"
	"fmt"

	"github.com/kaptra-xyz/kaptra/x/payments/types"
)

type msgServer struct{ Keeper }

func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func (m msgServer) PayInvoice(ctx context.Context, msg *types.MsgPayInvoice) (*types.MsgPayInvoiceResponse, error) {
	fee, err := m.Keeper.PayInvoice(ctx, msg)
	if err != nil {
		return nil, err
	}
	return &types.MsgPayInvoiceResponse{Fee: fee}, nil
}

func (m msgServer) AgentPayInvoice(ctx context.Context, msg *types.MsgAgentPayInvoice) (*types.MsgPayInvoiceResponse, error) {
	fee, err := m.Keeper.AgentPayInvoice(ctx, msg)
	if err != nil {
		return nil, err
	}
	return &types.MsgPayInvoiceResponse{Fee: fee}, nil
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
