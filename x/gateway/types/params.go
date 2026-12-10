package types

import (
	"fmt"
	"regexp"
	"strings"

	"cosmossdk.io/math"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// DefaultDenom is the dollar on Kaptra. On the test network it is the same
// denom the faucet hands out, so the exchange and launchpad markets keep working.
const DefaultDenom = "uusdc"

var (
	chainRe = regexp.MustCompile(`^[a-z][a-z0-9-]{1,31}$`)
	evmRe   = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
)

// DefaultParams: no operators (the gateway does nothing until governance
// names one), Base only, 10,000 USDC per deposit, 1 USDC minimum withdrawal.
func DefaultParams() Params {
	return Params{
		Denom:         DefaultDenom,
		Chains:        []string{"base"},
		MaxDeposit:    math.NewInt(10_000_000_000),
		MinWithdrawal: math.NewInt(1_000_000),
	}
}

func (p Params) Validate() error {
	if err := sdk.ValidateDenom(p.Denom); err != nil {
		return fmt.Errorf("denom: %w", err)
	}
	seen := map[string]bool{}
	for _, op := range p.Operators {
		if _, err := sdk.AccAddressFromBech32(op); err != nil {
			return fmt.Errorf("operator %q: %w", op, err)
		}
		if seen[op] {
			return fmt.Errorf("duplicate operator %s", op)
		}
		seen[op] = true
	}
	seenChain := map[string]bool{}
	for _, c := range p.Chains {
		if !chainRe.MatchString(c) {
			return fmt.Errorf("invalid chain name %q", c)
		}
		if seenChain[c] {
			return fmt.Errorf("duplicate chain %s", c)
		}
		seenChain[c] = true
	}
	if p.MaxDeposit.IsNil() || p.MaxDeposit.IsNegative() {
		return fmt.Errorf("max_deposit must not be negative")
	}
	if p.MinWithdrawal.IsNil() || p.MinWithdrawal.IsNegative() {
		return fmt.Errorf("min_withdrawal must not be negative")
	}
	return nil
}

func (p Params) IsOperator(addr string) bool {
	for _, op := range p.Operators {
		if op == addr {
			return true
		}
	}
	return false
}

func (p Params) HasChain(c string) bool {
	for _, x := range p.Chains {
		if x == c {
			return true
		}
	}
	return false
}

// ValidateDestination checks an address on the destination chain. EVM chains
// (everything the gateway serves today) take a 0x address.
func ValidateDestination(chain, addr string) error {
	if !evmRe.MatchString(addr) {
		return fmt.Errorf("%w: %s needs a 0x address of 40 hex digits", ErrInvalidAddress, chain)
	}
	if strings.EqualFold(addr, "0x0000000000000000000000000000000000000000") {
		return fmt.Errorf("%w: zero address", ErrInvalidAddress)
	}
	return nil
}

// NormalizeSourceTx lower-cases the id and allows 1..128 printable ASCII
// characters, so "0xABC:1" and "0xabc:1" are the same deposit.
func NormalizeSourceTx(id string) (string, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	if err := printable(id, MaxSourceTxLen, false); err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidSourceTx, err)
	}
	return id, nil
}

// ValidateText allows up to 256 printable characters (spaces too), or nothing.
func ValidateText(s string) error {
	if s == "" {
		return nil
	}
	if err := printable(s, MaxReferenceLen, true); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidReference, err)
	}
	return nil
}

func printable(s string, max int, spaces bool) error {
	if len(s) == 0 || len(s) > max {
		return fmt.Errorf("length must be 1..%d", max)
	}
	for _, r := range s {
		if r == ' ' && spaces {
			continue
		}
		if r < 0x21 || r > 0x7e {
			return fmt.Errorf("only printable ASCII")
		}
	}
	return nil
}

func NewStats() Stats {
	return Stats{Deposited: math.ZeroInt(), Withdrawn: math.ZeroInt(), Pending: math.ZeroInt()}
}

// Outstanding is what the gateway owes in total: dollars alive on Kaptra plus
// withdrawals not yet paid out. The reserve on the other chain must cover it.
func (s Stats) Outstanding() math.Int { return s.Deposited.Sub(s.Withdrawn) }

func DefaultGenesis() *GenesisState {
	return &GenesisState{Params: DefaultParams(), NextWithdrawalId: 1, Stats: NewStats()}
}

func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, d := range gs.Deposits {
		k := d.Chain + "/" + d.SourceTx
		if seen[k] {
			return fmt.Errorf("duplicate deposit %s", k)
		}
		seen[k] = true
	}
	ids := map[uint64]bool{}
	for _, w := range gs.Withdrawals {
		if w.Id == 0 || w.Id >= gs.NextWithdrawalId {
			return fmt.Errorf("withdrawal id %d out of range (next %d)", w.Id, gs.NextWithdrawalId)
		}
		if ids[w.Id] {
			return fmt.Errorf("duplicate withdrawal %d", w.Id)
		}
		ids[w.Id] = true
	}
	for _, v := range []math.Int{gs.Stats.Deposited, gs.Stats.Withdrawn, gs.Stats.Pending} {
		if v.IsNil() || v.IsNegative() {
			return fmt.Errorf("stats must not be negative")
		}
	}
	return nil
}
