package app

import (
	"context"
	"strings"
	"testing"

	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"

	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/x/auth/ante"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
)

type fakeAccounts struct {
	ante.AccountKeeper
	accs map[string]sdk.AccountI
}

func (f fakeAccounts) GetAccount(_ context.Context, addr sdk.AccAddress) sdk.AccountI {
	return f.accs[string(addr)]
}

func (f fakeAccounts) add(pk cryptotypes.PubKey) []byte {
	addr := sdk.AccAddress(pk.Address())
	acc := authtypes.NewBaseAccountWithAddress(addr)
	if err := acc.SetPubKey(pk); err != nil {
		panic(err)
	}
	f.accs[string(addr)] = acc
	return addr
}

type fakeTx struct {
	authsigning.SigVerifiableTx
	signers [][]byte
}

func (t fakeTx) GetSigners() ([][]byte, error) { return t.signers, nil }

func runPQ(height, at int64, simulate bool, accs fakeAccounts, signers ...[]byte) error {
	ctx := sdk.Context{}.WithBlockHeight(at)
	next := func(ctx sdk.Context, _ sdk.Tx, _ bool) (sdk.Context, error) { return ctx, nil }
	_, err := NewRequirePQDecorator(accs, height).AnteHandle(ctx, fakeTx{signers: signers}, simulate, next)
	return err
}

func TestRequirePQDecorator(t *testing.T) {
	accs := fakeAccounts{accs: map[string]sdk.AccountI{}}
	classic := accs.add(secp256k1.GenPrivKey().PubKey())
	pq := accs.add(mldsa44.GenPrivKey().PubKey())
	unknown := []byte("no such account 1234")

	cases := []struct {
		name       string
		height, at int64
		simulate   bool
		signers    [][]byte
		wantErr    string
	}{
		{"rule off: classic key accepted", 0, 1000, false, [][]byte{classic}, ""},
		{"before the height: classic key accepted", 100, 99, false, [][]byte{classic}, ""},
		{"genesis transactions are not affected", 1, 0, false, [][]byte{classic}, ""},
		{"at the height: classic key refused", 100, 100, false, [][]byte{classic}, "does not use a post-quantum key"},
		{"after the height: post-quantum key accepted", 100, 500, false, [][]byte{pq}, ""},
		{"every signer must be post-quantum", 100, 500, false, [][]byte{pq, classic}, "does not use a post-quantum key"},
		{"unknown signer refused", 100, 500, false, [][]byte{unknown}, "does not exist"},
		{"gas simulation is not blocked", 100, 500, true, [][]byte{classic}, ""},
	}
	for _, c := range cases {
		err := runPQ(c.height, c.at, c.simulate, accs, c.signers...)
		switch {
		case c.wantErr == "" && err != nil:
			t.Errorf("%s: unexpected error %v", c.name, err)
		case c.wantErr != "" && (err == nil || !strings.Contains(err.Error(), c.wantErr)):
			t.Errorf("%s: got %v, want error containing %q", c.name, err, c.wantErr)
		}
	}
}

func TestPQOnlyHeightParsing(t *testing.T) {
	defer func(old string) { PQOnlyHeight = old }(PQOnlyHeight)
	if pqOnlyHeight() != 0 {
		t.Fatal("the rule must be off by default")
	}
	PQOnlyHeight = "500000"
	if pqOnlyHeight() != 500000 {
		t.Fatal("height not parsed")
	}
	for _, bad := range []string{"", "soon", "-5"} {
		PQOnlyHeight = bad
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("PQOnlyHeight %q was accepted", bad)
				}
			}()
			pqOnlyHeight()
		}()
	}
}
