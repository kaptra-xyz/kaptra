package types

import "cosmossdk.io/collections"

const (
	ModuleName = "gateway"
	StoreKey   = ModuleName

	// MaxSourceTxLen bounds the id of an incoming transfer.
	MaxSourceTxLen = 128
	// MaxReferenceLen bounds the operator's free-text reference and notes.
	MaxReferenceLen = 256
	// MaxWithdrawalsPage bounds one page of the withdrawals query.
	MaxWithdrawalsPage = 200
)

var (
	ParamsKey      = collections.NewPrefix(0)
	DepositsKey    = collections.NewPrefix(1)
	WithdrawalsKey = collections.NewPrefix(2)
	NextIDKey      = collections.NewPrefix(3)
	StatsKey       = collections.NewPrefix(4)
)
