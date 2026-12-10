package types

import (
	"fmt"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// DefaultGenesis returns the default genesis: default params and no pools.
func DefaultGenesis() *GenesisState {
	return &GenesisState{Params: DefaultParams(), NextPoolId: 1}
}

// Validate performs basic genesis state validation.
func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	if gs.NextPoolId == 0 {
		return fmt.Errorf("next_pool_id must be positive")
	}
	pools := map[uint64]Pool{}
	pairs := map[string]bool{}
	for _, p := range gs.Pools {
		if p.Id == 0 || p.Id >= gs.NextPoolId {
			return fmt.Errorf("pool id %d out of range", p.Id)
		}
		if _, ok := pools[p.Id]; ok {
			return fmt.Errorf("duplicate pool %d", p.Id)
		}
		if p.DenomA >= p.DenomB {
			return fmt.Errorf("pool %d: denoms must be sorted and different", p.Id)
		}
		if pairs[p.DenomA+"/"+p.DenomB] {
			return fmt.Errorf("duplicate pair %s/%s", p.DenomA, p.DenomB)
		}
		pairs[p.DenomA+"/"+p.DenomB] = true
		if p.ReserveA.IsNil() || p.ReserveB.IsNil() || p.TotalShares.IsNil() ||
			p.ReserveA.IsNegative() || p.ReserveB.IsNegative() || p.TotalShares.LT(MinimumLiquidity) {
			return fmt.Errorf("pool %d: invalid reserves or shares", p.Id)
		}
		pools[p.Id] = p
	}
	sum := map[uint64]math.Int{}
	seen := map[string]bool{}
	for _, pos := range gs.Positions {
		p, ok := pools[pos.PoolId]
		if !ok {
			return fmt.Errorf("position in unknown pool %d", pos.PoolId)
		}
		if _, err := sdk.AccAddressFromBech32(pos.Owner); err != nil {
			return fmt.Errorf("position owner: %w", err)
		}
		key := fmt.Sprintf("%d/%s", pos.PoolId, pos.Owner)
		if seen[key] {
			return fmt.Errorf("duplicate position %s", key)
		}
		seen[key] = true
		if pos.Shares.IsNil() || !pos.Shares.IsPositive() {
			return fmt.Errorf("position %s: shares must be positive", key)
		}
		s, ok := sum[p.Id]
		if !ok {
			s = MinimumLiquidity
		}
		sum[p.Id] = s.Add(pos.Shares)
	}
	for id, p := range pools {
		s, ok := sum[id]
		if !ok {
			s = MinimumLiquidity
		}
		if !s.Equal(p.TotalShares) {
			return fmt.Errorf("pool %d: positions add up to %s shares, pool has %s", id, s, p.TotalShares)
		}
	}
	return nil
}
