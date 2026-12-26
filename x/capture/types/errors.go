package types

import "cosmossdk.io/errors"

var (
	ErrInvalidHash     = errors.Register(ModuleName, 2, "invalid hash")
	ErrInvalidRecord   = errors.Register(ModuleName, 3, "invalid record")
	ErrNotFound        = errors.Register(ModuleName, 4, "record not found")
	ErrNotOpen         = errors.Register(ModuleName, 5, "record is not open for signing")
	ErrExpired         = errors.Register(ModuleName, 6, "record expired")
	ErrHashMismatch    = errors.Register(ModuleName, 7, "document hash does not match the record")
	ErrWrongSigner     = errors.Register(ModuleName, 8, "this account may not sign this slot")
	ErrAlreadySigned   = errors.Register(ModuleName, 9, "slot already signed")
	ErrBadInvite       = errors.Register(ModuleName, 10, "invitation signature is not valid")
	ErrUnauthorized    = errors.Register(ModuleName, 11, "not allowed")
	ErrNotTransferable = errors.Register(ModuleName, 12, "record rights can not be forwarded")
)
