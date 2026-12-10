package types

import (
	"fmt"

	"cosmossdk.io/math"
)

func DefaultGenesis() *GenesisState {
	return &GenesisState{Params: DefaultParams(), KptrBurned: math.ZeroInt()}
}

func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, l := range gs.Launches {
		if seen[l.Denom] {
			return fmt.Errorf("duplicate launch %s", l.Denom)
		}
		seen[l.Denom] = true
		if l.TokensSold.GT(l.CurveSupply) {
			return fmt.Errorf("launch %s sold more than its curve", l.Denom)
		}
	}
	return nil
}
