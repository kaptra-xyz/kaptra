package types

import "cosmossdk.io/collections"

const (
	ModuleName = "guard"
	StoreKey   = ModuleName

	// MinTransferDelay and MaxTransferDelay bound the wait of a guarded
	// account's transfers and changes: a minute (time to notice and cancel)
	// to 30 days.
	MinTransferDelay = 60
	MaxTransferDelay = 30 * 24 * 3600
	// MaxRecoveryDelay bounds the wait of a key change asked by the guardian.
	MaxRecoveryDelay = 365 * 24 * 3600
	// MaxPendingTransfers per account keeps the queue small.
	MaxPendingTransfers = 100
	// MaxReleasesPerBlock and MaxChangesPerBlock bound the end-of-block work;
	// the rest waits a block. Transfers and changes are counted apart, so a
	// flood of tiny transfers cannot hold back somebody's change, and a
	// transfer pays for its release when it is scheduled (ReleaseGas), so a
	// full block cannot schedule more than one block releases.
	MaxReleasesPerBlock = 500
	MaxChangesPerBlock  = 200
	ReleaseGas          = 100_000
	// UnconfirmedChangeDelay: with a second key (confirmer), a change the
	// owner asks for (new guard settings, no guard, new key) applies at once
	// when the second key confirms it, and otherwise only after this long
	// (or the transfer delay, if longer). A thief holding only the main key
	// waits a week, and the owner's second key can cancel it; an owner who
	// lost the second key gets the account back to normal after a week.
	UnconfirmedChangeDelay = 7 * 24 * 3600
	// ExitDelay: how long the removal of a guard waits when the owner asks for
	// it without the second key. The second key and the guardian cannot
	// cancel it, only the owner can, so a lost or hostile second key cannot
	// freeze an account for good.
	ExitDelay = 30 * 24 * 3600
	// MaxFeeGasPerBlock is the most gas a guarded account pays for in one
	// block. With the price limit of the fee check it bounds what a stolen
	// key can burn as fees.
	MaxFeeGasPerBlock = 1_000_000
	// MaxListed bounds the lists the queries return.
	MaxListed = 200
)

var (
	GuardsKey        = collections.NewPrefix(0)
	TransfersKey     = collections.NewPrefix(1)
	TransferQueueKey = collections.NewPrefix(2)
	OwnerTransfers   = collections.NewPrefix(3)
	ChangesKey       = collections.NewPrefix(4)
	ChangeQueueKey   = collections.NewPrefix(5)
	NextTransferKey  = collections.NewPrefix(6)
	GuardianIndexKey = collections.NewPrefix(7)
	ReceiverIndexKey = collections.NewPrefix(8)
	ConfirmerIndex   = collections.NewPrefix(9)
	RefuseKey        = collections.NewPrefix(10)
	ExitsKey         = collections.NewPrefix(11)
	ExitQueueKey     = collections.NewPrefix(12)
	FeeHeightKey     = collections.NewPrefix(13)
	FeeGasKey        = collections.NewPrefix(14)
)
