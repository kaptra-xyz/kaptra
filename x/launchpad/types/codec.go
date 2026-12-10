package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgLaunch{}, "kaptra/launchpad/MsgLaunch", nil)
	cdc.RegisterConcrete(&MsgBuy{}, "kaptra/launchpad/MsgBuy", nil)
	cdc.RegisterConcrete(&MsgSell{}, "kaptra/launchpad/MsgSell", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "kaptra/launchpad/MsgUpdateParams", nil)
	cdc.RegisterConcrete(&Params{}, "kaptra/x/launchpad/Params", nil)
}

func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil), &MsgLaunch{}, &MsgBuy{}, &MsgSell{}, &MsgUpdateParams{})
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
