package types

import "cosmossdk.io/errors"

var (
	ErrNotOpen       = errors.Register(ModuleName, 2, "the reserve is not open")
	ErrAlreadyOpen   = errors.Register(ModuleName, 3, "the reserve is already open")
	ErrBuysOff       = errors.Register(ModuleName, 4, "buying is off")
	ErrInvalidAmount = errors.Register(ModuleName, 5, "invalid amount")
	ErrWalletLimit   = errors.Register(ModuleName, 6, "over the limit of one account")
	ErrReserveLimit  = errors.Register(ModuleName, 7, "over the limit of the reserve")
	ErrOutOfStock    = errors.Register(ModuleName, 8, "not enough KPTR for sale")
	ErrNotBought     = errors.Register(ModuleName, 9, "only KPTR bought from the reserve can be sold back")
	ErrSlippage      = errors.Register(ModuleName, 10, "the price moved past the limit of the order")
	ErrBuysOn        = errors.Register(ModuleName, 11, "turn buying off first")
)
