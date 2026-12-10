package types

import "cosmossdk.io/errors"

var (
	ErrNotAllowed    = errors.Register(ModuleName, 2, "validator operator is not on the allowlist")
	ErrUnauthorized  = errors.Register(ModuleName, 3, "signer is neither governance nor the allowlist admin")
	ErrAlreadyListed = errors.Register(ModuleName, 4, "address is already on the allowlist")
	ErrNotListed     = errors.Register(ModuleName, 5, "address is not on the allowlist")
	ErrLastValidator = errors.Register(ModuleName, 6, "can not revoke the last allowed validator")
)
