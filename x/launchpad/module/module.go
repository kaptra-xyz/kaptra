// Package launchpad is a token launchpad: anyone creates a token in one step
// for a small fee in USDC/USDT; it is sold on a bonding curve and, once the
// curve sells out, moves to a locked exchange pool. Fees go half to the
// project treasury and half to buying back KPTR on the exchange and burning it.
package launchpad

import (
	"context"
	"encoding/json"
	"fmt"

	gwruntime "github.com/grpc-ecosystem/grpc-gateway/runtime"

	autocliv1 "cosmossdk.io/api/cosmos/autocli/v1"
	"cosmossdk.io/core/appmodule"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"

	"github.com/kaptra-xyz/kaptra/x/launchpad/keeper"
	"github.com/kaptra-xyz/kaptra/x/launchpad/types"
)

const ConsensusVersion = 1

var (
	_ module.AppModuleBasic     = AppModule{}
	_ module.HasGenesis         = AppModule{}
	_ module.HasServices        = AppModule{}
	_ appmodule.AppModule       = AppModule{}
	_ appmodule.HasEndBlocker   = AppModule{}
	_ appmodule.HasBeginBlocker = AppModule{}
)

// AppModuleBasic implements module.AppModuleBasic.
type AppModuleBasic struct{}

func (AppModuleBasic) Name() string { return types.ModuleName }

func (AppModuleBasic) RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	types.RegisterLegacyAminoCodec(cdc)
}

func (AppModuleBasic) RegisterInterfaces(r codectypes.InterfaceRegistry) { types.RegisterInterfaces(r) }

func (AppModuleBasic) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(types.DefaultGenesis())
}

func (AppModuleBasic) ValidateGenesis(cdc codec.JSONCodec, _ client.TxEncodingConfig, bz json.RawMessage) error {
	var gs types.GenesisState
	if err := cdc.UnmarshalJSON(bz, &gs); err != nil {
		return fmt.Errorf("failed to unmarshal %s genesis state: %w", types.ModuleName, err)
	}
	return gs.Validate()
}

// RegisterGRPCGatewayRoutes exposes the queries over REST (/kaptra/launchpad/v1/...),
// used by the launchpad web page.
func (AppModuleBasic) RegisterGRPCGatewayRoutes(clientCtx client.Context, mux *gwruntime.ServeMux) {
	if err := types.RegisterQueryHandlerClient(context.Background(), mux, types.NewQueryClient(clientCtx)); err != nil {
		panic(err)
	}
}

// AppModule implements the tokenfactory application module.
type AppModule struct {
	AppModuleBasic
	keeper keeper.Keeper
}

func NewAppModule(k keeper.Keeper) AppModule { return AppModule{keeper: k} }

func (AppModule) IsOnePerModuleType()      {}
func (AppModule) IsAppModule()             {}
func (AppModule) ConsensusVersion() uint64 { return ConsensusVersion }

func (am AppModule) RegisterServices(cfg module.Configurator) {
	types.RegisterMsgServer(cfg.MsgServer(), keeper.NewMsgServerImpl(am.keeper))
	types.RegisterQueryServer(cfg.QueryServer(), keeper.NewQueryServerImpl(am.keeper))
}

// BeginBlock updates the reference prices that guard the buyback.
func (am AppModule) BeginBlock(ctx context.Context) error { return am.keeper.UpdateBuybackPrices(ctx) }

// EndBlock pays out the creators' vested shares, then buys back KPTR with
// the pending fees and burns it.
func (am AppModule) EndBlock(ctx context.Context) error {
	if err := am.keeper.ReleaseCreatorShares(ctx); err != nil {
		return err
	}
	return am.keeper.Buyback(ctx)
}

func (am AppModule) InitGenesis(ctx sdk.Context, cdc codec.JSONCodec, data json.RawMessage) {
	var gs types.GenesisState
	cdc.MustUnmarshalJSON(data, &gs)
	if err := am.keeper.InitGenesis(ctx, gs); err != nil {
		panic(err)
	}
}

func (am AppModule) ExportGenesis(ctx sdk.Context, cdc codec.JSONCodec) json.RawMessage {
	gs, err := am.keeper.ExportGenesis(ctx)
	if err != nil {
		panic(err)
	}
	return cdc.MustMarshalJSON(gs)
}

// AutoCLIOptions builds the CLI commands from the proto services.
func (AppModule) AutoCLIOptions() *autocliv1.ModuleOptions {
	return &autocliv1.ModuleOptions{
		Query: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.launchpad.v1.Query",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "Params", Use: "params", Short: "Accepted currencies, curve and fees"},
				{RpcMethod: "Launch", Use: "launch [denom-or-symbol]", Short: "Show a launch: price, progress, market cap",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom"}}},
				{RpcMethod: "Launches", Use: "launches", Short: "List launches, newest first (--status active|graduated)"},
				{RpcMethod: "Stats", Use: "stats", Short: "Fees collected, sent to the treasury, KPTR bought back and burned"},
			},
		},
		Tx: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.launchpad.v1.Msg",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "Launch", Use: "launch [subdenom] [name] [symbol] [quote-denom]",
					Short: "Launch a token on a bonding curve; --total-supply (base units, default 1e15 = 1 billion tokens), --creator-share (0 to 0.2), --initial-buy, --description, --uri",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{
						{ProtoField: "subdenom"}, {ProtoField: "name"}, {ProtoField: "symbol"}, {ProtoField: "quote_denom"},
					}},
				{RpcMethod: "Buy", Use: "buy [denom] [quote-amount]", Short: "Buy from the curve; --min-tokens-out",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom"}, {ProtoField: "quote_amount"}}},
				{RpcMethod: "Sell", Use: "sell [denom] [token-amount]", Short: "Sell back to the curve; --min-quote-out",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom"}, {ProtoField: "token_amount"}}},
				{RpcMethod: "UpdateParams", Skip: true, GovProposal: true},
			},
		},
	}
}
