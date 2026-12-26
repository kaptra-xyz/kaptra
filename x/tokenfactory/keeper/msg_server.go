package keeper

import (
	"context"
	"fmt"
	"strings"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
)

type msgServer struct{ Keeper }

// NewMsgServerImpl returns the Msg service implementation.
func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func emit(ctx context.Context, name string, attrs ...string) {
	ev := sdk.NewEvent(name)
	for i := 0; i+1 < len(attrs); i += 2 {
		ev = ev.AppendAttributes(sdk.NewAttribute(attrs[i], attrs[i+1]))
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(ev)
}

func (m msgServer) CreateDenom(ctx context.Context, msg *types.MsgCreateDenom) (*types.MsgCreateDenomResponse, error) {
	sender, err := m.addressCodec.StringToBytes(msg.Sender)
	if err != nil {
		return nil, fmt.Errorf("invalid sender: %w", err)
	}
	denom, err := types.GetDenom(msg.Sender, msg.Subdenom)
	if err != nil {
		return nil, err
	}
	if err := types.ValidateMetadataFields(msg.Name, msg.Symbol, msg.Description, msg.Uri); err != nil {
		return nil, err
	}
	if msg.Decimals > types.MaxDecimals {
		return nil, fmt.Errorf("%w: decimals must be 0-%d", types.ErrInvalidMetadata, types.MaxDecimals)
	}
	initial, maxSupply := msg.InitialSupply, msg.MaxSupply
	if initial.IsNil() {
		initial = math.ZeroInt()
	}
	if maxSupply.IsNil() {
		maxSupply = math.ZeroInt()
	}
	if initial.IsNegative() || maxSupply.IsNegative() {
		return nil, types.ErrInvalidAmount
	}
	if maxSupply.IsPositive() && initial.GT(maxSupply) {
		return nil, fmt.Errorf("%w: initial supply is above the max supply", types.ErrMaxSupply)
	}
	if msg.FixedSupply && !initial.IsPositive() {
		return nil, fmt.Errorf("%w: a fixed-supply token needs a positive initial supply", types.ErrInvalidAmount)
	}
	p, err := m.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	if p.IsReserved(msg.Symbol) {
		return nil, fmt.Errorf("%w: %s", types.ErrSymbolReserved, msg.Symbol)
	}
	if _, found := m.bankKeeper.GetDenomMetaData(ctx, denom); found {
		return nil, types.ErrDenomExists
	}

	if err := m.chargeCreationFee(ctx, sender, p, msg.FeeDenom); err != nil {
		return nil, err
	}

	if msg.FixedSupply {
		maxSupply = initial
	}
	info := types.DenomInfo{
		Denom:         denom,
		Creator:       msg.Sender,
		Admin:         msg.Sender,
		MaxSupply:     maxSupply,
		CreatedHeight: sdk.UnwrapSDKContext(ctx).BlockHeight(),
	}
	if err := m.storeDenom(ctx, info, msg.Symbol); err != nil {
		return nil, err
	}
	m.bankKeeper.SetDenomMetaData(ctx, BuildMetadata(denom, msg.Name, msg.Symbol, msg.Description, msg.Uri, msg.Decimals))

	if initial.IsPositive() {
		if err := m.mint(ctx, info, initial, sender); err != nil {
			return nil, err
		}
	}
	if msg.FixedSupply {
		info.MintingDisabled = true
		if err := m.Denoms.Set(ctx, denom, info); err != nil {
			return nil, err
		}
	}
	emit(ctx, "create_token", "denom", denom, "creator", msg.Sender, "symbol", msg.Symbol,
		"initial_supply", initial.String(), "max_supply", maxSupply.String(), "fixed_supply", fmt.Sprint(msg.FixedSupply))
	return &types.MsgCreateDenomResponse{NewTokenDenom: denom}, nil
}

// adminDenom loads a denom and checks that sender is its admin.
func (m msgServer) adminDenom(ctx context.Context, sender, denom string) (types.DenomInfo, error) {
	d, err := m.GetDenomInfo(ctx, denom)
	if err != nil {
		return d, err
	}
	if d.Admin == "" || d.Admin != sender {
		return d, types.ErrUnauthorized
	}
	return d, nil
}

func (m msgServer) Mint(ctx context.Context, msg *types.MsgMint) (*types.MsgMintResponse, error) {
	d, err := m.adminDenom(ctx, msg.Sender, msg.Amount.Denom)
	if err != nil {
		return nil, err
	}
	if d.MintingDisabled {
		return nil, types.ErrMintingDisabled
	}
	to := msg.MintToAddress
	if to == "" {
		to = msg.Sender
	}
	toAddr, err := m.addressCodec.StringToBytes(to)
	if err != nil {
		return nil, fmt.Errorf("invalid mint_to_address: %w", err)
	}
	if msg.Amount.Amount.IsNil() {
		return nil, types.ErrInvalidAmount
	}
	if err := m.mint(ctx, d, msg.Amount.Amount, toAddr); err != nil {
		return nil, err
	}
	emit(ctx, "mint_token", "denom", d.Denom, "amount", msg.Amount.Amount.String(), "to", to)
	return &types.MsgMintResponse{}, nil
}

func (m msgServer) Burn(ctx context.Context, msg *types.MsgBurn) (*types.MsgBurnResponse, error) {
	sender, err := m.addressCodec.StringToBytes(msg.Sender)
	if err != nil {
		return nil, fmt.Errorf("invalid sender: %w", err)
	}
	if _, err := m.GetDenomInfo(ctx, msg.Amount.Denom); err != nil {
		return nil, err
	}
	if msg.Amount.Amount.IsNil() || !msg.Amount.Amount.IsPositive() {
		return nil, types.ErrInvalidAmount
	}
	coins := sdk.NewCoins(msg.Amount)
	if err := m.bankKeeper.SendCoinsFromAccountToModule(ctx, sender, types.ModuleName, coins); err != nil {
		return nil, err
	}
	if err := m.bankKeeper.BurnCoins(ctx, types.ModuleName, coins); err != nil {
		return nil, err
	}
	emit(ctx, "burn_token", "denom", msg.Amount.Denom, "amount", msg.Amount.Amount.String(), "from", msg.Sender)
	return &types.MsgBurnResponse{}, nil
}

func (m msgServer) SetMetadata(ctx context.Context, msg *types.MsgSetMetadata) (*types.MsgSetMetadataResponse, error) {
	d, err := m.adminDenom(ctx, msg.Sender, msg.Denom)
	if err != nil {
		return nil, err
	}
	if err := types.ValidateMetadataFields(msg.Name, msg.Symbol, msg.Description, msg.Uri); err != nil {
		return nil, err
	}
	old, _ := m.bankKeeper.GetDenomMetaData(ctx, d.Denom)
	if !strings.EqualFold(old.Symbol, msg.Symbol) {
		p, err := m.Params.Get(ctx)
		if err != nil {
			return nil, err
		}
		if p.IsReserved(msg.Symbol) {
			return nil, fmt.Errorf("%w: %s", types.ErrSymbolReserved, msg.Symbol)
		}
		newKey := strings.ToUpper(msg.Symbol)
		if has, err := m.Symbols.Has(ctx, newKey); err != nil {
			return nil, err
		} else if has {
			return nil, fmt.Errorf("%w: %s", types.ErrSymbolTaken, msg.Symbol)
		}
		if old.Symbol != "" {
			if err := m.Symbols.Remove(ctx, strings.ToUpper(old.Symbol)); err != nil {
				return nil, err
			}
		}
		if err := m.Symbols.Set(ctx, newKey, d.Denom); err != nil {
			return nil, err
		}
	}
	// decimals never change: keep the exponent of the old display unit
	var decimals uint32
	for _, u := range old.DenomUnits {
		if u.Denom == old.Display {
			decimals = u.Exponent
		}
	}
	m.bankKeeper.SetDenomMetaData(ctx, BuildMetadata(d.Denom, msg.Name, msg.Symbol, msg.Description, msg.Uri, decimals))
	emit(ctx, "set_token_metadata", "denom", d.Denom, "symbol", msg.Symbol, "name", msg.Name)
	return &types.MsgSetMetadataResponse{}, nil
}

func (m msgServer) ChangeAdmin(ctx context.Context, msg *types.MsgChangeAdmin) (*types.MsgChangeAdminResponse, error) {
	d, err := m.adminDenom(ctx, msg.Sender, msg.Denom)
	if err != nil {
		return nil, err
	}
	if msg.NewAdmin != "" {
		if _, err := m.addressCodec.StringToBytes(msg.NewAdmin); err != nil {
			return nil, fmt.Errorf("invalid new_admin: %w", err)
		}
	}
	d.Admin = msg.NewAdmin
	if err := m.Denoms.Set(ctx, d.Denom, d); err != nil {
		return nil, err
	}
	emit(ctx, "change_token_admin", "denom", d.Denom, "new_admin", msg.NewAdmin, "renounced", fmt.Sprint(msg.NewAdmin == ""))
	return &types.MsgChangeAdminResponse{}, nil
}

func (m msgServer) DisableMinting(ctx context.Context, msg *types.MsgDisableMinting) (*types.MsgDisableMintingResponse, error) {
	d, err := m.adminDenom(ctx, msg.Sender, msg.Denom)
	if err != nil {
		return nil, err
	}
	if d.MintingDisabled {
		return nil, types.ErrMintingDisabled
	}
	d.MintingDisabled = true
	if err := m.Denoms.Set(ctx, d.Denom, d); err != nil {
		return nil, err
	}
	emit(ctx, "disable_token_minting", "denom", d.Denom)
	return &types.MsgDisableMintingResponse{}, nil
}

// SetMaxSupply caps the supply of a token. A token created without a cap can
// get one; a cap can only go down, so holders can rely on it.
func (m msgServer) SetMaxSupply(ctx context.Context, msg *types.MsgSetMaxSupply) (*types.MsgSetMaxSupplyResponse, error) {
	d, err := m.adminDenom(ctx, msg.Sender, msg.Denom)
	if err != nil {
		return nil, err
	}
	if msg.MaxSupply.IsNil() || !msg.MaxSupply.IsPositive() {
		return nil, types.ErrInvalidAmount
	}
	if d.MaxSupply.IsPositive() && msg.MaxSupply.GTE(d.MaxSupply) {
		return nil, fmt.Errorf("%w: the cap is %s and can only go down", types.ErrMaxSupply, d.MaxSupply)
	}
	if supply := m.bankKeeper.GetSupply(ctx, d.Denom).Amount; msg.MaxSupply.LT(supply) {
		return nil, fmt.Errorf("%w: %s is issued already", types.ErrMaxSupply, supply)
	}
	d.MaxSupply = msg.MaxSupply
	if err := m.Denoms.Set(ctx, d.Denom, d); err != nil {
		return nil, err
	}
	emit(ctx, "set_token_max_supply", "denom", d.Denom, "max_supply", d.MaxSupply.String())
	return &types.MsgSetMaxSupplyResponse{}, nil
}

func (m msgServer) UpdateParams(ctx context.Context, msg *types.MsgUpdateParams) (*types.MsgUpdateParamsResponse, error) {
	if msg.Authority != m.authority {
		return nil, types.ErrInvalidAuthority
	}
	if err := msg.Params.Validate(); err != nil {
		return nil, err
	}
	if err := m.Params.Set(ctx, msg.Params); err != nil {
		return nil, err
	}
	return &types.MsgUpdateParamsResponse{}, nil
}
