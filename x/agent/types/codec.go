package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgGrantAgent{}, "kaptra/agent/MsgGrantAgent", nil)
	cdc.RegisterConcrete(&MsgRevokeAgent{}, "kaptra/agent/MsgRevokeAgent", nil)
	cdc.RegisterConcrete(&MsgPay{}, "kaptra/agent/MsgPay", nil)
}

func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil), &MsgGrantAgent{}, &MsgRevokeAgent{}, &MsgPay{})
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
