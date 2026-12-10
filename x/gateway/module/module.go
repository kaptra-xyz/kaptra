// Package gateway implements the Kaptra USDC gateway: dollars bought with a
// card (USDC on Base) are minted on Kaptra 1:1 and burned again on the way out.
package gateway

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

	"github.com/kaptra-xyz/kaptra/x/gateway/keeper"
	"github.com/kaptra-xyz/kaptra/x/gateway/types"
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

// RegisterGRPCGatewayRoutes exposes the queries over REST (/kaptra/gateway/v1/...),
// used by the buy page and the gateway service.
func (AppModuleBasic) RegisterGRPCGatewayRoutes(clientCtx client.Context, mux *gwruntime.ServeMux) {
	if err := types.RegisterQueryHandlerClient(context.Background(), mux, types.NewQueryClient(clientCtx)); err != nil {
		panic(err)
	}
}

// AppModule implements the gateway application module.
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
			Service: "kaptra.gateway.v1.Query",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "Params", Use: "params", Short: "Show operators, the denom and limits"},
				{RpcMethod: "Deposit", Use: "deposit [chain] [source-tx]", Short: "Show the receipt of a credited deposit",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "chain"}, {ProtoField: "source_tx"}}},
				{RpcMethod: "Withdrawal", Use: "withdrawal [id]", Short: "Show one withdrawal",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "id"}}},
				{RpcMethod: "Withdrawals", Use: "withdrawals", Short: "List withdrawals (--status, --sender, --after-id, --limit)"},
				{RpcMethod: "Stats", Use: "stats", Short: "Show totals: deposited, withdrawn, pending"},
			},
		},
		Tx: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.gateway.v1.Msg",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "ConfirmDeposit", Use: "confirm-deposit [chain] [source-tx] [recipient] [amount] [reference]", Short: "Credit a deposit (operators only)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "chain"}, {ProtoField: "source_tx"}, {ProtoField: "recipient"}, {ProtoField: "amount"}, {ProtoField: "reference", Optional: true}}},
				{RpcMethod: "RequestWithdrawal", Use: "withdraw [amount] [chain] [address]", Short: "Burn dollars and queue a payout to an address on another chain",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "amount"}, {ProtoField: "chain"}, {ProtoField: "address"}}},
				{RpcMethod: "CompleteWithdrawal", Use: "complete-withdrawal [id] [dest-tx]", Short: "Record the payout of a withdrawal (operators only)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "id"}, {ProtoField: "dest_tx"}}},
				{RpcMethod: "RefundWithdrawal", Use: "refund-withdrawal [id] [note]", Short: "Give a queued withdrawal back (operators only)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "id"}, {ProtoField: "note", Optional: true}}},
				{RpcMethod: "UpdateParams", Skip: true, GovProposal: true},
			},
		},
	}
}
