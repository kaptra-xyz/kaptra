package keeper

import (
	"context"
	"fmt"

	"github.com/kaptra-xyz/kaptra/x/reserve/types"
)

type msgServer struct{ Keeper }

func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func (m msgServer) checkAuthority(a string) error {
	if a != m.authority {
		return fmt.Errorf("invalid authority: expected %s, got %s", m.authority, a)
	}
	return nil
}

func (m msgServer) Buy(ctx context.Context, msg *types.MsgBuy) (*types.MsgBuyResponse, error) {
	out, err := m.Keeper.Buy(ctx, msg.Sender, msg.Pay, msg.MinOut)
	if err != nil {
		return nil, err
	}
	return &types.MsgBuyResponse{Tokens: out}, nil
}

func (m msgServer) Sell(ctx context.Context, msg *types.MsgSell) (*types.MsgSellResponse, error) {
	paid, err := m.Keeper.Sell(ctx, msg.Sender, msg.Tokens, msg.MinOut)
	if err != nil {
		return nil, err
	}
	return &types.MsgSellResponse{Paid: paid}, nil
}

func (m msgServer) Burn(ctx context.Context, msg *types.MsgBurn) (*types.MsgBurnResponse, error) {
	return &types.MsgBurnResponse{}, m.Keeper.Burn(ctx, msg.Sender, msg.Tokens)
}

func (m msgServer) TopUp(ctx context.Context, msg *types.MsgTopUp) (*types.MsgTopUpResponse, error) {
	return &types.MsgTopUpResponse{}, m.Keeper.TopUp(ctx, msg.Sender, msg.Amount)
}

func (m msgServer) Stock(ctx context.Context, msg *types.MsgStock) (*types.MsgStockResponse, error) {
	return &types.MsgStockResponse{}, m.Keeper.Stock(ctx, msg.Sender, msg.Tokens)
}

func (m msgServer) Open(ctx context.Context, msg *types.MsgOpen) (*types.MsgOpenResponse, error) {
	if err := m.checkAuthority(msg.Authority); err != nil {
		return nil, err
	}
	return &types.MsgOpenResponse{}, m.Keeper.Open(ctx, msg)
}

func (m msgServer) UpdateParams(ctx context.Context, msg *types.MsgUpdateParams) (*types.MsgUpdateParamsResponse, error) {
	if err := m.checkAuthority(msg.Authority); err != nil {
		return nil, err
	}
	if err := msg.Params.Validate(); err != nil {
		return nil, err
	}
	return &types.MsgUpdateParamsResponse{}, m.Params.Set(ctx, msg.Params)
}

func (m msgServer) Recall(ctx context.Context, msg *types.MsgRecall) (*types.MsgRecallResponse, error) {
	if err := m.checkAuthority(msg.Authority); err != nil {
		return nil, err
	}
	sent, err := m.Keeper.Recall(ctx, msg.Recipient)
	if err != nil {
		return nil, err
	}
	return &types.MsgRecallResponse{Tokens: sent}, nil
}
