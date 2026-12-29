// Package app wires the Kaptra blockchain application together.
package app

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"

	abci "github.com/cometbft/cometbft/abci/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/gogoproto/proto"
	"github.com/spf13/cast"

	autocliv1 "cosmossdk.io/api/cosmos/autocli/v1"
	reflectionv1 "cosmossdk.io/api/cosmos/reflection/v1"
	"cosmossdk.io/client/v2/autocli"
	clienthelpers "cosmossdk.io/client/v2/helpers"
	"cosmossdk.io/core/appmodule"
	"cosmossdk.io/log"
	storetypes "cosmossdk.io/store/types"
	"cosmossdk.io/x/evidence"
	evidencekeeper "cosmossdk.io/x/evidence/keeper"
	evidencetypes "cosmossdk.io/x/evidence/types"
	"cosmossdk.io/x/feegrant"
	feegrantkeeper "cosmossdk.io/x/feegrant/keeper"
	feegrantmodule "cosmossdk.io/x/feegrant/module"
	"cosmossdk.io/x/tx/signing"
	"cosmossdk.io/x/upgrade"
	upgradekeeper "cosmossdk.io/x/upgrade/keeper"
	upgradetypes "cosmossdk.io/x/upgrade/types"

	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/client/grpc/cmtservice"
	nodeservice "github.com/cosmos/cosmos-sdk/client/grpc/node"
	"github.com/cosmos/cosmos-sdk/codec"
	"github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/runtime"
	runtimeservices "github.com/cosmos/cosmos-sdk/runtime/services"
	"github.com/cosmos/cosmos-sdk/server"
	"github.com/cosmos/cosmos-sdk/server/api"
	"github.com/cosmos/cosmos-sdk/server/config"
	servertypes "github.com/cosmos/cosmos-sdk/server/types"
	"github.com/cosmos/cosmos-sdk/std"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"
	"github.com/cosmos/cosmos-sdk/version"
	"github.com/cosmos/cosmos-sdk/x/auth"
	"github.com/cosmos/cosmos-sdk/x/auth/ante"
	authcodec "github.com/cosmos/cosmos-sdk/x/auth/codec"
	authkeeper "github.com/cosmos/cosmos-sdk/x/auth/keeper"
	"github.com/cosmos/cosmos-sdk/x/auth/posthandler"
	authsims "github.com/cosmos/cosmos-sdk/x/auth/simulation"
	"github.com/cosmos/cosmos-sdk/x/auth/tx"
	authtx "github.com/cosmos/cosmos-sdk/x/auth/tx"
	txmodule "github.com/cosmos/cosmos-sdk/x/auth/tx/config"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/cosmos/cosmos-sdk/x/auth/vesting"
	vestingtypes "github.com/cosmos/cosmos-sdk/x/auth/vesting/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	authzkeeper "github.com/cosmos/cosmos-sdk/x/authz/keeper"
	authzmodule "github.com/cosmos/cosmos-sdk/x/authz/module"
	"github.com/cosmos/cosmos-sdk/x/bank"
	bankkeeper "github.com/cosmos/cosmos-sdk/x/bank/keeper"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	consensus "github.com/cosmos/cosmos-sdk/x/consensus"
	consensusparamkeeper "github.com/cosmos/cosmos-sdk/x/consensus/keeper"
	consensusparamtypes "github.com/cosmos/cosmos-sdk/x/consensus/types"
	distr "github.com/cosmos/cosmos-sdk/x/distribution"
	distrkeeper "github.com/cosmos/cosmos-sdk/x/distribution/keeper"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	"github.com/cosmos/cosmos-sdk/x/genutil"
	genutiltypes "github.com/cosmos/cosmos-sdk/x/genutil/types"
	"github.com/cosmos/cosmos-sdk/x/gov"
	govclient "github.com/cosmos/cosmos-sdk/x/gov/client"
	govkeeper "github.com/cosmos/cosmos-sdk/x/gov/keeper"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	govv1beta1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1beta1"
	"github.com/cosmos/cosmos-sdk/x/group"
	groupkeeper "github.com/cosmos/cosmos-sdk/x/group/keeper"
	groupmodule "github.com/cosmos/cosmos-sdk/x/group/module"
	"github.com/cosmos/cosmos-sdk/x/slashing"
	slashingkeeper "github.com/cosmos/cosmos-sdk/x/slashing/keeper"
	slashingtypes "github.com/cosmos/cosmos-sdk/x/slashing/types"
	"github.com/cosmos/cosmos-sdk/x/staking"
	stakingkeeper "github.com/cosmos/cosmos-sdk/x/staking/keeper"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"

	ibctransfer "github.com/cosmos/ibc-go/v10/modules/apps/transfer"
	ibctransferkeeper "github.com/cosmos/ibc-go/v10/modules/apps/transfer/keeper"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	transferv2 "github.com/cosmos/ibc-go/v10/modules/apps/transfer/v2"
	ibc "github.com/cosmos/ibc-go/v10/modules/core"
	porttypes "github.com/cosmos/ibc-go/v10/modules/core/05-port/types"
	ibcapi "github.com/cosmos/ibc-go/v10/modules/core/api"
	ibcexported "github.com/cosmos/ibc-go/v10/modules/core/exported"
	ibckeeper "github.com/cosmos/ibc-go/v10/modules/core/keeper"
	ibctm "github.com/cosmos/ibc-go/v10/modules/light-clients/07-tendermint"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
	"github.com/kaptra-xyz/kaptra/crypto/slhdsa"
	agentkeeper "github.com/kaptra-xyz/kaptra/x/agent/keeper"
	agent "github.com/kaptra-xyz/kaptra/x/agent/module"
	agenttypes "github.com/kaptra-xyz/kaptra/x/agent/types"
	capturekeeper "github.com/kaptra-xyz/kaptra/x/capture/keeper"
	capture "github.com/kaptra-xyz/kaptra/x/capture/module"
	capturetypes "github.com/kaptra-xyz/kaptra/x/capture/types"

	hyperlanecore "github.com/bcp-innovations/hyperlane-cosmos/x/core"
	hyperlanekeeper "github.com/bcp-innovations/hyperlane-cosmos/x/core/keeper"
	hyperlanetypes "github.com/bcp-innovations/hyperlane-cosmos/x/core/types"
	hyperlanewarp "github.com/bcp-innovations/hyperlane-cosmos/x/warp"
	warpkeeper "github.com/bcp-innovations/hyperlane-cosmos/x/warp/keeper"
	warptypes "github.com/bcp-innovations/hyperlane-cosmos/x/warp/types"
	dexkeeper "github.com/kaptra-xyz/kaptra/x/dex/keeper"
	dex "github.com/kaptra-xyz/kaptra/x/dex/module"
	dextypes "github.com/kaptra-xyz/kaptra/x/dex/types"
	emissionkeeper "github.com/kaptra-xyz/kaptra/x/emission/keeper"
	emission "github.com/kaptra-xyz/kaptra/x/emission/module"
	emissiontypes "github.com/kaptra-xyz/kaptra/x/emission/types"
	guardkeeper "github.com/kaptra-xyz/kaptra/x/guard/keeper"
	guard "github.com/kaptra-xyz/kaptra/x/guard/module"
	guardtypes "github.com/kaptra-xyz/kaptra/x/guard/types"
	launchpadkeeper "github.com/kaptra-xyz/kaptra/x/launchpad/keeper"
	launchpad "github.com/kaptra-xyz/kaptra/x/launchpad/module"
	launchpadtypes "github.com/kaptra-xyz/kaptra/x/launchpad/types"
	orderbookkeeper "github.com/kaptra-xyz/kaptra/x/orderbook/keeper"
	orderbook "github.com/kaptra-xyz/kaptra/x/orderbook/module"
	orderbooktypes "github.com/kaptra-xyz/kaptra/x/orderbook/types"
	paymentskeeper "github.com/kaptra-xyz/kaptra/x/payments/keeper"
	payments "github.com/kaptra-xyz/kaptra/x/payments/module"
	paymentstypes "github.com/kaptra-xyz/kaptra/x/payments/types"

	gatewaykeeper "github.com/kaptra-xyz/kaptra/x/gateway/keeper"
	gateway "github.com/kaptra-xyz/kaptra/x/gateway/module"
	gatewaytypes "github.com/kaptra-xyz/kaptra/x/gateway/types"
	permissionskeeper "github.com/kaptra-xyz/kaptra/x/permissions/keeper"
	permissions "github.com/kaptra-xyz/kaptra/x/permissions/module"
	permissionstypes "github.com/kaptra-xyz/kaptra/x/permissions/types"
	reservekeeper "github.com/kaptra-xyz/kaptra/x/reserve/keeper"
	reserve "github.com/kaptra-xyz/kaptra/x/reserve/module"
	reservetypes "github.com/kaptra-xyz/kaptra/x/reserve/types"
	tokenfactorykeeper "github.com/kaptra-xyz/kaptra/x/tokenfactory/keeper"
	tokenfactory "github.com/kaptra-xyz/kaptra/x/tokenfactory/module"
	tokenfactorytypes "github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
)

var (
	// DefaultNodeHome is the default home directory of the node (~/.kaptra).
	DefaultNodeHome string

	// maccPerms lists module accounts and their permissions.
	// Only the IBC transfer module may mint, and only IBC vouchers (ibc/...
	// denoms for tokens that came from other chains, e.g. USDC). Minting the
	// native denom is refused by a bank-level restriction (see NewKaptraApp).
	maccPerms = map[string][]string{
		authtypes.FeeCollectorName:     nil,
		distrtypes.ModuleName:          nil,
		stakingtypes.BondedPoolName:    {authtypes.Burner, authtypes.Staking},
		stakingtypes.NotBondedPoolName: {authtypes.Burner, authtypes.Staking},
		govtypes.ModuleName:            {authtypes.Burner},
		emissiontypes.ModuleName:       {authtypes.Burner},
		ibctransfertypes.ModuleName:    {authtypes.Minter, authtypes.Burner},
		// tokenfactory mints only user tokens (factory/{creator}/{subdenom})
		// and burns the creation fee and tokens their holders burn.
		tokenfactorytypes.ModuleName: {authtypes.Minter, authtypes.Burner},
		// dex holds pool reserves and burns the pool creation fee.
		dextypes.ModuleName: {authtypes.Burner},
		// orderbook holds the escrow of resting orders.
		orderbooktypes.ModuleName: nil,
		// launchpad holds curve reserves and burns the KPTR it buys back.
		launchpadtypes.ModuleName: {authtypes.Burner},
		// the USDC gateway mints deposits and burns withdrawals
		gatewaytypes.ModuleName: {authtypes.Minter, authtypes.Burner},
		// guard holds the coins of waiting transfers of guarded accounts
		guardtypes.ModuleName: nil,
		// reserve holds the KPTR for sale and the buyers' dollars, and burns KPTR
		// its holders burn
		reservetypes.ModuleName: {authtypes.Burner},
		// Hyperlane: the core module holds interchain gas payments; warp holds
		// the KPTR locked while it is on another chain (collateral routes only,
		// so neither may mint).
		hyperlanetypes.ModuleName: nil,
		warptypes.ModuleName:      nil,
	}
)

var (
	_ runtime.AppI            = (*KaptraApp)(nil)
	_ servertypes.Application = (*KaptraApp)(nil)
)

// KaptraApp is the Kaptra ABCI application.
type KaptraApp struct {
	*baseapp.BaseApp
	legacyAmino       *codec.LegacyAmino
	appCodec          codec.Codec
	txConfig          client.TxConfig
	interfaceRegistry types.InterfaceRegistry

	keys map[string]*storetypes.KVStoreKey

	AccountKeeper         authkeeper.AccountKeeper
	BankKeeper            bankkeeper.BaseKeeper
	StakingKeeper         *stakingkeeper.Keeper
	SlashingKeeper        slashingkeeper.Keeper
	DistrKeeper           distrkeeper.Keeper
	GovKeeper             govkeeper.Keeper
	UpgradeKeeper         *upgradekeeper.Keeper
	EvidenceKeeper        evidencekeeper.Keeper
	ConsensusParamsKeeper consensusparamkeeper.Keeper
	FeeGrantKeeper        feegrantkeeper.Keeper
	AuthzKeeper           authzkeeper.Keeper
	GroupKeeper           groupkeeper.Keeper

	// IBC
	IBCKeeper      *ibckeeper.Keeper // must be a pointer so that SetRouter works
	TransferKeeper ibctransferkeeper.Keeper

	// Kaptra modules
	PermissionsKeeper  permissionskeeper.Keeper
	EmissionKeeper     emissionkeeper.Keeper
	AgentKeeper        agentkeeper.Keeper
	PaymentsKeeper     paymentskeeper.Keeper
	GuardKeeper        guardkeeper.Keeper
	CaptureKeeper      capturekeeper.Keeper
	HyperlaneKeeper    *hyperlanekeeper.Keeper
	WarpKeeper         warpkeeper.Keeper
	GatewayKeeper      gatewaykeeper.Keeper
	ReserveKeeper      reservekeeper.Keeper
	TokenFactoryKeeper tokenfactorykeeper.Keeper
	DexKeeper          dexkeeper.Keeper
	OrderbookKeeper    orderbookkeeper.Keeper
	LaunchpadKeeper    launchpadkeeper.Keeper

	ModuleManager      *module.Manager
	BasicModuleManager module.BasicManager

	configurator module.Configurator
}

func init() {
	var err error
	DefaultNodeHome, err = clienthelpers.GetNodeHomeDirectory(".kaptra")
	if err != nil {
		panic(err)
	}
}

// NewKaptraApp returns a reference to an initialized KaptraApp.
func NewKaptraApp(
	logger log.Logger,
	db dbm.DB,
	traceStore io.Writer,
	loadLatest bool,
	appOpts servertypes.AppOptions,
	baseAppOptions ...func(*baseapp.BaseApp),
) *KaptraApp {
	interfaceRegistry, _ := types.NewInterfaceRegistryWithOptions(types.InterfaceRegistryOptions{
		ProtoFiles: proto.HybridResolver,
		SigningOptions: signing.Options{
			AddressCodec:          address.Bech32Codec{Bech32Prefix: sdk.GetConfig().GetBech32AccountAddrPrefix()},
			ValidatorAddressCodec: address.Bech32Codec{Bech32Prefix: sdk.GetConfig().GetBech32ValidatorAddrPrefix()},
		},
	})
	appCodec := codec.NewProtoCodec(interfaceRegistry)
	legacyAmino := codec.NewLegacyAmino()
	txConfig := tx.NewTxConfig(appCodec, tx.DefaultSignModes)

	std.RegisterLegacyAminoCodec(legacyAmino)
	std.RegisterInterfaces(interfaceRegistry)
	// post-quantum ML-DSA-44 account keys
	mldsa44.RegisterLegacyAminoCodec(legacyAmino)
	mldsa44.RegisterInterfaces(interfaceRegistry)
	// backup post-quantum scheme: SLH-DSA-SHA2-128s (hash-based, FIPS 205)
	slhdsa.RegisterLegacyAminoCodec(legacyAmino)
	slhdsa.RegisterInterfaces(interfaceRegistry)

	bApp := baseapp.NewBaseApp(AppName, logger, db, txConfig.TxDecoder(), baseAppOptions...)
	bApp.SetCommitMultiStoreTracer(traceStore)
	bApp.SetVersion(version.Version)
	bApp.SetInterfaceRegistry(interfaceRegistry)
	bApp.SetTxEncoder(txConfig.TxEncoder())

	keys := storetypes.NewKVStoreKeys(
		authtypes.StoreKey,
		banktypes.StoreKey,
		stakingtypes.StoreKey,
		distrtypes.StoreKey,
		slashingtypes.StoreKey,
		govtypes.StoreKey,
		consensusparamtypes.StoreKey,
		upgradetypes.StoreKey,
		feegrant.StoreKey,
		evidencetypes.StoreKey,
		authzkeeper.StoreKey,
		permissionstypes.StoreKey,
		emissiontypes.StoreKey,
		agenttypes.StoreKey,
		paymentstypes.StoreKey,
		guardtypes.StoreKey,
		capturetypes.StoreKey,
		hyperlanetypes.ModuleName,
		warptypes.ModuleName,
		gatewaytypes.StoreKey,
		reservetypes.StoreKey,
		group.StoreKey,
		tokenfactorytypes.StoreKey,
		ibcexported.StoreKey,
		ibctransfertypes.StoreKey,
		dextypes.StoreKey,
		orderbooktypes.StoreKey,
		launchpadtypes.StoreKey,
	)

	if err := bApp.RegisterStreamingServices(appOpts, keys); err != nil {
		panic(err)
	}

	app := &KaptraApp{
		BaseApp:           bApp,
		legacyAmino:       legacyAmino,
		appCodec:          appCodec,
		txConfig:          txConfig,
		interfaceRegistry: interfaceRegistry,
		keys:              keys,
	}
	govAuthority := authtypes.NewModuleAddress(govtypes.ModuleName).String()

	app.ConsensusParamsKeeper = consensusparamkeeper.NewKeeper(
		appCodec, runtime.NewKVStoreService(keys[consensusparamtypes.StoreKey]), govAuthority, runtime.EventService{},
	)
	bApp.SetParamStore(app.ConsensusParamsKeeper.ParamsStore)

	app.AccountKeeper = authkeeper.NewAccountKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[authtypes.StoreKey]),
		authtypes.ProtoBaseAccount,
		maccPerms,
		authcodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix()),
		sdk.GetConfig().GetBech32AccountAddrPrefix(),
		govAuthority,
	)

	app.BankKeeper = bankkeeper.NewBaseKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[banktypes.StoreKey]),
		app.AccountKeeper,
		BlockedAddresses(),
		govAuthority,
		logger,
	).WithMintCoinsRestriction(NativeMintRestriction)

	txConfig, err := tx.NewTxConfigWithOptions(appCodec, tx.ConfigOptions{
		EnabledSignModes:           tx.DefaultSignModes,
		TextualCoinMetadataQueryFn: txmodule.NewBankKeeperCoinMetadataQueryFn(app.BankKeeper),
	})
	if err != nil {
		panic(err)
	}
	app.txConfig = txConfig

	app.StakingKeeper = stakingkeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[stakingtypes.StoreKey]),
		app.AccountKeeper,
		app.BankKeeper,
		govAuthority,
		authcodec.NewBech32Codec(sdk.GetConfig().GetBech32ValidatorAddrPrefix()),
		authcodec.NewBech32Codec(sdk.GetConfig().GetBech32ConsensusAddrPrefix()),
	)

	app.DistrKeeper = distrkeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[distrtypes.StoreKey]),
		app.AccountKeeper,
		app.BankKeeper,
		app.StakingKeeper,
		authtypes.FeeCollectorName,
		govAuthority,
	)

	app.SlashingKeeper = slashingkeeper.NewKeeper(
		appCodec,
		legacyAmino,
		runtime.NewKVStoreService(keys[slashingtypes.StoreKey]),
		app.StakingKeeper,
		govAuthority,
	)

	app.FeeGrantKeeper = feegrantkeeper.NewKeeper(
		appCodec, runtime.NewKVStoreService(keys[feegrant.StoreKey]), app.AccountKeeper,
	)

	// Kaptra: validator allowlist ("licensed validators").
	app.PermissionsKeeper = permissionskeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[permissionstypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		govAuthority,
	)
	app.PermissionsKeeper.SetStakingKeeper(app.StakingKeeper)

	// Kaptra: hard supply cap, reward reserve and fee burning.
	app.EmissionKeeper = emissionkeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[emissiontypes.StoreKey]),
		app.AccountKeeper,
		app.BankKeeper,
		authtypes.FeeCollectorName,
		govAuthority,
	)

	// Kaptra: spending grants for AI agents (budgets, recipient lists, expiry).
	app.AgentKeeper = agentkeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[agenttypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		app.BankKeeper,
	)

	// Kaptra: protection against a stolen key (x/guard): a guarded account's
	// coins leave it only through transfers that wait and can be cancelled;
	// accounts can get a new (post-quantum) key and keep their address.
	app.GuardKeeper = guardkeeper.NewKeeper(appCodec, runtime.NewKVStoreService(keys[guardtypes.StoreKey]), app.AccountKeeper, app.BankKeeper)
	app.BankKeeper.AppendSendRestriction(app.GuardKeeper.SendRestriction)

	// Kaptra: invoice payments for AI services (x402). 1% of every payment
	// goes to the community pool; agents pay within their x/agent grant.
	app.PaymentsKeeper = paymentskeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[paymentstypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		app.BankKeeper,
		app.DistrKeeper,
		app.AgentKeeper,
		govAuthority,
	)

	// Kaptra: capture and forward. Fingerprints of documents signed by
	// their parties (contracts, receipts, certificates) and rights handed
	// from one holder to the next (tickets, warranties, parcels).
	app.CaptureKeeper = capturekeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[capturetypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		govAuthority,
	)

	// Hyperlane (bridge to EVM chains). Mailboxes, security modules (ISM) and
	// warp routes are created by transactions; only collateral routes are
	// enabled: KPTR is locked here and its copy lives on the other chain.
	hypKeeper := hyperlanekeeper.NewKeeper(
		appCodec,
		app.AccountKeeper.AddressCodec(),
		runtime.NewKVStoreService(keys[hyperlanetypes.ModuleName]),
		govAuthority,
		app.BankKeeper,
	)
	app.HyperlaneKeeper = &hypKeeper
	app.WarpKeeper = warpkeeper.NewKeeper(
		appCodec,
		app.AccountKeeper.AddressCodec(),
		runtime.NewKVStoreService(keys[warptypes.ModuleName]),
		govAuthority,
		app.BankKeeper,
		app.HyperlaneKeeper,
		[]int32{int32(warptypes.HYP_TOKEN_TYPE_COLLATERAL)},
	)

	// Kaptra: USDC gateway. Dollars bought with a card arrive as USDC on Base;
	// licensed operators confirm them and the module mints the same amount here.
	app.GatewayKeeper = gatewaykeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[gatewaytypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		app.BankKeeper,
		govAuthority,
	)

	// Kaptra: KPTR for dollars from a common reserve, and back, within limits.
	app.ReserveKeeper = reservekeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[reservetypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		app.AccountKeeper,
		app.BankKeeper,
		govAuthority,
	)

	// Kaptra: anyone can issue their own token for a fee in KPTR.
	app.TokenFactoryKeeper = tokenfactorykeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[tokenfactorytypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		app.AccountKeeper,
		app.BankKeeper,
		authtypes.FeeCollectorName,
		govAuthority,
	)

	// Kaptra: on-chain exchange (constant-product pools).
	app.DexKeeper = dexkeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[dextypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		app.AccountKeeper,
		app.BankKeeper,
		govAuthority,
	)

	// Kaptra: order book (limit orders next to the pools), taker fee to stakers.
	app.OrderbookKeeper = orderbookkeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[orderbooktypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		app.AccountKeeper,
		app.BankKeeper,
		authtypes.FeeCollectorName,
		govAuthority,
	)

	// Kaptra: token launchpad (bonding curves, fees in USDC/USDT).
	app.LaunchpadKeeper = launchpadkeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[launchpadtypes.StoreKey]),
		app.AccountKeeper.AddressCodec(),
		app.AccountKeeper,
		app.BankKeeper,
		app.TokenFactoryKeeper,
		launchpadDex{app.DexKeeper},
		govAuthority,
	)
	// the exchange must not list a token against its curve's quote before
	// the curve sells out, or the launch could never move to the exchange.
	app.DexKeeper.SetListingGuard(app.LaunchpadKeeper)
	// the token creation fee in dollars: KPTR priced and dollar fees split
	// (treasury / KPTR buyback) by the launchpad, since v9-usd-fee.
	app.TokenFactoryKeeper.SetFeeRouter(app.LaunchpadKeeper)
	// the network fee follows the dollar at the same KPTR price (v13-usd-gas)
	app.EmissionKeeper.SetKptrPricer(launchpadKptrPricer{app})

	// NOTE: the permissions hook rejects validators that are not allowlisted.
	app.StakingKeeper.SetHooks(
		stakingtypes.NewMultiStakingHooks(
			app.PermissionsKeeper.Hooks(),
			app.DistrKeeper.Hooks(),
			app.SlashingKeeper.Hooks(),
		),
	)

	app.AuthzKeeper = authzkeeper.NewKeeper(
		runtime.NewKVStoreService(keys[authzkeeper.StoreKey]),
		appCodec,
		app.MsgServiceRouter(),
		app.AccountKeeper,
	)

	// x/group holds the council, treasury and gateway accounts on mainnet:
	// each member votes with their own key, so members can use keys that a
	// legacy amino multisig cannot hold (secp256r1 from an iPhone's Secure
	// Enclave), and a lost key is replaced by a vote of the others.
	groupConfig := group.DefaultConfig()
	groupConfig.MaxMetadataLen = 1024
	app.GroupKeeper = groupkeeper.NewKeeper(keys[group.StoreKey], appCodec, app.MsgServiceRouter(), app.AccountKeeper, groupConfig)

	skipUpgradeHeights := map[int64]bool{}
	for _, h := range cast.ToIntSlice(appOpts.Get(server.FlagUnsafeSkipUpgrades)) {
		skipUpgradeHeights[int64(h)] = true
	}
	homePath := cast.ToString(appOpts.Get(flags.FlagHome))
	app.UpgradeKeeper = upgradekeeper.NewKeeper(
		skipUpgradeHeights,
		runtime.NewKVStoreService(keys[upgradetypes.StoreKey]),
		appCodec,
		homePath,
		app.BaseApp,
		govAuthority,
	)

	// IBC: core + fungible token transfer (ICS-20) + Tendermint light client.
	app.IBCKeeper = ibckeeper.NewKeeper(
		appCodec, runtime.NewKVStoreService(keys[ibcexported.StoreKey]), nil, app.UpgradeKeeper, govAuthority,
	)
	app.TransferKeeper = ibctransferkeeper.NewKeeper(
		appCodec, runtime.NewKVStoreService(keys[ibctransfertypes.StoreKey]), nil,
		app.IBCKeeper.ChannelKeeper,
		app.IBCKeeper.ChannelKeeper,
		app.MsgServiceRouter(),
		app.AccountKeeper, app.BankKeeper,
		govAuthority,
	)
	ibcRouter := porttypes.NewRouter()
	ibcRouter.AddRoute(ibctransfertypes.ModuleName, ibctransfer.NewIBCModule(app.TransferKeeper))
	ibcRouterV2 := ibcapi.NewRouter()
	ibcRouterV2.AddRoute(ibctransfertypes.PortID, transferv2.NewIBCModule(app.TransferKeeper))
	app.IBCKeeper.SetRouter(ibcRouter)
	app.IBCKeeper.SetRouterV2(ibcRouterV2)
	clientKeeper := app.IBCKeeper.ClientKeeper
	tmLightClientModule := ibctm.NewLightClientModule(appCodec, clientKeeper.GetStoreProvider())
	clientKeeper.AddRoute(ibctm.ModuleName, &tmLightClientModule)

	govRouter := govv1beta1.NewRouter()
	govRouter.AddRoute(govtypes.RouterKey, govv1beta1.ProposalHandler)
	govKeeper := govkeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[govtypes.StoreKey]),
		app.AccountKeeper,
		app.BankKeeper,
		app.StakingKeeper,
		app.DistrKeeper,
		app.MsgServiceRouter(),
		govtypes.DefaultConfig(),
		govAuthority,
	)
	govKeeper.SetLegacyRouter(govRouter)
	app.GovKeeper = *govKeeper.SetHooks(upgradeNameHooks{app: app})

	evidenceKeeper := evidencekeeper.NewKeeper(
		appCodec,
		runtime.NewKVStoreService(keys[evidencetypes.StoreKey]),
		app.StakingKeeper,
		app.SlashingKeeper,
		app.AccountKeeper.AddressCodec(),
		runtime.ProvideCometInfoService(),
	)
	app.EvidenceKeeper = *evidenceKeeper

	/****  Module Options ****/

	app.ModuleManager = module.NewManager(
		genutil.NewAppModule(app.AccountKeeper, app.StakingKeeper, app, txConfig),
		auth.NewAppModule(appCodec, app.AccountKeeper, authsims.RandomGenesisAccounts, nil),
		vesting.NewAppModule(app.AccountKeeper, app.BankKeeper),
		bank.NewAppModule(appCodec, app.BankKeeper, app.AccountKeeper, nil),
		feegrantmodule.NewAppModule(appCodec, app.AccountKeeper, app.BankKeeper, app.FeeGrantKeeper, app.interfaceRegistry),
		gov.NewAppModule(appCodec, &app.GovKeeper, app.AccountKeeper, app.BankKeeper, nil),
		slashing.NewAppModule(appCodec, app.SlashingKeeper, app.AccountKeeper, app.BankKeeper, app.StakingKeeper, nil, app.interfaceRegistry),
		distr.NewAppModule(appCodec, app.DistrKeeper, app.AccountKeeper, app.BankKeeper, app.StakingKeeper, nil),
		staking.NewAppModule(appCodec, app.StakingKeeper, app.AccountKeeper, app.BankKeeper, nil),
		upgrade.NewAppModule(app.UpgradeKeeper, app.AccountKeeper.AddressCodec()),
		evidence.NewAppModule(app.EvidenceKeeper),
		authzmodule.NewAppModule(appCodec, app.AuthzKeeper, app.AccountKeeper, app.BankKeeper, app.interfaceRegistry),
		groupmodule.NewAppModule(appCodec, app.GroupKeeper, app.AccountKeeper, app.BankKeeper, app.interfaceRegistry),
		consensus.NewAppModule(appCodec, app.ConsensusParamsKeeper),
		permissions.NewAppModule(app.PermissionsKeeper),
		emission.NewAppModule(app.EmissionKeeper),
		agent.NewAppModule(app.AgentKeeper),
		payments.NewAppModule(app.PaymentsKeeper),
		guard.NewAppModule(app.GuardKeeper),
		capture.NewAppModule(app.CaptureKeeper),
		hyperlanecore.NewAppModule(appCodec, app.HyperlaneKeeper),
		hyperlanewarp.NewAppModule(appCodec, app.WarpKeeper),
		gateway.NewAppModule(app.GatewayKeeper),
		reserve.NewAppModule(app.ReserveKeeper),
		tokenfactory.NewAppModule(app.TokenFactoryKeeper),
		ibc.NewAppModule(app.IBCKeeper),
		ibctransfer.NewAppModule(app.TransferKeeper),
		ibctm.NewAppModule(tmLightClientModule),
		dex.NewAppModule(app.DexKeeper),
		orderbook.NewAppModule(app.OrderbookKeeper),
		launchpad.NewAppModule(app.LaunchpadKeeper),
	)

	app.BasicModuleManager = module.NewBasicManagerFromManager(
		app.ModuleManager,
		map[string]module.AppModuleBasic{
			genutiltypes.ModuleName: genutil.NewAppModuleBasic(genutiltypes.DefaultMessageValidator),
			govtypes.ModuleName:     gov.NewAppModuleBasic([]govclient.ProposalHandler{}),
		})
	app.BasicModuleManager.RegisterLegacyAminoCodec(legacyAmino)
	app.BasicModuleManager.RegisterInterfaces(interfaceRegistry)

	if err := interfaceRegistry.SigningContext().Validate(); err != nil {
		panic(err)
	}

	app.ModuleManager.SetOrderPreBlockers(
		upgradetypes.ModuleName,
		authtypes.ModuleName,
	)
	// emission must run before distribution: it burns part of the previous
	// block's fees and tops up the fee collector with the block reward, which
	// distribution then pays out to validators and delegators.
	app.ModuleManager.SetOrderBeginBlockers(
		emissiontypes.ModuleName,
		launchpadtypes.ModuleName,
		distrtypes.ModuleName,
		slashingtypes.ModuleName,
		evidencetypes.ModuleName,
		stakingtypes.ModuleName,
		ibcexported.ModuleName,
		ibctransfertypes.ModuleName,
		genutiltypes.ModuleName,
		authz.ModuleName,
	)
	// permissions must run before staking so that jailing a revoked validator
	// takes effect in the same block.
	app.ModuleManager.SetOrderEndBlockers(
		govtypes.ModuleName,
		group.ModuleName,
		permissionstypes.ModuleName,
		stakingtypes.ModuleName,
		genutiltypes.ModuleName,
		feegrant.ModuleName,
		ibcexported.ModuleName,
		ibctransfertypes.ModuleName,
		launchpadtypes.ModuleName,
		orderbooktypes.ModuleName,
		guardtypes.ModuleName,
		emissiontypes.ModuleName,
	)

	// NOTE: permissions must be initialized before genutil, so that genesis
	// transactions (gentx) of allowlisted validators pass the allowlist hook.
	// emission comes after bank so that it can check the total supply.
	genesisModuleOrder := []string{
		authtypes.ModuleName,
		banktypes.ModuleName,
		distrtypes.ModuleName,
		permissionstypes.ModuleName,
		stakingtypes.ModuleName,
		slashingtypes.ModuleName,
		govtypes.ModuleName,
		emissiontypes.ModuleName,
		agenttypes.ModuleName,
		paymentstypes.ModuleName,
		guardtypes.ModuleName,
		capturetypes.ModuleName,
		hyperlanetypes.ModuleName,
		warptypes.ModuleName,
		gatewaytypes.ModuleName,
		reservetypes.ModuleName,
		tokenfactorytypes.ModuleName,
		ibcexported.ModuleName,
		ibctransfertypes.ModuleName,
		dextypes.ModuleName,
		orderbooktypes.ModuleName,
		launchpadtypes.ModuleName,
		genutiltypes.ModuleName,
		evidencetypes.ModuleName,
		authz.ModuleName,
		group.ModuleName,
		feegrant.ModuleName,
		upgradetypes.ModuleName,
		vestingtypes.ModuleName,
		consensusparamtypes.ModuleName,
	}
	exportModuleOrder := []string{
		consensusparamtypes.ModuleName,
		authtypes.ModuleName,
		banktypes.ModuleName,
		distrtypes.ModuleName,
		permissionstypes.ModuleName,
		stakingtypes.ModuleName,
		slashingtypes.ModuleName,
		govtypes.ModuleName,
		emissiontypes.ModuleName,
		agenttypes.ModuleName,
		paymentstypes.ModuleName,
		guardtypes.ModuleName,
		capturetypes.ModuleName,
		hyperlanetypes.ModuleName,
		warptypes.ModuleName,
		gatewaytypes.ModuleName,
		reservetypes.ModuleName,
		tokenfactorytypes.ModuleName,
		ibcexported.ModuleName,
		ibctransfertypes.ModuleName,
		dextypes.ModuleName,
		orderbooktypes.ModuleName,
		launchpadtypes.ModuleName,
		genutiltypes.ModuleName,
		evidencetypes.ModuleName,
		authz.ModuleName,
		group.ModuleName,
		feegrant.ModuleName,
		upgradetypes.ModuleName,
		vestingtypes.ModuleName,
	}
	app.ModuleManager.SetOrderInitGenesis(genesisModuleOrder...)
	app.ModuleManager.SetOrderExportGenesis(exportModuleOrder...)

	app.configurator = module.NewConfigurator(app.appCodec, app.MsgServiceRouter(), app.GRPCQueryRouter())
	if err := app.ModuleManager.RegisterServices(app.configurator); err != nil {
		panic(err)
	}

	app.RegisterUpgradeHandlers()

	autocliv1.RegisterQueryServer(app.GRPCQueryRouter(), runtimeservices.NewAutoCLIQueryService(app.ModuleManager.Modules))

	reflectionSvc, err := runtimeservices.NewReflectionService()
	if err != nil {
		panic(err)
	}
	reflectionv1.RegisterReflectionServiceServer(app.GRPCQueryRouter(), reflectionSvc)

	app.MountKVStores(keys)

	app.SetInitChainer(app.InitChainer)
	app.SetPreBlocker(app.PreBlocker)
	app.SetBeginBlocker(app.BeginBlocker)
	app.SetEndBlocker(app.EndBlocker)
	app.setAnteHandler(txConfig)
	app.setPostHandler()

	if loadLatest {
		if err := app.LoadLatestVersion(); err != nil {
			panic(fmt.Errorf("error loading last version: %w", err))
		}
	}

	return app
}

func (app *KaptraApp) setAnteHandler(txConfig client.TxConfig) {
	anteHandler, err := NewAnteHandler(HandlerOptions{
		IBCKeeper:    app.IBCKeeper,
		PQOnlyHeight: pqOnlyHeight(),
		Guard:        app.GuardKeeper,
		GasPricer:    emissionGasPricer{app},
		HandlerOptions: ante.HandlerOptions{
			AccountKeeper:   app.AccountKeeper,
			BankKeeper:      app.BankKeeper,
			SignModeHandler: txConfig.SignModeHandler(),
			FeegrantKeeper:  app.FeeGrantKeeper,
			SigGasConsumer:  SigVerificationGasConsumer,
			TxFeeChecker:    NewUsdGasFeeChecker(emissionGasPricer{app}),
		},
	})
	if err != nil {
		panic(err)
	}
	app.SetAnteHandler(anteHandler)
}

func (app *KaptraApp) setPostHandler() {
	postHandler, err := posthandler.NewPostHandler(posthandler.HandlerOptions{})
	if err != nil {
		panic(err)
	}
	app.SetPostHandler(postHandler)
}

// Name returns the name of the App.
func (app *KaptraApp) Name() string { return app.BaseApp.Name() }

// PreBlocker application updates every pre block.
func (app *KaptraApp) PreBlocker(ctx sdk.Context, _ *abci.RequestFinalizeBlock) (*sdk.ResponsePreBlock, error) {
	return app.ModuleManager.PreBlock(ctx)
}

// BeginBlocker application updates every begin block.
func (app *KaptraApp) BeginBlocker(ctx sdk.Context) (sdk.BeginBlock, error) {
	return app.ModuleManager.BeginBlock(ctx)
}

// EndBlocker application updates every end block.
func (app *KaptraApp) EndBlocker(ctx sdk.Context) (sdk.EndBlock, error) {
	return app.ModuleManager.EndBlock(ctx)
}

// Configurator returns the module configurator.
func (app *KaptraApp) Configurator() module.Configurator { return app.configurator }

// InitChainer application update at chain initialization.
func (app *KaptraApp) InitChainer(ctx sdk.Context, req *abci.RequestInitChain) (*abci.ResponseInitChain, error) {
	var genesisState GenesisState
	if err := json.Unmarshal(req.AppStateBytes, &genesisState); err != nil {
		panic(err)
	}
	if err := app.UpgradeKeeper.SetModuleVersionMap(ctx, app.ModuleManager.GetVersionMap()); err != nil {
		panic(err)
	}
	return app.ModuleManager.InitGenesis(ctx, app.appCodec, genesisState)
}

// LoadHeight loads a particular height.
func (app *KaptraApp) LoadHeight(height int64) error { return app.LoadVersion(height) }

// LegacyAmino returns the amino codec.
func (app *KaptraApp) LegacyAmino() *codec.LegacyAmino { return app.legacyAmino }

// AppCodec returns the app codec.
func (app *KaptraApp) AppCodec() codec.Codec { return app.appCodec }

// InterfaceRegistry returns the InterfaceRegistry.
func (app *KaptraApp) InterfaceRegistry() types.InterfaceRegistry { return app.interfaceRegistry }

// TxConfig returns the TxConfig.
func (app *KaptraApp) TxConfig() client.TxConfig { return app.txConfig }

// AutoCliOpts returns the autocli options for the app.
func (app *KaptraApp) AutoCliOpts() autocli.AppOptions {
	modules := make(map[string]appmodule.AppModule, 0)
	for _, m := range app.ModuleManager.Modules {
		if moduleWithName, ok := m.(module.HasName); ok {
			if appModule, ok := moduleWithName.(appmodule.AppModule); ok {
				modules[moduleWithName.Name()] = appModule
			}
		}
	}
	return autocli.AppOptions{
		Modules:               modules,
		ModuleOptions:         runtimeservices.ExtractAutoCLIOptions(app.ModuleManager.Modules),
		AddressCodec:          authcodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix()),
		ValidatorAddressCodec: authcodec.NewBech32Codec(sdk.GetConfig().GetBech32ValidatorAddrPrefix()),
		ConsensusAddressCodec: authcodec.NewBech32Codec(sdk.GetConfig().GetBech32ConsensusAddrPrefix()),
	}
}

// DefaultGenesis returns a default genesis from the registered modules.
func (app *KaptraApp) DefaultGenesis() map[string]json.RawMessage {
	return app.BasicModuleManager.DefaultGenesis(app.appCodec)
}

// GetKey returns the KVStoreKey for the provided store key.
func (app *KaptraApp) GetKey(storeKey string) *storetypes.KVStoreKey { return app.keys[storeKey] }

// SimulationManager is not used by Kaptra.
func (app *KaptraApp) SimulationManager() *module.SimulationManager { return nil }

// RegisterAPIRoutes registers all application module routes with the API server.
func (app *KaptraApp) RegisterAPIRoutes(apiSvr *api.Server, apiConfig config.APIConfig) {
	clientCtx := apiSvr.ClientCtx
	authtx.RegisterGRPCGatewayRoutes(clientCtx, apiSvr.GRPCGatewayRouter)
	cmtservice.RegisterGRPCGatewayRoutes(clientCtx, apiSvr.GRPCGatewayRouter)
	nodeservice.RegisterGRPCGatewayRoutes(clientCtx, apiSvr.GRPCGatewayRouter)
	app.BasicModuleManager.RegisterGRPCGatewayRoutes(clientCtx, apiSvr.GRPCGatewayRouter)
	if err := server.RegisterSwaggerAPI(apiSvr.ClientCtx, apiSvr.Router, apiConfig.Swagger); err != nil {
		panic(err)
	}
}

// RegisterTxService implements the Application.RegisterTxService method.
func (app *KaptraApp) RegisterTxService(clientCtx client.Context) {
	authtx.RegisterTxService(app.BaseApp.GRPCQueryRouter(), clientCtx, app.BaseApp.Simulate, app.interfaceRegistry)
}

// RegisterTendermintService implements the Application.RegisterTendermintService method.
func (app *KaptraApp) RegisterTendermintService(clientCtx client.Context) {
	cmtApp := server.NewCometABCIWrapper(app)
	cmtservice.RegisterTendermintService(clientCtx, app.BaseApp.GRPCQueryRouter(), app.interfaceRegistry, cmtApp.Query)
}

// RegisterNodeService registers the node gRPC service.
func (app *KaptraApp) RegisterNodeService(clientCtx client.Context, cfg config.Config) {
	nodeservice.RegisterNodeService(clientCtx, app.GRPCQueryRouter(), cfg)
}

// GetMaccPerms returns a copy of the module account permissions.
func GetMaccPerms() map[string][]string { return maps.Clone(maccPerms) }

// BlockedAddresses returns the module accounts that can not receive funds
// from users.
func BlockedAddresses() map[string]bool {
	modAccAddrs := make(map[string]bool)
	for acc := range GetMaccPerms() {
		modAccAddrs[authtypes.NewModuleAddress(acc).String()] = true
	}
	// allow the following addresses to receive funds
	delete(modAccAddrs, authtypes.NewModuleAddress(govtypes.ModuleName).String())
	// the launchpad receives the tokens it creates and the KPTR it buys back
	// on the exchange (then burns it); coins sent to it by mistake stay there.
	delete(modAccAddrs, authtypes.NewModuleAddress(launchpadtypes.ModuleName).String())
	return modAccAddrs
}
