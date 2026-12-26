// Package slhdsa adds SLH-DSA-SHA2-128s (FIPS 205, "SPHINCS+") account keys to
// Kaptra. Its security rests on SHA-256 only, not on lattice math, so it is the
// backup post-quantum scheme next to ML-DSA-44 (crypto/mldsa44): if a weakness
// is ever found in ML-DSA, accounts can move to SLH-DSA keys, or start there.
// The price is size: a 7856-byte signature (public key 32 bytes).
//
// Sizes: public key 32 bytes, signature 7856 bytes, private seed 48 bytes.
package slhdsa

import (
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"fmt"

	"github.com/cloudflare/circl/sign/slhdsa"
	"github.com/cometbft/cometbft/crypto/tmhash"

	"github.com/cosmos/cosmos-sdk/codec"
	"github.com/cosmos/cosmos-sdk/codec/legacy"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"
)

const (
	KeyType       = "slhdsa128s"
	ID            = slhdsa.SHA2_128s
	PubKeySize    = 32
	SignatureSize = 7856
	SeedSize      = 48

	PubKeyName  = "kaptra/PubKeySLHDSA128s"
	PrivKeyName = "kaptra/PrivKeySLHDSA128s"

	// VerifyGasCost is charged per signature check (the signature bytes are
	// paid for separately through the transaction size).
	VerifyGasCost = 5000
)

// signingContext domain-separates Kaptra transaction signatures (FIPS 205 ctx).
var signingContext = []byte("kaptra")

var (
	_ cryptotypes.PubKey  = &PubKey{}
	_ cryptotypes.PrivKey = &PrivKey{}
)

// RegisterInterfaces registers the key types for transactions and accounts.
func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*cryptotypes.PubKey)(nil), &PubKey{})
	registry.RegisterImplementations((*cryptotypes.PrivKey)(nil), &PrivKey{})
}

// RegisterLegacyAminoCodec registers the key types for amino JSON.
func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&PubKey{}, PubKeyName, nil)
	cdc.RegisterConcrete(&PrivKey{}, PrivKeyName, nil)
}

// Gas simulation amino-encodes stored keys (see crypto/mldsa44).
func init() { RegisterLegacyAminoCodec(legacy.Cdc) }

// GenPrivKey creates a new random private key.
func GenPrivKey() *PrivKey {
	seed := make([]byte, SeedSize)
	if _, err := rand.Read(seed); err != nil {
		panic(err)
	}
	return &PrivKey{Key: seed}
}

func (pk *PrivKey) expand() (slhdsa.PublicKey, slhdsa.PrivateKey) {
	if len(pk.Key) != SeedSize {
		panic(fmt.Sprintf("slhdsa: invalid seed length %d", len(pk.Key)))
	}
	pub, priv, err := slhdsa.GenerateKey(bytes.NewReader(pk.Key), ID)
	if err != nil {
		panic(err)
	}
	return pub, priv
}

func (pk *PrivKey) Bytes() []byte { return pk.Key }

// Sign signs msg with SLH-DSA (randomized signing).
func (pk *PrivKey) Sign(msg []byte) ([]byte, error) {
	_, sk := pk.expand()
	return slhdsa.SignRandomized(&sk, rand.Reader, slhdsa.NewMessage(msg), signingContext)
}

func (pk *PrivKey) PubKey() cryptotypes.PubKey {
	pub, _ := pk.expand()
	bz, err := pub.MarshalBinary()
	if err != nil {
		panic(err)
	}
	return &PubKey{Key: bz}
}

func (pk *PrivKey) Equals(other cryptotypes.LedgerPrivKey) bool {
	return pk.Type() == other.Type() && subtle.ConstantTimeCompare(pk.Bytes(), other.Bytes()) == 1
}

func (pk *PrivKey) Type() string { return KeyType }

// Address is the first 20 bytes of SHA-256 of the public key.
func (pk *PubKey) Address() cryptotypes.Address {
	if len(pk.Key) != PubKeySize {
		panic(fmt.Sprintf("slhdsa: invalid public key length %d", len(pk.Key)))
	}
	return cryptotypes.Address(tmhash.SumTruncated(pk.Key))
}

func (pk *PubKey) Bytes() []byte { return pk.Key }

// VerifySignature checks an SLH-DSA-SHA2-128s signature.
func (pk *PubKey) VerifySignature(msg, sig []byte) bool {
	if len(pk.Key) != PubKeySize || len(sig) != SignatureSize {
		return false
	}
	pub := slhdsa.PublicKey{ID: ID}
	if err := pub.UnmarshalBinary(pk.Key); err != nil {
		return false
	}
	return slhdsa.Verify(&pub, slhdsa.NewMessage(msg), sig, signingContext)
}

func (pk *PubKey) Equals(other cryptotypes.PubKey) bool {
	return pk.Type() == other.Type() && bytes.Equal(pk.Bytes(), other.Bytes())
}

func (pk *PubKey) Type() string { return KeyType }

func (pk *PubKey) String() string {
	return fmt.Sprintf("PubKeySLHDSA128s{%s}", hex.EncodeToString(pk.Key))
}
