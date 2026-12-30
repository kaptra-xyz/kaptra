package keeper

import (
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/core/store"
	"cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/reserve/types"
)

// Keeper sells KPTR from a stock, holds the buyers' dollars and buys the same
// KPTR back. Nobody, governance included, can take the buyers' dollars out; the
// treasury gets a part of the fee and nothing else.
type Keeper struct {
	addressCodec address.Codec
	ak           types.AccountKeeper
	bank         types.BankKeeper
	distr        types.DistributionKeeper
	authority    string

	Schema    collections.Schema
	Params    collections.Item[types.Params]
	Pool      collections.Item[types.Pool]
	Positions collections.Map[sdk.AccAddress, types.Position]
}

func NewKeeper(cdc codec.BinaryCodec, storeService storetypes.KVStoreService, addressCodec address.Codec,
	ak types.AccountKeeper, bank types.BankKeeper, distr types.DistributionKeeper, authority string,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		addressCodec: addressCodec, ak: ak, bank: bank, distr: distr, authority: authority,
		Params:    collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		Pool:      collections.NewItem(sb, types.PoolKey, "pool", codec.CollValue[types.Pool](cdc)),
		Positions: collections.NewMap(sb, types.PositionsKey, "positions", sdk.AccAddressKey, codec.CollValue[types.Position](cdc)),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) GetAuthority() string { return k.authority }

func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	if err := k.Pool.Set(ctx, gs.Pool); err != nil {
		return err
	}
	for _, p := range gs.Positions {
		addr, err := k.addressCodec.StringToBytes(p.Address)
		if err != nil {
			return err
		}
		if err := k.Positions.Set(ctx, addr, p); err != nil {
			return err
		}
	}
	return nil
}

func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	params, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	pool, err := k.Pool.Get(ctx)
	if err != nil {
		return nil, err
	}
	gs := &types.GenesisState{Params: params, Pool: pool}
	err = k.Positions.Walk(ctx, nil, func(_ sdk.AccAddress, p types.Position) (bool, error) {
		gs.Positions = append(gs.Positions, p)
		return false, nil
	})
	return gs, err
}

// CurrentPool returns the pool with the KPTR burned since the last trade
// (network fees, buybacks, anyone's burns) already counted. KPTR can never be
// minted, so a drop of the supply is exactly what was burned.
func (k Keeper) CurrentPool(ctx context.Context) (types.Pool, error) {
	p, err := k.Pool.Get(ctx)
	if err != nil {
		return p, err
	}
	if !p.IsOpen() {
		return p, types.ErrNotOpen
	}
	supply := k.bank.GetSupply(ctx, types.NativeDenom).Amount
	if burned := p.LastSupply.Sub(supply); burned.IsPositive() {
		p = p.ApplyBurn(burned)
		p.Burned = p.Burned.Add(burned)
	}
	p.LastSupply = supply
	return p, nil
}

func (k Keeper) position(ctx context.Context, addr sdk.AccAddress) (types.Position, error) {
	pos, err := k.Positions.Get(ctx, addr)
	if errors.Is(err, collections.ErrNotFound) {
		s, err := k.addressCodec.BytesToString(addr)
		return types.Position{Address: s, Tokens: math.ZeroInt(), Paid: math.ZeroInt()}, err
	}
	return pos, err
}

// reduce takes tokens off a position and the same share off the dollars that
// count against the limit of the account.
func (k Keeper) reduce(ctx context.Context, addr sdk.AccAddress, pos types.Position, tokens math.Int) error {
	left := pos.Tokens.Sub(tokens)
	if !left.IsPositive() {
		return k.Positions.Remove(ctx, addr)
	}
	pos.Paid = pos.Paid.Mul(left).Quo(pos.Tokens)
	pos.Tokens = left
	return k.Positions.Set(ctx, addr, pos)
}

func (k Keeper) payTreasury(ctx context.Context, denom string, amount math.Int) error {
	if !amount.IsPositive() {
		return nil
	}
	return k.distr.FundCommunityPool(ctx, coins(denom, amount), k.ak.GetModuleAddress(types.ModuleName))
}

func coins(denom string, amt math.Int) sdk.Coins { return sdk.NewCoins(sdk.NewCoin(denom, amt)) }

func (k Keeper) available(ctx context.Context) math.Int {
	return k.bank.GetBalance(ctx, k.ak.GetModuleAddress(types.ModuleName), types.NativeDenom).Amount
}

func (k Keeper) emit(ctx context.Context, kind, addr string, p types.Pool, dollars, tokens math.Int) {
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("reserve_"+kind,
		sdk.NewAttribute("account", addr),
		sdk.NewAttribute("dollars", dollars.String()),
		sdk.NewAttribute("tokens", tokens.String()),
		sdk.NewAttribute("price", p.Price().String()),
		sdk.NewAttribute("reserve", p.Reserve.String()),
	))
}

func positive(v math.Int) error {
	if v.IsNil() || !v.IsPositive() {
		return types.ErrInvalidAmount
	}
	return nil
}

// Buy sells KPTR from the stock for dollars.
func (k Keeper) Buy(ctx context.Context, sender string, pay, minOut math.Int) (math.Int, error) {
	addr, err := k.addressCodec.StringToBytes(sender)
	if err != nil {
		return math.Int{}, err
	}
	params, err := k.Params.Get(ctx)
	if err != nil {
		return math.Int{}, err
	}
	pool, err := k.CurrentPool(ctx)
	if err != nil {
		return math.Int{}, err
	}
	if !params.BuysEnabled {
		return math.Int{}, types.ErrBuysOff
	}
	if err := positive(pay); err != nil {
		return math.Int{}, err
	}
	if pay.LT(params.MinTrade) {
		return math.Int{}, fmt.Errorf("%w: the smallest buy is %s", types.ErrInvalidAmount, params.MinTrade)
	}
	pos, err := k.position(ctx, addr)
	if err != nil {
		return math.Int{}, err
	}
	if pos.Paid.Add(pay).GT(params.MaxPerWallet) {
		return math.Int{}, fmt.Errorf("%w: %s of %s used", types.ErrWalletLimit, pos.Paid, params.MaxPerWallet)
	}
	if pool.Reserve.Add(pay).GT(params.MaxReserve) {
		return math.Int{}, fmt.Errorf("%w: %s of %s used", types.ErrReserveLimit, pool.Reserve, params.MaxReserve)
	}
	pool, out, treasury, err := pool.Buy(pay, params)
	if err != nil {
		return math.Int{}, err
	}
	if !minOut.IsNil() && out.LT(minOut) {
		return math.Int{}, fmt.Errorf("%w: %s < %s", types.ErrSlippage, out, minOut)
	}
	if out.GT(k.available(ctx)) {
		return math.Int{}, types.ErrOutOfStock
	}
	if err := k.bank.SendCoinsFromAccountToModule(ctx, addr, types.ModuleName, coins(pool.QuoteDenom, pay)); err != nil {
		return math.Int{}, err
	}
	if err := k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, addr, coins(types.NativeDenom, out)); err != nil {
		return math.Int{}, err
	}
	if err := k.payTreasury(ctx, pool.QuoteDenom, treasury); err != nil {
		return math.Int{}, err
	}
	pos.Tokens, pos.Paid = pos.Tokens.Add(out), pos.Paid.Add(pay)
	if err := k.Positions.Set(ctx, addr, pos); err != nil {
		return math.Int{}, err
	}
	k.emit(ctx, "buy", sender, pool, pay, out)
	return out, k.Pool.Set(ctx, pool)
}

// Sell takes back KPTR the account bought here. It works while buying is off.
func (k Keeper) Sell(ctx context.Context, sender string, tokens, minOut math.Int) (math.Int, error) {
	addr, err := k.addressCodec.StringToBytes(sender)
	if err != nil {
		return math.Int{}, err
	}
	params, err := k.Params.Get(ctx)
	if err != nil {
		return math.Int{}, err
	}
	pool, err := k.CurrentPool(ctx)
	if err != nil {
		return math.Int{}, err
	}
	if err := positive(tokens); err != nil {
		return math.Int{}, err
	}
	pos, err := k.position(ctx, addr)
	if err != nil {
		return math.Int{}, err
	}
	if tokens.GT(pos.Tokens) {
		return math.Int{}, fmt.Errorf("%w: %s left of what the account bought", types.ErrNotBought, pos.Tokens)
	}
	pool, paid, treasury, err := pool.Sell(tokens, params)
	if err != nil {
		return math.Int{}, err
	}
	if !minOut.IsNil() && paid.LT(minOut) {
		return math.Int{}, fmt.Errorf("%w: %s < %s", types.ErrSlippage, paid, minOut)
	}
	if err := k.bank.SendCoinsFromAccountToModule(ctx, addr, types.ModuleName, coins(types.NativeDenom, tokens)); err != nil {
		return math.Int{}, err
	}
	if err := k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, addr, coins(pool.QuoteDenom, paid)); err != nil {
		return math.Int{}, err
	}
	if err := k.payTreasury(ctx, pool.QuoteDenom, treasury); err != nil {
		return math.Int{}, err
	}
	if err := k.reduce(ctx, addr, pos, tokens); err != nil {
		return math.Int{}, err
	}
	k.emit(ctx, "sell", sender, pool, paid, tokens)
	return paid, k.Pool.Set(ctx, pool)
}

// Burn destroys KPTR of the sender. What they bought here goes first: they
// give up the right to sell it back, so its dollars stay with the others.
func (k Keeper) Burn(ctx context.Context, sender string, tokens math.Int) error {
	addr, err := k.addressCodec.StringToBytes(sender)
	if err != nil {
		return err
	}
	if err := positive(tokens); err != nil {
		return err
	}
	// count earlier burns against the state they happened in
	pool, err := k.CurrentPool(ctx)
	if err != nil {
		return err
	}
	pos, err := k.position(ctx, addr)
	if err != nil {
		return err
	}
	if given := math.MinInt(tokens, pos.Tokens); given.IsPositive() {
		if err := k.reduce(ctx, addr, pos, given); err != nil {
			return err
		}
		pool.Sold = pool.Sold.Sub(given)
	}
	if err := k.Pool.Set(ctx, pool); err != nil {
		return err
	}
	amt := coins(types.NativeDenom, tokens)
	if err := k.bank.SendCoinsFromAccountToModule(ctx, addr, types.ModuleName, amt); err != nil {
		return err
	}
	if err := k.bank.BurnCoins(ctx, types.ModuleName, amt); err != nil {
		return err
	}
	if pool, err = k.CurrentPool(ctx); err != nil {
		return err
	}
	k.emit(ctx, "burn", sender, pool, math.ZeroInt(), tokens)
	return k.Pool.Set(ctx, pool)
}

// TopUp adds dollars and gives no KPTR for them.
func (k Keeper) TopUp(ctx context.Context, sender string, amount math.Int) error {
	addr, err := k.addressCodec.StringToBytes(sender)
	if err != nil {
		return err
	}
	if err := positive(amount); err != nil {
		return err
	}
	pool, err := k.CurrentPool(ctx)
	if err != nil {
		return err
	}
	if err := k.bank.SendCoinsFromAccountToModule(ctx, addr, types.ModuleName, coins(pool.QuoteDenom, amount)); err != nil {
		return err
	}
	pool.Reserve = pool.Reserve.Add(amount)
	k.emit(ctx, "top_up", sender, pool, amount, math.ZeroInt())
	return k.Pool.Set(ctx, pool)
}

// Stock hands KPTR over for sale; the price does not change.
func (k Keeper) Stock(ctx context.Context, sender string, tokens math.Int) error {
	addr, err := k.addressCodec.StringToBytes(sender)
	if err != nil {
		return err
	}
	if err := positive(tokens); err != nil {
		return err
	}
	return k.bank.SendCoinsFromAccountToModule(ctx, addr, types.ModuleName, coins(types.NativeDenom, tokens))
}

// Open starts the curve. The coin and the first price cannot change later.
func (k Keeper) Open(ctx context.Context, msg *types.MsgOpen) error {
	old, err := k.Pool.Get(ctx)
	if err != nil {
		return err
	}
	if old.IsOpen() {
		return types.ErrAlreadyOpen
	}
	if err := sdk.ValidateDenom(msg.QuoteDenom); err != nil {
		return err
	}
	if msg.QuoteDenom == types.NativeDenom {
		return fmt.Errorf("the reserve cannot hold %s", types.NativeDenom)
	}
	if !k.bank.GetSupply(ctx, msg.QuoteDenom).IsPositive() {
		return fmt.Errorf("%s does not exist", msg.QuoteDenom)
	}
	if err := msg.Params.Validate(); err != nil {
		return err
	}
	pool := types.EmptyPool()
	pool.QuoteDenom, pool.VirtualQuote = msg.QuoteDenom, msg.VirtualQuote
	pool.Stock, pool.InitialStock = msg.Stock, msg.Stock
	pool.LastSupply = k.bank.GetSupply(ctx, types.NativeDenom).Amount
	if err := pool.Validate(); err != nil {
		return err
	}
	if have := k.available(ctx); have.LT(msg.Stock) {
		return fmt.Errorf("%w: hand over the stock first, %s of %s is here", types.ErrOutOfStock, have, msg.Stock)
	}
	if err := k.Params.Set(ctx, msg.Params); err != nil {
		return err
	}
	return k.Pool.Set(ctx, pool)
}

// Recall sends the unsold KPTR away while buying is off. Positions stay and
// can still be sold back: the reserve pays them in dollars.
func (k Keeper) Recall(ctx context.Context, recipient string) (math.Int, error) {
	params, err := k.Params.Get(ctx)
	if err != nil {
		return math.Int{}, err
	}
	if params.BuysEnabled {
		return math.Int{}, types.ErrBuysOn
	}
	to, err := k.addressCodec.StringToBytes(recipient)
	if err != nil {
		return math.Int{}, err
	}
	if k.bank.BlockedAddr(to) {
		return math.Int{}, fmt.Errorf("%s cannot receive coins", recipient)
	}
	have := k.available(ctx)
	if !have.IsPositive() {
		return math.Int{}, types.ErrOutOfStock
	}
	return have, k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, to, coins(types.NativeDenom, have))
}
