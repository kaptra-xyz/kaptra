package app

import (
	"fmt"
	"strconv"

	errorsmod "cosmossdk.io/errors"

	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	"github.com/cosmos/cosmos-sdk/x/auth/ante"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
	"github.com/kaptra-xyz/kaptra/crypto/slhdsa"
)

// PQOnlyHeight is the block height from which every transaction signer must
// use a post-quantum key (ML-DSA-44 or SLH-DSA). "0" (the default) switches the rule off:
// classic secp256k1 keys keep working and post-quantum accounts are optional.
//
// It is a build-time setting because all validators must agree on it:
//
//	make install PQ_ONLY_HEIGHT=500000
//
// Turning it on for a running chain is a coordinated software upgrade.
// Accounts that still have a classic key at that height can no longer sign
// anything, so their owners must give them a post-quantum key before it
// (kaptrad tx guard rotate-key keeps the address) or move the funds. Genesis transactions (height 0) are never affected.
var PQOnlyHeight = "0"

// pqOnlyHeight parses PQOnlyHeight; a malformed value must stop the node
// instead of silently disabling the rule.
func pqOnlyHeight() int64 {
	h, err := strconv.ParseInt(PQOnlyHeight, 10, 64)
	if err != nil || h < 0 {
		panic(fmt.Sprintf("invalid PQOnlyHeight %q: want a non-negative block height", PQOnlyHeight))
	}
	return h
}

// RequirePQDecorator rejects transactions signed by an account whose key is
// not post-quantum once the chain reached the configured height. It must run
// after SetPubKeyDecorator, which stores the signers' public keys.
type RequirePQDecorator struct {
	ak     ante.AccountKeeper
	height int64
}

// NewRequirePQDecorator creates the decorator; height 0 disables it.
func NewRequirePQDecorator(ak ante.AccountKeeper, height int64) RequirePQDecorator {
	return RequirePQDecorator{ak: ak, height: height}
}

func (d RequirePQDecorator) AnteHandle(ctx sdk.Context, tx sdk.Tx, simulate bool, next sdk.AnteHandler) (sdk.Context, error) {
	// Simulation only estimates gas and carries no real signatures.
	if d.height <= 0 || ctx.BlockHeight() < d.height || simulate {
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
	for _, signer := range signers {
		acc := d.ak.GetAccount(ctx, signer)
		if acc == nil {
			return ctx, errorsmod.Wrapf(sdkerrors.ErrUnknownAddress, "account %s does not exist", sdk.AccAddress(signer))
		}
		switch acc.GetPubKey().(type) {
		case *mldsa44.PubKey, *slhdsa.PubKey:
		default:
			return ctx, errorsmod.Wrapf(sdkerrors.ErrInvalidPubKey,
				"account %s does not use a post-quantum key; since block %d only ML-DSA-44 and SLH-DSA signatures are accepted (an account can move to one with kaptrad tx guard rotate-key)",
				sdk.AccAddress(signer), d.height)
		}
	}
	return next(ctx, tx, simulate)
}
