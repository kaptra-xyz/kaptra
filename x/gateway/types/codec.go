package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgConfirmDeposit{}, "kaptra/gateway/MsgConfirmDeposit", nil)
	cdc.RegisterConcrete(&MsgRequestWithdrawal{}, "kaptra/gateway/MsgRequestWithdrawal", nil)
	cdc.RegisterConcrete(&MsgCompleteWithdrawal{}, "kaptra/gateway/MsgCompleteWithdrawal", nil)
	cdc.RegisterConcrete(&MsgRefundWithdrawal{}, "kaptra/gateway/MsgRefundWithdrawal", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "kaptra/gateway/MsgUpdateParams", nil)
}

func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgConfirmDeposit{}, &MsgRequestWithdrawal{}, &MsgCompleteWithdrawal{},
		&MsgRefundWithdrawal{}, &MsgUpdateParams{})
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
