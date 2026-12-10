package keeper

import (
	"context"
	"fmt"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/launchpad/types"
)

type msgServer struct{ Keeper }

func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func (m msgServer) Launch(ctx context.Context, msg *types.MsgLaunch) (*types.MsgLaunchResponse, error) {
	creator, err := m.addressCodec.StringToBytes(msg.Creator)
	if err != nil {
		return nil, fmt.Errorf("invalid creator: %w", err)
	}
	p, err := m.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	q, ok := p.Quote(msg.QuoteDenom)
	if !ok {
		return nil, fmt.Errorf("%w: %s", types.ErrQuoteNotAccepted, msg.QuoteDenom)
	}
	supply, err := p.LaunchSupply(msg.TotalSupply, msg.CreatorShare)
	if err != nil {
		return nil, err
	}
	if q.CreationFee.IsPositive() {
		fee := sdk.NewCoins(sdk.NewCoin(q.Denom, q.CreationFee))
		if err := m.bankKeeper.SendCoinsFromAccountToModule(ctx, creator, types.ModuleName, fee); err != nil {
			return nil, fmt.Errorf("can not pay the launch fee %s: %w", fee, err)
		}
		if err := m.distributeFee(ctx, p, q.Denom, q.CreationFee); err != nil {
			return nil, err
		}
	}
	denom, err := m.tokenFactory.CreateLockedToken(ctx, msg.Creator, msg.Subdenom, msg.Name, msg.Symbol,
		msg.Description, msg.Uri, types.TokenDecimals, supply.Total, m.moduleAddr())
	if err != nil {
		return nil, err
	}
	// the creator's share stays with the module until the curve sells out
	// (v7-creator-lock): sold into the curve at once, a free share would take
	// the buyers' money
	if supply.Creator.IsPositive() {
		if err := m.CreatorLocked.Set(ctx, denom, supply.Creator); err != nil {
			return nil, err
		}
	}
	l := types.Launch{
		Denom: denom, Creator: msg.Creator, QuoteDenom: q.Denom,
		VirtualQuote: q.VirtualReserve, VirtualTokens: supply.VirtualTokens,
		CurveSupply: supply.Curve, TotalSupply: supply.Total, CreatorTokens: supply.Creator,
		QuoteReserve: math.ZeroInt(), TokensSold: math.ZeroInt(),
		GraduationFee: q.GraduationFee, CreatedHeight: sdk.UnwrapSDKContext(ctx).BlockHeight(),
	}
	if err := m.addLaunch(ctx, l); err != nil {
		return nil, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("launchpad_launch",
		sdk.NewAttribute("denom", denom), sdk.NewAttribute("creator", msg.Creator), sdk.NewAttribute("symbol", msg.Symbol),
		sdk.NewAttribute("quote", q.Denom),
		sdk.NewAttribute("total_supply", supply.Total.String()), sdk.NewAttribute("creator_tokens", supply.Creator.String())))
	resp := &types.MsgLaunchResponse{Denom: denom, TokensBought: math.ZeroInt(), CreatorTokens: supply.Creator}
	if !msg.InitialBuy.IsNil() && msg.InitialBuy.IsPositive() {
		r, _, err := m.buy(ctx, p, creator, l, msg.InitialBuy)
		if err != nil {
			return nil, fmt.Errorf("initial buy: %w", err)
		}
		resp.TokensBought = r.TokensOut
	}
	return resp, nil
}

func (m msgServer) Buy(ctx context.Context, msg *types.MsgBuy) (*types.MsgBuyResponse, error) {
	buyer, err := m.addressCodec.StringToBytes(msg.Buyer)
	if err != nil {
		return nil, fmt.Errorf("invalid buyer: %w", err)
	}
	p, err := m.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	l, err := m.getActive(ctx, msg.Denom)
	if err != nil {
		return nil, err
	}
	r, graduated, err := m.buy(ctx, p, buyer, l, msg.QuoteAmount)
	if err != nil {
		return nil, err
	}
	if !msg.MinTokensOut.IsNil() && r.TokensOut.LT(msg.MinTokensOut) {
		return nil, fmt.Errorf("%w: would get %s, min %s", types.ErrSlippage, r.TokensOut, msg.MinTokensOut)
	}
	return &types.MsgBuyResponse{TokensOut: r.TokensOut, QuoteSpent: msg.QuoteAmount.Sub(r.Refund), Graduated: graduated}, nil
}

func (m msgServer) Sell(ctx context.Context, msg *types.MsgSell) (*types.MsgSellResponse, error) {
	seller, err := m.addressCodec.StringToBytes(msg.Seller)
	if err != nil {
		return nil, fmt.Errorf("invalid seller: %w", err)
	}
	p, err := m.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	l, err := m.getActive(ctx, msg.Denom)
	if err != nil {
		return nil, err
	}
	gross, fee, err := l.Sell(msg.TokenAmount, p.TradeFee)
	if err != nil {
		return nil, err
	}
	out := gross.Sub(fee)
	if !msg.MinQuoteOut.IsNil() && out.LT(msg.MinQuoteOut) {
		return nil, fmt.Errorf("%w: would get %s, min %s", types.ErrSlippage, out, msg.MinQuoteOut)
	}
	if err := m.bankKeeper.SendCoinsFromAccountToModule(ctx, seller, types.ModuleName, sdk.NewCoins(sdk.NewCoin(l.Denom, msg.TokenAmount))); err != nil {
		return nil, err
	}
	if err := m.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, seller, sdk.NewCoins(sdk.NewCoin(l.QuoteDenom, out))); err != nil {
		return nil, err
	}
	l.QuoteReserve = l.QuoteReserve.Sub(gross)
	l.TokensSold = l.TokensSold.Sub(msg.TokenAmount)
	l.Trades++
	if err := m.distributeFee(ctx, p, l.QuoteDenom, fee); err != nil {
		return nil, err
	}
	if err := m.Launches.Set(ctx, l.Denom, l); err != nil {
		return nil, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("launchpad_sell",
		sdk.NewAttribute("denom", l.Denom), sdk.NewAttribute("seller", msg.Seller),
		sdk.NewAttribute("tokens", msg.TokenAmount.String()), sdk.NewAttribute("quote", out.String()+l.QuoteDenom),
		sdk.NewAttribute("price", l.Price().String())))
	return &types.MsgSellResponse{QuoteOut: out}, nil
}

func (m msgServer) UpdateParams(ctx context.Context, msg *types.MsgUpdateParams) (*types.MsgUpdateParamsResponse, error) {
	if msg.Authority != m.authority {
		return nil, types.ErrInvalidAuthority
	}
	if err := msg.Params.Validate(); err != nil {
		return nil, err
	}
	return &types.MsgUpdateParamsResponse{}, m.Params.Set(ctx, msg.Params)
}
