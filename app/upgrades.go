package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	upgradetypes "cosmossdk.io/x/upgrade/types"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"

	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	"github.com/cosmos/cosmos-sdk/x/group"

	capturetypes "github.com/kaptra-xyz/kaptra/x/capture/types"
	emissiontypes "github.com/kaptra-xyz/kaptra/x/emission/types"
	gatewaytypes "github.com/kaptra-xyz/kaptra/x/gateway/types"
	guardtypes "github.com/kaptra-xyz/kaptra/x/guard/types"
	reservetypes "github.com/kaptra-xyz/kaptra/x/reserve/types"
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

// UpgradeGroups adds the group module (x/group) for the council, treasury and
// gateway accounts: an m-of-n group policy whose members vote one by one with
// their own keys. Unlike a legacy amino multisig it accepts secp256r1 members
// (a signing key kept in an iPhone's Secure Enclave) and lets the other
// members replace a lost key by a vote. New store only, nothing migrates.
const UpgradeGroups = "v8-groups"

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

// UpgradeMarketGuard closes the market attacks found by the second external
// review (2026-12-10), with no new store:
//   - orderbook: stop orders watch only fills worth at least 20 minimum
//     orders (a dust trade between two own accounts no longer fires a
//     stranger's stop); stops fire one per market side per round (no market
//     can hold back another); the end blocker walks only markets that have
//     stops; a buying taker pays the rounding, never the resting seller.
//   - launchpad: the creator's share is paid out evenly over 90 days after
//     the token moves to the exchange (decision of the project owner,
//     2026-12-10); the reference price moves at most 1% per block; the
//     buyback and the dollar fee need at least 10,000 KPTR in the pool; a fee
//     in a coin the launchpad does not trade goes to the treasury; export and
//     import keep the creator shares and the reference prices.
//   - tokenfactory: the KPTR fee priced from the market stays within 1/5 and
//     5 times the fixed KPTR fee.
//
// The handler seeds the stop price of every market from its last price and
// lists the markets with waiting stops. It also carries v8-groups in main:
// the network already runs x/group.
const UpgradeMarketGuard = "v10-market-guard"

// UpgradePQGuard adds post-quantum protection beyond ML-DSA accounts:
//   - x/guard: a guarded account's coins leave it only through transfers that
//     wait in public (1 minute to 30 days) and that the owner or a guardian
//     can cancel; changes to the guard wait too; a guardian can give the
//     account a new key after a recovery delay when the owner lost theirs;
//   - key rotation: an account gets a new key (classic or post-quantum) and
//     keeps its address and balances (MsgRotateKey), so moving to ML-DSA no
//     longer needs a transfer to a new address;
//   - SLH-DSA-SHA2-128s keys (FIPS 205, hash-based) as the backup scheme next
//     to ML-DSA-44; the post-quantum-only mode accepts both;
//   - gas simulation for accounts whose ML-DSA key is already on chain no
//     longer panics (the key is registered in the SDK's amino codec).
//
// The handler only creates the guard store (default genesis: no guards).
const UpgradePQGuard = "v12-pq-guard"

// UpgradeUsdGas prices the network fee in dollars: $0.0005 per 100,000 gas
// (about one plain transfer, such as a game reward) at the launchpad's
// moving-average KPTR price, the price the $10 token fee already uses, so
// fees stay cheap when KPTR grows. The gas price stays within 0.00001 and
// 0.0025 ukptr per gas: never dearer than the 0.0025 every node asked
// before, and 0.0025 while KPTR has no deep, warmed-up market. Every node
// asks the same price (minimum-gas-prices in app.toml no longer applies) and
// blocks reject transactions below min_gas_price. Params only: three new
// fields of the emission params, no store change. The plan info may set them
// (ukptr per gas, micro-dollars per gas):
//
//	{"usd_gas_price": "0.005", "min_gas_price": "0.00001", "max_gas_price": "0.0025"}
//
// It comes after v12-pq-guard (the binary carries x/guard).
const UpgradeUsdGas = "v13-usd-gas"

type usdGasUpgradeInfo struct {
	UsdGasPrice string `json:"usd_gas_price"`
	MinGasPrice string `json:"min_gas_price"`
	MaxGasPrice string `json:"max_gas_price"`
}

// UpgradeCapture adds the capture module (x/capture, "capture and forward"):
// a document's sha256 fingerprint signed by 1 to 8 parties (a buyer, a
// seller, a witness), invitations by QR code for parties whose account is not
// known yet, an optional reference to an outside legal signature (e.g.
// Mexico's e.firma), and rights handed from holder to holder with their
// history (tickets, warranties, parcels). New store only, nothing migrates.
// It comes after v13-usd-gas (the binary carries x/guard and the dollar gas).
const UpgradeCapture = "v14-capture"

// UpgradeConfirm brings "protected transfers" to a running chain (the
// mainnet has them from genesis): a guard may name a second key (confirmer);
// the account's transfers then wait frozen for the receiver until that key
// confirms them (final at once) and go back when the window passes; the
// receiver may reject one or refuse protected transfers altogether. The
// handler fills the new receiver index for transfers already waiting; the
// new fields of stored guards and transfers read as empty.
const UpgradeConfirm = "v15-confirm"

// UpgradeMarketGuardFixes closes the findings of a validator's review
// (2026-12-22), with no new store:
//   - orderbook: a partly filled buy rests only what its escrow covers, so it
//     can no longer make every sell that reaches it fail; stops need a coin
//     that exists and a market that has traded; the end blocker works from a
//     queue of markets whose price moved (idle stops cost nothing, markets
//     take turns, fills per block are bounded) and a fired stop cut short by
//     the fill limit goes on instead of being dropped;
//   - guard: the fee of a guarded account is limited (KPTR only, twice the
//     highest gas price, 1,000,000 gas per block); the second key confirms a
//     change by its id; the owner can remove the guard without the second key
//     after 30 days; transfers and changes have separate limits per block;
//   - tokenfactory: the admin of a token can cap its supply after creation, and
//     a cap can only go down;
//   - the handlers of upgrades the mainnet had from genesis are not registered
//     there, and a proposal that names one is refused.
//
// The handler queues the markets with waiting stops and numbers the waiting
// changes.
const UpgradeMarketGuardFixes = "v18-market-guard-fixes"

// UpgradeReserve adds the KPTR reserve (x/reserve): buyers pay dollars into a
// common reserve and get KPTR, the price follows the dollars and the KPTR
// burned, and everyone can sell back what they bought. New store only. It
// starts closed: governance opens it with MsgOpen (coin, first price, limits)
// after somebody hands it KPTR to sell.
//
// The plan's info may carry the terms, so that one vote upgrades and opens:
//
//	{"reserve": {"quote_denom": "...", "virtual_quote": "...", "stock": "...", "params": {...}}}
//
// The KPTR for sale is then sent to the module's address before the height. If
// it is not there, or the terms are wrong, the upgrade goes on and the reserve
// stays closed.
const UpgradeReserve = "v19-reserve"

// mainnetChainPrefix starts the chain id of the main network
// (kaptra-mainnet-1), which began with the state of v15-confirm.
const mainnetChainPrefix = "kaptra-mainnet-"

// beforeMainnet lists the upgrades the test network went through before the
// main network started. Run there, their handlers would reset settings and
// counters.
var beforeMainnet = []string{
	UpgradeGateway, UpgradeCrossPairs, UpgradeStopOrders, UpgradeOrderbookGuard, UpgradeLaunchSupply, UpgradeCreatorLock, UpgradeGroups,
	UpgradeUsdFee, UpgradeMarketGuard, UpgradePQGuard, UpgradeUsdGas, UpgradeCapture, UpgradeConfirm,
}

func isMainnet(chainID string) bool { return strings.HasPrefix(chainID, mainnetChainPrefix) }

// upgradeNameHooks refuses a mainnet proposal for an upgrade from before the
// mainnet. Without a handler such a plan would stop every node at its height.
type upgradeNameHooks struct {
	govtypes.MultiGovHooks // the other hooks: none
	app                    *KaptraApp
}

func (h upgradeNameHooks) AfterProposalSubmission(ctx context.Context, id uint64) error {
	if !isMainnet(sdk.UnwrapSDKContext(ctx).ChainID()) {
		return nil
	}
	p, err := h.app.GovKeeper.Proposals.Get(ctx, id)
	if err != nil {
		return err
	}
	msgs, err := p.GetMsgs()
	if err != nil {
		return err
	}
	return checkUpgradeNames(msgs)
}

func checkUpgradeNames(msgs []sdk.Msg) error {
	for _, m := range msgs {
		if up, ok := m.(*upgradetypes.MsgSoftwareUpgrade); ok && slices.Contains(beforeMainnet, up.Plan.Name) {
			return fmt.Errorf("upgrade %q belongs to the test network: the main network had it from genesis", up.Plan.Name)
		}
	}
	return nil
}

// claimReserveAccount makes the address of x/reserve a module account. Before
// the upgrade it is an ordinary address: whoever sends a coin there creates a
// plain (or vesting) account, and every trade would then fail on it.
func (app *KaptraApp) claimReserveAccount(ctx context.Context) {
	addr, perms := app.AccountKeeper.GetModuleAddressAndPermissions(reservetypes.ModuleName)
	acc := app.AccountKeeper.GetAccount(ctx, addr)
	if acc == nil {
		return
	}
	if _, ok := acc.(sdk.ModuleAccountI); ok {
		return
	}
	base := authtypes.NewBaseAccount(addr, nil, acc.GetAccountNumber(), acc.GetSequence())
	app.AccountKeeper.SetModuleAccount(ctx, authtypes.NewModuleAccount(base, reservetypes.ModuleName, perms...))
}

// openReserve opens the reserve on the terms in the plan's info, if there are
// any. It never stops the chain: on an error the reserve stays closed and
// governance can open it later.
func (app *KaptraApp) openReserve(ctx context.Context, info string) {
	var terms struct {
		Reserve json.RawMessage `json:"reserve"`
	}
	if json.Unmarshal([]byte(info), &terms) != nil || len(terms.Reserve) == 0 {
		return
	}
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	var msg reservetypes.MsgOpen
	err := app.appCodec.UnmarshalJSON(terms.Reserve, &msg)
	if err == nil {
		cached, write := sdkCtx.CacheContext()
		if err = app.ReserveKeeper.Open(cached, &msg); err == nil {
			write()
		}
	}
	if err != nil {
		sdkCtx.Logger().Error("v19-reserve: the reserve stays closed", "err", err)
	}
}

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
	app.UpgradeKeeper.SetUpgradeHandler(UpgradeMarketGuardFixes,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
			if err != nil {
				return nil, err
			}
			if err := app.OrderbookKeeper.QueueAllStops(ctx); err != nil {
				return nil, err
			}
			return vm, app.GuardKeeper.NumberChanges(ctx)
		})
	app.UpgradeKeeper.SetUpgradeHandler(UpgradeReserve,
		func(ctx context.Context, plan upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			// RunMigrations runs InitGenesis of x/reserve with its default
			// genesis: closed.
			vm, err := app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
			if err != nil {
				return nil, err
			}
			app.claimReserveAccount(ctx)
			app.openReserve(ctx, plan.Info)
			return vm, nil
		})
	upgradeInfo, err := app.UpgradeKeeper.ReadUpgradeInfoFromDisk()
	if err != nil {
		panic(fmt.Errorf("failed to read upgrade info from disk: %w", err))
	}
	if upgradeInfo.Name == UpgradeReserve && !app.UpgradeKeeper.IsSkipHeight(upgradeInfo.Height) {
		app.SetStoreLoader(upgradetypes.UpgradeStoreLoader(upgradeInfo.Height, &storetypes.StoreUpgrades{
			Added: []string{reservetypes.StoreKey},
		}))
	}
	if isMainnet(app.ChainID()) {
		return
	}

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

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeGroups,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			// RunMigrations runs InitGenesis of x/group with its default
			// (empty) genesis.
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

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeMarketGuard,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
			if err != nil {
				return nil, err
			}
			return vm, app.OrderbookKeeper.SeedStopPrices(ctx)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradePQGuard,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			// RunMigrations runs InitGenesis of x/guard with its default genesis.
			return app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeUsdGas,
		func(ctx context.Context, plan upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
			if err != nil {
				return nil, err
			}
			return vm, app.setUsdGas(ctx, plan.Info)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeCapture,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			// RunMigrations runs InitGenesis of x/capture with its default
			// genesis: default limits, first id 1.
			return app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
		})

	app.UpgradeKeeper.SetUpgradeHandler(UpgradeConfirm,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.configurator, fromVM)
			if err != nil {
				return nil, err
			}
			return vm, app.GuardKeeper.BackfillReceivers(ctx)
		})

	if upgradeInfo.Name == UpgradeGateway && !app.UpgradeKeeper.IsSkipHeight(upgradeInfo.Height) {
		app.SetStoreLoader(upgradetypes.UpgradeStoreLoader(upgradeInfo.Height, &storetypes.StoreUpgrades{
			Added: []string{gatewaytypes.StoreKey},
		}))
	}
	if upgradeInfo.Name == UpgradePQGuard && !app.UpgradeKeeper.IsSkipHeight(upgradeInfo.Height) {
		app.SetStoreLoader(upgradetypes.UpgradeStoreLoader(upgradeInfo.Height, &storetypes.StoreUpgrades{
			Added: []string{guardtypes.StoreKey},
		}))
	}
	if upgradeInfo.Name == UpgradeGroups && !app.UpgradeKeeper.IsSkipHeight(upgradeInfo.Height) {
		app.SetStoreLoader(upgradetypes.UpgradeStoreLoader(upgradeInfo.Height, &storetypes.StoreUpgrades{
			Added: []string{group.StoreKey},
		}))
	}
	if upgradeInfo.Name == UpgradeCapture && !app.UpgradeKeeper.IsSkipHeight(upgradeInfo.Height) {
		app.SetStoreLoader(upgradetypes.UpgradeStoreLoader(upgradeInfo.Height, &storetypes.StoreUpgrades{
			Added: []string{capturetypes.StoreKey},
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

// setUsdGas writes the dollar-priced gas price into the emission params. Bad
// plan info is logged and replaced by the defaults, never fails the upgrade.
func (app *KaptraApp) setUsdGas(ctx context.Context, info string) error {
	log := sdk.UnwrapSDKContext(ctx).Logger().With("upgrade", UpgradeUsdGas)
	p, err := app.EmissionKeeper.Params.Get(ctx)
	if err != nil {
		return err
	}
	var in usdGasUpgradeInfo
	if info != "" {
		if err := json.Unmarshal([]byte(info), &in); err != nil {
			log.Info("plan info is not json, using the defaults", "err", err)
			in = usdGasUpgradeInfo{}
		}
	}
	pick := func(name, v string, def math.LegacyDec) math.LegacyDec {
		if v == "" {
			return def
		}
		d, err := math.LegacyNewDecFromStr(v)
		if err != nil || d.IsNegative() {
			log.Error("bad value in the plan info, using the default", "field", name, "value", v)
			return def
		}
		return d
	}
	p.UsdGasPrice = pick("usd_gas_price", in.UsdGasPrice, emissiontypes.DefaultUsdGasPrice)
	p.MinGasPrice = pick("min_gas_price", in.MinGasPrice, emissiontypes.DefaultMinGasPrice)
	p.MaxGasPrice = pick("max_gas_price", in.MaxGasPrice, emissiontypes.DefaultMaxGasPrice)
	if err := p.Validate(); err != nil {
		log.Error("gas params from the plan info are invalid, using the defaults", "err", err)
		p.UsdGasPrice, p.MinGasPrice, p.MaxGasPrice = emissiontypes.DefaultUsdGasPrice, emissiontypes.DefaultMinGasPrice, emissiontypes.DefaultMaxGasPrice
	}
	log.Info("network fee in dollars", "usd_gas_price", p.UsdGasPrice.String(), "min_gas_price", p.MinGasPrice.String(), "max_gas_price", p.MaxGasPrice.String())
	return app.EmissionKeeper.Params.Set(ctx, p)
}
