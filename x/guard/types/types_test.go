package types_test

import (
	"testing"

	"github.com/cosmos/cosmos-sdk/crypto/keys/ed25519"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
	"github.com/kaptra-xyz/kaptra/crypto/slhdsa"
	"github.com/kaptra-xyz/kaptra/x/guard/types"
)

func addr(b byte) string { return sdk.AccAddress(make20(b)).String() }
func make20(b byte) []byte {
	out := make([]byte, 20)
	out[0] = b
	return out
}

func TestGuardValidate(t *testing.T) {
	a, g := addr(1), addr(2)
	cases := []struct {
		name string
		in   types.Guard
		ok   bool
	}{
		{"minute, no guardian", types.Guard{Address: a, TransferDelay: 60}, true},
		{"too short", types.Guard{Address: a, TransferDelay: 59}, false},
		{"too long", types.Guard{Address: a, TransferDelay: types.MaxTransferDelay + 1}, false},
		{"recovery without guardian", types.Guard{Address: a, TransferDelay: 60, RecoveryDelay: 600}, false},
		{"own guardian", types.Guard{Address: a, TransferDelay: 60, Guardian: a}, false},
		{"guardian, no recovery", types.Guard{Address: a, TransferDelay: 3600, Guardian: g}, true},
		{"recovery shorter than delay", types.Guard{Address: a, TransferDelay: 3600, Guardian: g, RecoveryDelay: 60}, false},
		{"recovery a week", types.Guard{Address: a, TransferDelay: 3600, Guardian: g, RecoveryDelay: 7 * 24 * 3600}, true},
		{"recovery over a year", types.Guard{Address: a, TransferDelay: 3600, Guardian: g, RecoveryDelay: types.MaxRecoveryDelay + 1}, false},
		{"bad guardian", types.Guard{Address: a, TransferDelay: 60, Guardian: "kptr1xyz"}, false},
	}
	for _, c := range cases {
		if err := c.in.Validate(); (err == nil) != c.ok {
			t.Errorf("%s: got %v", c.name, err)
		}
	}
}

func TestCheckKey(t *testing.T) {
	if err := types.CheckKey(secp256k1.GenPrivKey().PubKey()); err != nil {
		t.Error(err)
	}
	if err := types.CheckKey(mldsa44.GenPrivKey().PubKey()); err != nil {
		t.Error(err)
	}
	if err := types.CheckKey(slhdsa.GenPrivKey().PubKey()); err != nil {
		t.Error(err)
	}
	if err := types.CheckKey(ed25519.GenPrivKey().PubKey()); err == nil {
		t.Error("ed25519 account keys must be refused")
	}
	if err := types.CheckKey(&mldsa44.PubKey{Key: []byte{1}}); err == nil {
		t.Error("short ML-DSA key accepted")
	}
	if !types.IsPostQuantum(slhdsa.GenPrivKey().PubKey()) || types.IsPostQuantum(secp256k1.GenPrivKey().PubKey()) {
		t.Error("IsPostQuantum")
	}
}
