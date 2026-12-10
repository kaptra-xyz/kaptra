package types

import "cosmossdk.io/errors"

var (
	ErrUnauthorized      = errors.Register(ModuleName, 2, "signer is not the governance authority")
	ErrInvalidDenom      = errors.Register(ModuleName, 3, "invalid denom")
	ErrInvalidAmount     = errors.Register(ModuleName, 4, "invalid amount")
	ErrPoolExists        = errors.Register(ModuleName, 5, "a pool for this pair already exists")
	ErrPoolNotFound      = errors.Register(ModuleName, 6, "pool not found")
	ErrNoQuoteDenom      = errors.Register(ModuleName, 7, "a pool must have an allowed quote denom (KPTR) on one side")
	ErrInsufficientLiq   = errors.Register(ModuleName, 8, "initial liquidity too small")
	ErrSlippage          = errors.Register(ModuleName, 9, "result is below the requested minimum")
	ErrInvalidRoute      = errors.Register(ModuleName, 10, "invalid swap route")
	ErrInsufficientShare = errors.Register(ModuleName, 11, "not enough pool shares")
	ErrEmptyPool         = errors.Register(ModuleName, 12, "pool has no liquidity")
)
