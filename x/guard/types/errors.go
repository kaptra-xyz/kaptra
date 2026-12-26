package types

import errorsmod "cosmossdk.io/errors"

var (
	ErrNoGuard        = errorsmod.Register(ModuleName, 2, "account has no guard")
	ErrBadGuard       = errorsmod.Register(ModuleName, 3, "invalid guard settings")
	ErrGuarded        = errorsmod.Register(ModuleName, 4, "account is protected by a guard")
	ErrPendingChange  = errorsmod.Register(ModuleName, 5, "account already has a waiting change")
	ErrNotFound       = errorsmod.Register(ModuleName, 6, "not found")
	ErrUnauthorized   = errorsmod.Register(ModuleName, 7, "not the owner or the guardian")
	ErrBadKey         = errorsmod.Register(ModuleName, 8, "invalid key")
	ErrTooManyPending = errorsmod.Register(ModuleName, 9, "too many waiting transfers")
	ErrRefused        = errorsmod.Register(ModuleName, 10, "the receiver accepts only final transfers")
)
