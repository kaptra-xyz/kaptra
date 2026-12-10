package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

// RegisterLegacyAminoCodec registers the module's messages for amino JSON signing.
func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgAllowValidator{}, "kaptra/permissions/MsgAllowValidator", nil)
	cdc.RegisterConcrete(&MsgRevokeValidator{}, "kaptra/permissions/MsgRevokeValidator", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "kaptra/permissions/MsgUpdateParams", nil)
	cdc.RegisterConcrete(&Params{}, "kaptra/x/permissions/Params", nil)
}

// RegisterInterfaces registers the module's messages.
func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgAllowValidator{},
		&MsgRevokeValidator{},
		&MsgUpdateParams{},
	)
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
