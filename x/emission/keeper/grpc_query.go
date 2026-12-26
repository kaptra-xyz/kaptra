package keeper

import (
	"context"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/emission/types"
)

type queryServer struct{ Keeper }

func NewQueryServerImpl(k Keeper) types.QueryServer { return queryServer{k} }

var _ types.QueryServer = queryServer{}

func (q queryServer) Params(ctx context.Context, _ *types.QueryParamsRequest) (*types.QueryParamsResponse, error) {
	p, err := q.Keeper.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &types.QueryParamsResponse{Params: p}, nil
}

func (q queryServer) Status(ctx context.Context, _ *types.QueryStatusRequest) (*types.QueryStatusResponse, error) {
	p, err := q.Keeper.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	burned, err := q.TotalBurned.Get(ctx)
	if err != nil {
		return nil, err
	}
	released, err := q.TotalReleased.Get(ctx)
	if err != nil {
		return nil, err
	}
	height := sdk.UnwrapSDKContext(ctx).BlockHeight()
	period, err := q.CurrentPeriod(ctx, p, height)
	if err != nil {
		return nil, err
	}
	reserveAddr := q.accountKeeper.GetModuleAddress(types.ModuleName)
	reserveStr, err := q.accountKeeper.AddressCodec().BytesToString(reserveAddr)
	if err != nil {
		return nil, err
	}
	return &types.QueryStatusResponse{
		MaxSupply:          p.MaxSupply,
		CurrentSupply:      q.bankKeeper.GetSupply(ctx, p.Denom).Amount,
		ReserveBalance:     q.bankKeeper.GetBalance(ctx, reserveAddr, p.Denom).Amount,
		TotalBurned:        burned,
		TotalReleased:      released,
		CurrentPeriod:      period,
		CurrentBlockReward: p.BlockReward(period),
		ReserveAddress:     reserveStr,
	}, nil
}

func (q queryServer) GasPrice(ctx context.Context, _ *types.QueryGasPriceRequest) (*types.QueryGasPriceResponse, error) {
	p, err := q.Keeper.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	price, source, rate, err := q.Keeper.GasPriceWith(ctx, p)
	if err != nil {
		return nil, err
	}
	fee := price.MulInt64(types.GasPer100k).Ceil().TruncateInt()
	usd := math.LegacyZeroDec()
	if rate.IsPositive() {
		usd = math.LegacyNewDecFromInt(fee).Quo(rate)
	}
	return &types.QueryGasPriceResponse{GasPrice: price, Source: source, KptrPerUsd: rate, FeePer_100KGas: fee, UsdPer_100KGas: usd, MinGasPrice: p.MinGas()}, nil
}
