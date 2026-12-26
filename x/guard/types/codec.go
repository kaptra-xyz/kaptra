package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgSetGuard{}, "kaptra/guard/MsgSetGuard", nil)
	cdc.RegisterConcrete(&MsgRemoveGuard{}, "kaptra/guard/MsgRemoveGuard", nil)
	cdc.RegisterConcrete(&MsgScheduleSend{}, "kaptra/guard/MsgScheduleSend", nil)
	cdc.RegisterConcrete(&MsgCancel{}, "kaptra/guard/MsgCancel", nil)
	cdc.RegisterConcrete(&MsgRotateKey{}, "kaptra/guard/MsgRotateKey", nil)
	cdc.RegisterConcrete(&MsgRecover{}, "kaptra/guard/MsgRecover", nil)
	cdc.RegisterConcrete(&MsgConfirm{}, "kaptra/guard/MsgConfirm", nil)
	cdc.RegisterConcrete(&MsgReject{}, "kaptra/guard/MsgReject", nil)
	cdc.RegisterConcrete(&MsgSetReceivePolicy{}, "kaptra/guard/MsgSetReceivePolicy", nil)
}

func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgSetGuard{}, &MsgRemoveGuard{}, &MsgScheduleSend{}, &MsgCancel{}, &MsgRotateKey{}, &MsgRecover{},
		&MsgConfirm{}, &MsgReject{}, &MsgSetReceivePolicy{})
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}

// The new key travels as an Any; unpack it so that the interface registry
// resolves the concrete key type.
func (m *MsgRotateKey) UnpackInterfaces(u codectypes.AnyUnpacker) error {
	return unpackKey(u, m.NewPubKey)
}

func (m *MsgRecover) UnpackInterfaces(u codectypes.AnyUnpacker) error {
	return unpackKey(u, m.NewPubKey)
}

func (m *PendingChange) UnpackInterfaces(u codectypes.AnyUnpacker) error {
	return unpackKey(u, m.NewPubKey)
}

func (m *GenesisState) UnpackInterfaces(u codectypes.AnyUnpacker) error {
	for i := range m.Changes {
		if err := m.Changes[i].UnpackInterfaces(u); err != nil {
			return err
		}
	}
	return nil
}

func (m *QueryAccountResponse) UnpackInterfaces(u codectypes.AnyUnpacker) error {
	if m.Change == nil {
		return nil
	}
	return m.Change.UnpackInterfaces(u)
}

func (m *QueryConfirmingResponse) UnpackInterfaces(u codectypes.AnyUnpacker) error {
	for i := range m.Changes {
		if err := m.Changes[i].UnpackInterfaces(u); err != nil {
			return err
		}
	}
	return nil
}
