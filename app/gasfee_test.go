package app

import (
	"context"
	"testing"

	"cosmossdk.io/log"
	sdkmath "cosmossdk.io/math"
	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"

	sdk "github.com/cosmos/cosmos-sdk/types"

	emissiontypes "github.com/kaptra-xyz/kaptra/x/emission/types"
)

type feeTx struct {
	sdk.FeeTx
	fee sdk.Coins
	gas uint64
}

func (f feeTx) GetFee() sdk.Coins { return f.fee }
func (f feeTx) GetGas() uint64    { return f.gas }

type fakePricer struct {
	p     emissiontypes.Params
	price sdkmath.LegacyDec
}

func (f fakePricer) Params(context.Context) (emissiontypes.Params, error) { return f.p, nil }
func (f fakePricer) GasPriceWith(context.Context, emissiontypes.Params) (sdkmath.LegacyDec, string, sdkmath.LegacyDec, error) {
	return f.price, emissiontypes.GasSourceMarket, sdkmath.LegacyOneDec(), nil
}

func ukptr(n int64) sdk.Coins { return sdk.NewCoins(sdk.NewInt64Coin(BondDenom, n)) }

func TestUsdGasFeeChecker(t *testing.T) {
	base := sdk.NewContext(nil, cmtproto.Header{Height: 10}, false, log.NewNopLogger())
	check := base.WithIsCheckTx(true).WithMinGasPrices(sdk.NewDecCoins(sdk.NewDecCoinFromDec(BondDenom, sdkmath.LegacyMustNewDecFromStr("0.0025"))))
	recheck := check.WithIsReCheckTx(true)
	deliver := base

	on := emissiontypes.DefaultParams()
	// $10 KPTR: 0.0005 ukptr per gas; a 100k-gas transaction needs 50 ukptr
	c := NewUsdGasFeeChecker(fakePricer{p: on, price: sdkmath.LegacyMustNewDecFromStr("0.0005")})
	tx := func(fee int64) sdk.Tx { return feeTx{fee: ukptr(fee), gas: 100_000} }

	if _, _, err := c(check, tx(50)); err != nil {
		t.Fatalf("CheckTx at the network price, ignoring the node's 0.0025: %v", err)
	}
	if _, _, err := c(check, tx(49)); err == nil {
		t.Fatal("CheckTx below the network price accepted")
	}
	// the floor 0.00001 * 100k = 1 ukptr in blocks and on re-check
	for name, ctx := range map[string]sdk.Context{"deliver": deliver, "recheck": recheck} {
		if _, _, err := c(ctx, tx(1)); err != nil {
			t.Fatalf("%s at the floor: %v", name, err)
		}
		if _, _, err := c(ctx, tx(0)); err == nil {
			t.Fatalf("%s: a free transaction accepted", name)
		}
	}
	if _, _, err := c(deliver.WithBlockHeight(0), tx(0)); err != nil {
		t.Fatalf("genesis transactions pay nothing: %v", err)
	}
	if _, _, err := c(check, feeTx{fee: sdk.NewCoins(sdk.NewInt64Coin("uusdc", 1000)), gas: 100_000}); err == nil {
		t.Fatal("gas paid in another coin accepted")
	}

	// before v13-usd-gas: the node's own minimum, blocks unchecked
	off := on
	off.UsdGasPrice, off.MinGasPrice, off.MaxGasPrice = sdkmath.LegacyDec{}, sdkmath.LegacyDec{}, sdkmath.LegacyDec{}
	old := NewUsdGasFeeChecker(fakePricer{p: off})
	if _, _, err := old(check, tx(249)); err == nil {
		t.Fatal("old rule: below the node's minimum accepted")
	}
	if _, _, err := old(check, tx(250)); err != nil {
		t.Fatalf("old rule: %v", err)
	}
	if _, _, err := old(deliver, tx(0)); err != nil {
		t.Fatalf("old rule: blocks check no fee: %v", err)
	}
}
