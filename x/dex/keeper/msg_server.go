package keeper

import (
	"context"
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/dex/types"
)

type msgServer struct{ Keeper }

// NewMsgServerImpl returns the Msg service implementation.
func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func (m msgServer) addr(s string) (sdk.AccAddress, error) {
	bz, err := m.addressCodec.StringToBytes(s)
	if err != nil {
		return nil, fmt.Errorf("invalid address %q: %w", s, err)
	}
	return bz, nil
}

func (m msgServer) CreatePool(ctx context.Context, msg *types.MsgCreatePool) (*types.MsgCreatePoolResponse, error) {
	creator, err := m.addr(msg.Creator)
	if err != nil {
		return nil, err
	}
	id, shares, err := m.Keeper.CreatePool(ctx, creator, msg.DenomA, msg.AmountA, msg.DenomB, msg.AmountB)
	if err != nil {
		return nil, err
	}
	return &types.MsgCreatePoolResponse{PoolId: id, Shares: shares}, nil
}

func (m msgServer) AddLiquidity(ctx context.Context, msg *types.MsgAddLiquidity) (*types.MsgAddLiquidityResponse, error) {
	sender, err := m.addr(msg.Sender)
	if err != nil {
		return nil, err
	}
	shares, a, b, err := m.Keeper.AddLiquidity(ctx, sender, msg.PoolId, msg.MaxAmountA, msg.MaxAmountB, msg.MinShares)
	if err != nil {
		return nil, err
	}
	return &types.MsgAddLiquidityResponse{Shares: shares, AmountA: a, AmountB: b}, nil
}

func (m msgServer) RemoveLiquidity(ctx context.Context, msg *types.MsgRemoveLiquidity) (*types.MsgRemoveLiquidityResponse, error) {
	sender, err := m.addr(msg.Sender)
	if err != nil {
		return nil, err
	}
	a, b, err := m.Keeper.RemoveLiquidity(ctx, sender, msg.PoolId, msg.Shares, msg.MinAmountA, msg.MinAmountB)
	if err != nil {
		return nil, err
	}
	return &types.MsgRemoveLiquidityResponse{AmountA: a, AmountB: b}, nil
}

func (m msgServer) SwapExactIn(ctx context.Context, msg *types.MsgSwapExactIn) (*types.MsgSwapExactInResponse, error) {
	sender, err := m.addr(msg.Sender)
	if err != nil {
		return nil, err
	}
	out, err := m.Keeper.SwapExactIn(ctx, sender, msg.DenomIn, msg.AmountIn, msg.Routes, msg.DenomOut, msg.MinAmountOut)
	if err != nil {
		return nil, err
	}
	return &types.MsgSwapExactInResponse{AmountOut: out}, nil
}

func (m msgServer) UpdateParams(ctx context.Context, msg *types.MsgUpdateParams) (*types.MsgUpdateParamsResponse, error) {
	if msg.Authority != m.authority {
		return nil, fmt.Errorf("%w: %s", types.ErrUnauthorized, msg.Authority)
	}
	if err := msg.Params.Validate(); err != nil {
		return nil, err
	}
	if err := m.Params.Set(ctx, msg.Params); err != nil {
		return nil, err
	}
	return &types.MsgUpdateParamsResponse{}, nil
}
