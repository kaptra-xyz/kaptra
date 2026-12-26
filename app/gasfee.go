package app

import (
	"context"
	"fmt"
	"math"

	sdkmath "cosmossdk.io/math"

	errorsmod "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"

	emissiontypes "github.com/kaptra-xyz/kaptra/x/emission/types"
)

// GasPricer is what the fee check needs from x/emission.
type GasPricer interface {
	Params(ctx context.Context) (emissiontypes.Params, error)
	GasPriceWith(ctx context.Context, p emissiontypes.Params) (sdkmath.LegacyDec, string, sdkmath.LegacyDec, error)
}

// NewUsdGasFeeChecker is the transaction fee check of v13-usd-gas.
//
// Before the upgrade (no max_gas_price in the emission params) it is the SDK
// default: on CheckTx each node asks its own minimum-gas-prices, blocks check
// no fee.
//
// After it the network sets the price, the same on every node:
//   - a new transaction (CheckTx) pays at least gas * the current gas price
//     (usd_gas_price turned into KPTR at the launchpad's moving-average
//     price, within [min_gas_price, max_gas_price]); the node's own
//     minimum-gas-prices no longer applies;
//   - a transaction re-checked in the mempool and a transaction in a block
//     pay at least gas * min_gas_price. The price can move a little between
//     sending and the block, and blocks must stay deterministic and never
//     take free transactions.
//
// Only KPTR pays gas. Fee priority is the KPTR paid per unit of gas.
func NewUsdGasFeeChecker(pricer GasPricer) func(ctx sdk.Context, tx sdk.Tx) (sdk.Coins, int64, error) {
	return func(ctx sdk.Context, tx sdk.Tx) (sdk.Coins, int64, error) {
		feeTx, ok := tx.(sdk.FeeTx)
		if !ok {
			return nil, 0, errorsmod.Wrap(sdkerrors.ErrTxDecode, "Tx must be a FeeTx")
		}
		fee, gas := feeTx.GetFee(), feeTx.GetGas()
		p, err := pricer.Params(ctx)
		if err != nil {
			return nil, 0, err
		}
		if !p.UsdGasOn() {
			return validatorMinGasPriceCheck(ctx, fee, gas)
		}
		if ctx.BlockHeight() == 0 { // genesis transactions
			return fee, txPriority(fee, gas), nil
		}
		price := p.MinGas()
		if ctx.IsCheckTx() && !ctx.IsReCheckTx() {
			if price, _, _, err = pricer.GasPriceWith(ctx, p); err != nil {
				return nil, 0, err
			}
		}
		need := price.MulInt(sdkmath.NewIntFromUint64(gas)).Ceil().TruncateInt()
		if have := fee.AmountOf(BondDenom); have.LT(need) {
			return nil, 0, errorsmod.Wrapf(sdkerrors.ErrInsufficientFee,
				"insufficient fee; got: %s required: %s%s (gas price %s%s, see /kaptra/emission/v1/gas_price)",
				fee, need, BondDenom, price, BondDenom)
		}
		return fee, txPriority(fee, gas), nil
	}
}

// validatorMinGasPriceCheck is the SDK's default fee check (unexported
// there): CheckTx only, against the node's minimum-gas-prices.
func validatorMinGasPriceCheck(ctx sdk.Context, fee sdk.Coins, gas uint64) (sdk.Coins, int64, error) {
	if ctx.IsCheckTx() {
		minGasPrices := ctx.MinGasPrices()
		if !minGasPrices.IsZero() {
			required := make(sdk.Coins, len(minGasPrices))
			glDec := sdkmath.LegacyNewDec(int64(gas))
			for i, gp := range minGasPrices {
				required[i] = sdk.NewCoin(gp.Denom, gp.Amount.Mul(glDec).Ceil().RoundInt())
			}
			if !fee.IsAnyGTE(required) {
				return nil, 0, errorsmod.Wrapf(sdkerrors.ErrInsufficientFee, "insufficient fees; got: %s required: %s", fee, required)
			}
		}
	}
	return fee, txPriority(fee, gas), nil
}

// txPriority is the SDK's: the smallest fee per gas over the fee coins.
func txPriority(fee sdk.Coins, gas uint64) int64 {
	if gas == 0 {
		return 0
	}
	var priority int64
	for _, c := range fee {
		p := int64(math.MaxInt64)
		gasPrice := c.Amount.QuoRaw(int64(gas))
		if gasPrice.IsInt64() {
			p = gasPrice.Int64()
		}
		if priority == 0 || p < priority {
			priority = p
		}
	}
	return priority
}

// emissionGasPricer adapts the emission keeper to GasPricer.
type emissionGasPricer struct{ app *KaptraApp }

func (g emissionGasPricer) Params(ctx context.Context) (emissiontypes.Params, error) {
	return g.app.EmissionKeeper.Params.Get(ctx)
}

func (g emissionGasPricer) GasPriceWith(ctx context.Context, p emissiontypes.Params) (sdkmath.LegacyDec, string, sdkmath.LegacyDec, error) {
	return g.app.EmissionKeeper.GasPriceWith(ctx, p)
}

// launchpadKptrPricer prices KPTR for the gas price from the launchpad's
// moving average over the token factory's dollar stablecoins (usd_denoms),
// the same price the $10 token fee uses.
type launchpadKptrPricer struct{ app *KaptraApp }

func (l launchpadKptrPricer) KptrPerUsdUnit(ctx context.Context) (sdkmath.LegacyDec, bool, error) {
	tp, err := l.app.TokenFactoryKeeper.Params.Get(ctx)
	if err != nil {
		return sdkmath.LegacyDec{}, false, fmt.Errorf("tokenfactory params: %w", err)
	}
	if len(tp.UsdDenoms) == 0 {
		return sdkmath.LegacyZeroDec(), false, nil
	}
	return l.app.LaunchpadKeeper.KptrPerUsdUnit(ctx, tp.UsdDenoms)
}
