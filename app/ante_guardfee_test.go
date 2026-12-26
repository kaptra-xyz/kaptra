package app

import (
	"context"
	"errors"
	"testing"

	"cosmossdk.io/log"
	sdkmath "cosmossdk.io/math"
	upgradetypes "cosmossdk.io/x/upgrade/types"
	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"

	sdk "github.com/cosmos/cosmos-sdk/types"

	emissiontypes "github.com/kaptra-xyz/kaptra/x/emission/types"
)

type payerTx struct {
	feeTx
	payer, granter []byte
}

func (p payerTx) FeePayer() []byte   { return p.payer }
func (p payerTx) FeeGranter() []byte { return p.granter }

type fakeGuard struct {
	addr string
	gas  *uint64
}

func (f fakeGuard) IsGuarded(_ context.Context, a sdk.AccAddress) bool { return string(a) == f.addr }
func (f fakeGuard) UseFeeGas(_ context.Context, _ sdk.AccAddress, gas uint64) error {
	if *f.gas += gas; *f.gas > 1_000_000 {
		return errors.New("too much gas")
	}
	return nil
}

// A stolen key cannot burn the balance of a guarded account as a fee.
func TestGuardedAccountFeeLimit(t *testing.T) {
	ctx := sdk.NewContext(nil, cmtproto.Header{Height: 10}, false, log.NewNopLogger())
	next := func(ctx sdk.Context, _ sdk.Tx, _ bool) (sdk.Context, error) { return ctx, nil }
	safe, other := []byte("guarded"), []byte("other")
	kusdt := sdk.NewCoins(sdk.NewInt64Coin("factory/x/kusdt", 5))
	for name, c := range map[string]struct {
		tx payerTx
		ok bool
	}{
		"network price":            {payerTx{feeTx{fee: ukptr(500), gas: 200_000}, safe, nil}, true},
		"the wallet's price":       {payerTx{feeTx{fee: ukptr(1000), gas: 200_000}, safe, nil}, true},
		"above":                    {payerTx{feeTx{fee: ukptr(1001), gas: 200_000}, safe, nil}, false},
		"whole balance":            {payerTx{feeTx{fee: ukptr(1_000_000_000), gas: 200_000}, safe, nil}, false},
		"other coins too":          {payerTx{feeTx{fee: ukptr(500).Add(kusdt...), gas: 200_000}, safe, nil}, false},
		"other coins only":         {payerTx{feeTx{fee: kusdt, gas: 200_000}, safe, nil}, false},
		"huge gas":                 {payerTx{feeTx{fee: ukptr(250_000), gas: 100_000_000}, safe, nil}, false},
		"through a fee grant":      {payerTx{feeTx{fee: ukptr(1_000_000), gas: 200_000}, other, safe}, false},
		"somebody else pays":       {payerTx{feeTx{fee: ukptr(1_000_000), gas: 200_000}, safe, other}, true},
		"an account without guard": {payerTx{feeTx{fee: ukptr(1_000_000), gas: 200_000}, other, nil}, true},
	} {
		d := NewGuardFeeDecorator(fakeGuard{addr: "guarded", gas: new(uint64)}, fakePricer{p: emissiontypes.DefaultParams(), price: sdkmath.LegacyMustNewDecFromStr("0.0005")})
		if _, err := d.AnteHandle(ctx, c.tx, false, next); (err == nil) != c.ok {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestOldUpgradeNamesRefused(t *testing.T) {
	up := func(name string) []sdk.Msg {
		return []sdk.Msg{&upgradetypes.MsgSoftwareUpgrade{Plan: upgradetypes.Plan{Name: name, Height: 5}}}
	}
	for _, name := range beforeMainnet {
		if checkUpgradeNames(up(name)) == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if err := checkUpgradeNames(up(UpgradeMarketGuardFixes)); err != nil {
		t.Error(err)
	}
}
