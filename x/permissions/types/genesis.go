package types

import (
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// DefaultGenesis returns the default genesis: no admin, empty allowlist.
// An empty allowlist means no validator can be created, so every real network
// must list its validators in genesis.
func DefaultGenesis() *GenesisState {
	return &GenesisState{Params: Params{}, AllowedValidators: []AllowedValidator{}}
}

// Validate performs basic genesis state validation.
func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, v := range gs.AllowedValidators {
		if _, err := sdk.AccAddressFromBech32(v.Address); err != nil {
			return fmt.Errorf("invalid allowed validator address %q: %w", v.Address, err)
		}
		if seen[v.Address] {
			return fmt.Errorf("duplicate allowed validator %s", v.Address)
		}
		seen[v.Address] = true
	}
	return nil
}

// Validate validates the params.
func (p Params) Validate() error {
	if p.Admin != "" {
		if _, err := sdk.AccAddressFromBech32(p.Admin); err != nil {
			return fmt.Errorf("invalid admin address: %w", err)
		}
	}
	return nil
}
