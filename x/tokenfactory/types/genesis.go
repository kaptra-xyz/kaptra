package types

import "fmt"

func DefaultGenesis() *GenesisState { return &GenesisState{Params: DefaultParams()} }

func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, d := range gs.Denoms {
		if _, _, err := ParseDenom(d.Denom); err != nil {
			return err
		}
		if seen[d.Denom] {
			return fmt.Errorf("duplicate denom %s", d.Denom)
		}
		seen[d.Denom] = true
		if d.MaxSupply.IsNil() || d.MaxSupply.IsNegative() {
			return fmt.Errorf("invalid max supply for %s", d.Denom)
		}
	}
	return nil
}
