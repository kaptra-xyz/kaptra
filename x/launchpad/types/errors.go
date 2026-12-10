package types

import "cosmossdk.io/errors"

var (
	ErrQuoteNotAccepted = errors.Register(ModuleName, 2, "this currency is not accepted by the launchpad")
	ErrLaunchNotFound   = errors.Register(ModuleName, 3, "launch not found")
	ErrGraduated        = errors.Register(ModuleName, 4, "token has moved to the exchange; trade it there")
	ErrInvalidAmount    = errors.Register(ModuleName, 5, "invalid amount")
	ErrSlippage         = errors.Register(ModuleName, 6, "price moved more than allowed")
	ErrSoldOut          = errors.Register(ModuleName, 7, "nothing left to sell on the curve")
	ErrInvalidAuthority = errors.Register(ModuleName, 8, "signer is not the governance authority")
	ErrReservedListing  = errors.Register(ModuleName, 9, "this pair is listed by the launchpad")
)
