package types

import (
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// ValidateBasic checks a grant without state.
func (g Grant) ValidateBasic() error {
	if _, err := sdk.AccAddressFromBech32(g.Owner); err != nil {
		return fmt.Errorf("%w: owner: %v", ErrInvalidGrant, err)
	}
	if _, err := sdk.AccAddressFromBech32(g.Agent); err != nil {
		return fmt.Errorf("%w: agent: %v", ErrInvalidGrant, err)
	}
	if g.Owner == g.Agent {
		return fmt.Errorf("%w: owner and agent must differ", ErrInvalidGrant)
	}
	if g.DailyLimit.Empty() || !g.DailyLimit.IsValid() {
		return fmt.Errorf("%w: a positive daily limit is required", ErrInvalidGrant)
	}
	if !g.PerPaymentLimit.Empty() && !g.PerPaymentLimit.IsValid() {
		return fmt.Errorf("%w: invalid per-payment limit", ErrInvalidGrant)
	}
	for _, r := range g.AllowedRecipients {
		if _, err := sdk.AccAddressFromBech32(r); err != nil {
			return fmt.Errorf("%w: recipient %q: %v", ErrInvalidGrant, r, err)
		}
	}
	if g.ExpiresAt < 0 {
		return fmt.Errorf("%w: expires_at must not be negative", ErrInvalidGrant)
	}
	return nil
}

// Expired reports whether the grant is void at the given unix time.
func (g Grant) Expired(now int64) bool { return g.ExpiresAt != 0 && now >= g.ExpiresAt }

// RecipientAllowed reports whether the grant allows paying addr.
func (g Grant) RecipientAllowed(addr string) bool {
	if len(g.AllowedRecipients) == 0 {
		return true
	}
	for _, r := range g.AllowedRecipients {
		if r == addr {
			return true
		}
	}
	return false
}

// CheckPayment checks a payment against the grant's limits, given what was
// already spent today. It returns the new spent-today total.
func (g Grant) CheckPayment(amount, spentToday sdk.Coins) (sdk.Coins, error) {
	if !amount.IsValid() || amount.Empty() {
		return nil, fmt.Errorf("invalid amount %s", amount)
	}
	if !g.PerPaymentLimit.Empty() && !amount.IsAllLTE(g.PerPaymentLimit) {
		return nil, fmt.Errorf("%w: %s > %s", ErrPerPaymentLimit, amount, g.PerPaymentLimit)
	}
	total := spentToday.Add(amount...)
	if !total.IsAllLTE(g.DailyLimit) {
		return nil, fmt.Errorf("%w: today %s + %s > %s", ErrDailyLimit, spentToday, amount, g.DailyLimit)
	}
	return total, nil
}

// DefaultGenesis returns an empty genesis.
func DefaultGenesis() *GenesisState { return &GenesisState{Grants: []Grant{}} }

// Validate validates the genesis state.
func (gs GenesisState) Validate() error {
	seen := map[string]bool{}
	for _, g := range gs.Grants {
		if err := g.ValidateBasic(); err != nil {
			return err
		}
		k := g.Owner + "/" + g.Agent
		if seen[k] {
			return fmt.Errorf("duplicate grant %s", k)
		}
		seen[k] = true
	}
	return nil
}
