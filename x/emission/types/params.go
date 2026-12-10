package types

import (
	"errors"
	"fmt"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// OneKPTR is 1 KPTR in base units.
var OneKPTR = math.NewInt(1_000_000)

// DefaultBlocksPerPeriod is two years of 5-second blocks.
const DefaultBlocksPerPeriod = uint64(2 * 365 * 24 * 60 * 60 / 5)

// DefaultParams follow the concept document:
//   - hard cap 1,000,000,000 KPTR;
//   - 500,000,000 KPTR reward reserve released with a reward that drops by 20%
//     every 2 years (first 2-year period releases 100,000,000 KPTR; the series
//     converges to the size of the reserve, ~89% is out after 20 years);
//   - 50% of transaction fees are burned.
func DefaultParams() Params {
	return Params{
		Denom:               DefaultDenom,
		MaxSupply:           OneKPTR.MulRaw(1_000_000_000),
		InitialPeriodReward: OneKPTR.MulRaw(100_000_000),
		RewardDecay:         math.LegacyNewDecWithPrec(8, 1),
		BlocksPerPeriod:     DefaultBlocksPerPeriod,
		FeeBurnRatio:        math.LegacyNewDecWithPrec(5, 1),
	}
}

// Validate validates the params.
func (p Params) Validate() error {
	if err := sdk.ValidateDenom(p.Denom); err != nil {
		return err
	}
	if p.MaxSupply.IsNil() || !p.MaxSupply.IsPositive() {
		return errors.New("max_supply must be positive")
	}
	if p.InitialPeriodReward.IsNil() || p.InitialPeriodReward.IsNegative() {
		return errors.New("initial_period_reward must not be negative")
	}
	if p.InitialPeriodReward.GT(p.MaxSupply) {
		return errors.New("initial_period_reward must not exceed max_supply")
	}
	if p.RewardDecay.IsNil() || p.RewardDecay.IsNegative() || p.RewardDecay.GT(math.LegacyOneDec()) {
		return fmt.Errorf("reward_decay must be within [0, 1], got %s", p.RewardDecay)
	}
	if p.BlocksPerPeriod == 0 {
		return errors.New("blocks_per_period must be positive")
	}
	if p.FeeBurnRatio.IsNil() || p.FeeBurnRatio.IsNegative() || p.FeeBurnRatio.GT(math.LegacyOneDec()) {
		return fmt.Errorf("fee_burn_ratio must be within [0, 1], got %s", p.FeeBurnRatio)
	}
	return nil
}

// BlockReward returns the scheduled reward for one block of the given period:
// initial_period_reward * reward_decay^period / blocks_per_period.
func (p Params) BlockReward(period uint64) math.Int {
	perPeriod := p.RewardDecay.Power(period).MulInt(p.InitialPeriodReward)
	return perPeriod.QuoInt64(int64(p.BlocksPerPeriod)).TruncateInt()
}

// DefaultGenesis returns the default genesis state.
func DefaultGenesis() *GenesisState {
	return &GenesisState{Params: DefaultParams(), TotalBurned: math.ZeroInt(), TotalReleased: math.ZeroInt()}
}

// Validate performs basic genesis validation.
func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	if gs.StartHeight < 0 {
		return errors.New("start_height must not be negative")
	}
	if gs.TotalBurned.IsNil() || gs.TotalBurned.IsNegative() || gs.TotalReleased.IsNil() || gs.TotalReleased.IsNegative() {
		return errors.New("totals must not be negative")
	}
	return nil
}
