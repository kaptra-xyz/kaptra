package mldsa44_test

import (
	"testing"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
)

func TestSignVerify(t *testing.T) {
	priv := mldsa44.GenPrivKey()
	pub := priv.PubKey()
	msg := []byte("pay 10 KPTR")
	sig, err := priv.Sign(msg)
	if err != nil {
		t.Fatal(err)
	}
	if len(sig) != mldsa44.SignatureSize || len(pub.Bytes()) != mldsa44.PubKeySize {
		t.Fatalf("unexpected sizes: sig %d pub %d", len(sig), len(pub.Bytes()))
	}
	if !pub.VerifySignature(msg, sig) {
		t.Fatal("valid signature rejected")
	}
	if pub.VerifySignature([]byte("pay 11 KPTR"), sig) {
		t.Fatal("signature accepted for another message")
	}
	sig[0] ^= 1
	if pub.VerifySignature(msg, sig) {
		t.Fatal("tampered signature accepted")
	}
	other := mldsa44.GenPrivKey().PubKey()
	if string(other.Address()) == string(pub.Address()) {
		t.Fatal("different keys share an address")
	}
	if len(pub.Address()) != 20 {
		t.Fatal("address must be 20 bytes")
	}
}

func TestDeterministicFromSeed(t *testing.T) {
	a := &mldsa44.PrivKey{Key: make([]byte, mldsa44.SeedSize)}
	b := &mldsa44.PrivKey{Key: make([]byte, mldsa44.SeedSize)}
	if !a.PubKey().Equals(b.PubKey()) {
		t.Fatal("same seed must give the same public key")
	}
}
