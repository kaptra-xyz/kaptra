package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

// RegisterLegacyAminoCodec registers the module's messages for amino JSON signing.
func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgCreateDenom{}, "kaptra/tokenfactory/MsgCreateDenom", nil)
	cdc.RegisterConcrete(&MsgMint{}, "kaptra/tokenfactory/MsgMint", nil)
	cdc.RegisterConcrete(&MsgBurn{}, "kaptra/tokenfactory/MsgBurn", nil)
	cdc.RegisterConcrete(&MsgSetMetadata{}, "kaptra/tokenfactory/MsgSetMetadata", nil)
	cdc.RegisterConcrete(&MsgChangeAdmin{}, "kaptra/tokenfactory/MsgChangeAdmin", nil)
	cdc.RegisterConcrete(&MsgDisableMinting{}, "kaptra/tokenfactory/MsgDisableMinting", nil)
	cdc.RegisterConcrete(&MsgSetMaxSupply{}, "kaptra/tokenfactory/MsgSetMaxSupply", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "kaptra/tokenfactory/MsgUpdateParams", nil)
	cdc.RegisterConcrete(&Params{}, "kaptra/x/tokenfactory/Params", nil)
}

// RegisterInterfaces registers the module's messages.
func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgCreateDenom{},
		&MsgMint{},
		&MsgBurn{},
		&MsgSetMetadata{},
		&MsgChangeAdmin{},
		&MsgDisableMinting{},
		&MsgSetMaxSupply{},
		&MsgUpdateParams{},
	)
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
