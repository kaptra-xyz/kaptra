package types

import "cosmossdk.io/errors"

var (
	ErrUnauthorized   = errors.Register(ModuleName, 2, "signer is not the governance authority")
	ErrInvalidDenom   = errors.Register(ModuleName, 3, "invalid denom")
	ErrInvalidAmount  = errors.Register(ModuleName, 4, "invalid amount")
	ErrInvalidPrice   = errors.Register(ModuleName, 5, "invalid price")
	ErrInvalidMarket  = errors.Register(ModuleName, 6, "invalid market")
	ErrOrderNotFound  = errors.Register(ModuleName, 7, "order not found")
	ErrNotOwner       = errors.Register(ModuleName, 8, "order belongs to another account")
	ErrTooManyOrders  = errors.Register(ModuleName, 9, "too many open orders")
	ErrWouldTrade     = errors.Register(ModuleName, 10, "post-only order would trade at once")
	ErrBelowNotional  = errors.Register(ModuleName, 11, "order value is below the minimum")
	ErrInvalidRequest = errors.Register(ModuleName, 12, "invalid request")
	ErrStopTriggered  = errors.Register(ModuleName, 13, "stop price is already reached")
)
