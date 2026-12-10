// Package orderbook implements the Kaptra order book: limit orders with
// price-time priority next to the dex pools, for traders, bots and market makers.
package orderbook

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

	"github.com/kaptra-xyz/kaptra/x/orderbook/keeper"
	"github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

const ConsensusVersion = 1

var (
	_ module.AppModuleBasic   = AppModule{}
	_ module.HasGenesis       = AppModule{}
	_ module.HasServices      = AppModule{}
	_ appmodule.AppModule     = AppModule{}
	_ appmodule.HasEndBlocker = AppModule{}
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

// RegisterGRPCGatewayRoutes exposes the queries over REST (/kaptra/orderbook/v1/...).
func (AppModuleBasic) RegisterGRPCGatewayRoutes(clientCtx client.Context, mux *gwruntime.ServeMux) {
	if err := types.RegisterQueryHandlerClient(context.Background(), mux, types.NewQueryClient(clientCtx)); err != nil {
		panic(err)
	}
}

// AppModule implements the order book application module.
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

// EndBlock fires the stop orders whose trigger the last prices have reached.
func (am AppModule) EndBlock(ctx context.Context) error { return am.keeper.TriggerStops(ctx) }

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
			Service: "kaptra.orderbook.v1.Query",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "Params", Use: "params", Short: "Show order book parameters (taker fee, quote denoms, limits)"},
				{RpcMethod: "Order", Use: "order [id]", Short: "Show a resting order",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "id"}}},
				{RpcMethod: "Orders", Use: "orders [owner]", Short: "List the open orders of an address",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "owner"}}},
				{RpcMethod: "Book", Use: "book [base-denom] [quote-denom]", Short: "Show the order book of a market",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "base_denom"}, {ProtoField: "quote_denom"}}},
				{RpcMethod: "StopOrders", Use: "stop-orders [owner]", Short: "List the waiting stop orders of an address",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "owner"}}},
				{RpcMethod: "Markets", Use: "markets", Short: "List markets with the last price and best bid/ask"},
			},
		},
		Tx: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.orderbook.v1.Msg",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "PlaceOrder", Use: "place [base-denom] [quote-denom] [side] [price] [quantity]",
					Short: "Place a limit order: side buy or sell, price in quote units per base unit, quantity in base units (--time-in-force ioc for a market order, post-only to only add liquidity)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{
						{ProtoField: "base_denom"}, {ProtoField: "quote_denom"}, {ProtoField: "side"}, {ProtoField: "price"}, {ProtoField: "quantity"}}},
				{RpcMethod: "CancelOrders", Use: "cancel [order-ids]", Short: "Cancel orders by id (comma separated), or every order with: cancel 0 --all [--base-denom X --quote-denom Y]",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "order_ids"}}},
				{RpcMethod: "PlaceStopOrder", Use: "stop [base-denom] [quote-denom] [side] [trigger-price] [limit-price] [quantity]",
					Short: "Place a stop order (stop-loss / take-profit): a sell fires when the last price falls to the trigger, a buy when it rises to it; then it becomes an order at the limit price (--time-in-force ioc for a stop-market)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{
						{ProtoField: "base_denom"}, {ProtoField: "quote_denom"}, {ProtoField: "side"}, {ProtoField: "trigger_price"}, {ProtoField: "limit_price"}, {ProtoField: "quantity"}}},
				{RpcMethod: "CancelStopOrders", Use: "cancel-stop [stop-ids]", Short: "Cancel stop orders by id (comma separated), or all with: cancel-stop 0 --all",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "stop_ids"}}},
				{RpcMethod: "UpdateParams", Skip: true, GovProposal: true},
			},
		},
	}
}
