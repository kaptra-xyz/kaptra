package keeper

import (
	"context"
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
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

func (m msgServer) PlaceOrder(ctx context.Context, msg *types.MsgPlaceOrder) (*types.MsgPlaceOrderResponse, error) {
	owner, err := m.addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	r, err := m.Keeper.PlaceOrder(ctx, owner, msg.BaseDenom, msg.QuoteDenom, msg.Side, msg.Price, msg.Quantity, msg.TimeInForce)
	if err != nil {
		return nil, err
	}
	return &types.MsgPlaceOrderResponse{OrderId: r.OrderID, Filled: r.Filled, QuoteAmount: r.QuoteAmount, Fee: r.Fee, Resting: r.Resting}, nil
}

func (m msgServer) CancelOrders(ctx context.Context, msg *types.MsgCancelOrders) (*types.MsgCancelOrdersResponse, error) {
	owner, err := m.addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	done, err := m.Keeper.CancelOrders(ctx, owner, msg.OrderIds, msg.All, msg.BaseDenom, msg.QuoteDenom)
	if err != nil {
		return nil, err
	}
	return &types.MsgCancelOrdersResponse{Cancelled: done}, nil
}

func (m msgServer) PlaceStopOrder(ctx context.Context, msg *types.MsgPlaceStopOrder) (*types.MsgPlaceStopOrderResponse, error) {
	owner, err := m.addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	id, err := m.Keeper.PlaceStopOrder(ctx, owner, msg.BaseDenom, msg.QuoteDenom, msg.Side, msg.TriggerPrice, msg.LimitPrice, msg.Quantity, msg.TimeInForce)
	if err != nil {
		return nil, err
	}
	return &types.MsgPlaceStopOrderResponse{StopId: id}, nil
}

func (m msgServer) CancelStopOrders(ctx context.Context, msg *types.MsgCancelStopOrders) (*types.MsgCancelStopOrdersResponse, error) {
	owner, err := m.addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	done, err := m.Keeper.CancelStopOrders(ctx, owner, msg.StopIds, msg.All, msg.BaseDenom, msg.QuoteDenom)
	if err != nil {
		return nil, err
	}
	return &types.MsgCancelStopOrdersResponse{Cancelled: done}, nil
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
