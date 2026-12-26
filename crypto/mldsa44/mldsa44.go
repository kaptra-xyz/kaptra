// Package mldsa44 adds post-quantum ML-DSA-44 (FIPS 204, "Dilithium") account
// keys to Kaptra. An account whose public key is an mldsa44.PubKey signs its
// transactions with ML-DSA instead of secp256k1, so its funds stay safe even
// against a quantum computer that breaks elliptic-curve signatures.
//
// Sizes: public key 1312 bytes, signature 2420 bytes, private seed 32 bytes.
package mldsa44

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/cloudflare/circl/sign/mldsa/mldsa44"
	"github.com/cometbft/cometbft/crypto/tmhash"
	"github.com/cosmos/go-bip39"

	"github.com/cosmos/cosmos-sdk/codec"
	"github.com/cosmos/cosmos-sdk/codec/legacy"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"
)

const (
	KeyType       = "mldsa44"
	PubKeySize    = mldsa44.PublicKeySize
	SignatureSize = mldsa44.SignatureSize
	SeedSize      = mldsa44.SeedSize

	// PubKeyName and PrivKeyName are the amino names.
	PubKeyName  = "kaptra/PubKeyMLDSA44"
	PrivKeyName = "kaptra/PrivKeyMLDSA44"

	// VerifyGasCost is charged per signature check.
	VerifyGasCost = 3000
)

// signingContext domain-separates Kaptra transaction signatures (FIPS 204 ctx).
var signingContext = []byte("kaptra")

var (
	_ cryptotypes.PubKey  = &PubKey{}
	_ cryptotypes.PrivKey = &PrivKey{}
)

// RegisterInterfaces registers the key types so that transactions and
// accounts can carry them.
func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*cryptotypes.PubKey)(nil), &PubKey{})
	registry.RegisterImplementations((*cryptotypes.PrivKey)(nil), &PrivKey{})
}

// The SDK's own amino codec (codec/legacy) must know the key too: gas
// simulation (ConsumeTxSizeGasDecorator) amino-encodes the stored public key of
// every signer, and without this every simulation for an ML-DSA account whose
// key is already on chain panics ("unregistered concrete type"). Only
// simulation reads it, so this does not change how blocks are processed.
func init() { RegisterLegacyAminoCodec(legacy.Cdc) }

// RegisterLegacyAminoCodec registers the key types for amino JSON.
func RegisterLegacyAminoCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&PubKey{}, PubKeyName, nil)
	cdc.RegisterConcrete(&PrivKey{}, PrivKeyName, nil)
}

// GenPrivKey creates a new random private key.
func GenPrivKey() *PrivKey {
	seed := make([]byte, SeedSize)
	if _, err := rand.Read(seed); err != nil {
		panic(err)
	}
	return &PrivKey{Key: seed}
}

// walletSeedKey separates the post-quantum key from the classic keys of the
// same words. The Kaptra wallet (apps/app) derives it the same way.
var walletSeedKey = []byte("kaptra mldsa44")

// PrivKeyFromMnemonic gives the post-quantum key that the Kaptra wallet shows
// for these recovery words (no BIP-39 passphrase):
//
//	seed = HMAC-SHA512(key "kaptra mldsa44", BIP-39 seed of the words)[0:32]
func PrivKeyFromMnemonic(mnemonic string) (*PrivKey, error) {
	words := strings.Join(strings.Fields(strings.ToLower(mnemonic)), " ")
	if _, err := bip39.MnemonicToByteArray(words); err != nil { // also checks the checksum
		return nil, errors.New("mldsa44: invalid recovery words")
	}
	mac := hmac.New(sha512.New, walletSeedKey)
	mac.Write(bip39.NewSeed(words, ""))
	return &PrivKey{Key: mac.Sum(nil)[:SeedSize]}, nil
}

func (pk *PrivKey) expand() (*mldsa44.PublicKey, *mldsa44.PrivateKey) {
	if len(pk.Key) != SeedSize {
		panic(fmt.Sprintf("mldsa44: invalid seed length %d", len(pk.Key)))
	}
	var seed [SeedSize]byte
	copy(seed[:], pk.Key)
	return mldsa44.NewKeyFromSeed(&seed)
}

// Bytes returns the seed.
func (pk *PrivKey) Bytes() []byte { return pk.Key }

// Sign signs msg with ML-DSA-44 (hedged/randomized signing).
func (pk *PrivKey) Sign(msg []byte) ([]byte, error) {
	_, sk := pk.expand()
	sig := make([]byte, SignatureSize)
	if err := mldsa44.SignTo(sk, msg, signingContext, true, sig); err != nil {
		return nil, err
	}
	return sig, nil
}

// PubKey returns the public key.
func (pk *PrivKey) PubKey() cryptotypes.PubKey {
	pub, _ := pk.expand()
	return &PubKey{Key: pub.Bytes()}
}

func (pk *PrivKey) Equals(other cryptotypes.LedgerPrivKey) bool {
	return pk.Type() == other.Type() && subtle.ConstantTimeCompare(pk.Bytes(), other.Bytes()) == 1
}

func (pk *PrivKey) Type() string { return KeyType }

// Address is the first 20 bytes of SHA-256 of the public key.
func (pk *PubKey) Address() cryptotypes.Address {
	if len(pk.Key) != PubKeySize {
		panic(fmt.Sprintf("mldsa44: invalid public key length %d", len(pk.Key)))
	}
	return cryptotypes.Address(tmhash.SumTruncated(pk.Key))
}

func (pk *PubKey) Bytes() []byte { return pk.Key }

// VerifySignature checks an ML-DSA-44 signature.
func (pk *PubKey) VerifySignature(msg, sig []byte) bool {
	if len(pk.Key) != PubKeySize || len(sig) != SignatureSize {
		return false
	}
	var pub mldsa44.PublicKey
	if err := pub.UnmarshalBinary(pk.Key); err != nil {
		return false
	}
	return mldsa44.Verify(&pub, msg, signingContext, sig)
}

func (pk *PubKey) Equals(other cryptotypes.PubKey) bool {
	return pk.Type() == other.Type() && bytes.Equal(pk.Bytes(), other.Bytes())
}

func (pk *PubKey) Type() string { return KeyType }

func (pk *PubKey) String() string {
	return fmt.Sprintf("PubKeyMLDSA44{%s}", hex.EncodeToString(pk.Key[:min(len(pk.Key), 16)])+"...")
}
