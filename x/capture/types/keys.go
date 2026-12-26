package types

import "cosmossdk.io/collections"

const (
	ModuleName = "capture"
	StoreKey   = ModuleName

	// HashLen is the length of every fingerprint: sha256.
	HashLen = 32
	// InviteKeyLen and InviteSigLen are ed25519 sizes.
	InviteKeyLen = 32
	InviteSigLen = 64

	MaxKindLen         = 32
	MaxRoleLen         = 64
	MaxEvidenceTypeLen = 32

	DefaultMaxSlots       = 8
	HardMaxSlots          = 32
	DefaultMaxOpenSeconds = int64(90 * 24 * 3600)
	HardMaxOpenSeconds    = int64(5 * 365 * 24 * 3600)

	// MaxListLimit bounds a list query.
	MaxListLimit     = 100
	DefaultListLimit = 50
)

var (
	ParamsKey      = collections.NewPrefix(0)
	NextIDKey      = collections.NewPrefix(1)
	RecordsKey     = collections.NewPrefix(2)
	HashIndexKey   = collections.NewPrefix(3)
	SignerIndexKey = collections.NewPrefix(4)
	HolderIndexKey = collections.NewPrefix(5)
	ForwardsKey    = collections.NewPrefix(6)
)
