package types

import "cosmossdk.io/errors"

var (
	ErrInvalidDenom     = errors.Register(ModuleName, 2, "invalid denom")
	ErrDenomExists      = errors.Register(ModuleName, 3, "denom already exists")
	ErrSymbolTaken      = errors.Register(ModuleName, 4, "symbol is already used by another token")
	ErrSymbolReserved   = errors.Register(ModuleName, 5, "symbol is reserved")
	ErrInvalidMetadata  = errors.Register(ModuleName, 6, "invalid token metadata")
	ErrUnauthorized     = errors.Register(ModuleName, 7, "signer is not the token admin")
	ErrMintingDisabled  = errors.Register(ModuleName, 8, "minting is disabled forever for this token")
	ErrMaxSupply        = errors.Register(ModuleName, 9, "amount exceeds the max supply of the token")
	ErrDenomNotFound    = errors.Register(ModuleName, 10, "token not found")
	ErrInvalidAmount    = errors.Register(ModuleName, 11, "invalid amount")
	ErrInvalidAuthority = errors.Register(ModuleName, 12, "signer is not the governance authority")
	ErrInvalidFeeDenom  = errors.Register(ModuleName, 13, "the creation fee can not be paid in this currency")
)
