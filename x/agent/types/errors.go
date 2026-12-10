package types

import "cosmossdk.io/errors"

var (
	ErrNoGrant          = errors.Register(ModuleName, 2, "no grant for this agent and owner")
	ErrExpired          = errors.Register(ModuleName, 3, "grant has expired")
	ErrPerPaymentLimit  = errors.Register(ModuleName, 4, "payment exceeds the per-payment limit")
	ErrDailyLimit       = errors.Register(ModuleName, 5, "payment exceeds the daily limit")
	ErrRecipient        = errors.Register(ModuleName, 6, "recipient is not on the allowed list")
	ErrInvalidGrant     = errors.Register(ModuleName, 7, "invalid grant")
	ErrBlockedRecipient = errors.Register(ModuleName, 8, "recipient can not receive funds")
)
