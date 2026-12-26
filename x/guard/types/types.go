package types

import (
	"fmt"

	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
	"github.com/kaptra-xyz/kaptra/crypto/slhdsa"
)

func unpackKey(u codectypes.AnyUnpacker, a *codectypes.Any) error {
	if a == nil {
		return nil
	}
	var pk cryptotypes.PubKey
	return u.UnpackAny(a, &pk)
}

// CheckKey accepts the single-key types an account may rotate to: classic
// secp256k1 and the post-quantum ML-DSA-44 and SLH-DSA-SHA2-128s.
func CheckKey(pk cryptotypes.PubKey) error {
	switch k := pk.(type) {
	case *secp256k1.PubKey:
		if len(k.Key) != secp256k1.PubKeySize {
			return fmt.Errorf("secp256k1 key must be %d bytes", secp256k1.PubKeySize)
		}
	case *mldsa44.PubKey:
		if len(k.Key) != mldsa44.PubKeySize {
			return fmt.Errorf("ML-DSA-44 key must be %d bytes", mldsa44.PubKeySize)
		}
	case *slhdsa.PubKey:
		if len(k.Key) != slhdsa.PubKeySize {
			return fmt.Errorf("SLH-DSA key must be %d bytes", slhdsa.PubKeySize)
		}
	default:
		return fmt.Errorf("key type %T is not accepted", pk)
	}
	return nil
}

// IsPostQuantum tells whether a key is one of the post-quantum types.
func IsPostQuantum(pk cryptotypes.PubKey) bool {
	switch pk.(type) {
	case *mldsa44.PubKey, *slhdsa.PubKey:
		return true
	}
	return false
}

// Validate checks guard settings (the address is checked by the caller).
func (g Guard) Validate() error {
	if g.TransferDelay < MinTransferDelay || g.TransferDelay > MaxTransferDelay {
		return fmt.Errorf("%w: transfer delay must be %d..%d seconds", ErrBadGuard, MinTransferDelay, MaxTransferDelay)
	}
	if g.Confirmer != "" {
		if _, err := sdk.AccAddressFromBech32(g.Confirmer); err != nil {
			return fmt.Errorf("%w: confirmer: %v", ErrBadGuard, err)
		}
		if g.Confirmer == g.Address {
			return fmt.Errorf("%w: the second key must be another account than the owner", ErrBadGuard)
		}
	}
	if g.Guardian == "" {
		if g.RecoveryDelay != 0 {
			return fmt.Errorf("%w: a recovery delay needs a guardian", ErrBadGuard)
		}
		return nil
	}
	if _, err := sdk.AccAddressFromBech32(g.Guardian); err != nil {
		return fmt.Errorf("%w: guardian: %v", ErrBadGuard, err)
	}
	if g.Guardian == g.Address {
		return fmt.Errorf("%w: an account cannot be its own guardian", ErrBadGuard)
	}
	if g.RecoveryDelay != 0 && (g.RecoveryDelay < g.TransferDelay || g.RecoveryDelay > MaxRecoveryDelay) {
		return fmt.Errorf("%w: recovery delay must be 0 or between the transfer delay and %d seconds", ErrBadGuard, MaxRecoveryDelay)
	}
	return nil
}

// ChangeDelay is how long a change the owner asks for waits.
func (g Guard) ChangeDelay() int64 {
	if g.Confirmer != "" && g.TransferDelay < UnconfirmedChangeDelay {
		return UnconfirmedChangeDelay
	}
	return int64(g.TransferDelay)
}

func DefaultGenesis() *GenesisState { return &GenesisState{NextTransferId: 1} }

func (gs GenesisState) Validate() error {
	seen := map[string]bool{}
	for _, g := range gs.Guards {
		if _, err := sdk.AccAddressFromBech32(g.Address); err != nil {
			return err
		}
		if seen[g.Address] {
			return fmt.Errorf("duplicate guard %s", g.Address)
		}
		seen[g.Address] = true
		if err := g.Validate(); err != nil {
			return err
		}
	}
	for _, a := range gs.RefuseProtected {
		if _, err := sdk.AccAddressFromBech32(a); err != nil {
			return fmt.Errorf("refuse_protected: %w", err)
		}
	}
	for _, t := range gs.Transfers {
		if t.Id == 0 || t.Id >= gs.NextTransferId {
			return fmt.Errorf("transfer id %d out of range", t.Id)
		}
		if !t.Amount.IsValid() || t.Amount.IsZero() {
			return fmt.Errorf("transfer %d: invalid amount", t.Id)
		}
	}
	return nil
}
