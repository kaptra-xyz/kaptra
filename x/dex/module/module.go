// Package dex implements the Kaptra on-chain exchange: anyone can list a token
// by creating a pool against KPTR, provide liquidity and swap.
package dex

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

	"github.com/kaptra-xyz/kaptra/x/dex/keeper"
	"github.com/kaptra-xyz/kaptra/x/dex/types"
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

// RegisterGRPCGatewayRoutes exposes params, pools and swap quotes over REST
// (/kaptra/dex/v1/...), used by the market data service and bots.
func (AppModuleBasic) RegisterGRPCGatewayRoutes(clientCtx client.Context, mux *gwruntime.ServeMux) {
	if err := types.RegisterQueryHandlerClient(context.Background(), mux, types.NewQueryClient(clientCtx)); err != nil {
		panic(err)
	}
}

// AppModule implements the dex application module.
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
			Service: "kaptra.dex.v1.Query",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "Params", Use: "params", Short: "Show dex parameters (swap fee, listing fee, quote denoms)"},
				{RpcMethod: "Pool", Use: "pool [pool-id]", Short: "Show a pool",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "pool_id"}}},
				{RpcMethod: "Pools", Use: "pools", Short: "List pools"},
				{RpcMethod: "PoolByDenoms", Use: "pool-by-denoms [denom-a] [denom-b]", Short: "Find the pool of a pair",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom_a"}, {ProtoField: "denom_b"}}},
				{RpcMethod: "Position", Use: "position [pool-id] [owner]", Short: "Show the liquidity of an address in a pool",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "pool_id"}, {ProtoField: "owner"}}},
				{RpcMethod: "PositionsByOwner", Use: "positions [owner]", Short: "List the liquidity positions of an address",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "owner"}}},
				{RpcMethod: "SimulateSwap", Use: "simulate-swap [denom-in] [amount-in] [routes]",
					Short:          "Show what a swap would return, routes are pool ids (e.g. 1,2)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "denom_in"}, {ProtoField: "amount_in"}, {ProtoField: "routes"}}},
			},
		},
		Tx: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.dex.v1.Msg",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "CreatePool", Use: "create-pool [denom-a] [amount-a] [denom-b] [amount-b]",
					Short: "List a token: create a pool and deposit the first liquidity (pays the listing fee)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{
						{ProtoField: "denom_a"}, {ProtoField: "amount_a"}, {ProtoField: "denom_b"}, {ProtoField: "amount_b"}}},
				{RpcMethod: "AddLiquidity", Use: "add-liquidity [pool-id] [max-amount-a] [max-amount-b] [min-shares]",
					Short: "Deposit both tokens at the current price",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{
						{ProtoField: "pool_id"}, {ProtoField: "max_amount_a"}, {ProtoField: "max_amount_b"}, {ProtoField: "min_shares"}}},
				{RpcMethod: "RemoveLiquidity", Use: "remove-liquidity [pool-id] [shares] [min-amount-a] [min-amount-b]",
					Short: "Withdraw liquidity",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{
						{ProtoField: "pool_id"}, {ProtoField: "shares"}, {ProtoField: "min_amount_a"}, {ProtoField: "min_amount_b"}}},
				{RpcMethod: "SwapExactIn", Use: "swap [denom-in] [amount-in] [routes] [denom-out] [min-amount-out]",
					Short: "Swap an exact amount, routes are pool ids (e.g. 1 or 1,2)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{
						{ProtoField: "denom_in"}, {ProtoField: "amount_in"}, {ProtoField: "routes"}, {ProtoField: "denom_out"}, {ProtoField: "min_amount_out"}}},
				{RpcMethod: "UpdateParams", Skip: true, GovProposal: true},
			},
		},
	}
}
