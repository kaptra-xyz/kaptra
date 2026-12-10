package app

import (
	sdk "github.com/cosmos/cosmos-sdk/types"
)

const (
	// AppName is the name of the application.
	AppName = "Kaptra"
	// Bech32Prefix is the address prefix: kptr1..., kptrvaloper1..., kptrvalcons1...
	Bech32Prefix = "kptr"
	// BondDenom is the base unit of KPTR (1 KPTR = 1,000,000 ukptr).
	BondDenom = "ukptr"
	// DisplayDenom is the human readable denom.
	DisplayDenom = "KPTR"
)

// SetAddressConfig sets the bech32 prefixes. It must be called once at start.
func SetAddressConfig() {
	cfg := sdk.GetConfig()
	cfg.SetBech32PrefixForAccount(Bech32Prefix, Bech32Prefix+sdk.PrefixPublic)
	cfg.SetBech32PrefixForValidator(Bech32Prefix+sdk.PrefixValidator+sdk.PrefixOperator, Bech32Prefix+sdk.PrefixValidator+sdk.PrefixOperator+sdk.PrefixPublic)
	cfg.SetBech32PrefixForConsensusNode(Bech32Prefix+sdk.PrefixValidator+sdk.PrefixConsensus, Bech32Prefix+sdk.PrefixValidator+sdk.PrefixConsensus+sdk.PrefixPublic)
	cfg.Seal()
}

func init() {
	SetAddressConfig()
	sdk.DefaultBondDenom = BondDenom
}
