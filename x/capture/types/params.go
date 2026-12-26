package types

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"unicode/utf8"
)

func DefaultParams() Params {
	return Params{MaxSlots: DefaultMaxSlots, MaxOpenSeconds: DefaultMaxOpenSeconds}
}

func (p Params) Validate() error {
	if p.MaxSlots < 1 || p.MaxSlots > HardMaxSlots {
		return fmt.Errorf("max_slots must be 1..%d", HardMaxSlots)
	}
	if p.MaxOpenSeconds < 3600 || p.MaxOpenSeconds > HardMaxOpenSeconds {
		return fmt.Errorf("max_open_seconds must be 3600..%d", HardMaxOpenSeconds)
	}
	return nil
}

// ValidateHash wants exactly 32 bytes, or nothing when optional is set.
func ValidateHash(name string, h []byte, optional bool) error {
	if optional && len(h) == 0 {
		return nil
	}
	if len(h) != HashLen {
		return fmt.Errorf("%w: %s must be %d bytes (sha256), got %d", ErrInvalidHash, name, HashLen, len(h))
	}
	return nil
}

// ValidateKind allows 1..32 characters of a-z, 0-9, '-' and '.'.
func ValidateKind(k string) error {
	if len(k) == 0 || len(k) > MaxKindLen {
		return fmt.Errorf("%w: kind must be 1..%d characters", ErrInvalidRecord, MaxKindLen)
	}
	for _, r := range k {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-' || r == '.') {
			return fmt.Errorf("%w: kind may use a-z, 0-9, '-' and '.'", ErrInvalidRecord)
		}
	}
	return nil
}

// ValidateRole allows up to 64 bytes of printable UTF-8 (any language).
func ValidateRole(r string) error {
	if len(r) > MaxRoleLen || !utf8.ValidString(r) {
		return fmt.Errorf("%w: role must be valid UTF-8 up to %d bytes", ErrInvalidRecord, MaxRoleLen)
	}
	for _, c := range r {
		if c < 0x20 || c == 0x7f {
			return fmt.Errorf("%w: role has a control character", ErrInvalidRecord)
		}
	}
	return nil
}

// ValidateEvidence checks an optional outside signature reference.
func ValidateEvidence(typ string, h []byte) error {
	if typ == "" && len(h) == 0 {
		return nil
	}
	if typ == "" {
		return fmt.Errorf("%w: evidence_hash without evidence_type", ErrInvalidRecord)
	}
	if len(typ) > MaxEvidenceTypeLen {
		return fmt.Errorf("%w: evidence_type too long", ErrInvalidRecord)
	}
	if err := ValidateKind(typ); err != nil {
		return fmt.Errorf("%w: evidence_type may use a-z, 0-9, '-' and '.'", ErrInvalidRecord)
	}
	return ValidateHash("evidence_hash", h, false)
}

// InviteSignBytes is what the invitation key signs to hand a slot to signer.
// The chain id and the record id keep a signature from being replayed on
// another network or record.
func InviteSignBytes(chainID string, id uint64, slot uint32, signer string) []byte {
	h := sha256.New()
	h.Write([]byte("kaptra-capture-invite/v1\x00"))
	h.Write([]byte(chainID))
	h.Write([]byte{0})
	var b [12]byte
	binary.BigEndian.PutUint64(b[:8], id)
	binary.BigEndian.PutUint32(b[8:], slot)
	h.Write(b[:])
	h.Write([]byte(signer))
	return h.Sum(nil)
}

func DefaultGenesis() *GenesisState { return &GenesisState{Params: DefaultParams(), NextId: 1} }

func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	seen := map[uint64]bool{}
	for _, r := range gs.Records {
		if r.Id == 0 || r.Id >= gs.NextId {
			return fmt.Errorf("record id %d out of range (next_id %d)", r.Id, gs.NextId)
		}
		if seen[r.Id] {
			return fmt.Errorf("duplicate record %d", r.Id)
		}
		seen[r.Id] = true
		if err := ValidateHash("hash", r.Hash, false); err != nil {
			return err
		}
	}
	for _, f := range gs.Forwards {
		if !seen[f.RecordId] {
			return fmt.Errorf("forward of unknown record %d", f.RecordId)
		}
	}
	return nil
}
