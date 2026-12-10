package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

// RegisterLegacyAminoCodec registers the module's messages for amino JSON signing.
func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgPlaceOrder{}, "kaptra/orderbook/MsgPlaceOrder", nil)
	cdc.RegisterConcrete(&MsgCancelOrders{}, "kaptra/orderbook/MsgCancelOrders", nil)
	cdc.RegisterConcrete(&MsgPlaceStopOrder{}, "kaptra/orderbook/MsgPlaceStopOrder", nil)
	cdc.RegisterConcrete(&MsgCancelStopOrders{}, "kaptra/orderbook/MsgCancelStopOrders", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "kaptra/orderbook/MsgUpdateParams", nil)
	cdc.RegisterConcrete(&Params{}, "kaptra/x/orderbook/Params", nil)
}

// RegisterInterfaces registers the module's messages.
func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgPlaceOrder{},
		&MsgCancelOrders{},
		&MsgPlaceStopOrder{},
		&MsgCancelStopOrders{},
		&MsgUpdateParams{},
	)
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
