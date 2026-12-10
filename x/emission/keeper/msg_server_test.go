package keeper_test

import (
	"testing"

	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"

	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"

	"github.com/kaptra-xyz/kaptra/x/emission/keeper"
	"github.com/kaptra-xyz/kaptra/x/emission/types"
)

const gov = "gov"

// setup stores default params with the schedule starting at height 1. The
// account and bank keepers are not needed by UpdateParams.
func setup(t *testing.T) (sdk.Context, keeper.Keeper, types.MsgServer) {
	t.Helper()
	key := storetypes.NewKVStoreKey(types.StoreKey)
	ctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t")).Ctx
	cdc := moduletestutil.MakeTestEncodingConfig().Codec
	k := keeper.NewKeeper(cdc, runtime.NewKVStoreService(key), nil, nil, "fee_collector", gov)
	if err := k.Params.Set(ctx, types.DefaultParams()); err != nil {
		t.Fatal(err)
	}
	if err := k.StartHeight.Set(ctx, 1); err != nil {
		t.Fatal(err)
	}
	return ctx, k, keeper.NewMsgServerImpl(k)
}

func update(ctx sdk.Context, srv types.MsgServer, authority string, mutate func(*types.Params)) error {
	p := types.DefaultParams()
	mutate(&p)
	_, err := srv.UpdateParams(ctx, &types.MsgUpdateParams{Authority: authority, Params: p})
	return err
}

func TestUpdateParamsOnlyGovernance(t *testing.T) {
	ctx, _, srv := setup(t)
	if err := update(ctx, srv, "stranger", func(*types.Params) {}); err == nil {
		t.Fatal("a stranger changed the params")
	}
	if err := update(ctx, srv, gov, func(p *types.Params) { p.FeeBurnRatio = math.LegacyNewDecWithPrec(6, 1) }); err != nil {
		t.Fatal(err)
	}
}

func TestCapAndDenomAreImmutable(t *testing.T) {
	ctx, _, srv := setup(t)
	if err := update(ctx, srv, gov, func(p *types.Params) { p.MaxSupply = p.MaxSupply.AddRaw(1) }); err == nil {
		t.Fatal("max_supply was raised")
	}
	if err := update(ctx, srv, gov, func(p *types.Params) { p.MaxSupply = p.MaxSupply.SubRaw(1) }); err == nil {
		t.Fatal("max_supply was lowered")
	}
	if err := update(ctx, srv, gov, func(p *types.Params) { p.Denom = "other" }); err == nil {
		t.Fatal("denom was changed")
	}
}

func TestBlocksPerPeriodCanNotJumpPeriods(t *testing.T) {
	ctx, k, srv := setup(t)
	def := types.DefaultBlocksPerPeriod

	// Half-way through period 0 the block time turned out to be 2.5s instead
	// of 5s: doubling the period length keeps the chain in period 0.
	ctx = ctx.WithBlockHeight(int64(def / 2))
	if err := update(ctx, srv, gov, func(p *types.Params) { p.BlocksPerPeriod = def * 2 }); err != nil {
		t.Fatalf("stretching the current period: %v", err)
	}
	// Shrinking it so that the chain lands in period 5 is refused.
	if err := update(ctx, srv, gov, func(p *types.Params) { p.BlocksPerPeriod = def / 10 }); err == nil {
		t.Fatal("blocks_per_period change skipped reward periods")
	}
	p, err := k.Params.Get(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if p.BlocksPerPeriod != def*2 {
		t.Fatalf("blocks_per_period %d, want %d", p.BlocksPerPeriod, def*2)
	}

	// Later, in period 1, going back to a longer period would rewind the
	// schedule to period 0 and raise the reward: refused as well.
	ctx = ctx.WithBlockHeight(int64(def*2 + def))
	if err := update(ctx, srv, gov, func(p *types.Params) { p.BlocksPerPeriod = def * 4 }); err == nil {
		t.Fatal("blocks_per_period change rewound the schedule")
	}
}
