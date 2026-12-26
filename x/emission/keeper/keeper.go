package keeper

import (
	"context"
	"fmt"

	"cosmossdk.io/collections"
	storetypes "cosmossdk.io/core/store"
	"cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/emission/types"
)

// Keeper releases staking rewards from a fixed reserve and burns fees. It never
// mints: the whole supply exists from genesis and can only shrink.
type Keeper struct {
	cdc              codec.BinaryCodec
	authority        string
	feeCollectorName string

	accountKeeper types.AccountKeeper
	bankKeeper    types.BankKeeper
	pricer        *pricerRef

	Schema        collections.Schema
	Params        collections.Item[types.Params]
	StartHeight   collections.Item[int64]
	TotalBurned   collections.Item[math.Int]
	TotalReleased collections.Item[math.Int]
}

func NewKeeper(
	cdc codec.BinaryCodec,
	storeService storetypes.KVStoreService,
	ak types.AccountKeeper,
	bk types.BankKeeper,
	feeCollectorName, authority string,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc:              cdc,
		authority:        authority,
		feeCollectorName: feeCollectorName,
		accountKeeper:    ak,
		bankKeeper:       bk,
		pricer:           &pricerRef{},
		Params:           collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		StartHeight:      collections.NewItem(sb, types.StartHeightKey, "start_height", collections.Int64Value),
		TotalBurned:      collections.NewItem(sb, types.TotalBurnedKey, "total_burned", sdk.IntValue),
		TotalReleased:    collections.NewItem(sb, types.TotalReleasedKey, "total_released", sdk.IntValue),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) GetAuthority() string { return k.authority }

type pricerRef struct{ p types.KptrPricer }

// SetKptrPricer lets the gas price follow the dollar (usd_gas_price). Without
// it the network asks max_gas_price.
func (k Keeper) SetKptrPricer(p types.KptrPricer) { k.pricer.p = p }

// GasPrice is the gas price the network asks now, in ukptr per gas, with its
// source and the KPTR price it used (ukptr per micro-dollar, zero without a
// market). Before v13-usd-gas (no max_gas_price) the source is "validators"
// and the price zero: each node uses its own minimum-gas-prices.
func (k Keeper) GasPrice(ctx context.Context) (price math.LegacyDec, source string, kptrPerUsd math.LegacyDec, err error) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return math.LegacyDec{}, "", math.LegacyDec{}, err
	}
	return k.GasPriceWith(ctx, p)
}

// GasPriceWith is GasPrice with params already read.
func (k Keeper) GasPriceWith(ctx context.Context, p types.Params) (math.LegacyDec, string, math.LegacyDec, error) {
	zero := math.LegacyZeroDec()
	if !p.UsdGasOn() {
		return zero, types.GasSourceValidators, zero, nil
	}
	rate, ok := zero, false
	if k.pricer.p != nil && p.UsdGas().IsPositive() {
		r, found, err := k.pricer.p.KptrPerUsdUnit(ctx)
		if err != nil {
			return math.LegacyDec{}, "", math.LegacyDec{}, err
		}
		if found && r.IsPositive() {
			rate, ok = r, true
		}
	}
	price, source := p.GasPriceFrom(rate, ok)
	if !ok {
		rate = zero
	}
	return price, source, rate, nil
}

// InitGenesis stores the state and enforces the supply rules at chain start.
func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	start := gs.StartHeight
	if start == 0 {
		start = sdkCtx.BlockHeight()
		if start < 1 {
			start = 1
		}
	}
	if err := k.StartHeight.Set(ctx, start); err != nil {
		return err
	}
	if err := k.TotalBurned.Set(ctx, gs.TotalBurned); err != nil {
		return err
	}
	if err := k.TotalReleased.Set(ctx, gs.TotalReleased); err != nil {
		return err
	}
	// make sure the reserve module account exists (with burner permission only)
	k.accountKeeper.GetModuleAccount(ctx, types.ModuleName)

	// The native denom can not be minted: the app installs a bank-level
	// mint restriction for it. The cap is re-checked here and every block.
	return k.CheckSupplyCap(ctx)
}

func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	start, err := k.StartHeight.Get(ctx)
	if err != nil {
		return nil, err
	}
	burned, err := k.TotalBurned.Get(ctx)
	if err != nil {
		return nil, err
	}
	released, err := k.TotalReleased.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &types.GenesisState{Params: p, StartHeight: start, TotalBurned: burned, TotalReleased: released}, nil
}

// CheckSupplyCap returns an error if the supply of the native denom is above
// the hard cap. Returning an error from a block hook halts the chain, which is
// the desired outcome: a chain that broke its cap must not keep producing blocks.
func (k Keeper) CheckSupplyCap(ctx context.Context) error {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return err
	}
	supply := k.bankKeeper.GetSupply(ctx, p.Denom)
	if supply.Amount.GT(p.MaxSupply) {
		return fmt.Errorf("supply cap violated: supply %s > max %s%s", supply, p.MaxSupply, p.Denom)
	}
	return nil
}

// CurrentPeriod returns the reward period for the given height.
func (k Keeper) CurrentPeriod(ctx context.Context, p types.Params, height int64) (uint64, error) {
	start, err := k.StartHeight.Get(ctx)
	if err != nil {
		return 0, err
	}
	if height < start {
		return 0, nil
	}
	return uint64(height-start) / p.BlocksPerPeriod, nil
}

// BeginBlocker runs before the distribution module:
//  1. burns fee_burn_ratio of the fees collected in the previous block;
//  2. moves this block's reward from the reserve to the fee collector, from
//     where the distribution module pays validators and delegators.
func (k Keeper) BeginBlocker(ctx context.Context) error {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	p, err := k.Params.Get(ctx)
	if err != nil {
		return err
	}

	// 1. burn part of the fees
	feeAddr := k.accountKeeper.GetModuleAddress(k.feeCollectorName)
	fees := k.bankKeeper.GetBalance(ctx, feeAddr, p.Denom)
	burn := p.FeeBurnRatio.MulInt(fees.Amount).TruncateInt()
	if burn.IsPositive() {
		coins := sdk.NewCoins(sdk.NewCoin(p.Denom, burn))
		if err := k.bankKeeper.SendCoinsFromModuleToModule(ctx, k.feeCollectorName, types.ModuleName, coins); err != nil {
			return err
		}
		if err := k.bankKeeper.BurnCoins(ctx, types.ModuleName, coins); err != nil {
			return err
		}
		total, err := k.TotalBurned.Get(ctx)
		if err != nil {
			return err
		}
		if err := k.TotalBurned.Set(ctx, total.Add(burn)); err != nil {
			return err
		}
		sdkCtx.EventManager().EmitEvent(sdk.NewEvent("fees_burned", sdk.NewAttribute("amount", coins.String())))
	}

	// 2. release the block reward from the reserve. Nothing is released in
	// the first block: the distribution module does not pay out at height 1,
	// so the reward would stay in the fee collector and be mistaken for fees.
	if sdkCtx.BlockHeight() <= 1 {
		return nil
	}
	period, err := k.CurrentPeriod(ctx, p, sdkCtx.BlockHeight())
	if err != nil {
		return err
	}
	reward := p.BlockReward(period)
	reserve := k.bankKeeper.GetBalance(ctx, k.accountKeeper.GetModuleAddress(types.ModuleName), p.Denom)
	if reward.GT(reserve.Amount) {
		reward = reserve.Amount
	}
	if reward.IsPositive() {
		coins := sdk.NewCoins(sdk.NewCoin(p.Denom, reward))
		if err := k.bankKeeper.SendCoinsFromModuleToModule(ctx, types.ModuleName, k.feeCollectorName, coins); err != nil {
			return err
		}
		total, err := k.TotalReleased.Get(ctx)
		if err != nil {
			return err
		}
		if err := k.TotalReleased.Set(ctx, total.Add(reward)); err != nil {
			return err
		}
	}
	return nil
}

// EndBlocker re-checks the hard cap every block.
func (k Keeper) EndBlocker(ctx context.Context) error { return k.CheckSupplyCap(ctx) }
