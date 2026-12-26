package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgCapture{}, "kaptra/capture/MsgCapture", nil)
	cdc.RegisterConcrete(&MsgSign{}, "kaptra/capture/MsgSign", nil)
	cdc.RegisterConcrete(&MsgDecline{}, "kaptra/capture/MsgDecline", nil)
	cdc.RegisterConcrete(&MsgCancel{}, "kaptra/capture/MsgCancel", nil)
	cdc.RegisterConcrete(&MsgForward{}, "kaptra/capture/MsgForward", nil)
	cdc.RegisterConcrete(&MsgRevoke{}, "kaptra/capture/MsgRevoke", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "kaptra/capture/MsgUpdateParams", nil)
}

func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgCapture{}, &MsgSign{}, &MsgDecline{}, &MsgCancel{}, &MsgForward{}, &MsgRevoke{}, &MsgUpdateParams{})
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
