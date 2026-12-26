package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"strings"

	errorsmod "cosmossdk.io/errors"
	sdkmath "cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	"github.com/cosmos/cosmos-sdk/types/tx/signing"
	"github.com/cosmos/cosmos-sdk/x/auth/ante"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"

	emissiontypes "github.com/kaptra-xyz/kaptra/x/emission/types"
)

// SetPubKeyDecorator is the SDK's SetPubKeyDecorator with one change for
// x/guard key rotation: a signer key that does not hash to the signer's
// address is accepted when it is exactly the key stored in the account (the
// account was given a new key with MsgRotateKey or MsgRecover). Everything
// else, including the first key of a new account, is checked as before.
type SetPubKeyDecorator struct{ ak ante.AccountKeeper }

func NewSetPubKeyDecorator(ak ante.AccountKeeper) SetPubKeyDecorator {
	return SetPubKeyDecorator{ak: ak}
}

var simPubKey = func() *secp256k1.PubKey {
	bz, _ := hex.DecodeString("035AD6810A47F073553FF30D2FCC7E0D3B1C0B74B61A1AAA2582344037151E143A")
	return &secp256k1.PubKey{Key: bz}
}()

func (d SetPubKeyDecorator) AnteHandle(ctx sdk.Context, tx sdk.Tx, simulate bool, next sdk.AnteHandler) (sdk.Context, error) {
	sigTx, ok := tx.(authsigning.SigVerifiableTx)
	if !ok {
		return ctx, errorsmod.Wrap(sdkerrors.ErrTxDecode, "invalid tx type")
	}
	pubkeys, err := sigTx.GetPubKeys()
	if err != nil {
		return ctx, err
	}
	signers, err := sigTx.GetSigners()
	if err != nil {
		return ctx, err
	}
	if len(pubkeys) != len(signers) {
		return ctx, errorsmod.Wrapf(sdkerrors.ErrTxDecode, "expected %d signer infos, got %d", len(signers), len(pubkeys))
	}
	signerStrs := make([]string, len(signers))
	for i, pk := range pubkeys {
		if signerStrs[i], err = d.ak.AddressCodec().BytesToString(signers[i]); err != nil {
			return ctx, err
		}
		if pk == nil {
			if !simulate {
				continue
			}
			pk = simPubKey
		}
		acc, err := ante.GetSignerAcc(ctx, d.ak, signers[i])
		if err != nil {
			return ctx, err
		}
		stored := acc.GetPubKey()
		if !simulate && ctx.IsSigverifyTx() && !bytes.Equal(pk.Address(), signers[i]) &&
			(stored == nil || !stored.Equals(pk)) {
			return ctx, errorsmod.Wrapf(sdkerrors.ErrInvalidPubKey,
				"pubKey does not match signer address %s with signer index: %d", signerStrs[i], i)
		}
		if stored != nil {
			continue
		}
		if err := acc.SetPubKey(pk); err != nil {
			return ctx, errorsmod.Wrap(sdkerrors.ErrInvalidPubKey, err.Error())
		}
		d.ak.SetAccount(ctx, acc)
	}

	// the same events as the SDK decorator, so that txs stay indexed by
	// tx.acc_seq and tx.signature
	sigs, err := sigTx.GetSignaturesV2()
	if err != nil {
		return ctx, err
	}
	unordered := false
	if utx, ok := tx.(sdk.TxWithUnordered); ok && utx.GetUnordered() {
		unordered = true
	}
	var events sdk.Events
	for i, sig := range sigs {
		if !unordered {
			events = append(events, sdk.NewEvent(sdk.EventTypeTx,
				sdk.NewAttribute(sdk.AttributeKeyAccountSequence, fmt.Sprintf("%s/%d", signerStrs[i], sig.Sequence))))
		}
		sigBzs, err := flattenSigs(sig.Data, 0)
		if err != nil {
			return ctx, errorsmod.Wrap(sdkerrors.ErrTooManySignatures, err.Error())
		}
		for _, bz := range sigBzs {
			events = append(events, sdk.NewEvent(sdk.EventTypeTx,
				sdk.NewAttribute(sdk.AttributeKeySignature, base64.StdEncoding.EncodeToString(bz))))
		}
	}
	ctx.EventManager().EmitEvents(events)
	return next(ctx, tx, simulate)
}

func flattenSigs(data signing.SignatureData, depth int) ([][]byte, error) {
	switch {
	case data == nil:
		return nil, fmt.Errorf("SignatureData is required")
	case depth > 2:
		return nil, fmt.Errorf("max depth of 2 reached")
	}
	if single, ok := data.(*signing.SingleSignatureData); ok {
		return [][]byte{single.Signature}, nil
	}
	multi, ok := data.(*signing.MultiSignatureData)
	if !ok {
		return nil, fmt.Errorf("unexpected signature data type %T", data)
	}
	if len(multi.Signatures) > 32 {
		return nil, fmt.Errorf("max breadth of 32 reached")
	}
	out := make([][]byte, 0, len(multi.Signatures))
	for _, s := range multi.Signatures {
		chunk, err := flattenSigs(s, depth+1)
		if err != nil {
			return nil, err
		}
		out = append(out, chunk...)
	}
	return out, nil
}

// GuardChecker is what the ante handler needs from x/guard.
type GuardChecker interface {
	IsGuarded(ctx context.Context, addr sdk.AccAddress) bool
	UseFeeGas(ctx context.Context, payer sdk.AccAddress, gas uint64) error
}

// GuardFeePriceFactor: a guarded account pays at most this many times the
// highest gas price of the network (wallets offer twice that price).
const GuardFeePriceFactor = 2

// GuardFeeDecorator limits the fee a guarded account pays, as the signer or
// through a fee grant: only KPTR, at most GuardFeePriceFactor times the
// highest gas price, and a bounded amount of gas per block. The fee is the one
// thing that leaves the account without a delay, so without a limit a stolen
// key could burn the whole balance as the fee of one transaction.
type GuardFeeDecorator struct {
	guard  GuardChecker
	pricer GasPricer
}

func NewGuardFeeDecorator(g GuardChecker, p GasPricer) GuardFeeDecorator {
	return GuardFeeDecorator{guard: g, pricer: p}
}

func (d GuardFeeDecorator) AnteHandle(ctx sdk.Context, tx sdk.Tx, simulate bool, next sdk.AnteHandler) (sdk.Context, error) {
	if d.guard == nil || d.pricer == nil || simulate {
		return next(ctx, tx, simulate)
	}
	feeTx, ok := tx.(sdk.FeeTx)
	if !ok {
		return ctx, errorsmod.Wrap(sdkerrors.ErrTxDecode, "Tx must be a FeeTx")
	}
	payer := sdk.AccAddress(feeTx.FeePayer())
	if granter := feeTx.FeeGranter(); len(granter) > 0 {
		payer = granter
	}
	if !d.guard.IsGuarded(ctx, payer) {
		return next(ctx, tx, simulate)
	}
	p, err := d.pricer.Params(ctx)
	if err != nil {
		return ctx, err
	}
	price := emissiontypes.DefaultMaxGasPrice
	if p.UsdGasOn() {
		price = p.MaxGasPrice
	}
	fee, gas := feeTx.GetFee(), feeTx.GetGas()
	limit := price.MulInt64(GuardFeePriceFactor).MulInt(sdkmath.NewIntFromUint64(gas)).Ceil().TruncateInt()
	if have := fee.AmountOf(BondDenom); have.GT(limit) || len(fee) > 1 || (len(fee) == 1 && fee[0].Denom != BondDenom) {
		return ctx, errorsmod.Wrapf(sdkerrors.ErrUnauthorized, "a guarded account pays at most %s%s for %d gas, and only in %s; got %s",
			limit, BondDenom, gas, BondDenom, fee)
	}
	if err := d.guard.UseFeeGas(ctx, payer, gas); err != nil {
		return ctx, err
	}
	return next(ctx, tx, simulate)
}

// GuardDecorator lets a guarded account sign only x/guard messages: its coins
// leave it through waiting transfers that can be cancelled (the bank send
// restriction of x/guard stops every other way out), and this gives a clear
// error before anything else runs.
type GuardDecorator struct{ guard GuardChecker }

func NewGuardDecorator(g GuardChecker) GuardDecorator { return GuardDecorator{guard: g} }

func (d GuardDecorator) AnteHandle(ctx sdk.Context, tx sdk.Tx, simulate bool, next sdk.AnteHandler) (sdk.Context, error) {
	if d.guard == nil {
		return next(ctx, tx, simulate)
	}
	sigTx, ok := tx.(authsigning.SigVerifiableTx)
	if !ok {
		return ctx, errorsmod.Wrap(sdkerrors.ErrTxDecode, "invalid transaction type")
	}
	signers, err := sigTx.GetSigners()
	if err != nil {
		return ctx, err
	}
	guarded := false
	for _, s := range signers {
		if d.guard.IsGuarded(ctx, s) {
			guarded = true
			break
		}
	}
	if !guarded {
		return next(ctx, tx, simulate)
	}
	for _, m := range tx.GetMsgs() {
		if !strings.HasPrefix(sdk.MsgTypeURL(m), "/kaptra.guard.v1.") {
			return ctx, errorsmod.Wrapf(sdkerrors.ErrUnauthorized,
				"a guarded account signs only guard messages (send with a delay: kaptrad tx guard send); %s refused", sdk.MsgTypeURL(m))
		}
	}
	return next(ctx, tx, simulate)
}
