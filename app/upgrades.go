package app

import (
	"context"
	"encoding/json"
	"fmt"

	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	upgradetypes "cosmossdk.io/x/upgrade/types"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"

	gatewaytypes "github.com/kaptra-xyz/kaptra/x/gateway/types"
	tokenfactorytypes "github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
)

// UpgradeCrossPairs adds test BTC, ETH, BNB, SOL and HYPE to a running TEST
// network, with no store changes and no reset: it mints them to the faucet
// named in the plan info ({"faucet": "kptr1..."}), writes their metadata and
// lets the order book quote in them, so KPTR/BTC, KPTR/ETH ... markets open.
// On a chain id without "test" or "local" it changes nothing.
const UpgradeCrossPairs = "v3-cross-pairs"

// UpgradeStopOrders turns on stop orders in the order book (stop-loss and
// take-profit, MsgPlaceStopOrder / MsgCancelStopOrders, fired in the order
// book's end blocker). The new state lives under new prefixes of the existing
// order book store, so there is no store change and nothing to migrate.
const UpgradeStopOrders = "v4-stop-orders"

// UpgradeOrderbookGuard changes order matching only: the unfilled part of an
// order that still crosses the book (after max_fills or self-trades) is
// returned instead of resting, so nobody can print a trade at an off-market
// price and fire other people's stop orders. No store or state changes.
const UpgradeOrderbookGuard = "v5-orderbook-guard"

// UpgradeLaunchSupply lets a launchpad creator choose the total supply of
// their token (1,000 to 1,000,000,000,000 tokens instead of a fixed billion,
// e.g. a game currency) and take up to 20% of it at launch. New optional
// fields in MsgLaunch and Launch only: launches made before keep working, no
// store or state changes.
const UpgradeLaunchSupply = "v6-launch-supply"

// UpgradeCreatorLock closes two economic attacks:
// the creator's share of a launch is held by the launchpad until the curve
// sells out (it could be sold into the curve at once and take the buyers'
// money), and the KPTR buyback trades only in a pool with at least 5,000 of
// the quote. A new store prefix of x/launchpad only, no migration: launches
// made before keep the share their creator already received.
const UpgradeCreatorLock = "v7-creator-lock"

// UpgradeUsdFee prices the token creation fee in dollars ($10 by default)
// and lets the creator pay it in USDC/USDT 1:1 or in KPTR at the launchpad's moving-average price, with the
// old fixed KPTR fee as the fallback while KPTR has no deep market. Dollar
// fees go to the launchpad fee pool (treasury / KPTR buyback and burn).
// Params only: new fields of the tokenfactory params and MsgCreateDenom, no
// store change. It does not depend on any other pending upgrade (v8-groups
// and this one may be applied in any order). The plan info may set the fee
// and the stablecoins; by default the stablecoins are the launchpad's quote
// currencies with 6 decimals:
//
//	{"usd_fee": "10000000", "usd_denoms": ["uusdc", "ibc/..."]}
const UpgradeUsdFee = "v9-usd-fee"

type usdFeeUpgradeInfo struct {
	UsdFee    string   `json:"usd_fee"`
	UsdDenoms []string `json:"usd_denoms"`
}

// UpgradeGateway adds the USDC gateway module (x/gateway) to a running chain.
// The plan's info may name the first operators:
//
//	{"gateway_operators": ["kptr1..."], "gateway_chains": ["base", "stripe-test"]}
//
// "stripe-test" lets a test network credit card payments made in Stripe's
// test mode; a production chain serves "base" only.
const UpgradeGateway = "v2-gateway"

type gatewayUpgradeInfo struct {
	GatewayOperators []string `json:"gateway_operators"`
	GatewayChains    []string `json:"gateway_chains"`
}

// RegisterUpgradeHandlers registers on-chain upgrade handlers.
func (app *KaptraApp) RegisterUpgradeHandlers() {
	app.UpgradeKeeper.SetUpgradeHandler(UpgradeGateway,
		func(ctx context.Context, plan upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			// RunMigrations runs InitGenesis with the default genesis for the
			// new module: Base only, no operators yet.
			vm, err := app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
			if err != nil {
				return nil, err
			}
			var info gatewayUpgradeInfo
			if plan.Info != "" {
				if err := json.Unmarshal([]byte(plan.Info), &info); err != nil {
					sdk.UnwrapSDKContext(ctx).Logger().Info("v2-gateway: plan info is not gateway json, no operators set", "err", err)
					return vm, nil
				}
			}
			if len(info.GatewayOperators) > 0 || len(info.GatewayChains) > 0 {
				p, err := app.GatewayKeeper.Params.Get(ctx)
				if err != nil {
					return nil, err
				}
				if len(info.GatewayOperators) > 0 {
					p.Operators = info.GatewayOperators
				}
				if len(info.GatewayChains) > 0 {
					p.Chains = info.GatewayChains
				}
				if err := p.Validate(); err != nil {
					// never halt the chain over a typo: governance can set them later
					sdk.UnwrapSDKContext(ctx).Logger().Error("v2-gateway: operators and chains not set", "err", err)
					return vm, nil
				}
				if err := app.GatewayKeeper.Params.Set(ctx, p); err != nil {
					return nil, err
				}
			}
			return vm, nil
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeCrossPairs,
		func(ctx context.Context, plan upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
			if err != nil {
				return nil, err
			}
			return vm, app.addTestCoins(ctx, plan.Info)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeStopOrders,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			if err := app.OrderbookKeeper.NextStopID.Set(ctx, 1); err != nil {
				return nil, err
			}
			return app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeOrderbookGuard,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			return app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeLaunchSupply,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			return app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeCreatorLock,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			return app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeUsdFee,
		func(ctx context.Context, plan upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
			if err != nil {
				return nil, err
			}
			return vm, app.setUsdFee(ctx, plan.Info)
		})

	upgradeInfo, err := app.UpgradeKeeper.ReadUpgradeInfoFromDisk()
	if err != nil {
		panic(fmt.Errorf("failed to read upgrade info from disk: %w", err))
	}
	if upgradeInfo.Name == UpgradeGateway && !app.UpgradeKeeper.IsSkipHeight(upgradeInfo.Height) {
		app.SetStoreLoader(upgradetypes.UpgradeStoreLoader(upgradeInfo.Height, &storetypes.StoreUpgrades{
			Added: []string{gatewaytypes.StoreKey},
		}))
	}
}

// setUsdFee writes the dollar creation fee into the tokenfactory params. Bad
// plan info is logged and replaced by the defaults, never fails the upgrade.
func (app *KaptraApp) setUsdFee(ctx context.Context, info string) error {
	log := sdk.UnwrapSDKContext(ctx).Logger().With("upgrade", UpgradeUsdFee)
	p, err := app.TokenFactoryKeeper.Params.Get(ctx)
	if err != nil {
		return err
	}
	var in usdFeeUpgradeInfo
	if info != "" {
		if err := json.Unmarshal([]byte(info), &in); err != nil {
			log.Info("plan info is not json, using the defaults", "err", err)
			in = usdFeeUpgradeInfo{}
		}
	}
	p.UsdFee = tokenfactorytypes.DefaultUsdFee
	if in.UsdFee != "" {
		if v, ok := math.NewIntFromString(in.UsdFee); ok && !v.IsNegative() {
			p.UsdFee = v
		} else {
			log.Error("bad usd_fee in the plan info, using $10", "usd_fee", in.UsdFee)
		}
	}
	p.UsdDenoms = nil
	if in.UsdDenoms != nil {
		p.UsdDenoms = in.UsdDenoms
	} else {
		lp, err := app.LaunchpadKeeper.Params.Get(ctx)
		if err != nil {
			return err
		}
		for _, q := range lp.Quotes {
			if q.Decimals == 6 && q.Denom != tokenfactorytypes.NativeDenom {
				p.UsdDenoms = append(p.UsdDenoms, q.Denom)
			}
		}
	}
	if err := p.Validate(); err != nil {
		log.Error("usd fee params invalid, keeping the fixed KPTR fee", "err", err)
		return nil
	}
	log.Info("token creation fee in dollars", "usd_fee", p.UsdFee.String(), "usd_denoms", p.UsdDenoms)
	return app.TokenFactoryKeeper.Params.Set(ctx, p)
}
