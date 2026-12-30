// Package reserve sells KPTR for dollars from a common reserve and buys the same
// KPTR back: the price follows the dollars in the reserve and the KPTR burned.
package reserve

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

	"github.com/kaptra-xyz/kaptra/x/reserve/keeper"
	"github.com/kaptra-xyz/kaptra/x/reserve/types"
)

const ConsensusVersion = 1

var (
	_ module.AppModuleBasic = AppModule{}
	_ module.HasGenesis     = AppModule{}
	_ module.HasServices    = AppModule{}
	_ appmodule.AppModule   = AppModule{}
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

// RegisterGRPCGatewayRoutes exposes the queries over REST (/kaptra/reserve/v1/...),
// used by the exchange pages.
func (AppModuleBasic) RegisterGRPCGatewayRoutes(clientCtx client.Context, mux *gwruntime.ServeMux) {
	if err := types.RegisterQueryHandlerClient(context.Background(), mux, types.NewQueryClient(clientCtx)); err != nil {
		panic(err)
	}
}

// AppModule implements the reserve application module.
type AppModule struct {
	AppModuleBasic
	keeper keeper.Keeper
}

// NewAppModule creates the module.
func NewAppModule(k keeper.Keeper) AppModule { return AppModule{keeper: k} }

func (AppModule) IsOnePerModuleType()      {}
func (AppModule) IsAppModule()             {}
func (AppModule) ConsensusVersion() uint64 { return ConsensusVersion }

func (am AppModule) RegisterServices(cfg module.Configurator) {
	types.RegisterMsgServer(cfg.MsgServer(), keeper.NewMsgServerImpl(am.keeper))
	types.RegisterQueryServer(cfg.QueryServer(), keeper.NewQueryServerImpl(am.keeper))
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
			Service: "kaptra.reserve.v1.Query",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "State", Use: "state", Short: "Show the price, the reserve and the limits"},
				{RpcMethod: "Position", Use: "position [address]", Short: "Show what an account may sell back and still spend",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "address"}}},
				{RpcMethod: "QuoteBuy", Use: "quote-buy [pay]", Short: "KPTR (ukptr) for an amount of dollars",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "pay"}}},
				{RpcMethod: "QuoteSell", Use: "quote-sell [tokens]", Short: "Dollars for an amount of ukptr",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "tokens"}}},
			},
		},
		Tx: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.reserve.v1.Msg",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "Buy", Use: "buy [pay] [min-out]", Short: "Buy KPTR from the reserve",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "pay"}, {ProtoField: "min_out"}}},
				{RpcMethod: "Sell", Use: "sell [tokens] [min-out]", Short: "Sell back KPTR bought from the reserve",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "tokens"}, {ProtoField: "min_out"}}},
				{RpcMethod: "Burn", Use: "burn [tokens]", Short: "Destroy your own KPTR",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "tokens"}}},
				{RpcMethod: "TopUp", Use: "top-up [amount]", Short: "Add dollars to the reserve for nothing in return",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "amount"}}},
				{RpcMethod: "Stock", Use: "stock [tokens]", Short: "Hand KPTR to the reserve for sale",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "tokens"}}},
				{RpcMethod: "Open", Skip: true, GovProposal: true},
				{RpcMethod: "UpdateParams", Skip: true, GovProposal: true},
				{RpcMethod: "Recall", Skip: true, GovProposal: true},
			},
		},
	}
}
