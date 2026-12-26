// Package guard implements x/guard: protection of an account against a stolen
// key (transfers that wait and can be cancelled, a guardian) and new keys for
// an account without a new address (including post-quantum keys).
package guard

import (
	"context"
	"encoding/json"
	"fmt"

	gwruntime "github.com/grpc-ecosystem/grpc-gateway/runtime"
	"github.com/spf13/cobra"

	autocliv1 "cosmossdk.io/api/cosmos/autocli/v1"
	"cosmossdk.io/core/appmodule"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"

	"github.com/kaptra-xyz/kaptra/x/guard/client/cli"
	"github.com/kaptra-xyz/kaptra/x/guard/keeper"
	"github.com/kaptra-xyz/kaptra/x/guard/types"
)

const ConsensusVersion = 1

var (
	_ module.AppModuleBasic   = AppModule{}
	_ module.HasGenesis       = AppModule{}
	_ module.HasServices      = AppModule{}
	_ appmodule.AppModule     = AppModule{}
	_ appmodule.HasEndBlocker = AppModule{}
)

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

// RegisterGRPCGatewayRoutes exposes the queries over REST (/kaptra/guard/v1/...),
// for the wallet.
func (AppModuleBasic) RegisterGRPCGatewayRoutes(clientCtx client.Context, mux *gwruntime.ServeMux) {
	if err := types.RegisterQueryHandlerClient(context.Background(), mux, types.NewQueryClient(clientCtx)); err != nil {
		panic(err)
	}
}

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

func (am AppModule) EndBlock(ctx context.Context) error { return am.keeper.EndBlock(ctx) }

// GetTxCmd adds the commands that take a public key (merged with the
// generated ones).
func (AppModuleBasic) GetTxCmd() *cobra.Command { return cli.TxCmd() }

func (AppModule) AutoCLIOptions() *autocliv1.ModuleOptions {
	return &autocliv1.ModuleOptions{
		Query: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.guard.v1.Query",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "Account", Use: "account [address]", Short: "Show an account's guard, its waiting change and transfers",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "address"}}},
				{RpcMethod: "Guarding", Use: "guarding [guardian]", Short: "List the accounts this address guards",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "guardian"}}},
				{RpcMethod: "Incoming", Use: "incoming [address]", Short: "List waiting transfers to an address (protected ones are not final until confirmed)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "address"}}},
				{RpcMethod: "Confirming", Use: "confirming [second-key-address]", Short: "List the protected transfers and changes waiting for this second key",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "confirmer"}}},
				{RpcMethod: "Transfer", Use: "transfer [id]", Short: "Show one waiting transfer",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "id"}}},
			},
		},
		Tx: &autocliv1.ServiceCommandDescriptor{
			Service: "kaptra.guard.v1.Msg",
			RpcCommandOptions: []*autocliv1.RpcCommandOptions{
				{RpcMethod: "SetGuard", Use: "set [transfer-delay-seconds] [--guardian addr] [--recovery-delay seconds] [--confirmer addr]",
					Short:          "Protect your account (--from): transfers wait and can be cancelled",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "transfer_delay"}}},
				{RpcMethod: "RemoveGuard", Use: "remove", Short: "Remove the guard of your account (--from) after the delay; --without-second-key: after 30 days, and only you can stop it"},
				{RpcMethod: "ScheduleSend", Use: "send [to] [amount]", Short: "Send from a guarded account (--from) after the delay",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "to"}, {ProtoField: "amount", Varargs: true}}},
				{RpcMethod: "Cancel", Use: "cancel [owner] [transfer-id]", Short: "Stop a waiting transfer, or the waiting change with id 0 (owner, guardian or second key, --from); --exit: the removal without the second key (owner only)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "owner"}, {ProtoField: "transfer_id"}}},
				{RpcMethod: "Confirm", Use: "confirm [owner] [transfer-id]", Short: "As the second key (--from), pay a protected transfer out for good, or apply the waiting change: id 0 and --change-id (see: q guard confirming)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "owner"}, {ProtoField: "transfer_id"}}},
				{RpcMethod: "Reject", Use: "reject [transfer-id]", Short: "As the receiver (--from), send a waiting transfer back at once",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "transfer_id"}}},
				{RpcMethod: "SetReceivePolicy", Use: "receive-policy [refuse-protected true|false]", Short: "Refuse (true) or accept (false) protected transfers to your account (--from)",
					PositionalArgs: []*autocliv1.PositionalArgDescriptor{{ProtoField: "refuse_protected"}}},
				{RpcMethod: "RotateKey", Skip: true}, // kaptrad tx guard rotate-key (needs the new key)
				{RpcMethod: "Recover", Skip: true},   // kaptrad tx guard recover
			},
			EnhanceCustomCommand: true,
		},
	}
}
