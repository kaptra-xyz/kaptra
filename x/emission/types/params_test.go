package types_test

import (
	"testing"

	"cosmossdk.io/math"

	"github.com/kaptra-xyz/kaptra/x/emission/types"
)

func TestDefaultParamsValid(t *testing.T) {
	if err := types.DefaultParams().Validate(); err != nil {
		t.Fatal(err)
	}
	if err := types.DefaultGenesis().Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestMaxSupplyIsOneBillionKPTR(t *testing.T) {
	want := math.NewInt(1_000_000_000).Mul(math.NewInt(1_000_000))
	if !types.DefaultParams().MaxSupply.Equal(want) {
		t.Fatalf("max supply %s, want %s", types.DefaultParams().MaxSupply, want)
	}
}

// The whole schedule must never release more than the 500M KPTR reserve,
// and after 10 periods (20 years) about 89% of it must be out.
func TestScheduleFitsReserve(t *testing.T) {
	p := types.DefaultParams()
	reserve := types.OneKPTR.MulRaw(500_000_000)
	total := math.ZeroInt()
	var after20y math.Int
	for period := uint64(0); period < 200; period++ {
		perPeriod := p.BlockReward(period).Mul(math.NewIntFromUint64(p.BlocksPerPeriod))
		total = total.Add(perPeriod)
		if period == 9 {
			after20y = total
		}
	}
	if total.GT(reserve) {
		t.Fatalf("schedule releases %s > reserve %s", total, reserve)
	}
	share := math.LegacyNewDecFromInt(after20y).QuoInt(reserve)
	if share.LT(math.LegacyNewDecWithPrec(88, 2)) || share.GT(math.LegacyNewDecWithPrec(90, 2)) {
		t.Fatalf("after 20 years %s of the reserve is released, want ~0.89", share)
	}
}

func TestRewardDropsTwentyPercentPerPeriod(t *testing.T) {
	p := types.DefaultParams()
	r0, r1 := p.BlockReward(0), p.BlockReward(1)
	ratio := math.LegacyNewDecFromInt(r1).QuoInt(r0)
	if !ratio.Sub(math.LegacyNewDecWithPrec(8, 1)).Abs().LT(math.LegacyNewDecWithPrec(1, 6)) {
		t.Fatalf("reward ratio %s, want 0.8", ratio)
	}
}

func TestInvalidParams(t *testing.T) {
	cases := map[string]func(*types.Params){
		"decay above one":  func(p *types.Params) { p.RewardDecay = math.LegacyNewDec(2) },
		"burn above one":   func(p *types.Params) { p.FeeBurnRatio = math.LegacyNewDec(2) },
		"zero period":      func(p *types.Params) { p.BlocksPerPeriod = 0 },
		"zero max supply":  func(p *types.Params) { p.MaxSupply = math.ZeroInt() },
		"reward above cap": func(p *types.Params) { p.InitialPeriodReward = p.MaxSupply.AddRaw(1) },
		"bad denom":        func(p *types.Params) { p.Denom = "!" },
	}
	for name, mutate := range cases {
		p := types.DefaultParams()
		mutate(&p)
		if p.Validate() == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}
