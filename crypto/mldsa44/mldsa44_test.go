package mldsa44_test

import (
	"crypto/sha256"
	"encoding/hex"
	"testing"

	"github.com/cosmos/cosmos-sdk/codec/legacy"
	"github.com/cosmos/cosmos-sdk/types/bech32"
	"github.com/cosmos/cosmos-sdk/x/auth/migrations/legacytx"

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

// The wallet in apps/app (core.mjs pqKey, @noble/post-quantum) and the node
// must agree on the key of the words and on its signatures.
func TestWalletVector(t *testing.T) {
	const words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
	priv, err := mldsa44.PrivKeyFromMnemonic("  Abandon " + words[8:])
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(priv.Key); got != "a2efd8cca5b0977154d21d163b0956ce378e3607a204d00c32f99a390baf14fc" {
		t.Fatalf("seed %s", got)
	}
	pub := priv.PubKey()
	sum := sha256.Sum256(pub.Bytes())
	if got := hex.EncodeToString(sum[:]); got != "c6b45e31a743186920f184e75ce96cc3b5a0848de5fd98d7e7b961140ec25757" {
		t.Fatalf("public key hash %s", got)
	}
	addr, _ := bech32.ConvertAndEncode("kptr", pub.Address())
	if addr != "kptr1c669uvd8gvvxjg83snn4e6tvcw66ppydqvcdez" {
		t.Fatalf("address %s", addr)
	}
	sig, _ := hex.DecodeString("67acaba2011ddcce2bb9a67d7077518cf35071fa1bd25b0a85276f72378977ec24515ce5aa42cac36263e7366e3bb1113daa21ba873a35bb923db3012c9468411960b3302b0199b99f63afee32bbafd540359d40af02aa5c85348488a285d9de4e4779a6bf97486d12cb7f02f085c85a38a29ddd0fcdb95fcd3e476c6f5dd085b2a2f7b22a5d00c7e8d8d0805378fbfcf7e7185c0f898fa8082f4144aa4f079dd9744dc151406c6686f6a9934d7534583292987ecc2dff6feeab34a91fc5a44688a85f49221dfbb610777e54dd406d61b06622ac2dda6ad66d3fac8a985c15e511f2e2ba2bcacdc71a7512db0a4d48c61b72367abcd960e08e9532ea706c57fd15b8eb6fe0291e17e4f06363f94e9a7e6add6cbd68967669f2c46d68bcd72647ae8230fce7d39dd6fa016cb7a8bac511c135c9fbedde2b3a29efba39e22cdf8eeee1e43ae113b0ab799040fe903b4f2998a219bae967646cfca88b0425e27e6c90a26376b3c4d5ada0b41b6a0fc0d5c27984fc90801dc236faa576476f3e99a136d936616b0b4719e7c64ec2ea1273f3f7ca30ec098ff23f1a03a9f86114ad4d80c1726909e0a138e10ddc24fe80c2dde60cc6e5b421e6784f01a488ff17c28b03318e1dddde448c2eac1935a26866faa120a6a023ce3bbbf2b17d8cb866a9e60bf2873341ff620368cff499e766b268247ce0b733ff041b7a94d4484f489c8c9325dfa35af39cf8fae25fb643f1af83081c45a4734d1db137b847f521a5ab6f97fafe8153036f5fcc0718ab6773be017b30ba8957efc1936af6c5d6bce370d3f0718823e177775e71f852e811e08e27332613047d2e9d89459fe40d0025db5f6f3b27df71174ca92ddf699ecaf2031b902d51c6b08ca26a5d3923de7c09836a16ef440f02a08c9f049fd6d9bff3d3164f687ff2a5471f3d372492f3391c984c9691d518948a3b2e46df829a16f1c37dfb1ff02b290b5ed889b79ec323edea2ec7e30d7229617de46c01a9487ab1d4856b37aaa62f90df0b76b665c30b047baad6074a62e40befc48cfe58e287e88873908629efe453059f24746ef89ec9d19c816d1955237f5c161973222e4e2fa2f2a66077d7ca8d479d7ec367dd13a8db5b7a536c6471258c487fa9490d84b268b1452a704d97439e915672a3d8190712eab3aad99e1f0dccf5e76f17b8339349047b199656ef3d355d6b2b814d29eccf1d9d7593f9f9e225cd8aa63f777d0acccf3986216e8185d2c3b83f960bd420177a23794358e209ad31c253939223b517d4908da0eb895d28cea498e60119cb21c67adaf69bd029188584f5ff45fc4b23ff2c6c493dceb9c3d816017be3080e98b92eb79fc7489d0871f42e8e2d9a1f4549f4cfcd87615bab1402a3b81bcb5093bcd21e8f4f54c6d2b6125b1e7396079d2e488ff664d19be9472101c88c971b8dce8e977cf8aedcac794bda6ce804b4ed3affd572812540a0f1907dd3e688e7ce3e2c677fe292c34295636dd34dca4338fc83da5fc9445814c8f363b5cc623abdeb8f1aaf4307694d09400c070d3c1f661976a7a90054bce12346d2dd500a2842582a74a309ee38ccf58f92e5a510c11a1d1e2fbbce54b44e14735bcb4e0f697b5becdc5438a26ea2ec88d3bf8b249e4d3a6e940df7a5f942136cedbaee3b879842697aa87ad02c6217f9f82335280484dfe083e62c9c1d6a006a227e712d43da1448904350222cddaa12091ecf23868c5b52ddcf76ff41ec9dd998e398afd1353eee01760618ab0d59a07f084928370f97055bf8a108706e4d976221c3ce2648d84986d27fd144cbd0d89038d4f2650abec6d9d20c31c5cc4f33132f89cdf8ec0a3ee4780a6cf0246553cbc00d82a1d0501875f4ac52efa4f042c93699689f8d223daf83b06c3b59a44a2cef2481c2db4e44a32c4c21554f55e026b7d03ab1cea4fb48cac08a61068f45aad1f03be93ea8bf324bfb62a45122414674aeb4835f410aa575a5e954f260388ae97d515f185ec3d204f18d6aed05c231c9922d6dab0a69fcb4e2e43ebf79463ea3dcc0fde3445d899ef0edcdb28517360abd8933e44cf236a81fca7cb2e7130290de3a506ae2de76ef3116e6a0fbd65119a77307ef2fb468a10f21c01780f31cfc08351d6e50bbb3f2a28f9881d6903e93576b5652af3ba7264fd0ac9c006a0efeefc7885132fd2d5626a16405da0b49e3f835e0f641c6a22671d6ad9bb309e0db382c245c20bc0a57b7a5e7c7fc1fe6b58c28ed4feadaf31669b9b2c70b3bfed36856bca051f365faef89331285de01c7f6435e43e80d7677794500fdd38bf076abfbb643281c0e35b57b0521fb6f95af9f73a3f6571fe0ea1ee90b7bc1879bd7f10148f29f668e8656fc4e443f4c5f593b305750fda99f7cf99524f11969df60a7231c3b2fe3e58d6badb0516cf708de191f0262fb6b53a1efcfa27dc842187279da7ed0446a0fb533595e87755abb235bdec7d1a2191367a42190a0d2a995a36f000449db8666d87f6ba181d14d669fff03fd6b1fabd050df0e540b04aaee1c35b648987b28a915d66ead3be980d8ce1e52261b48163ecfb7c54cf4f1beeffd739bee445ed65c18e7c6670ef6329abacfe29abd98e7e287a7f8540fa9292fe29b5f01cfab764912638449a0fc519f5df93d32afe0fffd0b1a0df647aaf3fc03729bb743495076db0db0b684ba00a29e750bfb194eac631f2d9e1852ded43191bf73c49e5e73c724c0de49651e0ada53927065e42bed8bc8f9fb0662b4f8c07ee88c10dd85be8ea78d19e10cccfba704a3067b05f26150d40d7d78e5545aecad2f7eee54547d6c5532331c09cc7e5c27c119b808c1c96b61b2acce51889887171ec82c92dd6b3affdf22e4a8714c830e192f11498b58e3b6d867054a2cbd2467558b5d040f397cb72e7088355979e61664c4e1a712bd4304d5c27c6c78262801c212ab9dab04a036874dd8cfb2821b2a800a2660984cfda3144eba8289ca114e803343f60a19a6dd76c27b011d615c3408858e2b4e552a9d737a3972022d055baec64f4fd8e4425bc39eeed415adec53d4a88bafb41cb4cb93a88623cd0d266fee2c2c21d20fdf819003cc98eea2b424045d3939e402e651507b41165533a37fe5669894f4f2c52355afade36641f0ab7cf7eb6448ca1c3477ff5b3b051e2b2a79a812fa864e1ff6c9bc83abf397688f76b18fc2fd36a8e211d6b7155b2bf425aa99ecc78e6f7b9dca367a359beb118af1da8c730efae5f74e25c0cc9e55fa89901505b1514c8519c99bcd1b5eb7b463c96d8cc10e0a182429334a516c737980819394999ba1b0b4c0def0fa03083a5354686a6b6e90989bb8bcc5eff2001e2e45557a8a999c9fbdc0d2d3d4f703040c212a373b6b75788596b1cfd6d8edf00000000000001728384a")
	if !pub.VerifySignature([]byte("kaptra pq interop"), sig) {
		t.Fatal("signature made by the wallet was rejected")
	}
	if _, err := mldsa44.PrivKeyFromMnemonic(words[:len(words)-5] + "abandon"); err == nil {
		t.Fatal("bad checksum accepted")
	}
}

// Gas simulation amino-encodes the stored key of each signer; it panicked for
// ML-DSA accounts before the key was registered in codec/legacy.
func TestLegacyAminoKnowsTheKey(t *testing.T) {
	pub := mldsa44.GenPrivKey().PubKey()
	bz, err := legacy.Cdc.Marshal(legacytx.StdSignature{PubKey: pub, Signature: make([]byte, 64)}) //nolint:staticcheck // what the SDK does
	if err != nil || len(bz) < mldsa44.PubKeySize {
		t.Fatalf("amino encoding of the key failed: %v", err)
	}
}
