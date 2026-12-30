package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgBuy{}, "kaptra/reserve/MsgBuy", nil)
	cdc.RegisterConcrete(&MsgSell{}, "kaptra/reserve/MsgSell", nil)
	cdc.RegisterConcrete(&MsgBurn{}, "kaptra/reserve/MsgBurn", nil)
	cdc.RegisterConcrete(&MsgTopUp{}, "kaptra/reserve/MsgTopUp", nil)
	cdc.RegisterConcrete(&MsgStock{}, "kaptra/reserve/MsgStock", nil)
	cdc.RegisterConcrete(&MsgOpen{}, "kaptra/reserve/MsgOpen", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "kaptra/reserve/MsgUpdateParams", nil)
	cdc.RegisterConcrete(&MsgRecall{}, "kaptra/reserve/MsgRecall", nil)
}

func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgBuy{}, &MsgSell{}, &MsgBurn{}, &MsgTopUp{}, &MsgStock{},
		&MsgOpen{}, &MsgUpdateParams{}, &MsgRecall{})
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
