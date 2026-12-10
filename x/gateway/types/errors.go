package types

import "cosmossdk.io/errors"

var (
	ErrNotOperator       = errors.Register(ModuleName, 2, "signer is not a gateway operator")
	ErrPaused            = errors.Register(ModuleName, 3, "gateway is paused")
	ErrUnknownChain      = errors.Register(ModuleName, 4, "chain is not served by the gateway")
	ErrInvalidAmount     = errors.Register(ModuleName, 5, "invalid amount")
	ErrDuplicateDeposit  = errors.Register(ModuleName, 6, "deposit already credited")
	ErrInvalidSourceTx   = errors.Register(ModuleName, 7, "invalid source transaction id")
	ErrInvalidAddress    = errors.Register(ModuleName, 8, "invalid destination address")
	ErrNotPending        = errors.Register(ModuleName, 9, "withdrawal is not pending")
	ErrWithdrawalTooLow  = errors.Register(ModuleName, 10, "withdrawal below the minimum")
	ErrDepositTooHigh    = errors.Register(ModuleName, 11, "deposit above the maximum")
	ErrInvalidReference  = errors.Register(ModuleName, 12, "invalid reference")
	ErrWithdrawalUnknown = errors.Register(ModuleName, 13, "withdrawal not found")
)
