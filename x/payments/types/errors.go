package types

import "cosmossdk.io/errors"

var (
	ErrAlreadyPaid      = errors.Register(ModuleName, 2, "invoice already paid")
	ErrInvoiceExpired   = errors.Register(ModuleName, 3, "invoice expired")
	ErrInvalidInvoiceID = errors.Register(ModuleName, 4, "invalid invoice id")
	ErrInvalidAmount    = errors.Register(ModuleName, 5, "invalid amount")
	ErrBlockedMerchant  = errors.Register(ModuleName, 6, "merchant address can not receive funds")
	ErrSelfPayment      = errors.Register(ModuleName, 7, "payer and merchant are the same account")
)
