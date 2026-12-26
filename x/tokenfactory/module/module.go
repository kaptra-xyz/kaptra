// Package tokenfactory lets anyone issue their own token on Kaptra, for a fee
// in KPTR: factory/{creator}/{subdenom} with name, symbol and decimals in the
// bank metadata, an optional hard cap, and irreversible safety switches
// (freeze the supply, renounce the admin role).
package tokenfactory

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

	"github.com/kaptra-xyz/kaptra/x/tokenfactory/keeper"
	"github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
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

// RegisterGRPCGatewayRoutes exposes the queries over REST (/kaptra/tokenfactory/v1/...),
// used by the token web page and the exchange.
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
			Service: "kaptra.tokenfactory.v1.Query",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "Params", Use: "params", Short: "Show the token creation fee and other parameters"},
				{RpcMethod: "Token", Use: "token [denom-or-symbol]", Short: "Show a token with its safety flags",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom"}}},
				{RpcMethod: "Tokens", Use: "tokens", Short: "List tokens, newest first (--creator to filter)"},
				{RpcMethod: "CreationFee", Use: "creation-fee", Short: "What creating a token costs now (pay any one option, --fee-denom on create)"},
			},
		},
		Tx: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.tokenfactory.v1.Msg",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "CreateDenom", Use: "create [subdenom] [name] [symbol] [decimals] [initial-supply]",
					Short: "Create a token factory/{you}/{subdenom}; --max-supply, --fixed-supply, --description, --uri, --fee-denom (uusdc... or ukptr)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{
						{ProtoField: "subdenom"}, {ProtoField: "name"}, {ProtoField: "symbol"},
						{ProtoField: "decimals"}, {ProtoField: "initial_supply"},
					}},
				{RpcMethod: "Mint", Use: "mint [amount] [to-address]", Short: "Mint more of your token (admin only)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "amount"}, {ProtoField: "mint_to_address", Optional: true}}},
				{RpcMethod: "Burn", Use: "burn [amount]", Short: "Burn tokens from your own balance",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "amount"}}},
				{RpcMethod: "SetMetadata", Use: "set-metadata [denom] [name] [symbol]", Short: "Change name, symbol, --description, --uri (admin only)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom"}, {ProtoField: "name"}, {ProtoField: "symbol"}}},
				{RpcMethod: "ChangeAdmin", Use: "change-admin [denom] [new-admin]", Short: "Hand over the admin role (admin only)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom"}, {ProtoField: "new_admin"}}},
				{RpcMethod: "DisableMinting", Use: "freeze-supply [denom]", Short: "Disable minting forever (admin only, irreversible)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom"}}},
				{RpcMethod: "SetMaxSupply", Use: "set-max-supply [denom] [max-supply]", Short: "Cap the supply; a cap can only go down (admin only)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom"}, {ProtoField: "max_supply"}}},
				{RpcMethod: "UpdateParams", Skip: true, GovProposal: true},
			},
		},
	}
}
