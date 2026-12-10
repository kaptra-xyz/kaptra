package types

import "cosmossdk.io/collections"

const (
	ModuleName = "payments"
	StoreKey   = ModuleName

	// MaxFeeBps caps the protocol fee at 10%.
	MaxFeeBps = 1000
	// DefaultFeeBps is 1%.
	DefaultFeeBps = 100
	// MaxInvoiceIDLen bounds the invoice id a merchant may use.
	MaxInvoiceIDLen = 128
)

var (
	ParamsKey   = collections.NewPrefix(0)
	PaymentsKey = collections.NewPrefix(1)
	StatsKey    = collections.NewPrefix(2)
)
