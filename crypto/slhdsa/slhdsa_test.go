package slhdsa_test

import (
	"testing"

	"github.com/cosmos/cosmos-sdk/codec/legacy"
	"github.com/cosmos/cosmos-sdk/x/auth/migrations/legacytx"

	"github.com/kaptra-xyz/kaptra/crypto/slhdsa"
)

func TestSignVerify(t *testing.T) {
	priv := slhdsa.GenPrivKey()
	pub := priv.PubKey()
	msg := []byte("pay 10 KPTR")
	sig, err := priv.Sign(msg)
	if err != nil {
		t.Fatal(err)
	}
	if len(sig) != slhdsa.SignatureSize || len(pub.Bytes()) != slhdsa.PubKeySize {
		t.Fatalf("unexpected sizes: sig %d pub %d", len(sig), len(pub.Bytes()))
	}
	if !pub.VerifySignature(msg, sig) {
		t.Fatal("valid signature rejected")
	}
	if pub.VerifySignature([]byte("pay 11 KPTR"), sig) {
		t.Fatal("signature accepted for another message")
	}
	sig[100] ^= 1
	if pub.VerifySignature(msg, sig) {
		t.Fatal("tampered signature accepted")
	}
	if len(pub.Address()) != 20 {
		t.Fatal("address must be 20 bytes")
	}
	same := &slhdsa.PrivKey{Key: priv.Key}
	if !same.PubKey().Equals(pub) {
		t.Fatal("same seed must give the same public key")
	}
	if _, err := legacy.Cdc.Marshal(legacytx.StdSignature{PubKey: pub, Signature: make([]byte, 64)}); err != nil { //nolint:staticcheck
		t.Fatal(err)
	}
}
