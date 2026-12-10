package keeper

import (
	"context"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/agent/types"
)

type msgServer struct{ Keeper }

func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func (m msgServer) GrantAgent(ctx context.Context, msg *types.MsgGrantAgent) (*types.MsgGrantAgentResponse, error) {
	g := types.Grant{
		Owner:             msg.Owner,
		Agent:             msg.Agent,
		PerPaymentLimit:   msg.PerPaymentLimit,
		DailyLimit:        msg.DailyLimit,
		AllowedRecipients: msg.AllowedRecipients,
		ExpiresAt:         msg.ExpiresAt,
		Label:             msg.Label,
	}
	if err := m.SetGrant(ctx, g); err != nil {
		return nil, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("agent_granted",
		sdk.NewAttribute("owner", msg.Owner), sdk.NewAttribute("agent", msg.Agent),
		sdk.NewAttribute("daily_limit", msg.DailyLimit.String())))
	return &types.MsgGrantAgentResponse{}, nil
}

func (m msgServer) RevokeAgent(ctx context.Context, msg *types.MsgRevokeAgent) (*types.MsgRevokeAgentResponse, error) {
	if err := m.RemoveGrant(ctx, msg.Owner, msg.Agent); err != nil {
		return nil, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("agent_revoked",
		sdk.NewAttribute("owner", msg.Owner), sdk.NewAttribute("agent", msg.Agent)))
	return &types.MsgRevokeAgentResponse{}, nil
}

func (m msgServer) Pay(ctx context.Context, msg *types.MsgPay) (*types.MsgPayResponse, error) {
	if err := m.Keeper.Pay(ctx, msg); err != nil {
		return nil, err
	}
	return &types.MsgPayResponse{}, nil
}
