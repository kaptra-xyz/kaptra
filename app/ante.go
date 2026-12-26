package app

import (
	"errors"

	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/types/tx/signing"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
	"github.com/kaptra-xyz/kaptra/crypto/slhdsa"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/x/auth/ante"
	ibcante "github.com/cosmos/ibc-go/v10/modules/core/ante"
	ibckeeper "github.com/cosmos/ibc-go/v10/modules/core/keeper"
)

// HandlerOptions are the options for the Kaptra ante handler.
type HandlerOptions struct {
	ante.HandlerOptions
	IBCKeeper *ibckeeper.Keeper
	// PQOnlyHeight is the height from which only post-quantum signers are
	// accepted; 0 disables the rule (see RequirePQDecorator).
	PQOnlyHeight int64
	// Guard lets guarded accounts sign only x/guard messages.
	Guard GuardChecker
	// GasPricer gives the highest gas price, for the fee limit of guarded
	// accounts.
	GasPricer GasPricer
}

// NewAnteHandler returns the standard Cosmos SDK ante handler chain. It is the
// place where post-quantum signature verification will be plugged in later.
func NewAnteHandler(options HandlerOptions) (sdk.AnteHandler, error) {
	if options.AccountKeeper == nil {
		return nil, errors.New("account keeper is required for ante builder")
	}
	if options.BankKeeper == nil {
		return nil, errors.New("bank keeper is required for ante builder")
	}
	if options.IBCKeeper == nil {
		return nil, errors.New("ibc keeper is required for ante builder")
	}
	if options.SignModeHandler == nil {
		return nil, errors.New("sign mode handler is required for ante builder")
	}

	anteDecorators := []sdk.AnteDecorator{
		ante.NewSetUpContextDecorator(), // outermost AnteDecorator. SetUpContext must be called first
		ante.NewExtensionOptionsDecorator(options.ExtensionOptionChecker),
		ante.NewValidateBasicDecorator(),
		ante.NewTxTimeoutHeightDecorator(),
		ante.NewValidateMemoDecorator(options.AccountKeeper),
		NewGuardDecorator(options.Guard),
		NewGuardFeeDecorator(options.Guard, options.GasPricer), // before the fee is taken
		ante.NewConsumeGasForTxSizeDecorator(options.AccountKeeper),
		ante.NewDeductFeeDecorator(options.AccountKeeper, options.BankKeeper, options.FeegrantKeeper, options.TxFeeChecker),
		NewSetPubKeyDecorator(options.AccountKeeper), // SDK's, plus rotated keys (x/guard); before all signature verification
		NewRequirePQDecorator(options.AccountKeeper, options.PQOnlyHeight),
		ante.NewValidateSigCountDecorator(options.AccountKeeper),
		ante.NewSigGasConsumeDecorator(options.AccountKeeper, options.SigGasConsumer),
		ante.NewSigVerificationDecorator(options.AccountKeeper, options.SignModeHandler, options.SigVerifyOptions...),
		ante.NewIncrementSequenceDecorator(options.AccountKeeper),
		ibcante.NewRedundantRelayDecorator(options.IBCKeeper),
	}
	return sdk.ChainAnteDecorators(anteDecorators...), nil
}

// SigVerificationGasConsumer charges gas for signature checks. It adds
// post-quantum ML-DSA-44 keys to the SDK defaults (secp256k1, secp256r1,
// multisig). The large ML-DSA signature is also paid for through the per-byte
// transaction size cost.
func SigVerificationGasConsumer(meter storetypes.GasMeter, sig signing.SignatureV2, params authtypes.Params) error {
	switch sig.PubKey.(type) {
	case *mldsa44.PubKey:
		meter.ConsumeGas(mldsa44.VerifyGasCost, "ante verify: mldsa44")
		return nil
	case *slhdsa.PubKey:
		meter.ConsumeGas(slhdsa.VerifyGasCost, "ante verify: slhdsa")
		return nil
	}
	return ante.DefaultSigVerificationGasConsumer(meter, sig, params)
}
