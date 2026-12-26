package keeper

import (
	"context"
	"fmt"
	"strings"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/core/store"
	"cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"

	"github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
)

// Keeper lets anyone create their own token (factory/{creator}/{subdenom})
// for a fee in KPTR. It can only ever mint factory denoms: the native KPTR
// is additionally protected by the bank-level mint restriction of the app.
type Keeper struct {
	cdc              codec.BinaryCodec
	authority        string
	feeCollectorName string
	addressCodec     address.Codec

	accountKeeper types.AccountKeeper
	bankKeeper    types.BankKeeper
	// router is shared by all copies of the keeper, so it can be set after
	// the launchpad keeper (which holds a copy) is built.
	router *feeRouterRef

	Schema collections.Schema
	Params collections.Item[types.Params]
	// Denoms: denom -> record.
	Denoms collections.Map[string, types.DenomInfo]
	// Symbols: upper-case symbol -> denom. Symbols are unique on the chain.
	Symbols collections.Map[string, string]
	// ByCreator: (creator, denom).
	ByCreator collections.KeySet[collections.Pair[string, string]]
	// Order: creation number -> denom, used to list tokens newest first.
	Order    collections.Map[uint64, string]
	Sequence collections.Sequence
}

func NewKeeper(
	cdc codec.BinaryCodec,
	storeService storetypes.KVStoreService,
	addressCodec address.Codec,
	ak types.AccountKeeper,
	bk types.BankKeeper,
	feeCollectorName, authority string,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc:              cdc,
		authority:        authority,
		feeCollectorName: feeCollectorName,
		addressCodec:     addressCodec,
		accountKeeper:    ak,
		bankKeeper:       bk,
		router:           &feeRouterRef{},
		Params:           collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		Denoms:           collections.NewMap(sb, types.DenomsKey, "denoms", collections.StringKey, codec.CollValue[types.DenomInfo](cdc)),
		Symbols:          collections.NewMap(sb, types.SymbolsKey, "symbols", collections.StringKey, collections.StringValue),
		ByCreator:        collections.NewKeySet(sb, types.CreatorIndexKey, "by_creator", collections.PairKeyCodec(collections.StringKey, collections.StringKey)),
		Order:            collections.NewMap(sb, types.OrderKey, "order", collections.Uint64Key, collections.StringValue),
		Sequence:         collections.NewSequence(sb, types.SequenceKey, "sequence"),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) GetAuthority() string { return k.authority }

type feeRouterRef struct{ r types.FeeRouter }

// SetFeeRouter lets the creation fee be paid in dollars (see Params.UsdFee).
// Without it only KPTR at the fixed denom_creation_fee is accepted.
func (k Keeper) SetFeeRouter(r types.FeeRouter) { k.router.r = r }

// ---------------------------------------------------------------- genesis

func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	k.accountKeeper.GetModuleAccount(ctx, types.ModuleName)
	for _, d := range gs.Denoms {
		symbol := ""
		if md, ok := k.bankKeeper.GetDenomMetaData(ctx, d.Denom); ok {
			symbol = md.Symbol
		}
		if err := k.storeDenom(ctx, d, symbol); err != nil {
			return err
		}
	}
	return nil
}

func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	gs := &types.GenesisState{Params: p}
	// export in creation order so that the order survives an export/import
	err = k.Order.Walk(ctx, nil, func(_ uint64, denom string) (bool, error) {
		d, err := k.Denoms.Get(ctx, denom)
		if err != nil {
			return true, err
		}
		gs.Denoms = append(gs.Denoms, d)
		return false, nil
	})
	return gs, err
}

// storeDenom writes a new record and its indexes.
func (k Keeper) storeDenom(ctx context.Context, d types.DenomInfo, symbol string) error {
	if has, err := k.Denoms.Has(ctx, d.Denom); err != nil {
		return err
	} else if has {
		return types.ErrDenomExists
	}
	if symbol != "" {
		key := strings.ToUpper(symbol)
		if has, err := k.Symbols.Has(ctx, key); err != nil {
			return err
		} else if has {
			return fmt.Errorf("%w: %s", types.ErrSymbolTaken, symbol)
		}
		if err := k.Symbols.Set(ctx, key, d.Denom); err != nil {
			return err
		}
	}
	if err := k.Denoms.Set(ctx, d.Denom, d); err != nil {
		return err
	}
	if err := k.ByCreator.Set(ctx, collections.Join(d.Creator, d.Denom)); err != nil {
		return err
	}
	n, err := k.Sequence.Next(ctx)
	if err != nil {
		return err
	}
	return k.Order.Set(ctx, n, d.Denom)
}

// ---------------------------------------------------------------- helpers

// GetDenomInfo returns the record of a factory denom.
func (k Keeper) GetDenomInfo(ctx context.Context, denom string) (types.DenomInfo, error) {
	d, err := k.Denoms.Get(ctx, denom)
	if err != nil {
		return d, fmt.Errorf("%w: %s", types.ErrDenomNotFound, denom)
	}
	return d, nil
}

// TokenView joins the record with bank metadata and supply.
func (k Keeper) TokenView(ctx context.Context, d types.DenomInfo) types.TokenView {
	v := types.TokenView{
		Info:           d,
		Supply:         k.bankKeeper.GetSupply(ctx, d.Denom).Amount,
		SupplyLocked:   d.MintingDisabled || d.Admin == "",
		AdminRenounced: d.Admin == "",
	}
	if md, ok := k.bankKeeper.GetDenomMetaData(ctx, d.Denom); ok {
		v.Name, v.Symbol, v.Description, v.Uri = md.Name, md.Symbol, md.Description, md.URI
		for _, u := range md.DenomUnits {
			if u.Denom == md.Display {
				v.Decimals = u.Exponent
			}
		}
	}
	return v
}

// BuildMetadata creates the bank metadata of a factory token. The display
// unit is the lower-case symbol; base is the full denom.
func BuildMetadata(denom, name, symbol, description, uri string, decimals uint32) banktypes.Metadata {
	display := strings.ToLower(symbol)
	units := []*banktypes.DenomUnit{{Denom: denom, Exponent: 0}}
	if decimals > 0 {
		units = append(units, &banktypes.DenomUnit{Denom: display, Exponent: decimals})
	} else {
		display = denom
	}
	return banktypes.Metadata{
		Description: description,
		DenomUnits:  units,
		Base:        denom,
		Display:     display,
		Name:        name,
		Symbol:      symbol,
		URI:         uri,
	}
}

// MarketFeeBand bounds the KPTR fee priced from the market to between 1/5
// and 5 times the fixed KPTR fee (v10-market-guard).
const MarketFeeBand = 5

// CreationFeeOptions returns what creating a token costs now: pay exactly
// one of the returned coins. With usd_fee set, every usd denom costs usd_fee
// and KPTR costs usd_fee at the launchpad's moving-average price (market =
// true) or, without a reliable price, the fixed denom_creation_fee. Without
// usd_fee the only option is the whole denom_creation_fee, as before
// v9-usd-fee.
func (k Keeper) CreationFeeOptions(ctx context.Context, p types.Params) (opts sdk.Coins, market bool, err error) {
	usd := p.UsdFeeOrZero()
	if !usd.IsPositive() {
		return p.DenomCreationFee, false, nil
	}
	if r := k.router.r; r != nil {
		for _, d := range p.UsdDenoms {
			opts = opts.Add(sdk.NewCoin(d, usd))
		}
		price, ok, err := r.KptrPerUsdUnit(ctx, p.UsdDenoms)
		if err != nil {
			return nil, false, err
		}
		if ok {
			if amt := price.MulInt(usd).Ceil().TruncateInt(); amt.IsPositive() {
				// a pool price can be pushed: the market fee stays within
				// 1/5 and 5 times the fixed fee (v10-market-guard), so it can
				// be neither nearly free nor many times the usual price
				if fixed := p.DenomCreationFee.AmountOf(types.NativeDenom); fixed.IsPositive() {
					if lo := fixed.QuoRaw(MarketFeeBand); amt.LT(lo) {
						amt = lo
					}
					if hi := fixed.MulRaw(MarketFeeBand); amt.GT(hi) {
						amt = hi
					}
				}
				return opts.Add(sdk.NewCoin(types.NativeDenom, amt)), true, nil
			}
		}
	}
	if fixed := p.DenomCreationFee.AmountOf(types.NativeDenom); fixed.IsPositive() {
		opts = opts.Add(sdk.NewCoin(types.NativeDenom, fixed))
	}
	return opts, false, nil
}

// chargeCreationFee takes the creation fee in the currency the creator chose
// (feeDenom, empty = KPTR). KPTR is burned by fee_burn_ratio, the rest goes
// to the fee collector (validators and delegators). Dollar stablecoins go to
// the launchpad fee pool: the treasury share, the rest buys back and burns
// KPTR.
func (k Keeper) chargeCreationFee(ctx context.Context, payer sdk.AccAddress, p types.Params, feeDenom string) error {
	if !p.UsdFeeOrZero().IsPositive() {
		if feeDenom != "" && feeDenom != types.NativeDenom {
			return fmt.Errorf("%w: %s, the fee is %s", types.ErrInvalidFeeDenom, feeDenom, p.DenomCreationFee)
		}
		return k.burnFee(ctx, payer, p, p.DenomCreationFee)
	}
	if feeDenom == "" {
		feeDenom = types.NativeDenom
	}
	opts, _, err := k.CreationFeeOptions(ctx, p)
	if err != nil {
		return err
	}
	amt := opts.AmountOf(feeDenom)
	if !amt.IsPositive() {
		return fmt.Errorf("%w: %s, pay one of %s", types.ErrInvalidFeeDenom, feeDenom, opts)
	}
	fee := sdk.NewCoin(feeDenom, amt)
	if feeDenom == types.NativeDenom {
		return k.burnFee(ctx, payer, p, sdk.NewCoins(fee))
	}
	if err := k.router.r.CollectFee(ctx, payer, fee); err != nil {
		return fmt.Errorf("can not pay the token creation fee %s: %w", fee, err)
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("token_creation_fee",
		sdk.NewAttribute("payer", payer.String()), sdk.NewAttribute("fee", fee.String()), sdk.NewAttribute("burned", ""),
		sdk.NewAttribute("to", "launchpad_fee_pool")))
	return nil
}

// burnFee burns fee_burn_ratio of a KPTR fee and sends the rest to the fee
// collector.
func (k Keeper) burnFee(ctx context.Context, payer sdk.AccAddress, p types.Params, fee sdk.Coins) error {
	if fee.IsZero() {
		return nil
	}
	if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, payer, types.ModuleName, fee); err != nil {
		return fmt.Errorf("can not pay the token creation fee %s: %w", fee, err)
	}
	var burn sdk.Coins
	for _, c := range fee {
		amt := p.FeeBurnRatio.MulInt(c.Amount).TruncateInt()
		if amt.IsPositive() {
			burn = burn.Add(sdk.NewCoin(c.Denom, amt))
		}
	}
	if !burn.IsZero() {
		if err := k.bankKeeper.BurnCoins(ctx, types.ModuleName, burn); err != nil {
			return err
		}
	}
	if rest := fee.Sub(burn...); !rest.IsZero() {
		if err := k.bankKeeper.SendCoinsFromModuleToModule(ctx, types.ModuleName, k.feeCollectorName, rest); err != nil {
			return err
		}
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("token_creation_fee",
		sdk.NewAttribute("payer", payer.String()), sdk.NewAttribute("fee", fee.String()), sdk.NewAttribute("burned", burn.String())))
	return nil
}

// mint creates coins of a factory denom and sends them to addr.
func (k Keeper) mint(ctx context.Context, d types.DenomInfo, amount math.Int, to sdk.AccAddress) error {
	if !types.IsFactoryDenom(d.Denom) {
		return types.ErrInvalidDenom // never mint anything but factory denoms
	}
	if !amount.IsPositive() {
		return types.ErrInvalidAmount
	}
	if d.MaxSupply.IsPositive() {
		supply := k.bankKeeper.GetSupply(ctx, d.Denom).Amount
		if supply.Add(amount).GT(d.MaxSupply) {
			return fmt.Errorf("%w: supply %s + %s > max %s", types.ErrMaxSupply, supply, amount, d.MaxSupply)
		}
	}
	coins := sdk.NewCoins(sdk.NewCoin(d.Denom, amount))
	if err := k.bankKeeper.MintCoins(ctx, types.ModuleName, coins); err != nil {
		return err
	}
	return k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, to, coins)
}

// CreateLockedToken is used by other modules (the launchpad): it creates
// factory/{creator}/{subdenom} with the same metadata and symbol rules as
// MsgCreateDenom, mints the whole supply to the given address, freezes
// minting and renounces the admin role at once. No creation fee is charged
// here: the calling module charges its own.
func (k Keeper) CreateLockedToken(ctx context.Context, creator, subdenom, name, symbol, description, uri string,
	decimals uint32, supply math.Int, to sdk.AccAddress,
) (string, error) {
	denom, err := types.GetDenom(creator, subdenom)
	if err != nil {
		return "", err
	}
	if err := types.ValidateMetadataFields(name, symbol, description, uri); err != nil {
		return "", err
	}
	if decimals > types.MaxDecimals {
		return "", fmt.Errorf("%w: decimals must be 0-%d", types.ErrInvalidMetadata, types.MaxDecimals)
	}
	if supply.IsNil() || !supply.IsPositive() {
		return "", types.ErrInvalidAmount
	}
	p, err := k.Params.Get(ctx)
	if err != nil {
		return "", err
	}
	if p.IsReserved(symbol) {
		return "", fmt.Errorf("%w: %s", types.ErrSymbolReserved, symbol)
	}
	if _, found := k.bankKeeper.GetDenomMetaData(ctx, denom); found {
		return "", types.ErrDenomExists
	}
	info := types.DenomInfo{
		Denom:         denom,
		Creator:       creator,
		Admin:         creator,
		MaxSupply:     supply,
		CreatedHeight: sdk.UnwrapSDKContext(ctx).BlockHeight(),
	}
	if err := k.storeDenom(ctx, info, symbol); err != nil {
		return "", err
	}
	k.bankKeeper.SetDenomMetaData(ctx, BuildMetadata(denom, name, symbol, description, uri, decimals))
	if err := k.mint(ctx, info, supply, to); err != nil {
		return "", err
	}
	info.Admin = ""
	info.MintingDisabled = true
	if err := k.Denoms.Set(ctx, denom, info); err != nil {
		return "", err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("create_token",
		sdk.NewAttribute("denom", denom), sdk.NewAttribute("creator", creator), sdk.NewAttribute("symbol", symbol),
		sdk.NewAttribute("initial_supply", supply.String()), sdk.NewAttribute("max_supply", supply.String()),
		sdk.NewAttribute("fixed_supply", "true"), sdk.NewAttribute("admin_renounced", "true")))
	return denom, nil
}
