package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgPayInvoice{}, "kaptra/payments/MsgPayInvoice", nil)
	cdc.RegisterConcrete(&MsgAgentPayInvoice{}, "kaptra/payments/MsgAgentPayInvoice", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "kaptra/payments/MsgUpdateParams", nil)
}

func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil), &MsgPayInvoice{}, &MsgAgentPayInvoice{}, &MsgUpdateParams{})
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
